import { rejects } from 'node:assert/strict'

import { sha256 } from '@noble/hashes/sha2.js'
import {
  Account,
  bytesToBigInt,
  bytesToHex,
  createAddressFromString,
  hexToBytes,
  utf8ToBytes,
} from '@tvmjs/util'
import { TronWeb, utils } from 'tronweb'
import { assert, describe, it, vi } from 'vitest'

import { Clock } from '../../src/core/clock.ts'
import { nodeCore } from '../../src/core/nodeAccess.ts'
import { TronProvider } from '../../src/provider.ts'
import { createNode } from '../createNode.ts'
import { probeState } from '../stateProbe.ts'
import captured from '../testdata/javaTronSettlement.json' with { type: 'json' }
import inputs from '../testdata/javaTronSettlementInputs.json' with { type: 'json' }

const key = '1'.padStart(64, '0')
const address = (hex: string) => createAddressFromString(`0x${hex.slice(2)}`)
const ZERO = new Uint8Array(32)

interface AccountState {
  balance: string
  energyUsage: string
  netUsage: string
  freeNetUsage: string
  energyWindow: string
  netWindow: string
}
it('binds actual Java settlement results to fixed signed inputs and configuration', () => {
  assert.strictEqual(
    bytesToHex(sha256(utf8ToBytes(JSON.stringify(inputs)))).slice(2),
    captured.provenance.inputSha256,
  )
  assert.deepEqual(captured.reference, inputs.reference)
  assert.deepEqual(captured.configuration, inputs.configuration)
  assert.deepEqual(captured.context, inputs.context)
  assert.deepEqual(
    captured.cases.map((c) => c.name),
    inputs.cases.map((c) => c.name),
  )
  assert.strictEqual(captured.reference.commit, '5c449a18a2bb995d3b688d1587e664d909b473c7')
  for (const [index, entry] of inputs.cases.entries()) {
    const proto = (
      globalThis as unknown as {
        TronWebProto: {
          Transaction: {
            deserializeBinary(bytes: Uint8Array): {
              getRawData(): { serializeBinary(): Uint8Array }
            }
          }
        }
      }
    ).TronWebProto
    const tx = proto.Transaction.deserializeBinary(hexToBytes(`0x${entry.wireHex}`))
    assert.strictEqual(
      utils.ethersUtils.sha256(tx.getRawData()!.serializeBinary()).slice(2),
      captured.cases[index].txID,
    )
  }
})
describe('Java Manager native transaction resource settlement', () => {
  for (const [index, vector] of inputs.cases.entries()) {
    it(vector.name, async () => {
      const now = inputs.configuration.timestampMs
      const clock = new Clock(() => now)
      const node = await createNode(
        {
          accounts: [{ privateKey: key, balance: vector.callerBalance }],
          chainParameters: {
            energyFee: 100,
            transactionFee: 1000,
            memoFee: 1_000_000,
            freeNetLimit: vector.freeNetLimit,
            totalNetLimit: 100000,
            totalEnergyLimit: 100000,
            totalEnergyCurrentLimit: 100000,
            unfreezeDelayDays: 14,
            allowCancelAllUnfreezeV2: 1,
            witnessPayPerBlock: 0,
            witness127PayPerBlock: 0,
          },
          runtime: { common: { eips: [], activatedProposals: vector.p97 ? [97] : [] } },
        },
        clock,
      )
      const core = nodeCore(node)
      const provider = new TronProvider(node)
      const caller = address(inputs.context.caller)
      const origin = address(inputs.context.origin)
      const target = address(inputs.context.contract)
      await core.withWriteLock(() =>
        core.transact(async () => {
          await core.stateManager.putAccount(caller, new Account(0n, BigInt(vector.callerBalance)))
          await core.stateManager.putAccount(origin, new Account(0n, BigInt(vector.originBalance)))
          await core.setCode(target, hexToBytes(`0x${vector.code}`))
          core.registerContract(target, {
            name: 'settlement',
            bytecode: '',
            originAddress: inputs.context.origin,
            consumeUserResourcePercent: vector.percent,
            originEnergyLimit: Number(vector.originEnergyLimit),
          })
          core.totalNetWeightTrx = 100n
          core.totalEnergyWeightTrx = 100n
          for (const [account, energyStake, netStake, energyUsage, netUsage] of [
            [
              caller,
              vector.callerEnergyStake,
              vector.callerNetStake,
              vector.callerEnergyUsage,
              vector.callerNetUsage,
            ],
            [origin, vector.originEnergyStake, '0', vector.originEnergyUsage, '0'],
          ] as const) {
            const record = core['recordFor'](account)
            record.frozenV2 = {
              bandwidth: BigInt(netStake),
              energy: BigInt(energyStake),
              tronPower: 0n,
            }
            const lastMs = now - vector.elapsedSlots * 3000
            record.energyLedger = {
              used: BigInt(energyUsage),
              lastMs,
              windowSize: 28800000,
              windowOptimized: true,
            }
            record.stakedNet = {
              usedBytes: BigInt(netUsage),
              lastMs,
              windowSize: 28800000,
              windowOptimized: true,
            }
          }
          // Persist the seeded snapshot before admission makes its isolated copy.
          await core.stateManager.flush()
        }),
      )
      const params = {
        owner_address: inputs.context.caller,
        contract_address: inputs.context.contract,
        call_value: Number(vector.value),
        fee_limit: Number(BigInt(vector.energyLimit) * 100n),
        data: '',
      }
      const built = await provider.request({ method: 'wallet/triggersmartcontract', params })
      const unsigned = built.transaction!
      assert.isDefined(unsigned)
      if (vector.memo) unsigned.raw_data.data = vector.memo
      const packet = utils.transaction.txJsonToPb(unsigned as never)
      const txID = utils.ethersUtils.sha256(packet.getRawData()!.serializeBinary()).slice(2)
      const signature = utils.crypto.signTransaction(key, { txID }).signature![0]
      packet.addSignature(hexToBytes(`0x${signature}`))
      const wire = bytesToHex(packet.serializeBinary() as Uint8Array).slice(2)
      // Local TAPOS and txID differ; the signed serialized size and billing
      // inputs must match the actual Java transaction.
      assert.strictEqual(wire.length, vector.wireHex.length)
      const before = await probeState(node)
      if (vector.blockInterval > 0) await node.tre.blockTime(vector.blockInterval)
      try {
        // Fail after settlement writes, then retry the same signed transaction.
        if (vector.name.startsWith('zero energy origin')) {
          await node.tre.blockTime(30)
          const admitted = await provider.request({
            method: 'wallet/broadcasthex',
            params: { transaction: wire },
          })
          assert.isTrue(admitted.result)
          const original = core.sealBlock.bind(core)
          const spy = vi.spyOn(core, 'sealBlock').mockImplementationOnce(async (...args) => {
            await original(...args)
            throw new Error('settlement seal fault')
          })
          try {
            await rejects(node.tre.mine(), /settlement seal fault/)
          } finally {
            spy.mockRestore()
          }
          assert.deepEqual(await probeState(node), before)
          assert.include(core.pendingIds(), txID)
          await node.tre.blockTime(0)
        }
        const reply = vector.name.startsWith('zero energy origin')
          ? { result: true, message: '' }
          : await provider.request({
              method: 'wallet/broadcasthex',
              params: { transaction: wire },
            })
        assert.isTrue(reply.result, reply.message)
        if (vector.blockInterval > 0) {
          assert.deepEqual(await probeState(node), before)
          await node.tre.mine()
        }
        const info = await provider.request({
          method: 'wallet/gettransactioninfobyid',
          params: { value: txID },
        })
        const { txID: _javaTxID, ...expected } = captured.cases[index]
        const state = async (hex: string): Promise<AccountState> => {
          const account = address(hex)
          const held = await core.getAccount(account)
          const record = core['recordFor'](account)
          return {
            balance: (held?.balance ?? 0n).toString(),
            energyUsage: String(record.energyLedger?.used ?? 0),
            netUsage: String(record.stakedNet?.usedBytes ?? 0),
            freeNetUsage: String(record.bandwidth?.usedBytes ?? 0),
            energyWindow: String(record.energyLedger?.windowSize ?? 28800000),
            netWindow: String(record.stakedNet?.windowSize ?? 28800000),
          }
        }
        assert.deepEqual<unknown>(
          {
            name: vector.name,
            result: info.receipt?.result,
            energy: String(info.receipt?.energy_usage_total ?? 0),
            energyFromStake: String(info.receipt?.energy_usage ?? 0),
            originEnergyUsage: String(info.receipt?.origin_energy_usage ?? 0),
            energyFee: String(info.receipt?.energy_fee ?? 0),
            netUsage: String(info.receipt?.net_usage ?? 0),
            netFee: String(info.receipt?.net_fee ?? 0),
            fee: String(info.fee ?? 0),
            returnValue: info.contractResult?.[0] ?? '',
            message: info.resMessage === undefined ? '' : TronWeb.toUtf8(info.resMessage),
            logs: info.log?.length ?? 0,
            caller: await state(inputs.context.caller),
            origin: await state(inputs.context.origin),
            contract: await state(inputs.context.contract),
            storage: bytesToBigInt(await core.stateManager.getStorage(target, ZERO)).toString(),
          },
          expected,
        )
        const root = await probeState(node)
        const trace = await node.debug.traceTransaction(txID)
        assert.strictEqual(trace.failed, expected.result !== 'SUCCESS')
        assert.strictEqual(BigInt(trace.gas), BigInt(expected.energy))
        assert.strictEqual(trace.returnValue, expected.returnValue)
        assert.deepEqual(await probeState(node), root)
      } finally {
        await node.tre.blockTime(0)
      }
    })
  }
})
