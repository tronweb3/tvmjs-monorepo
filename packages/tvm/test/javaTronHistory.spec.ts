import { sha256 } from '@noble/hashes/sha2.js'
import { createBlock } from '@tvmjs/block'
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
import captured from './testdata/javaTronHistory.json' with { type: 'json' }
import inputs from './testdata/javaTronHistoryInputs.json' with { type: 'json' }

const address = (hex: string) => createAddressFromString(`0x${hex.slice(2)}`)
const word = (n: bigint) => setLengthLeft(bigIntToBytes(n), 32)
interface HistoryCase {
  name: string
  kind: string
  blob?: boolean
  osaka?: boolean
  prague?: boolean
  code?: string
  childCode?: string
  data: string
  caller: string
  height: string
  energyLimit: string
  writes?: { height: string; hash: string }[]
  observe?: string[]
}
const runtime = captured.cases.find(
  (entry) => entry.name === 'history install fresh P95=1 rollback=0',
)!.during!.code
const status = (error?: string) => {
  if (error === undefined) return 'SUCCESS'
  switch (error) {
    case TVMError.errorMessages.OUT_OF_GAS:
      return 'OUT_OF_ENERGY'
    case TVMError.errorMessages.REVERT:
      return 'REVERT'
    case TVMError.errorMessages.INVALID_OPCODE:
      return 'ILLEGAL_OPERATION'
    case TVMError.errorMessages.STACK_UNDERFLOW:
      return 'STACK_TOO_SMALL'
    case TVMError.errorMessages.STACK_OVERFLOW:
      return 'STACK_TOO_LARGE'
    default:
      throw new Error(`Unexpected TVM error: ${error}`)
  }
}
it('binds P95/P89 results to fixed Java inputs, source and configuration', () => {
  assert.strictEqual(
    bytesToHex(sha256(utf8ToBytes(JSON.stringify(inputs)))).slice(2),
    captured.provenance.inputSha256,
  )
  assert.deepEqual(captured.reference, inputs.reference)
  assert.deepEqual(captured.context, inputs.context)
  assert.deepEqual(captured.configuration, inputs.configuration)
  assert.deepEqual(
    captured.cases.map((c) => c.name),
    inputs.cases.map((c) => c.name),
  )
  assert.strictEqual(captured.reference.commit, '5c449a18a2bb995d3b688d1587e664d909b473c7')
  assert.strictEqual(captured.provenance.javaVersion, '17.0.21+9')
  assert.strictEqual(captured.provenance.gradleVersion, '7.6.4')
})
for (const chain of [TronMainnet, TronNile, TronShasta]) {
  for (const cached of [false, true]) {
    describe(`Java P95/P89 VM ${chain.name} / ${cached ? 'cached prefixed Merkle' : 'Simple'}`, () => {
      for (const [index, raw] of inputs.cases.entries()) {
        if (raw.kind === 'install') continue
        const vector = raw as HistoryCase
        it(vector.name, async () => {
          const common = new Common({
            chain,
            activatedProposals: [
              ...(vector.blob ? [89] : []),
              ...(vector.prague ? [95] : []),
              ...(vector.osaka ? [96] : []),
            ],
          })
          const state = cached
            ? new MerkleStateManager({ common, caches: new Caches(), prefixStorageTrieKeys: true })
            : new SimpleStateManager({ common })
          const tvm = await createTVM({ common, stateManager: state })
          const caller = address(vector.caller)
          const history = address(inputs.context.history)
          const target =
            vector.kind === 'history' && vector.code === undefined
              ? history
              : address(inputs.context.contract)
          await state.putAccount(caller, new Account(0n, 1_000_000_000_000n))
          if (vector.kind === 'history') {
            await state.putAccount(history, new Account())
            await state.putCode(history, hexToBytes(`0x${runtime}`))
            for (const write of vector.writes!)
              await state.putStorage(
                history,
                word((BigInt(write.height) - 1n) % 8191n),
                hexToBytes(`0x${write.hash}`),
              )
          }
          if (!target.equals(history)) {
            await state.putAccount(target, new Account())
            await state.putCode(target, hexToBytes(`0x${vector.code!}`))
          }
          if (vector.childCode !== undefined) {
            await state.putAccount(address(inputs.context.child), new Account())
            await state.putCode(address(inputs.context.child), hexToBytes(`0x${vector.childCode}`))
          }
          const block = createBlock(
            { header: { number: BigInt(vector.height), gasLimit: 1_000_000n } },
            { common },
          )
          const { execResult } = await tvm.runCall({
            caller,
            origin: caller,
            to: target,
            block,
            data: hexToBytes(`0x${vector.data}`),
            gasLimit: BigInt(vector.energyLimit),
            rootTransactionId: new Uint8Array(32),
          })
          const storage = []
          for (const n of [0n, 1n, 2n])
            storage.push(bytesToBigInt(await state.getStorage(target, word(n))).toString())
          const observed: Record<string, unknown> = {
            name: vector.name,
            result: status(execResult.exceptionError?.error),
            energy: execResult.executionGasUsed.toString(),
            returnValue: bytesToHex(execResult.returnValue).slice(2),
            logCount: execResult.logs?.length ?? 0,
            storage,
          }
          if (vector.childCode !== undefined)
            observed.childStorage = bytesToBigInt(
              await state.getStorage(address(inputs.context.child), word(0n)),
            ).toString()
          if (vector.kind === 'history') {
            const slots = []
            for (const slot of vector.observe!)
              slots.push(
                bytesToHex(
                  setLengthLeft(await state.getStorage(history, word(BigInt(slot))), 32),
                ).slice(2),
              )
            observed.historySlots = slots
          }
          assert.deepEqual<unknown>(observed, captured.cases[index])
        })
      }
    })
  }
}
