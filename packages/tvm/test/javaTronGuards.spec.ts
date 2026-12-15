import { sha256 } from '@noble/hashes/sha2.js'
import { Common, TronMainnet, TronNile, TronShasta } from '@tvmjs/common'
import { Caches, MerkleStateManager, SimpleStateManager } from '@tvmjs/statemanager'
import {
  Account,
  bigIntToBytes,
  bytesToBigInt,
  bytesToHex,
  createAddressFromString,
  generateTronContractAddress,
  hexToBytes,
  setLengthLeft,
  utf8ToBytes,
} from '@tvmjs/util'
import { assert, describe, it } from 'vitest'
import { TVMError, createTVM } from '../src/index.ts'
import inputs from './testdata/javaTronGuardInputs.json' with { type: 'json' }
import captured from './testdata/javaTronGuards.json' with { type: 'json' }

interface GuardCase {
  name: string
  kind: string
  forkVersion: string
  code: string
  energyLimit: string
  value?: string
  balance?: string
  codeHash?: string
  trxHash?: string
  actors?: { address: string; balance: string; code: string }[]
}
const address = (hex: string) => createAddressFromString(`0x${hex.slice(2)}`)
const word = (n: bigint) => setLengthLeft(bigIntToBytes(n), 32)
const status = (error?: string) => {
  switch (error) {
    case undefined:
      return 'SUCCESS'
    case TVMError.errorMessages.OUT_OF_TIME:
      return 'OUT_OF_TIME'
    case TVMError.errorMessages.OUT_OF_GAS:
      return 'OUT_OF_ENERGY'
    case TVMError.errorMessages.REVERT:
      return 'REVERT'
    case TVMError.errorMessages.INVALID_OPCODE:
      return 'ILLEGAL_OPERATION'
    default:
      throw new Error(`Unexpected error ${error}`)
  }
}
it('binds guard results to fixed Java source, inputs and configuration', () => {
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
})
for (const chain of [TronMainnet, TronNile, TronShasta])
  for (const cached of [false, true]) {
    describe(`Java execution guards ${chain.name} / ${cached ? 'cached prefixed Merkle' : 'Simple'}`, () => {
      for (const [index, raw] of inputs.cases.entries()) {
        if (raw.kind === 'name') continue
        const vector = raw as GuardCase
        it(vector.name, async () => {
          const common = new Common({
            chain,
            activatedProposals: [],
            forkVersion: vector.forkVersion,
          })
          const state = cached
            ? new MerkleStateManager({ common, caches: new Caches(), prefixStorageTrieKeys: true })
            : new SimpleStateManager({ common })
          const tvm = await createTVM({ common, stateManager: state })
          const caller = address(inputs.context.caller)
          const before = 1_000_000_000_000n
          await state.putAccount(caller, new Account(0n, before))
          const expected = captured.cases[index] as {
            rootTransactionId?: string
            balances?: Record<string, string>
            markers?: Record<string, boolean>
          }
          let target = address(inputs.context.contract)
          const rootTransactionId =
            expected.rootTransactionId === undefined
              ? new Uint8Array(32)
              : hexToBytes(`0x${expected.rootTransactionId}`)
          if (vector.kind === 'selfdestruct') {
            await state.putAccount(target, new Account(0n, BigInt(vector.balance!)))
            await state.putCode(target, hexToBytes(`0x${vector.code}`))
            for (const actor of vector.actors!) {
              await state.putAccount(address(actor.address), new Account(0n, BigInt(actor.balance)))
              await state.putCode(address(actor.address), hexToBytes(`0x${actor.code}`))
            }
          } else
            target = createAddressFromString(
              bytesToHex(generateTronContractAddress(rootTransactionId, caller.bytes)),
            )
          const { execResult } = await tvm.runCall({
            caller,
            origin: caller,
            rootTransactionId,
            gasLimit: BigInt(vector.energyLimit),
            ...(vector.kind === 'create'
              ? {
                  data: hexToBytes(`0x${vector.code}`),
                  value: BigInt(vector.value!),
                  contractHashFields: !!(vector.codeHash || vector.trxHash),
                }
              : { to: target }),
          })
          const result = status(execResult.exceptionError?.error)
          const observed = {
            name: vector.name,
            result,
            energy: execResult.executionGasUsed.toString(),
            returnValue: bytesToHex(execResult.returnValue).slice(2),
            detail: execResult.exceptionError?.detail ?? null,
            logCount: execResult.logs?.length ?? 0,
          }
          if (vector.kind === 'create') {
            const account = await state.getAccount(target)
            assert.deepEqual<unknown>(
              {
                ...observed,
                rootTransactionId: bytesToHex(rootTransactionId).slice(2),
                created: account !== undefined,
                balance: (account?.balance ?? 0n).toString(),
                callerValueSpent: (before - (await state.getAccount(caller))!.balance).toString(),
                code: bytesToHex(await state.getCode(target)).slice(2),
                storage: bytesToBigInt(await state.getStorage(target, word(0n))).toString(),
              },
              expected,
            )
          } else {
            const balances: Record<string, string> = {}
            for (const key of Object.keys(expected.balances!))
              balances[key] = ((await state.getAccount(address(key)))?.balance ?? 0n).toString()
            const markers: Record<string, boolean> = {}
            for (const key of Object.keys(expected.markers!))
              markers[key] =
                result === 'SUCCESS' &&
                (execResult.selfdestruct?.has(address(key).toString()) ?? false)
            const storage = []
            for (const n of [0n, 1n])
              storage.push(bytesToBigInt(await state.getStorage(target, word(n))).toString())
            assert.deepEqual<unknown>({ ...observed, balances, markers, storage }, expected)
          }
        })
      }
    })
  }
