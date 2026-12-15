import { rejects } from 'node:assert/strict'

import { sha256 } from '@noble/hashes/sha2.js'
import { Account, bytesToHex, createAddressFromString, hexToBytes, utf8ToBytes } from '@tvmjs/util'
import { utils } from 'tronweb'
import { assert, describe, it, vi } from 'vitest'

import { Clock } from '../../src/core/clock.ts'
import { nodeCore } from '../../src/core/nodeAccess.ts'
import { TronProvider } from '../../src/provider.ts'
import { createNode } from '../createNode.ts'
import { probeState } from '../stateProbe.ts'
import captured from '../testdata/javaTronStake.json' with { type: 'json' }
import inputs from '../testdata/javaTronStakeInputs.json' with { type: 'json' }

import type { SignedTronTx } from '../../src/dialect/tron/wallet/types.ts'

interface Step {
  advanceMs?: number
  usage?: { owner: string; receiver: string }
  receiverLegacy?: string
  type?: string
  amount?: string
  resource?: 'BANDWIDTH' | 'ENERGY'
  lock?: boolean
  lockPeriod?: number
  timestampMs?: number
  wireHex?: string
}
const address = (hex: string) => createAddressFromString(`0x${hex.slice(2)}`)
const privateKey = '1'.padStart(64, '0')

it('binds staking results to fixed Java signed inputs and configuration', () => {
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
  assert.strictEqual(captured.provenance.javaVersion, '17.0.21+9')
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
  for (const [index, vector] of inputs.cases.entries()) {
    const transactions = vector.steps.filter((step) => step.wireHex !== undefined)
    assert.lengthOf(captured.cases[index].transactions, transactions.length)
    for (const [position, transaction] of transactions.entries()) {
      const packet = proto.Transaction.deserializeBinary(hexToBytes(`0x${transaction.wireHex!}`))
      assert.strictEqual(
        utils.ethersUtils.sha256(packet.getRawData().serializeBinary()).slice(2),
        transaction.txID,
      )
      const result = captured.cases[index].transactions[position]
      if (result.accepted) assert.strictEqual(result.txID, transaction.txID)
    }
  }
})
describe('real Java staking actuators through native broadcasts', () => {
  for (const [caseIndex, vector] of inputs.cases.entries()) {
    it(vector.name, async () => {
      const clock = new Clock(() => inputs.configuration.timestampMs)
      const node = await createNode(
        {
          accounts: [{ privateKey, balance: inputs.configuration.balance }],
          chainParameters: {
            freeNetLimit: 600,
            totalNetLimit: 100000,
            totalEnergyLimit: 100000,
            totalEnergyCurrentLimit: 100000,
            unfreezeDelayDays: 14,
            allowCancelAllUnfreezeV2: 1,
            allowDelegateResource: 1,
            allowNewResourceModel: 0,
            allowChangeDelegation: 1,
            maxDelegateLockPeriod: 864000,
            witnessPayPerBlock: 0,
            witness127PayPerBlock: 0,
          },
          runtime: { common: { eips: [], activatedProposals: vector.p97 ? [97] : [] } },
        },
        clock,
      )
      const core = nodeCore(node),
        provider = new TronProvider(node)
      const owner = address(inputs.context.owner),
        receiver = address(inputs.context.receiver)
      await core.stateManager.putAccount(
        receiver,
        new Account(0n, BigInt(inputs.configuration.balance)),
      )
      core.totalNetWeightTrx = 100n
      core.totalEnergyWeightTrx = 100n
      const state = async () => {
        const account = async (hex: string) => {
          const a = address(hex),
            record = core['recordFor'](a),
            frozen = core.frozenV2Of(a)
          return {
            balance: String((await core.getAccount(a))!.balance),
            frozenNet: String(frozen.bandwidth),
            frozenEnergy: String(frozen.energy),
            delegatedNet: String(record.delegatedOut?.bandwidth ?? 0n),
            delegatedEnergy: String(record.delegatedOut?.energy ?? 0n),
            acquiredNet: String(record.acquired?.bandwidth ?? 0n),
            acquiredEnergy: String(record.acquired?.energy ?? 0n),
            netUsage: String(record.stakedNet?.usedBytes ?? 0),
            energyUsage: String(record.energyLedger?.used ?? 0),
            freeNetUsage: String(record.bandwidth?.usedBytes ?? 0),
            netWindow: String(record.stakedNet?.windowSize ?? 28800000),
            energyWindow: String(record.energyLedger?.windowSize ?? 28800000),
            pending: core.unfrozenV2Of(a).map((e) => ({
              resource: e.type,
              amount: String(e.amount),
              expireMs: String(e.expireMs),
            })),
          }
        }
        return {
          owner: await account(inputs.context.owner),
          receiver: await account(inputs.context.receiver),
          netWeight: String(core.totalNetWeightTrx),
          energyWeight: String(core.totalEnergyWeightTrx),
          delegations: core
            .delegationEntriesOf(owner.toString().slice(2), receiver.toString().slice(2))
            .map((e) => ({
              locked: e.locked,
              bandwidth: String(e.bandwidth),
              energy: String(e.energy),
              expireBandwidthMs: String(e.expireBandwidthMs),
              expireEnergyMs: String(e.expireEnergyMs),
            })),
        }
      }
      let transactionIndex = 0
      for (const raw of vector.steps) {
        const step = raw as Step
        if (step.advanceMs !== undefined) {
          clock.advanceMs(step.advanceMs)
          await node.tre.mine()
          continue
        }
        if (step.usage !== undefined) {
          for (const [a, usage] of [
            [owner, step.usage.owner],
            [receiver, step.usage.receiver],
          ] as const) {
            const record = core['recordFor'](a)
            const fields = { lastMs: clock.nowMs(), windowSize: 28800000, windowOptimized: true }
            if (vector.resource === 'BANDWIDTH')
              record.stakedNet = { ...fields, usedBytes: BigInt(usage) }
            else record.energyLedger = { ...fields, used: BigInt(usage) }
            if (a.equals(receiver) && step.receiverLegacy !== undefined) {
              const amount = BigInt(step.receiverLegacy)
              record.frozenLegacy = {
                [vector.resource === 'BANDWIDTH' ? 'bandwidth' : 'energy']: { amount, expireMs: 0 },
              }
              if (vector.resource === 'BANDWIDTH') core.totalNetWeightTrx += amount / 1000000n
              else core.totalEnergyWeightTrx += amount / 1000000n
            }
          }
          continue
        }
        // Build the signed wire directly so actuator-invalid transactions
        // reach broadcast validation instead of being rejected by the builder.
        const value: Record<string, unknown> = { owner_address: inputs.context.owner }
        if (step.type === 'FreezeBalanceV2Contract') value.frozen_balance = Number(step.amount)
        if (step.type === 'UnfreezeBalanceV2Contract') value.unfreeze_balance = Number(step.amount)
        if (step.type!.includes('DelegateResource')) {
          value.balance = Number(step.amount)
          value.receiver_address = inputs.context.receiver
        }
        if (!['CancelAllUnfreezeV2Contract', 'WithdrawExpireUnfreezeContract'].includes(step.type!))
          value.resource = vector.resource
        if (step.lock) {
          value.lock = true
          value.lock_period = step.lockPeriod
        }
        const head = core.head()
        const transaction: SignedTronTx = {
          txID: '',
          raw_data_hex: '',
          raw_data: {
            ref_block_bytes: head.number.toString(16).padStart(4, '0').slice(-4),
            ref_block_hash: head.blockID.slice(16, 32),
            expiration: clock.nowMs() + 60000,
            timestamp: step.timestampMs!,
            contract: [
              {
                type: step.type!,
                parameter: { type_url: `type.googleapis.com/protocol.${step.type}`, value },
              },
            ],
          },
        }
        const packet = utils.transaction.txJsonToPb(transaction as never)
        const txID = utils.ethersUtils.sha256(packet.getRawData()!.serializeBinary()).slice(2)
        packet.addSignature(
          hexToBytes(`0x${utils.crypto.signTransaction(privateKey, { txID }).signature![0]}`),
        )
        const wire = bytesToHex(packet.serializeBinary() as Uint8Array).slice(2)
        assert.strictEqual(wire.length, step.wireHex!.length)
        const expected = captured.cases[caseIndex].transactions[transactionIndex++]
        const before = await probeState(node)
        const exerciseRollback =
          vector.name.startsWith('undelegate partial') &&
          step.type === 'UnDelegateResourceContract' &&
          transactionIndex === 3
        if (exerciseRollback) await node.tre.blockTime(30)
        const reply = await provider.request({
          method: 'wallet/broadcasthex',
          params: { transaction: wire },
        })
        if (exerciseRollback) {
          const seal = core.sealBlock.bind(core)
          const spy = vi.spyOn(core, 'sealBlock').mockImplementationOnce(async (...args) => {
            await seal(...args)
            throw new Error('undelegate seal fault')
          })
          try {
            await rejects(node.tre.mine(), /undelegate seal fault/)
            assert.deepEqual(await probeState(node), before)
            assert.include(core.pendingIds(), txID)
          } finally {
            spy.mockRestore()
            await node.tre.blockTime(0)
          }
        }
        assert.strictEqual(reply.result, expected.accepted, reply.message)
        if (!expected.accepted) {
          assert.strictEqual(reply.message, `Contract validate error : ${expected.message}`)
          assert.deepEqual(await probeState(node), before)
        } else {
          const info = await provider.request({
            method: 'wallet/gettransactioninfobyid',
            params: { value: txID },
          })
          assert.strictEqual(String(info.fee ?? 0), expected.fee)
          assert.strictEqual(String(info.receipt?.net_usage ?? 0), expected.netUsage)
          assert.strictEqual(String(info.receipt?.net_fee ?? 0), expected.netFee)
          assert.strictEqual(String(info.withdraw_expire_amount ?? 0), expected.withdrawn)
        }
        assert.deepEqual<unknown>(await state(), expected.state)
      }
    })
  }
})
