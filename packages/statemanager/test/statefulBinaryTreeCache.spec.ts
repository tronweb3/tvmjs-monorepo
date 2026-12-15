import { createBinaryTree } from '@tvmjs/binarytree'
import {
  Account,
  Address,
  KECCAK256_NULL,
  bytesToBigInt,
  createPartialAccount,
  setLengthLeft,
} from '@tvmjs/util'
import { assert, describe, expect, it, vi } from 'vitest'

import { CacheType } from '../src/cache/types.ts'
import { Caches, StatefulBinaryTreeStateManager } from '../src/index.ts'

describe.each([CacheType.ORDERED_MAP, CacheType.LRU])(
  'Binary Tree StateManager cache persistence (%s)',
  (type) => {
    const address = new Address(new Uint8Array(20).fill(1))
    const slot = setLengthLeft(new Uint8Array([7]), 32)
    const value = setLengthLeft(new Uint8Array([42]), 32)

    const createState = async () => {
      const tree = await createBinaryTree()
      const caches = new Caches({
        account: { type, size: 32 },
        storage: { type, size: 32 },
        code: { type, size: 32 },
      })
      const state = new StatefulBinaryTreeStateManager({ tree, caches })
      return { tree, state, caches }
    }

    it('returns the current root after account, storage and code writes', async () => {
      const { state } = await createState()
      const direct = new StatefulBinaryTreeStateManager({})
      for (const sm of [state, direct]) await sm.putAccount(address, new Account(0n, 100n))
      const accountRoot = await direct.getStateRoot()
      const roots = await Promise.all([state.getStateRoot(), state.getStateRoot()])
      for (const root of roots) assert.deepEqual(root, accountRoot)

      for (const sm of [state, direct]) await sm.putStorage(address, slot, value)
      assert.deepEqual(await state.getStateRoot(), await direct.getStateRoot())

      for (const sm of [state, direct]) await sm.putCode(address, Uint8Array.of(0x60, 0x01, 0))
      assert.deepEqual(await state.getStateRoot(), await direct.getStateRoot())
    })

    it('reads only the restored account, code and storage after a single-argument root switch', async () => {
      const { state } = await createState()
      const originalCode = Uint8Array.of(0x60, 1, 0)
      await state.putAccount(address, new Account(0n, 1n))
      await state.putCode(address, originalCode)
      await state.putStorage(address, slot, value)
      const target = await state.getStateRoot()

      await state.modifyAccountFields(address, { balance: 2n })
      await state.putCode(address, Uint8Array.of(0x60, 2, 0))
      await state.putStorage(address, slot, Uint8Array.of(99))
      await state.originalStorageCache.get(address, slot)
      await state.setStateRoot(target)

      assert.strictEqual((await state.getAccount(address))?.balance, 1n)
      assert.deepEqual(await state.getCode(address), originalCode)
      assert.deepEqual(await state.getStorage(address, slot), value)
      assert.deepEqual(await state.originalStorageCache.get(address, slot), value)
      assert.deepEqual(await state.getStateRoot(), target)
    })

    it.each([undefined, true, false])(
      'flushes pending writes to their own root before restoring the pre-flush root (clearCache=%s)',
      async (clearCache) => {
        const { tree, state } = await createState()
        await state.putAccount(address, new Account(0n, 1n))
        const target = await state.getStateRoot()
        const direct = new StatefulBinaryTreeStateManager({})
        for (const sm of [state, direct]) {
          await sm.putAccount(address, new Account(0n, 2n))
          await sm.putStorage(address, slot, value)
        }
        const written = await direct.getStateRoot()
        // The target still equals the live tree root until the pending writes are flushed.
        assert.deepEqual(tree.root(), target)
        await state.setStateRoot(target, clearCache)
        assert.deepEqual(await state.getStateRoot(), target)
        assert.strictEqual((await state.getAccount(address))?.balance, 1n)
        assert.strictEqual(bytesToBigInt(await state.getStorage(address, slot)), 0n)

        // A separate reader must be able to recover the flushed version from the database.
        const reader = new StatefulBinaryTreeStateManager({ tree: tree.shallowCopy(false) })
        assert.isTrue(await reader.hasStateRoot(written))
        await reader.setStateRoot(written)
        assert.strictEqual((await reader.getAccount(address))?.balance, 2n)
        assert.deepEqual(await reader.getStorage(address, slot), value)
      },
    )

    it('retains valid same-root caches only when explicitly requested', async () => {
      const { state, caches } = await createState()
      await state.putAccount(address, new Account(0n, 1n))
      const root = await state.getStateRoot()
      await state.setStateRoot(root, false)
      assert.isDefined(caches.account!.get(address))
      await state.setStateRoot(root)
      assert.isUndefined(caches.account!.get(address))
    })

    it('reads code size from a dirty account cache before the binary tree is flushed', async () => {
      const { state } = await createState()
      const account = createPartialAccount({ codeSize: 123 })
      await state.putAccount(address, account)
      assert.strictEqual(await state.getCodeSize(address), 123)
    })

    it('hydrates and persists partial accounts that omit codeSize or codeHash', async () => {
      const { state } = await createState()
      const code = Uint8Array.of(0x60, 0x01, 0x00)
      await state.putAccount(address, new Account(2n, 50n))
      await state.putCode(address, code)
      await state.flush()
      state.clearCaches()

      const original = (await state.getAccount(address))!
      const partial = (await state.getAccount(address))!
      partial._codeSize = null
      partial.balance = 75n
      await state.putAccount(address, partial)

      // Reading and persisting before clearCaches must both hydrate missing codeSize from the tree.
      assert.strictEqual(await state.getCodeSize(address), code.length)
      assert.deepEqual(await state.getCode(address), code)
      const rootAfterFlush = await state.getStateRoot()
      assert.strictEqual(rootAfterFlush.length, 32)

      // Clearing caches and reloading must preserve both the new balance and hydrated codeSize/codeHash.
      state.clearCaches()
      const reloaded = (await state.getAccount(address))!
      assert.strictEqual(reloaded.balance, 75n)
      assert.strictEqual(reloaded.nonce, 2n)
      assert.strictEqual(reloaded.codeSize, code.length)
      assert.deepEqual(reloaded.codeHash, original.codeHash)
      assert.strictEqual(await state.getCodeSize(address), code.length)
      assert.deepEqual(await state.getCode(address), code)

      // A partial account with unloaded nonce, codeSize, codeHash, and version also persists cleanly via flush().
      const balanceOnly = createPartialAccount({
        balance: 99n,
        nonce: null,
        codeSize: null,
        codeHash: null,
        version: null,
      })
      await state.putAccount(address, balanceOnly)
      await state.flush()
      state.clearCaches()
      const afterPartialFlush = (await state.getAccount(address))!
      assert.strictEqual(afterPartialFlush.balance, 99n)
      assert.strictEqual(afterPartialFlush.nonce, 2n)
      assert.strictEqual(afterPartialFlush.codeSize, code.length)
      assert.deepEqual(afterPartialFlush.codeHash, original.codeHash)
      assert.deepEqual(await state.getCode(address), code)
    })

    it('keeps code and the stored header together when caches are cleared before flush', async () => {
      const { state } = await createState()
      await state.putAccount(address, new Account(1n, 42n))
      const empty = await state.getStateRoot()
      const code = Uint8Array.of(0x60, 1, 0)
      await state.putCode(address, code)
      state.clearCaches()
      assert.deepEqual(await state.getCode(address), code)
      assert.strictEqual(await state.getCodeSize(address), code.length)

      await state.modifyAccountFields(address, { balance: 99n })
      await state.putCode(address, new Uint8Array())
      assert.strictEqual((await state.getAccount(address))!.balance, 99n)
      state.clearCaches()
      assert.deepEqual((await state.getAccount(address))!.codeHash, KECCAK256_NULL)
      assert.strictEqual(await state.getCodeSize(address), 0)
      assert.isEmpty(await state.getCode(address))
      assert.deepEqual(await state.getStateRoot(), empty)
    })

    it('restores all code stems when clearing a later stem fails', async () => {
      const { state, tree } = await createState()
      const code = new Uint8Array(128 * 31 + 1).fill(0x42)
      await state.putCode(address, code)
      const root = await state.getStateRoot()
      await state.checkpoint()
      const put = tree.put.bind(tree)
      const write = vi
        .spyOn(tree, 'put')
        .mockImplementationOnce(put)
        .mockRejectedValueOnce(new Error('write failed'))
      try {
        await expect(state.putCode(address, new Uint8Array())).rejects.toThrow('write failed')
      } finally {
        write.mockRestore()
      }
      state.clearCaches()
      assert.deepEqual(await state.getCode(address), code)
      assert.deepEqual(await state.getStateRoot(), root)
      await state.revert()
      assert.isFalse(tree.hasCheckpoints())
    })

    it('removes trailing code across stems and preserves the account when cleared', async () => {
      const { state, tree } = await createState()
      await state.putCode(address, new Uint8Array())
      assert.isUndefined(await state.getAccount(address))
      await state.putAccount(address, new Account(1n, 42n))
      await state.putStorage(address, slot, value)
      const empty = await state.getStateRoot()
      const longCode = new Uint8Array(384 * 31 + 1).fill(0x42)
      await state.putCode(address, longCode)
      const original = await state.getStateRoot()
      state.clearCaches()
      assert.deepEqual(await state.getCode(address), longCode)

      await state.checkpoint()
      await state.putCode(address, new Uint8Array())
      assert.deepEqual(await state.getStateRoot(), empty)
      await state.revert()
      assert.deepEqual(await state.getStateRoot(), original)
      assert.deepEqual(await state.getCode(address), longCode)

      const shortCode = new Uint8Array(128 * 31 + 1).fill(0x12)
      await state.putCode(address, shortCode)
      const direct = new StatefulBinaryTreeStateManager({})
      await direct.putAccount(address, new Account(1n, 42n))
      await direct.putStorage(address, slot, value)
      await direct.putCode(address, shortCode)
      assert.deepEqual(await state.getStateRoot(), await direct.getStateRoot())
      state.clearCaches()
      assert.deepEqual(await state.getCode(address), shortCode)

      await state.putCode(address, new Uint8Array())
      assert.deepEqual(await state.getStateRoot(), empty)
      const reader = new StatefulBinaryTreeStateManager({ tree: tree.shallowCopy(false) })
      for (const sm of [state, reader]) {
        const account = (await sm.getAccount(address))!
        assert.deepEqual(account.codeHash, KECCAK256_NULL)
        assert.strictEqual(account.codeSize, 0)
        assert.isFalse(account.isContract())
        assert.strictEqual(account.balance, 42n)
        assert.isEmpty(await sm.getCode(address))
        assert.strictEqual(await sm.getCodeSize(address), 0)
        assert.deepEqual(await sm.getStorage(address, slot), value)
      }
    })

    it('keeps the active root independent of caller-owned buffers', async () => {
      const { state } = await createState()
      await state.putAccount(address, new Account(0n, 1n))
      const target = await state.getStateRoot()
      const expected = target.slice()
      await state.putAccount(address, new Account(0n, 2n))
      const switching = state.setStateRoot(target)
      target.fill(0)
      await switching
      const restored = await state.getStateRoot()
      assert.deepEqual(restored, expected)
      restored.fill(0)
      assert.deepEqual(await state.getStateRoot(), expected)
    })

    it('rejects a root switch before flushing an open checkpoint', async () => {
      const { tree, state } = await createState()
      const initial = await state.getStateRoot()
      await state.checkpoint()
      await state.putAccount(address, new Account(0n, 1n))
      await expect(state.setStateRoot(initial)).rejects.toThrow('uncommitted checkpoints')
      assert.deepEqual(tree.root(), initial)
      assert.strictEqual((await state.getAccount(address))?.balance, 1n)
      await state.revert()
      assert.isUndefined(await state.getAccount(address))
    })

    it('does not switch roots or discard pending writes when the flush fails', async () => {
      const { tree, state } = await createState()
      const target = await state.getStateRoot()
      await state.putAccount(address, new Account(0n, 1n))
      const previous = await state.getStateRoot()
      await state.putStorage(address, slot, value)
      const failure = new Error('storage write failed')
      vi.spyOn(tree, 'put').mockRejectedValueOnce(failure)
      await expect(state.setStateRoot(target)).rejects.toBe(failure)
      assert.deepEqual(tree.root(), previous)
      assert.deepEqual(await state.getStorage(address, slot), value)
      await state.setStateRoot(target)
      assert.isUndefined(await state.getAccount(address))
      assert.deepEqual(await state.getStateRoot(), target)
    })

    it('retries a failed storage flush with the original dirty entries', async () => {
      const { tree, state } = await createState()
      await state.putAccount(address, new Account(0n, 1n))
      await state.flush()
      await state.putStorage(address, slot, value)
      vi.spyOn(tree, 'put').mockRejectedValueOnce(new Error('storage write failed'))
      await expect(state.flush()).rejects.toThrow('storage write failed')
      await state.flush()
      const reader = new StatefulBinaryTreeStateManager({ tree })
      assert.strictEqual(bytesToBigInt(await reader.getStorage(address, slot)), 42n)
    })

    it('orders cache writes after an in-progress flush', async () => {
      const { tree, state } = await createState()
      await state.putAccount(address, new Account(0n, 1n))
      const put = tree.put.bind(tree)
      let resume!: () => void
      const gate = new Promise<void>((resolve) => {
        resume = resolve
      })
      let entered!: () => void
      const writing = new Promise<void>((resolve) => {
        entered = resolve
      })
      tree.put = async (...args) => {
        entered()
        await gate
        return put(...args)
      }
      const flushing = state.flush()
      await writing
      let wroteNext = false
      const next = state.putAccount(address, new Account(0n, 2n)).then(() => {
        wroteNext = true
      })
      await Promise.resolve()
      const wroteDuringFlush = wroteNext
      resume()
      await flushing
      await next
      assert.isFalse(wroteDuringFlush)
      const reader = new StatefulBinaryTreeStateManager({ tree })
      assert.strictEqual((await reader.getAccount(address))?.balance, 1n)
      await state.flush()
      assert.strictEqual((await reader.getAccount(address))?.balance, 2n)
    })

    it('keeps a checkpoint reversible after reading its current root', async () => {
      const { state } = await createState()
      const direct = new StatefulBinaryTreeStateManager({})
      for (const sm of [state, direct]) await sm.putAccount(address, new Account(0n, 100n))
      const originalRoot = await direct.getStateRoot()
      await state.checkpoint()
      for (const sm of [state, direct]) await sm.putStorage(address, slot, value)
      assert.deepEqual(await state.getStateRoot(), await direct.getStateRoot())
      await state.revert()
      assert.deepEqual(await state.getStateRoot(), originalRoot)
    })

    it('preserves the root after reading a missing storage slot', async () => {
      const { state } = await createState()
      await state.putAccount(address, new Account(0n, 100n))
      await state.flush()
      const root = await state.getStateRoot()
      assert.strictEqual(bytesToBigInt(await state.getStorage(address, slot)), 0n)
      assert.deepEqual(await state.getStateRoot(), root)
    })

    it.each([false, true])('persists a committed account (existing: %s)', async (existing) => {
      const { tree, state } = await createState()
      if (existing) {
        const initial = new StatefulBinaryTreeStateManager({ tree })
        await initial.putAccount(address, new Account(0n, 1n))
      }
      const originalRoot = tree.root().slice()

      await state.checkpoint()
      await state.putAccount(address, new Account(0n, 100n))
      assert.strictEqual((await state.getAccount(address))?.balance, 100n)
      await state.commit()

      assert.notDeepEqual(await state.getStateRoot(), originalRoot)
      state.clearCaches()
      assert.strictEqual((await state.getAccount(address))?.balance, 100n)
      const reader = new StatefulBinaryTreeStateManager({ tree: tree.shallowCopy(false) })
      assert.strictEqual((await reader.getAccount(address))?.balance, 100n)
    })

    it('persists storage and its new account together', async () => {
      const { tree, state } = await createState()
      const originalRoot = tree.root().slice()
      await state.checkpoint()
      await state.putAccount(address, new Account(0n, 100n))
      await state.putStorage(address, slot, value)
      assert.strictEqual(bytesToBigInt(await state.getStorage(address, slot)), 42n)
      await state.commit()

      assert.notDeepEqual(await state.getStateRoot(), originalRoot)
      state.clearCaches()
      assert.strictEqual((await state.getAccount(address))?.balance, 100n)
      assert.deepEqual(await state.getStorage(address, slot), value)
      assert.deepEqual(await state.getStorage(address, slot), value)
      const reader = new StatefulBinaryTreeStateManager({ tree: tree.shallowCopy(false) })
      assert.deepEqual(await reader.getStorage(address, slot), value)
    })

    it('keeps a committed account deletion after clearing caches', async () => {
      const { tree, state } = await createState()
      const initial = new StatefulBinaryTreeStateManager({ tree })
      await initial.putAccount(address, new Account(0n, 100n))
      const originalRoot = tree.root().slice()

      await state.checkpoint()
      await state.deleteAccount(address)
      assert.isUndefined(await state.getAccount(address))
      await state.commit()

      assert.notDeepEqual(await state.getStateRoot(), originalRoot)
      state.clearCaches()
      assert.isUndefined(await state.getAccount(address))
      const reader = new StatefulBinaryTreeStateManager({ tree: tree.shallowCopy(false) })
      assert.isUndefined(await reader.getAccount(address))
    })

    it('persists an explicit empty storage value', async () => {
      const { tree, state } = await createState()
      const initial = new StatefulBinaryTreeStateManager({ tree })
      await initial.putAccount(address, new Account(0n, 100n))
      await initial.putStorage(address, slot, value)
      const originalRoot = tree.root().slice()

      await state.checkpoint()
      await state.putStorage(address, slot, new Uint8Array())
      await state.commit()

      assert.notDeepEqual(await state.getStateRoot(), originalRoot)
      state.clearCaches()
      assert.strictEqual(bytesToBigInt(await state.getStorage(address, slot)), 0n)
      assert.strictEqual((await state.getAccount(address))?.balance, 100n)
    })

    it('flushes account, code and storage without requiring a checkpoint', async () => {
      const { tree, state, caches } = await createState()
      const code = new Uint8Array([0x60, 0x01, 0x00])
      await state.putAccount(address, new Account(0n, 100n))
      await state.putCode(address, code)
      await state.putStorage(address, slot, value)
      await state.flush()

      // A completed flush must not queue its own writes for another flush.
      assert.deepEqual(caches.account!.flush(), [])
      assert.deepEqual(caches.storage!.flush(), [])
      assert.deepEqual(caches.code!.flush(), [])
      state.clearCaches()
      assert.strictEqual((await state.getAccount(address))?.balance, 100n)
      assert.deepEqual(await state.getCode(address), code)
      assert.deepEqual(await state.getStorage(address, slot), value)
      const reader = new StatefulBinaryTreeStateManager({ tree: tree.shallowCopy(false) })
      assert.deepEqual(await reader.getCode(address), code)
    })

    it('discards an inner commit when the outer checkpoint is reverted', async () => {
      const { tree, state } = await createState()
      const originalRoot = tree.root().slice()
      await state.checkpoint()
      await state.putAccount(address, new Account(0n, 100n))
      await state.putStorage(address, slot, value)
      await state.checkpoint()
      await state.modifyAccountFields(address, { balance: 200n })
      await state.putStorage(address, slot, new Uint8Array([99]))
      await state.commit()
      await state.revert()

      assert.deepEqual(await state.getStateRoot(), originalRoot)
      state.clearCaches()
      assert.isUndefined(await state.getAccount(address))
      assert.strictEqual(bytesToBigInt(await state.getStorage(address, slot)), 0n)
    })

    it('does not change an empty tree when flushing a cached missing account', async () => {
      const { tree, state } = await createState()
      const originalRoot = tree.root().slice()
      assert.isUndefined(await state.getAccount(address))
      await state.flush()
      assert.deepEqual(await state.getStateRoot(), originalRoot)
      state.clearCaches()
      assert.isUndefined(await state.getAccount(address))
    })

    it('preserves stored values when reverting an account deletion after cached reads', async () => {
      const { tree, state, caches } = await createState()
      const initial = new StatefulBinaryTreeStateManager({ tree })
      await initial.putAccount(address, new Account(0n, 100n))
      await initial.putStorage(address, slot, value)
      const originalRoot = tree.root().slice()
      assert.deepEqual(await state.getStorage(address, slot), value)
      assert.deepEqual(caches.storage!.pendingWrites(), [])

      await state.checkpoint()
      await state.deleteAccount(address)
      await state.revert()

      assert.deepEqual(await state.getStateRoot(), originalRoot)
      state.clearCaches()
      assert.strictEqual((await state.getAccount(address))?.balance, 100n)
      assert.deepEqual(await state.getStorage(address, slot), value)
    })

    it('invalidates code cache without throwing for a partial account with null codeHash', async () => {
      const { state } = await createState()
      const code = Uint8Array.of(0x60, 0x01, 0x00)
      await state.putCode(address, code)
      const partial = new Account(0n, 10n)
      partial._codeHash = null
      await state.putAccount(address, partial)
      assert.strictEqual((await state.getAccount(address))?.balance, 10n)
      assert.isUndefined(state['_caches']?.code?.peek(address))
    })

    it('rejects commit and revert at depth 0 even with an external tree checkpoint', async () => {
      const { tree, state } = await createState()
      tree.checkpoint()
      await expect(state.commit()).rejects.toThrow('Attempted to commit when not checkpointed')
      await expect(state.revert()).rejects.toThrow('Attempted to revert when not checkpointed')
      assert.strictEqual(state.checkpointDepth, 0)
      assert.isTrue(tree.hasCheckpoints())
      await tree.revert()
    })
  },
)
