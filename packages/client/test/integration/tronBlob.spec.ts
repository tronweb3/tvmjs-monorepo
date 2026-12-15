import { TronWeb, utils } from 'tronweb'
import { assert, describe, it } from 'vitest'

import { TronNode } from '../../src/node.ts'
import { TronProvider } from '../../src/provider.ts'

// BLOBHASH(42) and BLOBBASEFEE, returned as two consecutive words.
const CODE = '602a496000524a60205260406000f3'

describe('Proposal 89 across native client execution paths', () => {
  for (const interval of [0, 30]) {
    it.each([false, true])(
      `keeps Blob compatibility rules in calls, mining and trace (enabled: %s, interval: ${interval})`,
      async (enabled) => {
        const node = await TronNode.create({
          runtime: { common: { activatedProposals: enabled ? [65, 89] : [65, 96] } },
        })
        const provider = new TronProvider(node)
        const chain = await provider.request({ method: 'wallet/getchainparameters' })
        assert.strictEqual(
          Number(chain.chainParameter.find((entry) => entry.key === 'getAllowTvmBlob')?.value ?? 0),
          Number(enabled),
        )
        const { privateKeys } = await node.admin.accounts()
        const [owner, contract] = privateKeys.map((key) =>
          TronWeb.address.toHex(TronWeb.address.fromPrivateKey(key) as string),
        )
        await node.tre.setAccountCode(contract, CODE)
        const params = {
          owner_address: owner,
          contract_address: contract,
          data: '',
          fee_limit: 100_000_000,
        }
        const constant = await provider.request({
          method: 'wallet/triggerconstantcontract',
          params,
        })
        if (enabled) {
          assert.isTrue(constant.result?.result)
          assert.deepEqual(constant.constant_result, ['0'.repeat(128)])
          assert.strictEqual(constant.energy_used, 28)
          const estimate = await provider.request({ method: 'wallet/estimateenergy', params })
          assert.isTrue(estimate.result?.result)
          assert.isAtLeast(estimate.energy_required!, 28)
        } else {
          assert.strictEqual(constant.result?.code, 'OTHER_ERROR')
          assert.isUndefined(constant.constant_result)
        }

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
          const trace = await node.debug.traceTransaction(built.transaction!.txID)
          assert.strictEqual(trace.failed, !enabled)
          assert.strictEqual(BigInt(trace.gas), info.receipt?.energy_usage_total)
          if (enabled) {
            assert.strictEqual(info.receipt?.result, 'SUCCESS')
            assert.deepEqual(info.contractResult, ['0'.repeat(128)])
            assert.strictEqual(info.receipt?.energy_usage_total, 28n)
            assert.strictEqual(trace.returnValue, '0'.repeat(128))
            for (const [op, cost] of [
              ['BLOBHASH', 3],
              ['BLOBBASEFEE', 2],
            ] as const) {
              const position = trace.structLogs.findIndex((step) => step.op === op)
              assert.isAtLeast(position, 0)
              assert.strictEqual(trace.structLogs[position].gasCost, cost)
              assert.strictEqual(trace.structLogs[position + 1].stack.at(-1), '0'.repeat(64))
            }
          } else {
            assert.strictEqual(info.receipt?.result, 'ILLEGAL_OPERATION')
            assert.isFalse(trace.structLogs.some((step) => step.op === 'BLOBBASEFEE'))
          }
        } finally {
          await node.tre.blockTime(0)
        }
      },
    )
  }
})
