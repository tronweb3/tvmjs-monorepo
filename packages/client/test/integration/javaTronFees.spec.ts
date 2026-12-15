import { rejects } from 'node:assert/strict'

import { sha256 } from '@noble/hashes/sha2.js'
import { Account, bytesToHex, createAddressFromString, hexToBytes, utf8ToBytes } from '@tvmjs/util'
import { TronWeb, utils } from 'tronweb'
import { assert, describe, it, vi } from 'vitest'

import { Clock } from '../../src/core/clock.ts'
import { nodeCore } from '../../src/core/nodeAccess.ts'
import { TronProvider } from '../../src/provider.ts'
import { createNode } from '../createNode.ts'
import { probeState } from '../stateProbe.ts'
import inputs from '../testdata/javaTronFeeInputs.json' with { type: 'json' }
import captured from '../testdata/javaTronFees.json' with { type: 'json' }

import type { NodeCore } from '../../src/core/node.ts'
import type { SignedTronTx } from '../../src/dialect/tron/wallet/types.ts'

const address = (hex: string) => createAddressFromString(`0x${hex.slice(2)}`)
const keys = ['2', '3', '4'].map((n) => n.padStart(64, '0'))

it('binds Java fee routing and payout results to fixed signed transaction inputs', () => {
  assert.strictEqual(
    bytesToHex(sha256(utf8ToBytes(JSON.stringify(inputs)))).slice(2),
    captured.provenance.inputSha256,
  )
  for (const key of ['reference', 'configuration', 'context'] as const)
    assert.deepEqual(inputs[key], captured[key])
  assert.strictEqual(captured.reference.commit, '5c449a18a2bb995d3b688d1587e664d909b473c7')
  const proto = (
    globalThis as unknown as {
      TronWebProto: {
        Transaction: {
          deserializeBinary(bytes: Uint8Array): { getRawData(): { serializeBinary(): Uint8Array } }
        }
      }
    }
  ).TronWebProto
  assert.lengthOf(captured.cases, inputs.cases.length)
  for (const [index, vector] of inputs.cases.entries()) {
    const output = captured.cases[index]
    assert.strictEqual(output.name, vector.name)
    assert.lengthOf(output.transactions, vector.steps.length)
    for (const [position, step] of vector.steps.entries()) {
      const packet = proto.Transaction.deserializeBinary(hexToBytes(`0x${step.wireHex}`))
      assert.strictEqual(
        utils.ethersUtils.sha256(packet.getRawData().serializeBinary()).slice(2),
        step.txID,
      )
      const tx = output.transactions[position]
      assert.strictEqual(tx.accepted, 'txID' in tx)
      if ('txID' in tx) assert.strictEqual(tx.txID, step.txID)
    }
  }
})

describe('Java Manager multisign/memo fees and producer fee-pool settlement', () => {
  it('reports an account creation fee as burned, with no packing fee', async () => {
    const node = await createNode(
      {
        chainParameters: {
          allowTransactionFeePool: 1,
          createNewAccountFeeInSystemContract: 100000,
        },
      },
      new Clock(),
    )
    const provider = new TronProvider(node)
    const owner = (await node.admin.accounts()).privateKeys[0]
    const ownerAddress = TronWeb.address.fromPrivateKey(owner) as string
    await node.tre.unlockedAccounts([ownerAddress])
    const tx = await provider.request({
      method: 'wallet/createaccount',
      params: {
        visible: true,
        owner_address: ownerAddress,
        account_address: utils.accounts.generateAccount().address.base58,
      },
    })
    if ('Error' in tx) throw new Error(String(tx.Error))
    const core = nodeCore(node)
    const before = core.burnedSun
    const sent = await provider.request({ method: 'wallet/broadcasttransaction', params: tx })
    assert.isTrue(sent.result)
    const info = await provider.request({
      method: 'wallet/gettransactioninfobyid',
      params: { value: tx.txID },
    })
    assert.strictEqual(info.fee, core.burnedSun - before)
    assert.strictEqual(info.fee, BigInt(node.config.chainParameters.createAccountFee) + 100000n)
    assert.notProperty(info, 'packingFee')
  })
  for (const [index, vector] of inputs.cases.entries()) {
    it(vector.name, async () => {
      const now = inputs.configuration.timestampMs
      const node = await createNode(
        {
          accounts: [{ privateKey: keys[0], balance: vector.balance }],
          chainParameters: {
            freeNetLimit: vector.freeNetLimit,
            totalNetLimit: 100000,
            totalEnergyCurrentLimit: 100000,
            totalEnergyLimit: 100000,
            multiSignFee: vector.multiSignFee,
            memoFee: vector.memoFee,
            allowTransactionFeePool: vector.pool ? 1 : 0,
            allowChangeDelegation: vector.changeDelegation,
            witnessPayPerBlock: 0,
            witness127PayPerBlock: 0,
          },
          runtime: { common: { eips: [], activatedProposals: vector.p97 ? [97] : [] } },
        },
        new Clock(() => now),
      )
      const core = nodeCore(node),
        provider = new TronProvider(node)
      const caller = address(inputs.context.caller),
        receiver = address(inputs.context.receiver),
        witness = address(inputs.context.witness),
        target = address(inputs.context.contract)
      if (vector.receiverExists) await core.stateManager.putAccount(receiver, new Account())
      await core.setPermissions(
        caller,
        [0, 2].map((id) => ({
          id,
          type: id === 0 ? 0 : 2,
          permissionName: 'capture',
          parentId: 0,
          threshold: BigInt(vector.threshold),
          operations: id === 2 ? new Uint8Array(32).fill(255) : new Uint8Array(),
          keys: inputs.context.signers.map((hex) => ({
            address: hexToBytes(`0x${hex.slice(2)}`),
            weight: 1n,
          })),
        })),
      )
      core.totalNetWeightTrx = 100n
      core.totalEnergyWeightTrx = 100n
      core.feePoolSun = BigInt(vector.initialPool)
      const record = core['recordFor'](caller)
      record.frozenV2 = { bandwidth: BigInt(vector.netStake), energy: 0n, tronPower: 0n }
      record.stakedNet = { usedBytes: 0, lastMs: now, windowSize: 28800000, windowOptimized: true }
      if (vector.kind === 'vm') {
        await core.setCode(target, hexToBytes(`0x${vector.code}`))
        core.registerContract(target, {
          name: '',
          abi: [],
          bytecode: '',
          originAddress: inputs.context.caller,
          consumeUserResourcePercent: 100,
          originEnergyLimit: 1,
        })
      }
      const state = async (view: NodeCore) => {
        const account = await view.getAccount(caller),
          targetAccount = await view.getAccount(receiver)
        const record = view['recordFor'](caller)
        return {
          balance: String(account!.balance),
          netUsage: String(record.stakedNet?.usedBytes ?? 0),
          freeNetUsage: String(record.bandwidth?.usedBytes ?? 0),
          energyUsage: String(record.energyLedger?.used ?? 0),
          receiverBalance: targetAccount === undefined ? null : String(targetAccount.balance),
          burned: String(view.burnedSun),
          feePool: String(view.feePoolSun),
          witnessAllowance: String(view.allowanceOf(witness)),
          voterReward: String(view.feePoolVoterRewardSun),
        }
      }
      const before = await probeState(node)
      const accepted: { txID: string; position: number }[] = []
      const parameters = await provider.request({ method: 'wallet/getchainparameters' })
      assert.strictEqual(
        parameters.chainParameter.find((p) => p.key === 'getAllowTransactionFeePool')!.value,
        vector.pool ? 1 : 0,
      )
      await node.tre.blockTime(30)
      try {
        for (const [position, step] of vector.steps.entries()) {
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
          if (vector.kind === 'guard') {
            // TronWeb's JSON encoder omits these protobuf-only contract fields.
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
          for (const key of keys.slice(0, vector.signatures))
            packet.addSignature(
              hexToBytes(`0x${utils.crypto.signTransaction(key, { txID }).signature![0]}`),
            )
          const wire = bytesToHex(packet.serializeBinary() as Uint8Array).slice(2)
          assert.strictEqual(wire.length, step.wireHex.length)
          const expected = captured.cases[index].transactions[position]
          const pendingBefore = await state(await core['getPendingState']())
          const reply = await provider.request({
            method: 'wallet/broadcasthex',
            params: { transaction: wire },
          })
          assert.strictEqual(reply.result, expected.accepted, reply.message)
          if ('fee' in expected) {
            accepted.push({ txID, position })
            assert.deepEqual(await state(await core['getPendingState']()), expected.state)
          } else {
            const message =
              expected.error === 'ContractValidateException'
                ? `Contract validate error : ${expected.message}`
                : 'Account resource insufficient error.'
            assert.strictEqual(reply.message, message)
            assert.deepEqual(await state(await core['getPendingState']()), pendingBefore)
          }
          assert.deepEqual(await probeState(node), before)
        }
        if (accepted.length > 0 || vector.repeats === 0) {
          const rollback = vector.pool && (vector.repeats > 1 || vector.kind === 'guard')
          if (rollback) {
            const seal = core.sealBlock.bind(core)
            const spy = vi.spyOn(core, 'sealBlock').mockImplementationOnce(async (...args) => {
              await seal(...args)
              throw new Error('fee-pool seal fault')
            })
            try {
              await rejects(node.tre.mine(), /fee-pool seal fault/)
              assert.deepEqual(await probeState(node), before)
              assert.deepEqual(
                core.pendingIds(),
                accepted.map((t) => t.txID),
              )
            } finally {
              spy.mockRestore()
            }
          }
          await node.tre.mine()
        }
      } finally {
        await node.tre.blockTime(0)
      }
      assert.deepEqual(await state(core), captured.cases[index].afterReward)
      for (const { txID, position } of accepted) {
        const expected = captured.cases[index].transactions[position]
        if (!('fee' in expected)) throw new Error('missing accepted Java result')
        const info = await provider.request({
          method: 'wallet/gettransactioninfobyid',
          params: { value: txID },
        })
        assert.strictEqual(String(info.fee ?? 0), expected.fee)
        assert.strictEqual(String(info.packingFee ?? 0), expected.packingFee)
        if (BigInt(expected.packingFee) > 0n) assert.strictEqual(typeof info.packingFee, 'bigint')
        assert.strictEqual(String(info.receipt?.net_usage ?? 0), expected.netUsage)
        assert.strictEqual(String(info.receipt?.net_fee ?? 0), expected.netFee)
        assert.strictEqual(String(info.receipt?.energy_usage_total ?? 0), expected.energy)
        assert.strictEqual(String(info.receipt?.energy_fee ?? 0), expected.energyFee)
        assert.strictEqual(String(info.receipt?.result ?? 'SUCCESS'), expected.result)
        assert.strictEqual(
          info.resMessage === undefined
            ? ''
            : new TextDecoder().decode(hexToBytes(`0x${info.resMessage}`)),
          expected.message,
        )
        if (vector.kind !== 'transfer') {
          const beforeTrace = await probeState(node)
          const trace = await node.debug.traceTransaction(txID, { disableMemory: true })
          assert.strictEqual(trace.failed, expected.result !== 'SUCCESS')
          assert.strictEqual(BigInt(trace.gas).toString(), expected.energy)
          assert.deepEqual(await probeState(node), beforeTrace)
        }
      }
      const burn = await provider.request({ method: 'wallet/getburntrx' })
      assert.strictEqual(String(burn.burnTrxAmount), captured.cases[index].afterReward.burned)
    })
  }
})
