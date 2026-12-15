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
import { assert, describe, expect, it } from 'vitest'

import { createTVM } from '../src/index.ts'
import captured from './testdata/javaTronStorage.json' with { type: 'json' }
import inputs from './testdata/javaTronStorageInputs.json' with { type: 'json' }

import type { StateManagerInterface } from '@tvmjs/common'

interface StorageAction {
  op: string
  slot?: string
  value?: string
  account?: number
}
interface StorageCase {
  name: string
  version: number
  actions?: StorageAction[]
  code?: string
  observe: string[]
}

const word = (value: string) => setLengthLeft(bigIntToBytes(BigInt(value)), 32)
const address = (index: number) =>
  createAddressFromString(`0x${index.toString(16).padStart(40, '0')}`)

it('binds P99 storage results to fixed Java inputs, source and configuration', () => {
  assert.strictEqual(
    bytesToHex(sha256(utf8ToBytes(JSON.stringify(inputs)))).slice(2),
    captured.provenance.inputSha256,
  )
  assert.deepEqual(captured.reference, inputs.reference)
  assert.deepEqual(captured.configuration, inputs.configuration)
  assert.deepEqual(
    captured.cases.map((entry) => entry.name),
    inputs.cases.map((entry) => entry.name),
  )
  assert.strictEqual(captured.provenance.javaVersion, '17.0.21+9')
  assert.strictEqual(captured.provenance.gradleVersion, '7.6.4')
})

for (const [label, create] of [
  ['Simple', (common: Common) => new SimpleStateManager({ common })],
  ['Merkle', (common: Common) => new MerkleStateManager({ common })],
  ['Merkle cached', (common: Common) => new MerkleStateManager({ common, caches: new Caches() })],
  [
    'Merkle cached prefixed',
    (common: Common) =>
      new MerkleStateManager({ common, caches: new Caches(), prefixStorageTrieKeys: true }),
  ],
] as const) {
  describe(`captured P99 full-slot storage: ${label}`, () => {
    for (const [index, raw] of inputs.cases.entries()) {
      const vector = raw as StorageCase
      it(vector.name, async () => {
        const common = new Common({
          chain: TronMainnet,
          activatedProposals: [99],
          forkVersion: '4.8.2.3',
        })
        let state: StateManagerInterface = create(common)
        const expected = captured.cases[index]
        if (vector.code !== undefined) {
          const caller = address(100)
          await state.putAccount(caller, new Account(0n, 1_000_000_000_000n))
          const tvm = await createTVM({ common, stateManager: state })
          const result = await tvm.runCall({
            caller,
            origin: caller,
            data: hexToBytes(`0x${vector.code}`),
            gasLimit: 10_000_000n,
            rootTransactionId: new Uint8Array(32).fill(index + 1),
          })
          const values = []
          assert.isDefined(result.createdAddress)
          for (const slot of vector.observe)
            values.push(
              bytesToBigInt(await state.getStorage(result.createdAddress!, word(slot))).toString(),
            )
          assert.deepEqual<unknown>(
            {
              name: vector.name,
              energy: result.execResult.executionGasUsed.toString(),
              result:
                result.execResult.exceptionError === undefined
                  ? 'SUCCESS'
                  : result.execResult.exceptionError.error === 'revert'
                    ? 'REVERT'
                    : result.execResult.exceptionError.error,
              returnValue: bytesToHex(result.execResult.returnValue).slice(2),
              values,
            },
            expected,
          )
          return
        }
        const accounts = [address(1000 + index * 4), address(1001 + index * 4)]
        for (const account of accounts) await state.putAccount(account, new Account())
        let depth = 0
        const reads = []
        for (const step of vector.actions!) {
          if (step.op === 'checkpoint') {
            await state.checkpoint()
            depth++
          } else if (step.op === 'commit') {
            await state.commit()
            depth--
          } else if (step.op === 'revert') {
            await state.revert()
            depth--
          } else if (step.op === 'reload') {
            assert.strictEqual(depth, 0)
            if (state instanceof MerkleStateManager) {
              const root = await state.getStateRoot()
              const trie = state['_trie'].shallowCopy(false)
              state = new MerkleStateManager({
                common,
                trie,
                caches: label.startsWith('Merkle cached') ? new Caches() : undefined,
                prefixStorageTrieKeys: label === 'Merkle cached prefixed',
              })
              await state.setStateRoot(root)
            } else state = state.shallowCopy()
          } else if (step.op === 'put')
            await state.putStorage(accounts[step.account ?? 0], word(step.slot!), word(step.value!))
          else if (step.op === 'get')
            reads.push(
              bytesToBigInt(
                await state.getStorage(accounts[step.account ?? 0], word(step.slot!)),
              ).toString(),
            )
          else throw new Error(`Unknown action ${step.op}`)
        }
        assert.strictEqual(depth, 0)
        const values = []
        for (const slot of vector.observe)
          for (const account of accounts)
            values.push(bytesToBigInt(await state.getStorage(account, word(slot))).toString())
        assert.deepEqual<unknown>({ name: vector.name, reads, values }, expected)
      })
    }
  })
}

it.each([TronMainnet, TronNile, TronShasta])(
  'checks the explicit P99 execution fork on $name',
  async (chain) => {
    for (const forkVersion of ['4.8.2.2', '4.8.2.3', '4.8.2.4']) {
      const create = () =>
        createTVM({ common: new Common({ chain, activatedProposals: [99], forkVersion }) })
      if (forkVersion === '4.8.2.2')
        await expect(create()).rejects.toThrow(
          /Proposal 99 requires java-tron forkVersion 4.8.2.3 or later/,
        )
      else assert.isTrue((await create()).common.isActivatedProposal(99))
    }
  },
)

it('records the unsupported P99-off differences without reporting them as compatible', async () => {
  const probe = inputs.knownLimitations
  const state = new SimpleStateManager()
  const owner = address(100)
  await state.putAccount(owner, new Account())
  await state.putStorage(owner, word(probe.writtenSlot), word(probe.value))
  const nextTransaction = state.shallowCopy()
  const observed = bytesToBigInt(
    await nextTransaction.getStorage(owner, word(probe.aliasSlot)),
  ).toString()
  assert.strictEqual(captured.knownLimitations.crossTransactionAliasValue, '7')
  assert.strictEqual(
    captured.knownLimitations.sameTransactionAliasError,
    'CPU timeout for storage check',
  )
  assert.strictEqual(observed, '0')
  assert.notStrictEqual(observed, captured.knownLimitations.crossTransactionAliasValue)
  await state.putStorage(owner, word(probe.aliasSlot), word('8'))
  assert.strictEqual(bytesToBigInt(await state.getStorage(owner, word(probe.writtenSlot))), 7n)
})
