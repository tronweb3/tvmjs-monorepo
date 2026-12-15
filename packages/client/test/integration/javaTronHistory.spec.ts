import { rejects } from 'node:assert/strict'

import {
  Account,
  bigIntToBytes,
  bytesToBigInt,
  bytesToHex,
  createAddressFromString,
  hexToBytes,
  setLengthLeft,
} from '@tvmjs/util'
import { TronWeb, utils } from 'tronweb'
import { assert, describe, it } from 'vitest'

import captured from '../../../tvm/test/testdata/javaTronHistory.json' with { type: 'json' }
import inputs from '../../../tvm/test/testdata/javaTronHistoryInputs.json' with { type: 'json' }
import { HISTORY_STORAGE_ADDRESS, HISTORY_STORAGE_CODE } from '../../src/core/historyBlockHash.ts'
import { nodeCore } from '../../src/core/nodeAccess.ts'
import { TronNode } from '../../src/node.ts'
import { TronProvider } from '../../src/provider.ts'
import { probeState } from '../stateProbe.ts'

const word = (n: bigint) => setLengthLeft(bigIntToBytes(n), 32)
const address = (hex: string) => createAddressFromString(`0x${hex.slice(2)}`)
interface InstallCase {
  name: string
  prague: boolean
  prestate: string
  rollback: boolean
  writes: { height: string; hash: string }[]
  observe: string[]
}
interface Execution {
  result: string
  energy: string
  returnValue: string
  logCount: number
  storage: string[]
  childStorage?: string
}

describe('captured Java P95 installation and direct block writes', () => {
  for (const [index, raw] of inputs.cases.entries()) {
    if (raw.kind !== 'install') continue
    const vector = raw as InstallCase
    it(vector.name, async () => {
      const node = await TronNode.create({
        runtime: { common: { eips: [], activatedProposals: vector.prague ? [95] : [] } },
      })
      const core = nodeCore(node)
      const target = HISTORY_STORAGE_ADDRESS
      const key = target.toString().slice(2)
      // Recreate the pre-activation fixture; startup already produced its first block.
      await core.stateManager.deleteAccount(target)
      core.contracts.delete(key)
      core.storageSlots.delete(key)
      core['blockHashHistory'] = { attempted: false, installed: false }
      core['recordFor'](target).accountType = undefined
      if (vector.prestate === 'ordinary') {
        const account = new Account(0n, 123n)
        account.asset = { '1000001': 7n }
        account.activePermissions = [
          {
            type: 2,
            id: 2,
            parentId: 0,
            permissionName: '',
            operations: new Uint8Array(),
            threshold: 2n,
            keys: [],
          },
        ]
        await core.stateManager.putAccount(target, account)
        const record = core['recordFor'](target)
        record.acquired = { bandwidth: 11n, energy: 12n }
        record.acquiredLegacy = { bandwidth: 13n, energy: 14n }
        record.delegatedOut = { bandwidth: 15n, energy: 16n }
        record.delegatedLegacyOut = { bandwidth: 17n, energy: 18n }
      }
      if (vector.prestate === 'code') {
        await core.stateManager.putCode(target, hexToBytes('0x600160005500'))
      }
      if (vector.prestate === 'metadata')
        core.registerContract(target, {
          name: 'foreign',
          bytecode: '',
          consumeUserResourcePercent: 0,
          originEnergyLimit: 0,
        })
      const snapshot = async () => {
        const account = await core.getAccount(target)
        const record = core['recordFor'](target)
        const meta = core.getContractMeta(target)
        const slots = []
        for (const slot of vector.observe)
          slots.push(
            bytesToHex(
              setLengthLeft(await core.stateManager.getStorage(target, word(BigInt(slot))), 32),
            ).slice(2),
          )
        return {
          installed: core['blockHashHistory'].installed,
          code: bytesToHex(await core.getCode(target)).slice(2),
          metadata:
            meta === undefined
              ? null
              : {
                  name: meta.name,
                  originAddress: meta.originAddress ?? '',
                  consumeUserResourcePercent: meta.consumeUserResourcePercent,
                  originEnergyLimit: meta.originEnergyLimit,
                  version: meta.version ?? 0,
                },
          accountExists: account !== undefined,
          accountType: account === undefined ? '' : (core.accountTypeOf(target) ?? 'Normal'),
          balance: (account?.balance ?? 0n).toString(),
          tokenBalance: (account?.asset['1000001'] ?? 0n).toString(),
          activeThreshold: (account?.activePermissions[0]?.threshold ?? 0n).toString(),
          acquired: [
            record.acquired?.bandwidth ?? 0n,
            record.acquired?.energy ?? 0n,
            record.acquiredLegacy?.bandwidth ?? 0n,
            record.acquiredLegacy?.energy ?? 0n,
          ].map(String),
          delegated: [
            record.delegatedOut?.bandwidth ?? 0n,
            record.delegatedOut?.energy ?? 0n,
            record.delegatedLegacyOut?.bandwidth ?? 0n,
            record.delegatedLegacyOut?.energy ?? 0n,
          ].map(String),
          slots,
        }
      }
      const expected = captured.cases[index]
      assert.deepEqual<unknown>(await snapshot(), expected.before)
      const fingerprint = await probeState(node)
      const work = () =>
        core.withWriteLock(() =>
          core.transact(async () => {
            for (const write of vector.writes)
              await core['prepareBlockHashHistory']({
                ...core.head(),
                number: BigInt(write.height) - 1n,
                blockID: write.hash,
              })
            assert.deepEqual<unknown>(await snapshot(), expected.during)
            if (vector.rollback) throw new Error('P95 capture rollback')
          }),
        )
      if (vector.rollback) {
        await rejects(work(), /P95 capture rollback/)
        assert.deepEqual(await probeState(node), fingerprint)
      } else await work()
      assert.deepEqual<unknown>(await snapshot(), expected.after)
    })
  }
})

describe('captured Java P89 through native calls, receipts and trace', () => {
  for (const [index, vector] of inputs.cases.entries()) {
    if (vector.kind !== 'blob') continue
    const expected = captured.cases[index] as Execution
    for (const interval of [0, 30]) {
      it(`${vector.name} interval=${interval}`, async () => {
        const node = await TronNode.create({
          runtime: {
            maxEnergyLimitForConstant: BigInt(vector.energyLimit!),
            common: {
              eips: [],
              activatedProposals: [...(vector.blob ? [89] : []), ...(vector.osaka ? [96] : [])],
            },
          },
        })
        const core = nodeCore(node)
        const provider = new TronProvider(node)
        const [key] = (await node.admin.accounts()).privateKeys
        const owner = TronWeb.address.toHex(TronWeb.address.fromPrivateKey(key) as string)
        await node.tre.setAccountCode(inputs.context.contract, vector.code!)
        if (vector.childCode !== undefined)
          await node.tre.setAccountCode(inputs.context.child, vector.childCode)
        const params = {
          owner_address: owner,
          contract_address: inputs.context.contract,
          data: '',
          fee_limit: Number(
            BigInt(vector.energyLimit!) * BigInt(node.config.chainParameters.energyFee),
          ),
        }
        const constant = await provider.request({
          method: 'wallet/triggerconstantcontract',
          params,
        })
        if (expected.result === 'SUCCESS' || expected.result === 'REVERT') {
          assert.isTrue(constant.result?.result)
          assert.strictEqual(BigInt(constant.energy_used!), BigInt(expected.energy))
          assert.deepEqual(constant.constant_result, [expected.returnValue])
        } else {
          assert.strictEqual(constant.result?.code, 'OTHER_ERROR')
          assert.isUndefined(constant.constant_result)
        }
        const contract = address(inputs.context.contract)
        for (const n of [0n, 1n, 2n])
          assert.strictEqual(
            bytesToBigInt(await core.stateManager.getStorage(contract, word(n))),
            0n,
          )
        await node.tre.blockTime(interval)
        try {
          const built = await provider.request({ method: 'wallet/triggersmartcontract', params })
          assert.isDefined(built.transaction)
          const transaction = built.transaction!
          const reply = await provider.request({
            method: 'wallet/broadcasttransaction',
            params: utils.crypto.signTransaction(key, transaction),
          })
          assert.isTrue(reply.result)
          if (interval > 0) await node.tre.mine()
          const info = await provider.request({
            method: 'wallet/gettransactioninfobyid',
            params: { value: transaction.txID },
          })
          assert.strictEqual(info.receipt?.result, expected.result)
          assert.strictEqual(info.receipt?.energy_usage_total, BigInt(expected.energy))
          assert.deepEqual(info.contractResult, [expected.returnValue])
          assert.lengthOf(info.log ?? [], expected.logCount)
          for (const n of [0n, 1n, 2n])
            assert.strictEqual(
              bytesToBigInt(await core.stateManager.getStorage(contract, word(n))).toString(),
              expected.storage[Number(n)],
            )
          if (vector.childCode !== undefined)
            assert.strictEqual(
              bytesToBigInt(
                await core.stateManager.getStorage(address(inputs.context.child), word(0n)),
              ).toString(),
              expected.childStorage,
            )
          const before = await probeState(node)
          const trace = await node.debug.traceTransaction(transaction.txID, { disableStack: true })
          assert.strictEqual(trace.failed, expected.result !== 'SUCCESS')
          assert.strictEqual(BigInt(trace.gas), BigInt(expected.energy))
          assert.strictEqual(trace.returnValue, expected.returnValue)
          assert.deepEqual(await probeState(node), before)
        } finally {
          await node.tre.blockTime(0)
        }
      })
    }
  }
})

it('uses the measured Java system-contract runtime', () => {
  const expected = captured.cases.find(
    (entry) => entry.name === 'history install fresh P95=1 rollback=0',
  )!
  assert.strictEqual(bytesToHex(HISTORY_STORAGE_CODE).slice(2), expected.during!.code)
})

// Local block IDs differ from the fixed Java fixture. Compare the same runtime
// branches and Energy, substituting this chain's actual parent ID for the value.
describe('captured Java P95 read branches through receipts and historical trace', () => {
  for (const interval of [0, 30]) {
    it.each(['parent', 'current', 'future', 'calldata 1'])(
      `reads %s with mining interval=${interval}`,
      async (branch) => {
        const name = branch === 'calldata 1' ? 'history calldata 1' : `history read ${branch}`
        const expected = captured.cases.find((entry) => entry.name === name) as Execution
        const node = await TronNode.create({
          runtime: { common: { eips: [], activatedProposals: [95] } },
        })
        const core = nodeCore(node)
        const provider = new TronProvider(node)
        const [key] = (await node.admin.accounts()).privateKeys
        const owner = TronWeb.address.toHex(TronWeb.address.fromPrivateKey(key) as string)
        const parent = core.head()
        const query = parent.number + (branch === 'parent' ? 0n : branch === 'future' ? 2n : 1n)
        const data = branch === 'calldata 1' ? '00' : bytesToHex(word(query)).slice(2)
        await node.tre.blockTime(interval)
        try {
          const built = await provider.request({
            method: 'wallet/triggersmartcontract',
            params: {
              owner_address: owner,
              contract_address: inputs.context.history,
              data,
              fee_limit: 100_000_000,
            },
          })
          const tx = built.transaction!
          assert.isDefined(tx)
          const sent = await provider.request({
            method: 'wallet/broadcasttransaction',
            params: utils.crypto.signTransaction(key, tx),
          })
          assert.isTrue(sent.result)
          if (interval > 0) await node.tre.mine()
          const info = await provider.request({
            method: 'wallet/gettransactioninfobyid',
            params: { value: tx.txID },
          })
          const result = expected.result === 'SUCCESS' ? parent.blockID : expected.returnValue
          assert.strictEqual(info.receipt?.result, expected.result)
          assert.strictEqual(info.receipt?.energy_usage_total, BigInt(expected.energy))
          assert.deepEqual(info.contractResult, [result])
          await node.tre.mine(2)
          const before = await probeState(node)
          const trace = await node.debug.traceTransaction(tx.txID)
          assert.strictEqual(trace.failed, expected.result !== 'SUCCESS')
          assert.strictEqual(BigInt(trace.gas), BigInt(expected.energy))
          assert.strictEqual(trace.returnValue, result)
          assert.deepEqual(await probeState(node), before)
        } finally {
          await node.tre.blockTime(0)
        }
      },
    )
  }
})
