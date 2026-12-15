import { sha256 } from '@noble/hashes/sha2.js'
import { Common, TronMainnet, TronNile, TronShasta } from '@tvmjs/common'
import { Caches, MerkleStateManager, SimpleStateManager } from '@tvmjs/statemanager'
import {
  Account,
  bigIntToBytes,
  bytesToBigInt,
  bytesToHex,
  createAddressFromString,
  hexToBytes,
  setLengthLeft,
  utf8ToBytes,
} from '@tvmjs/util'
import { assert, describe, it } from 'vitest'

import { TVMError, createTVM } from '../src/index.ts'
import captured from './testdata/javaTronOsaka.json' with { type: 'json' }
import inputs from './testdata/javaTronOsakaInputs.json' with { type: 'json' }

interface OsakaCase {
  name: string
  kind: string
  osaka: boolean
  forkVersion: string
  address?: number
  code?: string
  data: string
  energyLimit: string
}

const address = (tronHex: string) => createAddressFromString(`0x${tronHex.slice(2)}`)
const word = (value: bigint) => setLengthLeft(bigIntToBytes(value), 32)
const status = (error: string | undefined) => {
  if (error === undefined) return 'SUCCESS'
  switch (error) {
    case TVMError.errorMessages.OUT_OF_GAS:
      return 'OUT_OF_ENERGY'
    case TVMError.errorMessages.OUT_OF_TIME:
      return 'OUT_OF_TIME'
    case TVMError.errorMessages.REVERT:
      return 'REVERT'
    case TVMError.errorMessages.INVALID_OPCODE:
      return 'ILLEGAL_OPERATION'
    case TVMError.errorMessages.STACK_UNDERFLOW:
      return 'STACK_TOO_SMALL'
    default:
      throw new Error(`Unexpected TVM error: ${error}`)
  }
}

it('binds Osaka results to fixed Java source, inputs and execution configuration', () => {
  assert.strictEqual(
    bytesToHex(sha256(utf8ToBytes(JSON.stringify(inputs)))).slice(2),
    captured.provenance.inputSha256,
  )
  assert.deepEqual(captured.reference, inputs.reference)
  assert.deepEqual(captured.configuration, inputs.configuration)
  assert.deepEqual(captured.context, inputs.context)
  assert.deepEqual(
    captured.cases.map((entry) => entry.name),
    inputs.cases.map((entry) => entry.name),
  )
  assert.strictEqual(captured.reference.commit, '5c449a18a2bb995d3b688d1587e664d909b473c7')
  assert.strictEqual(captured.provenance.javaVersion, '17.0.21+9')
  assert.strictEqual(captured.provenance.gradleVersion, '7.6.4')
})

for (const chain of [TronMainnet, TronNile, TronShasta]) {
  for (const cached of [false, true]) {
    describe(`captured P96 results: ${chain.name} / ${cached ? 'cached Merkle' : 'Simple'}`, () => {
      for (const [index, raw] of inputs.cases.entries()) {
        const vector = raw as OsakaCase
        it(vector.name, async () => {
          const common = new Common({
            chain,
            activatedProposals: vector.osaka ? [96] : [],
            forkVersion: vector.forkVersion,
          })
          const state = cached
            ? new MerkleStateManager({ common, caches: new Caches(), prefixStorageTrieKeys: true })
            : new SimpleStateManager({ common })
          const tvm = await createTVM({ common, stateManager: state })
          const caller = address(inputs.context.caller)
          const contract = address(inputs.context.contract)
          await state.putAccount(caller, new Account(0n, 1_000_000_000_000n))
          const to =
            vector.kind === 'precompile'
              ? createAddressFromString(`0x${vector.address!.toString(16).padStart(40, '0')}`)
              : contract
          if (vector.kind === 'vm') {
            await state.putAccount(contract, new Account())
            await state.putCode(contract, hexToBytes(`0x${vector.code!}`))
          }
          const { execResult } = await tvm.runCall({
            caller,
            origin: caller,
            to,
            data: hexToBytes(`0x${vector.data}`),
            gasLimit: BigInt(vector.energyLimit),
            rootTransactionId: new Uint8Array(32),
          })
          const observed = {
            name: vector.name,
            energy: execResult.executionGasUsed.toString(),
            result: status(execResult.exceptionError?.error),
            // These captures only recorded detail for protocol OUT_OF_TIME.
            detail:
              execResult.exceptionError?.error === TVMError.errorMessages.OUT_OF_TIME
                ? (execResult.exceptionError.detail ?? null)
                : null,
            returnValue: bytesToHex(execResult.returnValue).slice(2),
          }
          const expected = captured.cases[index]
          if (vector.kind === 'vm') {
            const storage = []
            for (const slot of [0n, 1n])
              storage.push(bytesToBigInt(await state.getStorage(contract, word(slot))).toString())
            assert.deepEqual<unknown>(
              { ...observed, storage, logCount: execResult.logs?.length ?? 0 },
              expected,
            )
          } else {
            assert.strictEqual(
              tvm.getPrecompile(to) !== undefined,
              (expected as { available: boolean }).available,
            )
            const {
              available: _available,
              requiredEnergy: _required,
              ...execution
            } = expected as typeof observed & { available: boolean; requiredEnergy?: string }
            assert.deepEqual(observed, execution)
          }
        })
      }
    })
  }
}
