import { keccak_256 } from '@noble/hashes/sha3.js'
import { createBinaryTree } from '@tvmjs/binarytree'
import { MerklePatriciaTrie } from '@tvmjs/mpt'
import { Account, Address, KECCAK256_NULL } from '@tvmjs/util'
import { assert, describe, it, vi } from 'vitest'

import {
  AccountCache,
  CacheType,
  Caches,
  CodeCache,
  MerkleStateManager,
  RPCStateManager,
  StatefulBinaryTreeStateManager,
  StorageCache,
} from '../src/index.ts'

const address = new Address(new Uint8Array(20).fill(1))

describe.each([CacheType.LRU, CacheType.ORDERED_MAP])('read-only account cache (%s)', (type) => {
  it('does not schedule writes for reads from an incomplete proof trie', async () => {
    const source = new MerkleStateManager()
    await source.putAccount(address, new Account(0n, 10n))
    const root = await source.getStateRoot()
    const caches = new Caches({ account: { type } })
    const state = new MerkleStateManager({
      trie: new MerklePatriciaTrie({ root, useKeyHashing: true }),
      caches,
    })
    assert.isUndefined(await state.getAccount(address))
    assert.deepEqual(caches.account!.pendingWrites(), [])
    assert.deepEqual(await state.getStateRoot(), root)
    await state.checkpoint()
    await state.revert()
    assert.deepEqual(await state.getStateRoot(), root)
  })

  it('keeps cached reads clean and restores pending writes across a revert', () => {
    const cache = new AccountCache({ type, size: 10 })
    const original = new Account(0n, 10n)
    cache.put(address, original, false, false)
    assert.deepEqual(cache.pendingWrites(), [])
    cache.checkpoint()
    cache.put(address, new Account(0n, 20n))
    assert.strictEqual(cache.pendingWrites().length, 1)
    cache.revert()
    assert.deepEqual(cache.pendingWrites(), [])
    assert.deepEqual(cache.get(address)?.accountRLP, original.serialize())
    cache.put(address, original)
    cache.put(address, original, false, false)
    assert.strictEqual(cache.pendingWrites().length, 1)
  })

  it('keeps MerkleStateManager.getStorage reads clean on partial proof tries', async () => {
    const slotA = new Uint8Array(32).fill(0xaa)
    const slotB = new Uint8Array(32).fill(0xbb)
    const source = new MerkleStateManager()
    await source.putAccount(address, new Account(0n, 10n))
    await source.putStorage(address, slotA, Uint8Array.of(7))
    const root = await source.getStateRoot()

    const caches = new Caches({ account: { type }, storage: { type } })
    const state = new MerkleStateManager({
      trie: new MerklePatriciaTrie({ root, useKeyHashing: true }),
      caches,
    })
    // Account is absent in this empty-DB partial trie, so seed account with storageRoot to read storage directly.
    const account = await source.getAccount(address)
    caches.account!.put(address, account!, false, false)
    assert.deepEqual(await state.getStorage(address, slotB), new Uint8Array())
    assert.deepEqual(caches.storage!.pendingWrites(), [])
    assert.deepEqual(await state.getStateRoot(), root)
  })

  it('keeps StatefulBinaryTreeStateManager readAccount and getCode fills clean', async () => {
    const tree = await createBinaryTree()
    const caches = new Caches({ account: { type }, code: { type }, storage: { type } })
    const state = new StatefulBinaryTreeStateManager({ tree, caches })
    const missing = new Address(new Uint8Array(20).fill(9))

    assert.isUndefined(await state.getAccount(missing))
    assert.deepEqual(caches.account!.pendingWrites(), [])

    await state.putAccount(address, new Account(0n, 1n))
    await state.putCode(address, Uint8Array.of(0x60, 0x00, 0x00))
    await state.flush()
    caches.clear()

    assert.deepEqual(await state.getCode(address), Uint8Array.of(0x60, 0x00, 0x00))
    assert.deepEqual(caches.code!.pendingWrites(), [])

    // Replacing codeHash on the account must not be clobbered by the read-cached bytecode on flush.
    const updated = (await state.getAccount(address))!
    updated.codeHash = KECCAK256_NULL
    updated.codeSize = 0
    await state.putAccount(address, updated)
    assert.deepEqual(await state.getCode(address), new Uint8Array(0))
    await state.flush()
    caches.clear()
    assert.deepEqual((await state.getAccount(address))?.codeHash, KECCAK256_NULL)
  })

  it('invalidates stale MerkleStateManager code cache when putAccount changes codeHash', async () => {
    const addr2 = new Address(new Uint8Array(20).fill(2))
    const code1 = Uint8Array.of(0x60, 0x01, 0x60, 0x00)
    const code2 = Uint8Array.of(0x60, 0x02, 0x60, 0x00)
    const codeHash1 = keccak_256(code1)
    const codeHash2 = keccak_256(code2)

    const caches = new Caches({ account: { type }, code: { type }, storage: { type } })
    const state = new MerkleStateManager({ caches })

    // 1. Replacing a dirty cached contract with an EOA must not overwrite KECCAK256_NULL on flush.
    await state.putCode(address, code1)
    await state.putAccount(address, new Account(1n, 5n))
    assert.deepEqual(await state.getCode(address), new Uint8Array(0))
    await state.flush()
    assert.deepEqual((await state.getAccount(address))?.codeHash, KECCAK256_NULL)
    assert.deepEqual(await state.getCode(address), new Uint8Array(0))

    // 2. Switching codeHash to another persisted contract must reload from DB (no empty tombstone).
    await state.putCode(addr2, code2)
    await state.flush()
    await state.putCode(address, code1)
    const switched = new Account(2n, 10n)
    switched.codeHash = codeHash2
    await state.putAccount(address, switched)
    assert.deepEqual(await state.getCode(address), code2)
    await state.flush()
    assert.deepEqual((await state.getAccount(address))?.codeHash, codeHash2)

    // 3. Reverting an inner putAccount restores the outer dirty code cache entry.
    await state.putCode(address, code1)
    await state.checkpoint()
    await state.putAccount(address, new Account(3n, 15n))
    assert.deepEqual(await state.getCode(address), new Uint8Array(0))
    await state.revert()
    assert.deepEqual(await state.getCode(address), code1)
    await state.flush()
    assert.deepEqual((await state.getAccount(address))?.codeHash, codeHash1)
  })

  it('handles StatefulBinaryTreeStateManager getCodeSize on missing accounts and putCode failure atomicity', async () => {
    const tree = await createBinaryTree()
    const caches = new Caches({ account: { type }, code: { type }, storage: { type } })
    const state = new StatefulBinaryTreeStateManager({ tree, caches })
    const missing = new Address(new Uint8Array(20).fill(8))
    const code = Uint8Array.of(0x60, 0x42, 0x00)

    assert.strictEqual(await state.getCodeSize(missing), 0)

    // Tree write failure must not leave dirty bytecode behind in CodeCache.
    const putSpy = vi.spyOn(tree, 'put').mockRejectedValueOnce(new Error('disk full'))
    try {
      await state.putCode(address, code)
      assert.fail('expected putCode to reject on tree write failure')
    } catch (error) {
      assert.include((error as Error).message, 'disk full')
    } finally {
      putSpy.mockRestore()
    }
    assert.deepEqual(caches.code!.pendingWrites(), [])
    assert.strictEqual(await state.getCodeSize(address), 0)

    // Successful putCode writes tree first and caches clean bytecode (no duplicate flush write).
    await state.putCode(address, code)
    assert.deepEqual(caches.code!.pendingWrites(), [])
    assert.strictEqual(await state.getCodeSize(address), code.length)

    // putAccount(addr, undefined) clears account, code and storage caches consistently.
    await state.putAccount(address, undefined)
    assert.isUndefined(await state.getAccount(address))
    assert.deepEqual(await state.getCode(address), new Uint8Array(0))
  })

  it('restores dirty entries after clear() inside an open checkpoint across Account, Code and Storage caches', async () => {
    const addr2 = new Address(new Uint8Array(20).fill(2))
    const slot = new Uint8Array(32).fill(0x01)
    const acct1 = new Account(1n, 10n)
    const acct2 = new Account(2n, 20n)
    const code1 = Uint8Array.of(0x60, 0x01)
    const code2 = Uint8Array.of(0x60, 0x02)
    const val1 = Uint8Array.of(0x0a)
    const val2 = Uint8Array.of(0x0b)

    // Size 1 under LRU also exercises evicted dirty entries saved and restored across clear() + revert().
    const accountCache = new AccountCache({ type, size: 1 })
    accountCache.put(address, acct1)
    accountCache.put(addr2, acct2)
    accountCache.checkpoint()
    accountCache.clear()
    assert.deepEqual(accountCache.pendingWrites(), [])
    accountCache.revert()
    assert.strictEqual(accountCache.pendingWrites().length, 2)
    assert.deepEqual(accountCache.get(address)?.accountRLP, acct1.serialize())
    assert.deepEqual(accountCache.get(addr2)?.accountRLP, acct2.serialize())

    const codeCache = new CodeCache({ type, size: 1 })
    codeCache.put(address, code1)
    codeCache.put(addr2, code2)
    codeCache.checkpoint()
    codeCache.clear()
    assert.deepEqual(codeCache.pendingWrites(), [])
    codeCache.revert()
    assert.strictEqual(codeCache.pendingWrites().length, 2)
    assert.deepEqual(codeCache.get(address)?.code, code1)
    assert.deepEqual(codeCache.get(addr2)?.code, code2)

    const storageCache = new StorageCache({ type, size: 1 })
    storageCache.put(address, slot, val1)
    storageCache.put(addr2, slot, val2)
    storageCache.checkpoint()
    storageCache.clear()
    assert.deepEqual(storageCache.pendingWrites(), [])
    storageCache.revert()
    assert.strictEqual(storageCache.pendingWrites().length, 2)
    assert.deepEqual(storageCache.get(address, slot), val1)
    assert.deepEqual(storageCache.get(addr2, slot), val2)

    // StatefulBinaryTreeStateManager.setStateRoot() must reject while checkpoints are open.
    const tree = await createBinaryTree()
    const sm = new StatefulBinaryTreeStateManager({
      tree,
      caches: new Caches({ account: { type } }),
    })
    await sm.checkpoint()
    try {
      await sm.setStateRoot(tree.EMPTY_TREE_ROOT, true)
      assert.fail('expected setStateRoot to reject with open checkpoint')
    } catch (error) {
      assert.include((error as Error).message, 'Cannot set state root with uncommitted checkpoints')
    }
    await sm.revert()
  })

  it('keeps _diffCache[0] empty outside checkpoints across clean fills, dirty puts, and commits', () => {
    const accountCache = new AccountCache({ type, size: 2 })
    const codeCache = new CodeCache({ type, size: 2 })
    const storageCache = new StorageCache({ type, size: 2 })
    const slot = new Uint8Array(32).fill(0x05)

    for (let i = 0; i < 50; i++) {
      const addr = new Address(new Uint8Array(20).fill(i + 1))
      accountCache.put(addr, new Account(BigInt(i), 1n), false, i % 2 === 1)
      codeCache.put(addr, Uint8Array.of(0x60, i & 0xff), i % 2 === 1)
      storageCache.put(addr, slot, Uint8Array.of(i & 0xff), i % 2 === 1)
    }

    // Committing back to depth 0 must also leave _diffCache[0] empty.
    accountCache.checkpoint()
    codeCache.checkpoint()
    storageCache.checkpoint()
    accountCache.put(address, new Account(99n, 1n))
    codeCache.put(address, Uint8Array.of(0xfe))
    storageCache.put(address, slot, Uint8Array.of(0xfe))
    accountCache.commit()
    codeCache.commit()
    storageCache.commit()

    assert.strictEqual(accountCache._diffCache[0].size, 0)
    assert.strictEqual(codeCache._diffCache[0].size, 0)
    assert.strictEqual(storageCache._diffCache[0].size, 0)
    if (type === CacheType.LRU) {
      assert.isAtMost(accountCache.size(), 2)
      assert.isAtMost(codeCache.size(), 2)
      assert.isAtMost(storageCache.size(), 2)
    }
  })
})

describe('originalStorageCache invalidation across state transitions', () => {
  const slot = new Uint8Array(32).fill(0x01)

  it('clears originalStorageCache on setStateRoot, adoptState, setStateSnapshot, clearCaches and failed-flush revert', async () => {
    const state = new MerkleStateManager({ caches: new Caches() })
    await state.putAccount(address, new Account(0n, 1n))
    await state.putStorage(address, slot, Uint8Array.of(1))
    const root1 = await state.getStateRoot()
    const snap1 = await state.getStateSnapshot()

    await state.putStorage(address, slot, Uint8Array.of(2))
    const root2 = await state.getStateRoot()

    assert.deepEqual(await state.originalStorageCache.get(address, slot), Uint8Array.of(2))
    await state.setStateRoot(root1)
    assert.deepEqual(await state.originalStorageCache.get(address, slot), Uint8Array.of(1))

    await state.setStateRoot(root2)
    assert.deepEqual(await state.originalStorageCache.get(address, slot), Uint8Array.of(2))
    await state.setStateSnapshot(snap1)
    assert.deepEqual(await state.originalStorageCache.get(address, slot), Uint8Array.of(1))

    const source = state.shallowCopy(false)
    await source.putStorage(address, slot, Uint8Array.of(3))
    await source.flush()
    await state.adoptState(source)
    assert.deepEqual(await state.originalStorageCache.get(address, slot), Uint8Array.of(3))

    await state.checkpoint()
    await state.putStorage(address, slot, Uint8Array.of(4))
    assert.deepEqual(await state.originalStorageCache.get(address, slot), Uint8Array.of(3))
    vi.spyOn(state['_caches']!.code!, 'pendingWrites').mockImplementationOnce(() => {
      throw new Error('flush boom')
    })
    try {
      await state.revert()
      assert.fail('expected revert flush error')
    } catch (error) {
      assert.include((error as Error).message, 'flush boom')
    }
    assert.strictEqual(state.originalStorageCache['map'].size, 0)
  })

  it('clears originalStorageCache on RPCStateManager outermost commit and revert', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x05' }), { status: 200 }),
      )
    try {
      const rpc = new RPCStateManager({ provider: 'http://127.0.0.1:0', blockTag: 1n })
      await rpc.checkpoint()
      assert.deepEqual(await rpc.originalStorageCache.get(address, slot), Uint8Array.of(5))
      await rpc.putStorage(address, slot, Uint8Array.of(6))
      await rpc.commit()
      assert.strictEqual(rpc.originalStorageCache['map'].size, 0)

      await rpc.checkpoint()
      assert.deepEqual(await rpc.originalStorageCache.get(address, slot), Uint8Array.of(6))
      await rpc.revert()
      assert.strictEqual(rpc.originalStorageCache['map'].size, 0)
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('clears code and storage on RPCStateManager.putAccount(undefined) and rejects unmatched commit/revert', async () => {
    const rpc = new RPCStateManager({ provider: 'http://127.0.0.1:0', blockTag: 1n })
    const code = Uint8Array.of(0x60, 0x01)

    await rpc.putAccount(address, new Account(1n, 10n))
    await rpc.putCode(address, code)
    await rpc.putStorage(address, slot, Uint8Array.of(9))
    assert.deepEqual(await rpc.getCode(address), code)
    assert.deepEqual(await rpc.getStorage(address, slot), Uint8Array.of(9))

    await rpc.putAccount(address, undefined)
    assert.isUndefined(await rpc.getAccount(address))
    assert.deepEqual(await rpc.getCode(address), new Uint8Array(0))
    assert.deepEqual(await rpc.getStorage(address, slot), new Uint8Array(0))

    try {
      await rpc.commit()
      assert.fail('expected commit without checkpoint to reject')
    } catch (error) {
      assert.include((error as Error).message, 'Attempted to commit when not checkpointed')
    }
    try {
      await rpc.revert()
      assert.fail('expected revert without checkpoint to reject')
    } catch (error) {
      assert.include((error as Error).message, 'Attempted to revert when not checkpointed')
    }
  })
})
