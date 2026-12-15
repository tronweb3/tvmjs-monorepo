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
import captured from '../testdata/javaTronBandwidth.json' with { type: 'json' }
import inputs from '../testdata/javaTronBandwidthInputs.json' with { type: 'json' }

import type { SignedTronTx } from '../../src/dialect/tron/wallet/types.ts'

const address = (hex: string) => createAddressFromString(`0x${hex.slice(2)}`)
const keys = ['1', '2'].map((n) => n.padStart(64, '0'))

it('binds actual Java bandwidth results to signed inputs and fixed configuration', () => {
  assert.strictEqual(
    bytesToHex(sha256(utf8ToBytes(JSON.stringify(inputs)))).slice(2),
    captured.provenance.inputSha256,
  )
  for (const key of ['reference', 'configuration', 'context'] as const)
    assert.deepEqual(captured[key], inputs[key])
  assert.strictEqual(captured.reference.commit, '5c449a18a2bb995d3b688d1587e664d909b473c7')
  assert.lengthOf(captured.cases, inputs.cases.length)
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
    const output = captured.cases[index]
    assert.strictEqual(output.name, vector.name)
    assert.lengthOf(output.transactions, vector.steps.length)
    for (const [position, step] of vector.steps.entries()) {
      const tx = proto.Transaction.deserializeBinary(hexToBytes(`0x${step.wireHex}`))
      assert.strictEqual(
        utils.ethersUtils.sha256(tx.getRawData().serializeBinary()).slice(2),
        step.txID,
      )
      const result = output.transactions[position]
      assert.strictEqual(result.accepted, 'txID' in result)
      if ('txID' in result) assert.strictEqual(result.txID, step.txID)
    }
  }
})

describe('Java Manager TRC-10 bandwidth and account creation settlement', () => {
  for (const [index, vector] of inputs.cases.entries()) {
    it(vector.name, async () => {
      const now = inputs.configuration.timestampMs
      const clock = new Clock(() => now)
      const node = await createNode(
        {
          accounts: [
            { privateKey: keys[0], balance: vector.holderBalance },
            { privateKey: keys[1], balance: vector.issuerBalance },
          ],
          chainParameters: {
            freeNetLimit: vector.freeNetLimit,
            allowSameTokenName: vector.legacy ? 0 : 1,
            totalNetLimit: 100000,
            createAccountFee: 100000,
            createNewAccountFeeInSystemContract: 1000000,
            createNewAccountBandwidthRate: vector.rate,
            maxCreateAccountTxSize: 500,
            memoFee: 0,
            witnessPayPerBlock: 0,
            witness127PayPerBlock: 0,
          },
          runtime: { common: { eips: [], activatedProposals: vector.p97 ? [97] : [] } },
        },
        clock,
      )
      const core = nodeCore(node)
      const provider = new TronProvider(node)
      const holder = address(inputs.context.holder)
      const issuer = address(inputs.context.issuer)
      const receiver = address(inputs.context.receiver)
      core.totalNetWeightTrx = 100n
      const meta = core.assets.create({
        ownerKey: issuer.toString().slice(2),
        name: 'Bandwidth',
        abbr: 'B',
        totalSupply: 30000n,
        trxNum: 1,
        num: 1,
        precision: 0,
        startTime: BigInt(now - 86400000),
        endTime: BigInt(now + 86400000),
        order: 0n,
        voteScore: 0,
        description: '',
        url: '',
        freeAssetNetLimit: vector.holderAssetLimit,
        publicFreeAssetNetLimit: vector.publicLimit,
        publicFreeAssetNetUsage: BigInt(vector.publicUsage),
        publicLatestFreeNetTime: now - vector.ageMs,
      })
      if (typeof meta === 'string') throw new Error(meta)
      assert.strictEqual(meta.id, inputs.context.assetId)
      for (const [a, balance, stake, used, free, assetUsage] of [
        [
          holder,
          vector.holderBalance,
          vector.holderStake,
          vector.holderUsage,
          vector.freeUsage,
          vector.holderAssetUsage,
        ],
        [issuer, vector.issuerBalance, vector.issuerStake, vector.issuerUsage, '0', '0'],
        ...(vector.receiverExists ? [[receiver, '0', '0', '0', '0', '0'] as const] : []),
      ] as const) {
        const account = (await core.getAccount(a)) ?? new Account()
        account.balance = BigInt(balance)
        account.asset = { [meta.id]: 10000n }
        await core.stateManager.putAccount(a, account)
        const record = core['recordFor'](a)
        record.frozenV2 = { bandwidth: BigInt(stake), energy: 0n, tronPower: 0n }
        record.stakedNet = {
          usedBytes: BigInt(used),
          lastMs: now - vector.ageMs,
          windowSize: 28800000,
          windowOptimized: true,
        }
        record.bandwidth = { usedBytes: BigInt(free), lastMs: now - vector.ageMs }
        record.assetNet = {
          [meta.id]: { usedBytes: BigInt(assetUsage), lastMs: now - vector.ageMs },
        }
      }
      await core.stateManager.flush()
      const params = await provider.request({ method: 'wallet/getchainparameters' })
      assert.strictEqual(
        params.chainParameter.find((p) => p.key === 'getCreateNewAccountBandwidthRate')!.value,
        vector.rate,
      )
      const state = async () => {
        const account = async (a: typeof holder) => {
          const stored = await core.getAccount(a)
          if (stored === undefined) return null
          const record = core['recordFor'](a)
          return {
            balance: String(stored.balance),
            asset: String(stored.asset[String(meta.id)] ?? 0n),
            netUsage: String(record.stakedNet?.usedBytes ?? 0),
            freeNetUsage: String(record.bandwidth?.usedBytes ?? 0),
            assetNetUsage: String(record.assetNet?.[meta.id]?.usedBytes ?? 0),
            netWindow: String(record.stakedNet?.windowSize ?? 28800000),
          }
        }
        return {
          holder: await account(holder),
          issuer: await account(issuer),
          receiver: await account(receiver),
          publicUsage: String(meta.publicFreeAssetNetUsage),
        }
      }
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
        const txID = utils.ethersUtils.sha256(packet.getRawData()!.serializeBinary()).slice(2)
        packet.addSignature(
          hexToBytes(
            `0x${utils.crypto.signTransaction(keys[vector.sender === 'issuer' ? 1 : 0], { txID }).signature![0]}`,
          ),
        )
        const wire = bytesToHex(packet.serializeBinary() as Uint8Array).slice(2)
        assert.strictEqual(wire.length, step.wireHex.length)
        const expected = captured.cases[index].transactions[position]
        const before = await probeState(node)
        const rollback =
          position === 0 &&
          ['asset issuer sponsorship', 'TRX creates account staked rate two'].some((name) =>
            vector.name.startsWith(`${name} P97=`),
          )
        if (rollback) await node.tre.blockTime(30)
        const reply = await provider.request({
          method: 'wallet/broadcasthex',
          params: { transaction: wire },
        })
        if (rollback) {
          const seal = core.sealBlock.bind(core)
          const spy = vi.spyOn(core, 'sealBlock').mockImplementationOnce(async (...args) => {
            await seal(...args)
            throw new Error('bandwidth seal fault')
          })
          try {
            await rejects(node.tre.mine(), /bandwidth seal fault/)
            assert.deepEqual(await probeState(node), before)
            assert.include(core.pendingIds(), txID)
          } finally {
            spy.mockRestore()
            await node.tre.blockTime(0)
          }
        }
        assert.strictEqual(reply.result, expected.accepted, reply.message)
        if ('fee' in expected) {
          const info = await provider.request({
            method: 'wallet/gettransactioninfobyid',
            params: { value: txID },
          })
          assert.strictEqual(String(info.fee ?? 0), expected.fee)
          assert.strictEqual(String(info.receipt?.net_usage ?? 0), expected.netUsage)
          assert.strictEqual(String(info.receipt?.net_fee ?? 0), expected.netFee)
        } else {
          const message =
            expected.error === 'ContractValidateException'
              ? `Contract validate error : ${expected.message}`
              : expected.error === 'TooBigTransactionException'
                ? expected.message!.replace(step.txID, txID)
                : 'Account resource insufficient error.'
          assert.strictEqual(reply.message, message)
          assert.deepEqual(await probeState(node), before)
        }
        const { legacyPublicUsage, ...expectedState } = expected.state
        // Java keeps two issuance stores; the client stores the selected logical metadata once.
        if (vector.legacy) assert.strictEqual(legacyPublicUsage, expected.state.publicUsage)
        assert.deepEqual(await state(), expectedState)
      }
    })
  }
})
