import {
  Account,
  type Permission,
  bigIntToBytes,
  bytesToBigInt,
  createAddressFromString,
  hexToBytes,
  setLengthLeft,
} from '@tvmjs/util'
import { TronWeb, utils } from 'tronweb'
import { assert, describe, it } from 'vitest'

import inputs from '../../../tvm/test/testdata/javaTronSignatureInputs.json' with { type: 'json' }
import captured from '../../../tvm/test/testdata/javaTronSignatures.json' with { type: 'json' }
import { nodeCore } from '../../src/core/nodeAccess.ts'
import { DEFAULT_ACTIVE_OPERATIONS } from '../../src/dialect/tron/permission.ts'
import { TronNode } from '../../src/node.ts'
import { TronProvider } from '../../src/provider.ts'

describe('captured Java signature calls through permissions, receipts and trace', () => {
  it.each([0, 30])(
    'uses a broadcast wallet permission update in the Java two-signer case, interval=%s',
    async (interval) => {
      const index = inputs.cases.findIndex((entry) => entry.name === 'multi two signers P96=1')
      assert.isAtLeast(index, 0)
      const vector = inputs.cases[index]
      const expected = captured.cases[index]
      const node = await TronNode.create({
        runtime: { common: { eips: [], activatedProposals: [96] } },
      })
      const provider = new TronProvider(node)
      const { privateKeys } = await node.admin.accounts()
      const owner = TronWeb.address.toHex(TronWeb.address.fromPrivateKey(privateKeys[0]) as string)
      const contract = TronWeb.address.toHex(
        TronWeb.address.fromPrivateKey(privateKeys[3]) as string,
      )
      const subject = vector.account.address
      await node.tre.setAccountBalance(subject, 1_000_000_000_000n)
      await node.tre.setAccountCode(contract, vector.code)
      const params = {
        owner_address: owner,
        contract_address: contract,
        data: vector.data,
        fee_limit: 100_000_000,
      }
      const before = await provider.request({ method: 'wallet/triggerconstantcontract', params })
      assert.deepEqual(before.constant_result, ['00'.repeat(32)])
      const update = await provider.request({
        method: 'wallet/accountpermissionupdate',
        params: {
          owner_address: subject,
          owner: {
            type: 0,
            permission_name: 'owner',
            threshold: 1,
            keys: [{ address: subject, weight: 1 }],
          },
          // The fixed key 1 is also this dev chain's genesis witness.
          witness: {
            type: 1,
            permission_name: 'witness',
            threshold: 1,
            keys: [{ address: subject, weight: 1 }],
          },
          actives: [
            {
              type: 2,
              permission_name: 'active',
              threshold: 2,
              operations: DEFAULT_ACTIVE_OPERATIONS,
              keys: vector.account.permissions[0].keys.map((key) => ({
                address: key.address,
                weight: Number(key.weight),
              })),
            },
          ],
        },
      })
      assert.property(update, 'raw_data', JSON.stringify(update))
      const subjectKey = '1'.padStart(64, '0')
      await node.tre.blockTime(interval)
      try {
        assert.isTrue(
          (
            await provider.request({
              method: 'wallet/broadcasttransaction',
              params: utils.crypto.signTransaction(subjectKey, update),
            })
          ).result,
        )
        if (interval > 0) {
          assert.deepEqual(
            (await provider.request({ method: 'wallet/triggerconstantcontract', params }))
              .constant_result,
            before.constant_result,
          )
          await node.tre.mine()
        }
        const queried = await provider.request({
          method: 'wallet/getaccount',
          params: { address: subject },
        })
        assert.strictEqual(queried.active_permission![0].threshold, 2n)
        const after = await provider.request({ method: 'wallet/triggerconstantcontract', params })
        assert.deepEqual(after.constant_result, [expected.returnValue])
        assert.strictEqual(BigInt(after.energy_used!), BigInt(expected.energy))
        const built = await provider.request({ method: 'wallet/triggersmartcontract', params })
        const transaction = built.transaction!
        assert.isTrue(
          (
            await provider.request({
              method: 'wallet/broadcasttransaction',
              params: utils.crypto.signTransaction(privateKeys[0], transaction),
            })
          ).result,
        )
        if (interval > 0) await node.tre.mine()
        const info = await provider.request({
          method: 'wallet/gettransactioninfobyid',
          params: { value: transaction.txID },
        })
        assert.strictEqual(info.receipt?.result, expected.result)
        assert.strictEqual(info.receipt?.energy_usage_total, BigInt(expected.energy))
        const trace = await node.debug.traceTransaction(transaction.txID)
        assert.isFalse(trace.failed)
        assert.strictEqual(trace.returnValue, expected.returnValue)
        assert.strictEqual(BigInt(trace.gas), BigInt(expected.energy))
      } finally {
        await node.tre.blockTime(0)
      }
    },
  )

  for (const [index, vector] of inputs.cases.entries()) {
    const code = (vector as typeof vector & { code: string }).code
    for (const interval of [0, 30]) {
      it(`${vector.name} interval=${interval}`, async () => {
        const expected = captured.cases[index] as {
          energy: string
          result: string
          returnValue: string
          storage: string[]
          detail: string | null
          logCount: number
          forwarderStorage?: string[]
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
        const subject = createAddressFromString(`0x${vector.account.address.slice(2)}`)
        await core.withWriteLock(() =>
          core.transact(async () => {
            if (vector.account.exists) {
              const account = new Account()
              account.activePermissions = vector.account.permissions.map((permission) => ({
                type: permission.type,
                id: permission.id,
                permissionName: 'reference',
                parentId: 0,
                operations: new Uint8Array(32),
                threshold: BigInt(permission.threshold),
                keys: permission.keys.map((key) => ({
                  address: hexToBytes(`0x${key.address.slice(2)}`),
                  weight: BigInt(key.weight),
                })),
              })) as Permission[]
              await core.stateManager.putAccount(subject, account)
            }
          }),
        )
        const forwarder = (
          vector as typeof vector & { forwarder?: { address: string; code: string } }
        ).forwarder
        if (forwarder !== undefined)
          await node.tre.setAccountCode(forwarder.address, forwarder.code)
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
            UNKNOWN: 'unknown',
            OUT_OF_ENERGY: 'out of gas',
          }
          const message = TronWeb.toUtf8(constant.result!.message!)
          if (expected.result === 'OUT_OF_ENERGY') {
            // These older Java captures omitted opcode failure text. Exact
            // opcode details are compared in javaTronSettlement.spec.ts.
            assert.match(message, /^Not enough energy for '[A-Z0-9]+' operation executing:/)
          } else assert.strictEqual(message, expected.detail ?? errors[expected.result])
          assert.isUndefined(constant.energy_used)
          assert.isUndefined(constant.constant_result)
        }
        for (const slot of [0n, 1n, 2n])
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
          for (const slot of [0n, 1n, 2n])
            assert.strictEqual(
              bytesToBigInt(
                await core.stateManager.getStorage(address, setLengthLeft(bigIntToBytes(slot), 32)),
              ).toString(),
              expected.storage[Number(slot)],
            )
          assert.lengthOf(info.log ?? [], expected.logCount)
          if (forwarder !== undefined) {
            for (const slot of [0n, 1n, 2n])
              assert.strictEqual(
                bytesToBigInt(
                  await core.stateManager.getStorage(
                    createAddressFromString(`0x${forwarder.address.slice(2)}`),
                    setLengthLeft(bigIntToBytes(slot), 32),
                  ),
                ).toString(),
                expected.forwarderStorage![Number(slot)],
              )
          }
          const root = await core.stateManager.getStateRoot()
          const trace = await node.debug.traceTransaction(transaction.txID)
          assert.strictEqual(trace.failed, expected.result !== 'SUCCESS')
          assert.strictEqual(BigInt(trace.gas), BigInt(expected.energy))
          assert.strictEqual(trace.returnValue, expected.returnValue)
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
