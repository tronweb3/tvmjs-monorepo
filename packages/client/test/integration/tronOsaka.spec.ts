import { bytesToHex, concatBytes, hexToBytes } from '@tvmjs/util'
import { TronWeb, utils } from 'tronweb'
import { assert, describe, it } from 'vitest'

import { TronNode } from '../../src/node.ts'
import { TronProvider } from '../../src/provider.ts'

// Forward calldata to MODEXP and return precisely RETURNDATASIZE bytes.
const MODEXP_CALL = '3660006000376000600036600060055afa503d600060003e3d6000f3'
const word = (value: number) => hexToBytes(`0x${value.toString(16).padStart(64, '0')}`)
const DATA = bytesToHex(
  concatBytes(
    word(64),
    word(1),
    word(64),
    new Uint8Array(64).fill(1),
    Uint8Array.of(2),
    new Uint8Array(63),
    Uint8Array.of(3),
  ),
).slice(2)

describe('Proposal 96 across native client execution paths', () => {
  for (const interval of [0, 30]) {
    it.each([false, true])(
      `keeps MODEXP rules in calls, mining and trace (Osaka: %s, interval: ${interval})`,
      async (osaka) => {
        const node = await TronNode.create({
          runtime: { common: { activatedProposals: osaka ? [65, 96] : [65] } },
        })
        const provider = new TronProvider(node)
        const { privateKeys } = await node.admin.accounts()
        const [owner, contract] = privateKeys.map((key) =>
          TronWeb.address.toHex(TronWeb.address.fromPrivateKey(key) as string),
        )
        await node.tre.setAccountCode(contract, MODEXP_CALL)
        const params = {
          owner_address: owner,
          contract_address: contract,
          data: DATA,
          fee_limit: 100_000_000,
        }
        const constant = await provider.request({
          method: 'wallet/triggerconstantcontract',
          params,
        })
        assert.isTrue(constant.result?.result)
        // Base is 1 modulo 3, so the fixed result is 1 under both pricing rules.
        assert.deepEqual(constant.constant_result, ['1'.padStart(128, '0')])
        const estimate = await provider.request({ method: 'wallet/estimateenergy', params })
        assert.isTrue(estimate.result?.result)
        assert.isAtLeast(estimate.energy_required!, constant.energy_used!)

        await node.tre.blockTime(interval)
        try {
          const built = await provider.request({ method: 'wallet/triggersmartcontract', params })
          assert.isDefined(built.transaction)
          const signed = utils.crypto.signTransaction(privateKeys[0], built.transaction as never)
          const sent = await provider.request({
            method: 'wallet/broadcasttransaction',
            params: signed,
          })
          assert.isTrue(sent.result)
          if (interval > 0) await node.tre.mine()
          const info = await provider.request({
            method: 'wallet/gettransactioninfobyid',
            params: { value: built.transaction!.txID },
          })
          assert.strictEqual(info.receipt?.result, 'SUCCESS')
          assert.deepEqual(info.contractResult, constant.constant_result)
          assert.strictEqual(info.receipt?.energy_usage_total, BigInt(constant.energy_used!))
          const trace = await node.debug.traceTransaction(built.transaction!.txID)
          assert.isFalse(trace.failed)
          assert.strictEqual(BigInt(trace.gas), info.receipt?.energy_usage_total)
          assert.strictEqual(trace.returnValue, constant.constant_result![0])
        } finally {
          await node.tre.blockTime(0)
        }

        // Legacy MODEXP returns empty on a zero modulus; Osaka returns its declared width.
        const zero = await provider.request({
          method: 'wallet/triggerconstantcontract',
          params: {
            ...params,
            data: bytesToHex(concatBytes(word(1), word(1), word(1), Uint8Array.of(1, 2, 0))).slice(
              2,
            ),
          },
        })
        assert.isTrue(zero.result?.result)
        assert.deepEqual(zero.constant_result, [osaka ? '00' : ''])
      },
    )
  }
})
