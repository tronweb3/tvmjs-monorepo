import { rejects } from 'node:assert/strict'

import { bytesToHex, hexToBytes, utf8ToBytes } from '@tvmjs/util'
import { TronWeb } from 'tronweb'
import { assert, describe, it, vi } from 'vitest'

import { nodeCore } from '../../src/core/nodeAccess.ts'
import { parseTronAddress } from '../../src/dialect/tron/address.ts'
import { TronNode } from '../../src/node.ts'
import { TronProvider } from '../../src/provider.ts'
import { startHttpServer } from '../../src/transport/httpServer.ts'
import { field, packetFor } from '../contractPacket.ts'
import { probeState } from '../stateProbe.ts'

import inputs from '../../../tvm/test/testdata/javaTronGuardInputs.json' with { type: 'json' }
import captured from '../../../tvm/test/testdata/javaTronGuards.json' with { type: 'json' }

import type { SignedTronTx } from '../../src/dialect/tron/wallet/types.ts'

// Expectations captured from the fixed Java VMActuator and strict protobuf parser.
describe('protobuf contract name validation against Java', () => {
  for (const [index, vector] of inputs.cases.entries()) {
    if (vector.kind !== 'name') continue
    it(vector.name, async () => {
      const { forkVersion } = vector
      const bytes = hexToBytes(`0x${vector.rawName}`)
      const expected = captured.cases[index] as {
        accepted: boolean
        decoded: string | null
        error: string | null
      }
      const node = await TronNode.create({ runtime: { common: { forkVersion } } })
      const provider = new TronProvider(node)
      const [key] = (await node.admin.accounts()).privateKeys
      const owner = TronWeb.address.toHex(TronWeb.address.fromPrivateKey(key) as string)
      const unsigned = (await provider.request({
        method: 'wallet/deploycontract',
        params: {
          owner_address: owner,
          bytecode: '600160006000f3',
          abi: [],
          consume_user_resource_percent: 100,
          origin_energy_limit: 1,
          fee_limit: 100_000_000,
        },
      })) as unknown as SignedTronTx
      const packet = packetFor(unsigned, key, [bytes])
      const before = await probeState(node)
      const reply = await provider.request({
        method: 'wallet/broadcasthex',
        params: { transaction: packet.wireHex },
      })
      const accepted = expected.accepted
      const text = expected.decoded ?? ''
      assert.strictEqual(reply.result, accepted, JSON.stringify(reply))
      assert.strictEqual(reply.txid, packet.id)
      if (!accepted) {
        assert.strictEqual(reply.code, 'CONTRACT_VALIDATE_ERROR')
        assert.strictEqual(reply.message, `Contract validate error : ${expected.error}`)
        assert.deepEqual(await probeState(node), before)
        return
      }
      const info = await provider.request({
        method: 'wallet/gettransactioninfobyid',
        params: { value: packet.id },
      })
      assert.strictEqual(info.receipt?.result, 'SUCCESS')
      const contract = await provider.request({
        method: 'wallet/getcontract',
        params: { value: packet.address },
      })
      assert.strictEqual(contract.name ?? '', text)
      const account = await provider.request({
        method: 'wallet/getaccount',
        params: { address: packet.address },
      })
      assert.strictEqual(account.account_name ?? '', bytesToHex(utf8ToBytes(text)).slice(2))
      const stored = await provider.request({
        method: 'wallet/gettransactionbyid',
        params: { value: packet.id },
      })
      assert.strictEqual(stored.raw_data_hex, packet.rawHex)
      assert.strictEqual(stored.txID, packet.id)
      const root = await nodeCore(node).stateManager.getStateRoot()
      const trace = await node.debug.traceTransaction(packet.id)
      assert.isFalse(trace.failed)
      assert.strictEqual(BigInt(trace.gas), info.receipt!.energy_usage_total)
      assert.deepEqual(await nodeCore(node).stateManager.getStateRoot(), root)
      assert.isDefined(await nodeCore(node).getAccount(parseTronAddress(packet.address)))
    })
  }

  it.each([
    { validLast: false, malformed: false },
    { validLast: true, malformed: false },
    { validLast: false, malformed: true },
    { validLast: true, malformed: true },
  ])(
    'checks every repeated UTF-8 field before using the last name ($validLast / $malformed)',
    async ({ validLast, malformed }) => {
      const node = await TronNode.create()
      const provider = new TronProvider(node)
      const [key] = (await node.admin.accounts()).privateKeys
      const owner = TronWeb.address.toHex(TronWeb.address.fromPrivateKey(key) as string)
      const unsigned = (await provider.request({
        method: 'wallet/deploycontract',
        params: {
          owner_address: owner,
          bytecode: '600160006000f3',
          abi: [],
          consume_user_resource_percent: 100,
          origin_energy_limit: 1,
          fee_limit: 100_000_000,
        },
      })) as unknown as SignedTronTx
      const valid = utf8ToBytes('a')
      const invalid = malformed ? Uint8Array.of(0x80) : utf8ToBytes('a'.repeat(33))
      const packet = packetFor(unsigned, key, validLast ? [invalid, valid] : [valid, invalid])
      const reply = await provider.request({
        method: 'wallet/broadcasthex',
        params: { transaction: packet.wireHex },
      })
      assert.strictEqual(reply.result, validLast && !malformed)
      assert.strictEqual(reply.txid, packet.id)
      if (validLast && !malformed) {
        const contract = await provider.request({
          method: 'wallet/getcontract',
          params: { value: packet.address },
        })
        assert.strictEqual(contract.name, 'a')
      } else {
        assert.strictEqual(reply.code, 'CONTRACT_VALIDATE_ERROR')
        assert.strictEqual(
          reply.message,
          `Contract validate error : ${malformed ? 'Cannot get CreateSmartContract from transaction' : "contractName's length cannot be greater than 32"}`,
        )
      }
    },
  )

  it.each([false, true])(
    'validates names before adjacent hash fields (valid=%s)',
    async (valid) => {
      const node = await TronNode.create()
      const provider = new TronProvider(node)
      const [key] = (await node.admin.accounts()).privateKeys
      const owner = TronWeb.address.toHex(TronWeb.address.fromPrivateKey(key) as string)
      const unsigned = (await provider.request({
        method: 'wallet/deploycontract',
        params: {
          owner_address: owner,
          bytecode: '',
          abi: [],
          consume_user_resource_percent: 100,
          origin_energy_limit: 1,
          fee_limit: 100_000_000,
        },
      })) as unknown as SignedTronTx
      // A truncated name must not consume the following code_hash (field 9).
      const packet = packetFor(
        unsigned,
        key,
        [valid ? utf8ToBytes('name') : Uint8Array.of(0xc2)],
        field(9, new Uint8Array(32).fill(1)),
      )
      const before = await probeState(node)
      const reply = await provider.request({
        method: 'wallet/broadcasthex',
        params: { transaction: packet.wireHex },
      })
      if (!valid) {
        assert.isFalse(reply.result)
        assert.strictEqual(reply.code, 'CONTRACT_VALIDATE_ERROR')
        assert.strictEqual(
          reply.message,
          'Contract validate error : Cannot get CreateSmartContract from transaction',
        )
        assert.deepEqual(await probeState(node), before)
        return
      }
      assert.isTrue(reply.result)
      const info = await provider.request({
        method: 'wallet/gettransactioninfobyid',
        params: { value: packet.id },
      })
      assert.strictEqual(info.receipt?.result, 'OUT_OF_TIME')
      assert.isUndefined(await nodeCore(node).getAccount(parseTronAddress(packet.address)))
      const trace = await node.debug.traceTransaction(packet.id)
      assert.isTrue(trace.failed)
      assert.strictEqual(BigInt(trace.gas), info.receipt!.energy_usage_total)
    },
  )

  it('keeps raw-name validation through HTTP, pending execution, failed sealing and retry', async () => {
    const node = await TronNode.create()
    const provider = new TronProvider(node)
    const core = nodeCore(node)
    const started = await startHttpServer(provider, { port: 0 })
    await node.tre.blockTime(30)
    try {
      const [key] = (await node.admin.accounts()).privateKeys
      const owner = TronWeb.address.toHex(TronWeb.address.fromPrivateKey(key) as string)
      const unsigned = (await provider.request({
        method: 'wallet/deploycontract',
        params: {
          owner_address: owner,
          bytecode: '600160006000f3',
          abi: [],
          consume_user_resource_percent: 100,
          origin_energy_limit: 1,
          fee_limit: 100_000_000,
        },
      })) as unknown as SignedTronTx
      const packet = packetFor(unsigned, key, [utf8ToBytes('😀'.repeat(8))])
      const response = await fetch(`${started.url}/wallet/broadcasthex`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ transaction: packet.wireHex }),
      })
      assert.strictEqual(response.status, 200)
      assert.isTrue((await response.json()).result)
      assert.isUndefined(await core.getAccount(parseTronAddress(packet.address)))
      const before = await probeState(node)
      const spy = vi.spyOn(core, 'sealBlock').mockRejectedValueOnce(new Error('name block fault'))
      try {
        await rejects(node.tre.mine(), /name block fault/)
      } finally {
        spy.mockRestore()
      }
      assert.deepEqual(await probeState(node), before)
      await node.tre.mine()
      const contract = await provider.request({
        method: 'wallet/getcontract',
        params: { value: packet.address },
      })
      assert.strictEqual(contract.name, '😀'.repeat(8))
      const info = await provider.request({
        method: 'wallet/gettransactioninfobyid',
        params: { value: packet.id },
      })
      const trace = await node.debug.traceTransaction(packet.id)
      assert.isFalse(trace.failed)
      assert.strictEqual(BigInt(trace.gas), info.receipt!.energy_usage_total)
    } finally {
      await node.tre.blockTime(0)
      started.server.close()
    }
  })
})
