import { Account, Address } from '@tvmjs/util'
import { assert, describe, expect, it } from 'vitest'

import { SimpleStateManager } from '../src/index.ts'

const address = new Address(new Uint8Array(20).fill(1))
const neighbor = new Address(new Uint8Array(20).fill(2))
const slot = new Uint8Array(32)

describe('SimpleStateManager lifecycle boundaries', () => {
  it.each(['commit', 'revert'] as const)(
    'rejects %s without destroying the base frame',
    async (method) => {
      const state = new SimpleStateManager()
      await state.putAccount(address, new Account(0n, 5n))
      await expect(state[method]()).rejects.toThrow('not checkpointed')
      assert.strictEqual(state.checkpointDepth, 0)
      assert.strictEqual((await state.getAccount(address))?.balance, 5n)
      await state.checkpoint()
      await state.putAccount(address, new Account(0n, 6n))
      await state.revert()
      assert.strictEqual((await state.getAccount(address))?.balance, 5n)
    },
  )

  it.each(['commit', 'revert'] as const)(
    'expires original storage only after the outer %s',
    async (method) => {
      const state = new SimpleStateManager()
      await state.putAccount(address, new Account())
      await state.putStorage(address, slot, Uint8Array.of(1))
      await state.checkpoint()
      assert.deepEqual(await state.originalStorageCache.get(address, slot), Uint8Array.of(1))
      await state.putStorage(address, slot, Uint8Array.of(2))
      await state.checkpoint()
      await state.putStorage(address, slot, Uint8Array.of(3))
      await state.commit()
      assert.deepEqual(await state.originalStorageCache.get(address, slot), Uint8Array.of(1))
      await state[method]()
      await state.putStorage(address, slot, Uint8Array.of(7))
      await state.checkpoint()
      assert.deepEqual(await state.originalStorageCache.get(address, slot), Uint8Array.of(7))
      await state.revert()
    },
  )

  it.each([false, true])(
    'deletes code and storage via putAccount and supports rollback (commit=%s)',
    async (commit) => {
      const state = new SimpleStateManager()
      for (const target of [address, neighbor]) {
        await state.putCode(target, Uint8Array.of(0))
        await state.putStorage(target, slot, Uint8Array.of(5))
      }
      await state.checkpoint()
      await state.putAccount(address, undefined)
      assert.isUndefined(await state.getAccount(address))
      assert.deepEqual(await state.getCode(address), new Uint8Array())
      assert.deepEqual(await state.getStorage(address, slot), new Uint8Array())
      if (commit) await state.commit()
      else await state.revert()
      assert.deepEqual(await state.getCode(address), commit ? new Uint8Array() : Uint8Array.of(0))
      assert.deepEqual(
        await state.getStorage(address, slot),
        commit ? new Uint8Array() : Uint8Array.of(5),
      )
      assert.deepEqual(await state.getCode(neighbor), Uint8Array.of(0))
      assert.deepEqual(await state.getStorage(neighbor, slot), Uint8Array.of(5))
    },
  )
})
