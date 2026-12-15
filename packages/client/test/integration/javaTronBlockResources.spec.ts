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
import inputs from '../testdata/javaTronBlockResourceInputs.json' with { type: 'json' }
import captured from '../testdata/javaTronBlockResources.json' with { type: 'json' }

import type { NodeCore } from '../../src/core/node.ts'
import type { SignedTronTx } from '../../src/dialect/tron/wallet/types.ts'

const address = (hex: string) => createAddressFromString(`0x${hex.slice(2)}`)
const keys = ['2', '3'].map((n) => n.padStart(64, '0'))

it('binds Java resource block sequences to fixed signed transaction inputs', () => {
  assert.strictEqual(
    bytesToHex(sha256(utf8ToBytes(JSON.stringify(inputs)))).slice(2),
    captured.provenance.inputSha256,
  )
  for (const key of ['reference', 'configuration', 'context'] as const)
    assert.deepEqual(inputs[key], captured[key])
  assert.strictEqual(captured.reference.commit, '5c449a18a2bb995d3b688d1587e664d909b473c7')
  assert.lengthOf(captured.cases, inputs.cases.length)
  const proto = (
    globalThis as unknown as {
      TronWebProto: {
        Transaction: {
          deserializeBinary(bytes: Uint8Array): { getRawData(): { serializeBinary(): Uint8Array } }
        }
      }
    }
  ).TronWebProto
  for (const [index, v] of inputs.cases.entries()) {
    const out = captured.cases[index]
    assert.strictEqual(v.name, out.name)
    assert.lengthOf(out.blocks, v.blocks.length)
    for (const [block, b] of v.blocks.entries()) {
      assert.lengthOf(out.blocks[block].transactions, b.transactions.length)
      for (const [pos, t] of b.transactions.entries()) {
        const packet = proto.Transaction.deserializeBinary(hexToBytes(`0x${t.wireHex}`))
        assert.strictEqual(
          utils.ethersUtils.sha256(packet.getRawData().serializeBinary()).slice(2),
          t.txID,
        )
        const r = out.blocks[block].transactions[pos]
        assert.strictEqual(r.accepted, 'txID' in r)
        if ('txID' in r) assert.strictEqual(r.txID, t.txID)
      }
    }
  }
})

describe('Java shared bandwidth and adaptive Energy across candidate blocks', () => {
  for (const [index, vector] of inputs.cases.entries()) {
    it(vector.name, async () => {
      const now = inputs.configuration.timestampMs
      const clock = new Clock(() => now)
      const node = await createNode(
        {
          accounts: [
            { privateKey: keys[0], balance: vector.callerBalance },
            { privateKey: keys[1], balance: '100000000' },
          ],
          chainParameters: {
            publicNetLimit: vector.publicLimit,
            freeNetLimit: vector.freeNetLimit,
            totalNetLimit: 100000,
            totalEnergyLimit: vector.base,
            totalEnergyCurrentLimit: vector.current,
            adaptiveResourceLimitMultiplier: vector.multiplier,
            adaptiveResourceLimitTargetRatio: vector.ratio,
            allowAdaptiveEnergy: vector.adaptive ? 1 : 0,
            allowTransactionFeePool: vector.pool ? 1 : 0,
            witnessPayPerBlock: 0,
            witness127PayPerBlock: 0,
          },
          runtime: { common: { eips: [], activatedProposals: vector.p97 ? [97] : [] } },
        },
        clock,
      )
      const core = nodeCore(node),
        provider = new TronProvider(node)
      const caller = address(inputs.context.caller),
        other = address(inputs.context.other),
        origin = address(inputs.context.origin),
        witness = address(inputs.context.witness)
      await core.stateManager.putAccount(origin, new Account(0n, 100000000n))
      core.totalNetWeightTrx = 100n
      core.totalEnergyWeightTrx = 100n
      for (const [a, net, energy] of [
        [caller, vector.callerNetStake, vector.callerEnergyStake],
        [other, '0', '0'],
        [origin, '0', vector.originEnergyStake],
      ] as const) {
        const record = core['recordFor'](a)
        record.frozenV2 = { bandwidth: BigInt(net), energy: BigInt(energy), tronPower: 0n }
        record.stakedNet = {
          usedBytes: 0,
          lastMs: now,
          windowSize: 28800000,
          windowOptimized: true,
        }
        record.energyLedger = { used: 0, lastMs: now, windowSize: 28800000, windowOptimized: true }
      }
      for (const contract of inputs.context.contracts) {
        const a = address(contract.address)
        await core.setCode(a, hexToBytes(`0x${contract.code}`))
        core.registerContract(a, {
          name: '',
          abi: [],
          bytecode: '',
          originAddress: vector.percent === 100 ? inputs.context.caller : inputs.context.origin,
          consumeUserResourcePercent: vector.percent,
          originEnergyLimit: vector.originLimit,
        })
      }
      core['publicBandwidth'] = {
        usedBytes: BigInt(vector.publicUsage),
        lastMs: now - vector.publicAgeMs,
      }
      core['adaptiveEnergy'] = {
        currentLimit: BigInt(vector.current),
        averageUsage: BigInt(vector.averageUsage),
        averageSlot: BigInt((now - vector.averageAgeMs) / 3000),
        blockUsage: 0n,
      }
      await core.stateManager.flush()
      const state = async (view: NodeCore) => {
        const account = async (a: typeof caller) => {
          const v = await view.getAccount(a),
            r = view['recordFor'](a)
          return {
            balance: String(v!.balance),
            net: String(r.stakedNet?.usedBytes ?? 0),
            free: String(r.bandwidth?.usedBytes ?? 0),
            energy: String(r.energyLedger?.used ?? 0),
            netWindow: String(r.stakedNet?.windowSize ?? 28800000),
            energyWindow: String(r.energyLedger?.windowSize ?? 28800000),
          }
        }
        const shared = view['publicBandwidth'],
          adaptive = view['adaptiveEnergy']
        return {
          caller: await account(caller),
          other: await account(other),
          origin: await account(origin),
          publicUsage: String(shared.usedBytes),
          publicTimeMs: String(shared.lastMs),
          blockUsage: String(adaptive.blockUsage),
          averageUsage: String(adaptive.averageUsage),
          averageTimeMs: String(adaptive.averageSlot * 3000n),
          currentLimit: String(adaptive.currentLimit),
          burned: String(view.burnedSun),
          feePool: String(view.feePoolSun),
          witnessAllowance: String(view.allowanceOf(witness)),
          voterReward: String(view.feePoolVoterRewardSun),
        }
      }
      for (const [blockIndex, block] of vector.blocks.entries()) {
        const expectedBlock = captured.cases[index].blocks[blockIndex]
        const before = await probeState(node)
        const pendingReceipts: { txID: string; position: number }[] = []
        // Java resets this counter at every block, including a fully rejected/empty block.
        await node.tre.blockTime(30)
        try {
          const pending = await core['getPendingState']()
          for (const [position, step] of block.transactions.entries()) {
            const head = core.head()
            const tx: SignedTronTx = {
              txID: '',
              raw_data_hex: '',
              raw_data: {
                ...step.raw_data,
                ref_block_bytes: head.number.toString(16).padStart(4, '0').slice(-4),
                ref_block_hash: head.blockID.slice(16, 32),
              },
            }
            const packet = utils.transaction.txJsonToPb(tx as never)
            if (step.kind === 'guard') {
              const proto = (
                globalThis as unknown as {
                  TronWebProto: {
                    CreateSmartContract: {
                      deserializeBinary(bytes: Uint8Array): {
                        getNewContract(): { setCodeHash(bytes: Uint8Array): void }
                        serializeBinary(): Uint8Array
                      }
                    }
                  }
                }
              ).TronWebProto
              const parameter = packet.getRawData()!.getContractList()[0].getParameter()!
              const create = proto.CreateSmartContract.deserializeBinary(parameter.getValue_asU8())
              create.getNewContract().setCodeHash(new Uint8Array([1]))
              parameter.setValue(create.serializeBinary())
            }
            const txID = utils.ethersUtils.sha256(packet.getRawData()!.serializeBinary()).slice(2)
            packet.addSignature(
              hexToBytes(
                `0x${utils.crypto.signTransaction(keys[step.sender === 'other' ? 1 : 0], { txID }).signature![0]}`,
              ),
            )
            const wire = bytesToHex(packet.serializeBinary() as Uint8Array).slice(2)
            assert.strictEqual(wire.length, step.wireHex.length)
            const expected = expectedBlock.transactions[position]
            const pendingBefore = await state(pending)
            const reply = await provider.request({
              method: 'wallet/broadcasthex',
              params: { transaction: wire },
            })
            assert.strictEqual(reply.result, expected.accepted, reply.message)
            if ('fee' in expected) pendingReceipts.push({ txID, position })
            else {
              assert.strictEqual(
                reply.message,
                expected.error === 'ContractValidateException'
                  ? `Contract validate error : ${expected.message}`
                  : 'Account resource insufficient error.',
              )
              assert.deepEqual(await state(pending), pendingBefore)
            }
            assert.deepEqual(await state(pending), expected.state)
            assert.deepEqual(await probeState(node), before)
          }
          if (block.timestampMs > clock.nowMs()) clock.advanceMs(block.timestampMs - clock.nowMs())
          // Keep batch mining enabled and match the recorded block interval.
          core['blockTimeSeconds'] = (block.timestampMs - core.head().timestampMs) / 1000
          const rollback =
            (blockIndex === 0 && vector.name.startsWith('two accounts exhaust')) ||
            (blockIndex < 2 && vector.name.startsWith('mixed successful'))
          if (rollback) {
            const seal = core.sealBlock.bind(core)
            const spy = vi.spyOn(core, 'sealBlock').mockImplementationOnce(async (...args) => {
              await seal(...args)
              throw new Error('block resources fault')
            })
            try {
              await rejects(node.tre.mine(), /block resources fault/)
              assert.deepEqual(await probeState(node), before)
              assert.deepEqual(
                core.pendingIds(),
                pendingReceipts.map((t) => t.txID),
              )
            } finally {
              spy.mockRestore()
            }
          }
          await node.tre.mine()
        } finally {
          await node.tre.blockTime(0)
        }
        assert.deepEqual(await state(core), expectedBlock.afterBlock)
        for (const { txID, position } of pendingReceipts) {
          const expected = expectedBlock.transactions[position]
          if (!('fee' in expected)) throw new Error('missing Java accepted receipt')
          const info = await provider.request({
            method: 'wallet/gettransactioninfobyid',
            params: { value: txID },
          })
          assert.strictEqual(String(info.fee ?? 0), expected.fee)
          assert.strictEqual(String(info.packingFee ?? 0), expected.packingFee)
          assert.strictEqual(String(info.receipt?.net_usage ?? 0), expected.netUsage)
          assert.strictEqual(String(info.receipt?.net_fee ?? 0), expected.netFee)
          assert.strictEqual(String(info.receipt?.energy_usage_total ?? 0), expected.energy)
          assert.strictEqual(String(info.receipt?.energy_fee ?? 0), expected.energyFee)
          assert.strictEqual(String(info.receipt?.energy_usage ?? 0), expected.energyFromStake)
          assert.strictEqual(String(info.receipt?.origin_energy_usage ?? 0), expected.originEnergy)
          assert.strictEqual(String(info.receipt?.result ?? 'SUCCESS'), expected.result)
          assert.strictEqual(
            info.resMessage === undefined
              ? ''
              : new TextDecoder().decode(hexToBytes(`0x${info.resMessage}`)),
            expected.message,
          )
          if (expected.energy !== '0') {
            const probe = await probeState(node),
              trace = await node.debug.traceTransaction(txID, { disableMemory: true })
            assert.strictEqual(trace.failed, expected.result !== 'SUCCESS')
            assert.strictEqual(BigInt(trace.gas).toString(), expected.energy)
            assert.deepEqual(await probeState(node), probe)
          }
        }
      }
    })
  }
})
