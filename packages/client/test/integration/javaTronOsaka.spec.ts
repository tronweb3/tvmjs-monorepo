import { bigIntToBytes, bytesToBigInt, createAddressFromString, setLengthLeft } from '@tvmjs/util'
import { TronWeb, utils } from 'tronweb'
import { assert, describe, it } from 'vitest'

import captured from '../../../tvm/test/testdata/javaTronOsaka.json' with { type: 'json' }
import inputs from '../../../tvm/test/testdata/javaTronOsakaInputs.json' with { type: 'json' }
import { nodeCore } from '../../src/core/nodeAccess.ts'
import { TronNode } from '../../src/node.ts'
import { TronProvider } from '../../src/provider.ts'

describe('captured Java P96 VM results through native client calls, receipts and trace', () => {
  for (const [index, vector] of inputs.cases.entries()) {
    if (vector.kind !== 'vm' || vector.energyLimit !== '1000000') continue
    const code = (vector as typeof vector & { code: string }).code
    for (const interval of [0, 30]) {
      it(`${vector.name} interval=${interval}`, async () => {
        const expected = captured.cases[index] as {
          energy: string
          result: string
          returnValue: string
          storage: string[]
          detail: string | null
        }
        const node = await TronNode.create({
          runtime: {
            maxEnergyLimitForConstant: 1_000_000n,
            common: {
              eips: [],
              activatedProposals: vector.osaka ? [96] : [],
              forkVersion: vector.forkVersion,
            },
          },
        })
        const core = nodeCore(node)
        const provider = new TronProvider(node)
        const { privateKeys } = await node.admin.accounts()
        const [owner, contract] = privateKeys.map((key) =>
          TronWeb.address.toHex(TronWeb.address.fromPrivateKey(key) as string),
        )
        const address = createAddressFromString(`0x${contract.slice(2)}`)
        await node.tre.setAccountCode(contract, code)
        const params = {
          owner_address: owner,
          contract_address: contract,
          data: vector.data,
          fee_limit: Number(
            BigInt(vector.energyLimit) * BigInt(node.config.chainParameters.energyFee),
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
          // Proto JSON omits the default false result field on request errors.
          assert.isUndefined(constant.result?.result)
          assert.strictEqual(constant.result?.code, 'OTHER_ERROR')
          const errors: Record<string, string> = {
            ILLEGAL_OPERATION: 'invalid opcode',
            STACK_TOO_SMALL: 'stack underflow',
          }
          assert.strictEqual(
            TronWeb.toUtf8(constant.result!.message!),
            expected.detail ?? errors[expected.result],
          )
          assert.isUndefined(constant.energy_used)
          assert.isUndefined(constant.constant_result)
        }
        for (const slot of [0n, 1n])
          assert.strictEqual(
            bytesToBigInt(
              await core.stateManager.getStorage(address, setLengthLeft(bigIntToBytes(slot), 32)),
            ),
            0n,
          )

        await node.tre.blockTime(interval)
        try {
          const built = await provider.request({ method: 'wallet/triggersmartcontract', params })
          const transaction = built.transaction!
          assert.isDefined(transaction)
          const signed = utils.crypto.signTransaction(privateKeys[0], transaction)
          assert.isTrue(
            (await provider.request({ method: 'wallet/broadcasttransaction', params: signed }))
              .result,
          )
          if (interval > 0) await node.tre.mine()
          const info = await provider.request({
            method: 'wallet/gettransactioninfobyid',
            params: { value: transaction.txID },
          })
          assert.strictEqual(info.receipt?.result, expected.result)
          assert.strictEqual(info.receipt?.energy_usage_total, BigInt(expected.energy))
          assert.deepEqual(info.contractResult, [expected.returnValue])
          for (const slot of [0n, 1n])
            assert.strictEqual(
              bytesToBigInt(
                await core.stateManager.getStorage(address, setLengthLeft(bigIntToBytes(slot), 32)),
              ).toString(),
              expected.storage[Number(slot)],
            )
          const root = await core.stateManager.getStateRoot()
          const trace = await node.debug.traceTransaction(transaction.txID)
          assert.strictEqual(trace.failed, expected.result !== 'SUCCESS')
          assert.strictEqual(BigInt(trace.gas), BigInt(expected.energy))
          assert.strictEqual(trace.returnValue, expected.returnValue)
          if (expected.detail === 'CPU timeout for modExp executing') {
            const diagnostic = await node.debug.traceTransaction(transaction.txID, {
              tracer: 'diagnostic',
            })
            const modExp = diagnostic.calls.find((frame) => frame.precompile)
            assert.exists(modExp)
            assert.strictEqual(modExp!.errorCode, 'OUT_OF_TIME')
            assert.strictEqual(diagnostic.energy.precompile, modExp!.energyUsed)
            assert.isTrue(BigInt(diagnostic.energy.precompile) > 0n)
            assert.isTrue(BigInt(diagnostic.energy.memory) > 0n)
          }
          assert.deepEqual(await core.stateManager.getStateRoot(), root)
          if (expected.detail !== null)
            assert.strictEqual(TronWeb.toUtf8(info.resMessage!), expected.detail)
        } finally {
          await node.tre.blockTime(0)
        }
      })
    }
  }
})
