import {
  Account,
  bigIntToBytes,
  bytesToBigInt,
  bytesToHex,
  concatBytes,
  createAddressFromString,
  hexToBytes,
  setLengthLeft,
} from '@tvmjs/util'
import { TronWeb, utils } from 'tronweb'
import { assert, describe, it } from 'vitest'

import inputs from '../../../tvm/test/testdata/javaTronGuardInputs.json' with { type: 'json' }
import captured from '../../../tvm/test/testdata/javaTronGuards.json' with { type: 'json' }
import { nodeCore } from '../../src/core/nodeAccess.ts'
import { TronNode } from '../../src/node.ts'
import { TronProvider } from '../../src/provider.ts'
import { field, packetFor } from '../contractPacket.ts'

import type { SignedTronTx } from '../../src/dialect/tron/wallet/types.ts'

const address = (hex: string) => createAddressFromString(`0x${hex.slice(2)}`)
const word = (n: bigint) => setLengthLeft(bigIntToBytes(n), 32)

interface Execution {
  result: string
  energy: string
  returnValue: string
  detail: string | null
  logCount: number
  created?: boolean
  balance?: string
  code?: string
  storage: string | string[]
  balances?: Record<string, string>
}

describe('captured Java guards through broadcast, receipt and trace', () => {
  for (const [index, vector] of inputs.cases.entries()) {
    if (vector.kind === 'name') continue
    const expected = captured.cases[index] as Execution
    for (const interval of [0, 30]) {
      it(`${vector.name} interval=${interval}`, async () => {
        const node = await TronNode.create({
          chainParameters: { energyFee: 100 },
          runtime: {
            common: { eips: [], activatedProposals: [], forkVersion: vector.forkVersion },
          },
        })
        const core = nodeCore(node)
        const provider = new TronProvider(node)
        const [key] = (await node.admin.accounts()).privateKeys
        const owner = TronWeb.address.toHex(TronWeb.address.fromPrivateKey(key) as string)
        const feeLimit = Number(BigInt(vector.energyLimit!) * 100n)
        let target = inputs.context.contract
        let transaction: SignedTronTx
        let wire: string | undefined
        if (vector.kind === 'selfdestruct') {
          await core.withWriteLock(() =>
            core.transact(async () => {
              for (const actor of [
                { address: target, balance: vector.balance!, code: vector.code! },
                ...vector.actors!,
              ]) {
                await core.stateManager.putAccount(
                  address(actor.address),
                  new Account(0n, BigInt(actor.balance)),
                )
                await core.setCode(address(actor.address), hexToBytes(`0x${actor.code}`))
              }
              await core.mine(1)
            }),
          )
          const built = await provider.request({
            method: 'wallet/triggersmartcontract',
            params: {
              owner_address: owner,
              contract_address: target,
              data: '',
              fee_limit: feeLimit,
            },
          })
          assert.isDefined(built.transaction, String(built.result?.message ?? ''))
          transaction = utils.crypto.signTransaction(
            key,
            built.transaction!,
          ) as unknown as SignedTronTx
        } else {
          const unsigned = (await provider.request({
            method: 'wallet/deploycontract',
            params: {
              owner_address: owner,
              bytecode: vector.code!,
              abi: [],
              consume_user_resource_percent: 100,
              origin_energy_limit: 1,
              call_value: Number(vector.value),
              fee_limit: feeLimit,
            },
          })) as unknown as SignedTronTx
          const packet = packetFor(
            unsigned,
            key,
            [],
            concatBytes(
              field(9, hexToBytes(`0x${vector.codeHash!}`)),
              field(10, hexToBytes(`0x${vector.trxHash!}`)),
            ),
          )
          transaction = { ...unsigned, txID: packet.id }
          target = packet.address
          wire = packet.wireHex
        }
        await node.tre.blockTime(interval)
        try {
          const reply =
            wire === undefined
              ? await provider.request({
                  method: 'wallet/broadcasttransaction',
                  params: transaction,
                })
              : await provider.request({
                  method: 'wallet/broadcasthex',
                  params: { transaction: wire },
                })
          assert.isTrue(
            reply.result,
            'message' in reply ? reply.message : 'Error' in reply ? reply.Error : '',
          )
          if (interval > 0) await node.tre.mine()
          const info = await provider.request({
            method: 'wallet/gettransactioninfobyid',
            params: { value: transaction.txID },
          })
          assert.strictEqual(info.receipt?.result, expected.result)
          assert.strictEqual(info.receipt?.energy_usage_total, BigInt(expected.energy))
          assert.deepEqual(info.contractResult, [expected.returnValue])
          assert.lengthOf(info.log ?? [], expected.logCount)
          if (expected.detail !== null)
            assert.strictEqual(TronWeb.toUtf8(info.resMessage!), expected.detail)
          if (vector.kind === 'create') {
            const account = await core.stateManager.getAccount(address(target))
            assert.strictEqual(account !== undefined, expected.created)
            assert.strictEqual((account?.balance ?? 0n).toString(), expected.balance)
            assert.strictEqual(
              bytesToHex(await core.stateManager.getCode(address(target))).slice(2),
              expected.code,
            )
            assert.strictEqual(
              bytesToBigInt(
                await core.stateManager.getStorage(address(target), word(0n)),
              ).toString(),
              expected.storage,
            )
          } else {
            for (const [hex, balance] of Object.entries(expected.balances!))
              assert.strictEqual(
                ((await core.stateManager.getAccount(address(hex)))?.balance ?? 0n).toString(),
                balance,
              )
            for (const n of [0n, 1n])
              assert.strictEqual(
                bytesToBigInt(
                  await core.stateManager.getStorage(address(target), word(n)),
                ).toString(),
                expected.storage[Number(n)],
              )
          }
          const root = await core.stateManager.getStateRoot()
          const trace = await node.debug.traceTransaction(transaction.txID)
          assert.strictEqual(trace.failed, expected.result !== 'SUCCESS')
          assert.strictEqual(BigInt(trace.gas), BigInt(expected.energy))
          assert.strictEqual(trace.returnValue, expected.returnValue)
          if (
            vector.kind === 'create' &&
            expected.result !== 'SUCCESS' &&
            expected.result !== 'REVERT' &&
            expected.returnValue.length > 0
          ) {
            const diagnostic = await node.debug.traceTransaction(transaction.txID, {
              tracer: 'diagnostic',
            })
            assert.strictEqual(diagnostic.returnValue, expected.returnValue)
            assert.isUndefined(diagnostic.failure?.revert)
            assert.isUndefined(diagnostic.calls[0].decodedRevert)
            assert.strictEqual(diagnostic.calls[0].createdAddress, target)
            assert.strictEqual(diagnostic.failure?.location.codeAddress, target)
          }
          assert.deepEqual(await core.stateManager.getStateRoot(), root)
        } finally {
          await node.tre.blockTime(0)
        }
      })
    }
  }
})
