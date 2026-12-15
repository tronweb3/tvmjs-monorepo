import { rejects } from 'node:assert/strict'

import {
  bigIntToBytes,
  bytesToBigInt,
  bytesToHex,
  createAddressFromString,
  setLengthLeft,
} from '@tvmjs/util'
import { TronWeb, utils } from 'tronweb'
import { assert, describe, it, vi } from 'vitest'

import { nodeCore } from '../../src/core/nodeAccess.ts'
import { TronNode } from '../../src/node.ts'
import { TronProvider } from '../../src/provider.ts'
import { startHttpServer } from '../../src/transport/httpServer.ts'
import { probeState } from '../stateProbe.ts'

const word = (value: bigint) => setLengthLeft(bigIntToBytes(value), 32)
const hex = (value: bigint) => bytesToHex(word(value)).slice(2)
const ALIAS = 1n << 128n
// flag == 1 writes (slot,value); otherwise reads slot and returns a word.
const STORAGE = '6000356001146015576020355460005260206000f35b604035602035556020355460005260206000f3'

async function fixture(explicit = true) {
  const node = await TronNode.create({
    runtime: { common: { activatedProposals: explicit ? [65, 96, 99] : [65, 96] } },
  })
  const core = nodeCore(node)
  const provider = new TronProvider(node)
  const keys = (await node.admin.accounts()).privateKeys
  const [owner, contract] = keys.map((key) =>
    TronWeb.address.toHex(TronWeb.address.fromPrivateKey(key) as string),
  )
  const address = createAddressFromString(`0x${contract.slice(2)}`)
  await node.tre.setAccountCode(contract, STORAGE)
  const call = (slot: bigint) =>
    provider.request({
      method: 'wallet/triggerconstantcontract',
      params: {
        owner_address: owner,
        contract_address: contract,
        data: hex(0n) + hex(slot),
      },
    })
  const build = async (slot: bigint, value: bigint) =>
    (
      await provider.request({
        method: 'wallet/triggersmartcontract',
        params: {
          owner_address: owner,
          contract_address: contract,
          data: hex(1n) + hex(slot) + hex(value),
          fee_limit: 100_000_000,
        },
      })
    ).transaction!
  const broadcast = async (transaction: Awaited<ReturnType<typeof build>>) =>
    provider.request({
      method: 'wallet/broadcasttransaction',
      params: utils.crypto.signTransaction(keys[0], transaction),
    })
  return { node, core, provider, contract, address, call, build, broadcast }
}

describe('P99 local full-slot storage profile', () => {
  it('accepts explicit P99 at its fork and keeps the unsupported old mode outside activation defaults', async () => {
    await rejects(
      TronNode.create({
        runtime: { common: { activatedProposals: [99], forkVersion: '4.8.2.2' } },
      }),
      /Proposal 99 requires java-tron forkVersion 4.8.2.3 or later/,
    )
    for (const explicit of [false, true]) {
      const f = await fixture(explicit)
      assert.strictEqual(f.core.common.isActivatedProposal(99), explicit)
      const parameters = await f.provider.request({ method: 'wallet/getchainparameters' })
      assert.strictEqual(
        parameters.chainParameter.find((entry) => entry.key === 'getAllowOptimizeTvmStorage')
          ?.value,
        1,
      )
      assert.isTrue((await f.broadcast(await f.build(0n, 7n))).result)
      assert.deepEqual((await f.call(ALIAS)).constant_result, [hex(0n)])
      assert.isTrue((await f.broadcast(await f.build(ALIAS, 8n))).result)
      assert.deepEqual((await f.call(0n)).constant_result, [hex(7n)])
      assert.deepEqual((await f.call(ALIAS)).constant_result, [hex(8n)])
    }
  })

  it.each([0, 30])(
    'isolates same-low128 slots across transactions, retry and historical trace, interval=%s',
    async (interval) => {
      const f = await fixture()
      await f.node.tre.blockTime(interval)
      try {
        const first = await f.build(0n, 7n)
        assert.isTrue((await f.broadcast(first)).result)
        if (interval > 0) {
          assert.deepEqual((await f.call(0n)).constant_result, [hex(0n)])
          await f.node.tre.mine()
        }
        const second = await f.build(ALIAS, 8n)
        const before = await probeState(f.node)
        const fail = vi
          .spyOn(f.core, 'sealBlock')
          .mockRejectedValueOnce(new Error('Storage block failure'))
        try {
          if (interval > 0) {
            assert.isTrue((await f.broadcast(second)).result)
            await rejects(f.node.tre.mine(), /Storage block failure/)
          } else await rejects(f.broadcast(second), /Storage block failure/)
        } finally {
          fail.mockRestore()
        }
        assert.deepEqual(await probeState(f.node), before)
        if (interval > 0) await f.node.tre.mine()
        else assert.isTrue((await f.broadcast(second)).result)
        assert.deepEqual((await f.call(0n)).constant_result, [hex(7n)])
        assert.deepEqual((await f.call(ALIAS)).constant_result, [hex(8n)])
        const erase = await f.build(0n, 0n)
        assert.isTrue((await f.broadcast(erase)).result)
        if (interval > 0) await f.node.tre.mine()
        assert.deepEqual((await f.call(0n)).constant_result, [hex(0n)])
        assert.deepEqual((await f.call(ALIAS)).constant_result, [hex(8n)])
        const stable = await probeState(f.node)
        for (const tx of [first, second, erase]) {
          const info = await f.provider.request({
            method: 'wallet/gettransactioninfobyid',
            params: { value: tx.txID },
          })
          const trace = await f.node.debug.traceTransaction(tx.txID)
          assert.isFalse(trace.failed)
          assert.strictEqual(BigInt(trace.gas), info.receipt!.energy_usage_total)
          assert.strictEqual(
            trace.returnValue,
            tx === erase ? hex(0n) : tx === first ? hex(7n) : hex(8n),
          )
        }
        assert.deepEqual(await probeState(f.node), stable)
        const root = await f.core.stateManager.getStateRoot()
        const copy = f.core.stateManager.shallowCopy()
        await copy.setStateRoot(root)
        assert.strictEqual(bytesToBigInt(await copy.getStorage(f.address, word(0n))), 0n)
        assert.strictEqual(bytesToBigInt(await copy.getStorage(f.address, word(ALIAS))), 8n)
      } finally {
        await f.node.tre.blockTime(0)
      }
    },
  )

  it.each([false, true])(
    'returns both rows and pages without cursor aliasing, explicit=%s',
    async (explicit) => {
      const f = await fixture(explicit)
      await f.node.tre.setAccountStorageAt(f.contract, word(0n), word(7n))
      await f.node.tre.setAccountStorageAt(f.contract, word(ALIAS), word(8n))
      const all = await f.node.debug.storageRangeAt('latest', 0, f.contract, null, 10)
      assert.lengthOf(Object.keys(all.storage), 2)
      assert.sameMembers(
        Object.values(all.storage).map((entry) => entry.value),
        [hex(7n), hex(8n)],
      )
      for (const key of Object.keys(all.storage)) assert.lengthOf(key, 96)
      const addressHash = utils.ethersUtils.keccak256(`0x${f.contract}`).slice(2)
      for (const [slot, value] of [
        [0n, 7n],
        [ALIAS, 8n],
      ] as const) {
        const key =
          addressHash.slice(0, 32) +
          utils.ethersUtils.keccak256(`0x${addressHash}${hex(slot)}`).slice(2)
        assert.deepEqual(all.storage[key], { key, value: hex(value) })
      }
      const first = await f.node.debug.storageRangeAt('latest', 0, f.contract, null, 1)
      assert.isString(first.nextKey)
      const second = await f.node.debug.storageRangeAt('latest', 0, f.contract, first.nextKey, 1)
      assert.isNull(second.nextKey)
      assert.deepEqual({ ...first.storage, ...second.storage }, all.storage)
      const server = await startHttpServer(f.provider, { port: 0 })
      try {
        const response = await fetch(`${server.url}/tre`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'debug_storageRangeAt',
            params: ['latest', 0, f.contract, null, 10],
          }),
        })
        const reply = (await response.json()) as { result: typeof all }
        assert.deepEqual(reply.result, all)
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.server.close((error) => (error ? reject(error) : resolve())),
        )
      }
      await f.node.tre.setAccountStorageAt(f.contract, word(0n), word(0n))
      assert.lengthOf(
        Object.keys((await f.node.debug.storageRangeAt('latest', 0, f.contract, null, 10)).storage),
        1,
      )
    },
  )

  it('uses nonzero salted-create transaction metadata in the range cursor', async () => {
    const f = await fixture()
    await f.node.tre.setAccountStorageAt(f.contract, word(ALIAS), word(8n))
    for (const trxHash of ['00'.repeat(32), `0x${'ab'.repeat(32)}`]) {
      await f.core.transact(async () => {
        f.core.registerContract(f.address, {
          ...f.core.getContractMeta(f.address)!,
          trxHash,
        })
      })
      const hash = trxHash.replace(/^0x/, '')
      const accountHash = utils.ethersUtils
        .keccak256(`0x${f.contract}${BigInt(`0x${hash}`) === 0n ? '' : hash}`)
        .slice(2)
      const key =
        accountHash.slice(0, 32) +
        utils.ethersUtils.keccak256(`0x${accountHash}${hex(ALIAS)}`).slice(2)
      const range = await f.node.debug.storageRangeAt('latest', 0, f.contract, null, 10)
      assert.deepEqual(range, { storage: { [key]: { key, value: hex(8n) } }, nextKey: null })
    }
  })
})
