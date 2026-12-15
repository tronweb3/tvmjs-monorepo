import { MerklePatriciaTrie } from '@tvmjs/mpt'
import { Account, Address, bytesToBigInt } from '@tvmjs/util'
import { assert, describe, expect, it, vi } from 'vitest'

import { CacheType, Caches, MerkleStateManager } from '../src/index.ts'

const address = new Address(new Uint8Array(20).fill(1))
const otherAddress = new Address(new Uint8Array(20).fill(2))
const oldSlot = new Uint8Array(32)
oldSlot[31] = 1
const newSlot = new Uint8Array(32)
const oldCode = Uint8Array.of(0x60, 1, 0)

describe.each([undefined, CacheType.ORDERED_MAP, CacheType.LRU])(
  'Merkle account storage lifecycle with cache type %s',
  (type) => {
    describe.each([false, true])('storage key prefixes enabled: %s', (prefixStorageTrieKeys) => {
      async function seedOtherAccount(state: MerkleStateManager) {
        await state.putAccount(otherAddress, new Account(0n, 6n))
        await state.putStorage(otherAddress, oldSlot, Uint8Array.of(6))
      }

      async function setup(persist = true) {
        const trie = new MerklePatriciaTrie({ useKeyHashing: true })
        const caches =
          type === undefined
            ? undefined
            : new Caches({ account: { type }, code: { type }, storage: { type } })
        const state = new MerkleStateManager({ trie, caches, prefixStorageTrieKeys })
        await state.putAccount(address, new Account(0n, 5n))
        await state.putCode(address, oldCode)
        await state.putStorage(address, oldSlot, Uint8Array.of(5))
        await seedOtherAccount(state)
        if (persist) await state.flush()
        return { state, trie }
      }

      async function freshRoot(withNewStorage = false) {
        const state = new MerkleStateManager({ prefixStorageTrieKeys })
        await seedOtherAccount(state)
        await state.putAccount(address, new Account(0n, 11n))
        if (withNewStorage) {
          await state.putStorage(address, newSlot, Uint8Array.of(9))
        }
        return state.getStateRoot()
      }

      it.each(['put', 'del'] as const)(
        'rejects with the storage trie %s error and permits retry',
        async (method) => {
          const { state } = await setup()
          const storage = state['_getStorageTrie'](address)
          const error = new Error('storage write failed')
          vi.spyOn(storage, method).mockRejectedValueOnce(error)
          const value = method === 'put' ? Uint8Array.of(9) : new Uint8Array()

          await expect(state.putStorage(address, oldSlot, value)).rejects.toBe(error)
          assert.deepEqual(await state.getStorage(address, oldSlot), Uint8Array.of(5))
          await state.putStorage(address, oldSlot, value)
          assert.deepEqual(await state.getStorage(address, oldSlot), value)
        },
      )

      it.each(['putStorage', 'clearStorage'] as const)(
        'preserves storage when saving the account fails during %s',
        async (method) => {
          const { state, trie } = await setup()
          const root = await state.getStateRoot()
          const error = new Error('account save failed')
          const cache = state['_caches']?.account
          if (cache) {
            vi.spyOn(cache, 'put').mockImplementationOnce(() => {
              throw error
            })
          } else {
            vi.spyOn(trie, 'put').mockRejectedValueOnce(error)
          }
          const value = method === 'putStorage' ? Uint8Array.of(9) : new Uint8Array()
          const write = () =>
            method === 'putStorage'
              ? state.putStorage(address, oldSlot, value)
              : state.clearStorage(address)

          await expect(write()).rejects.toBe(error)
          assert.deepEqual(await state.getStateRoot(), root)
          state.clearCaches()
          assert.deepEqual(await state.getStorage(address, oldSlot), Uint8Array.of(5))
          await write()
          await state.flush()
          const reader = new MerkleStateManager({ trie, prefixStorageTrieKeys })
          assert.deepEqual(await reader.getStorage(address, oldSlot), value)
        },
      )

      it('invalidates cached slots and pending slot writes when putAccount replaces the storage root', async () => {
        const { state, trie } = await setup()
        await state.putStorage(address, oldSlot, Uint8Array.of(42))
        assert.strictEqual(bytesToBigInt(await state.getStorage(address, oldSlot)), 42n)

        await state.putAccount(address, new Account(0n, 11n))

        assert.strictEqual(bytesToBigInt(await state.getStorage(address, oldSlot)), 0n)
        assert.deepEqual(await state.getStateRoot(), await freshRoot())
        state.clearCaches()
        const reader = new MerkleStateManager({ trie, prefixStorageTrieKeys })
        assert.strictEqual(bytesToBigInt(await reader.getStorage(address, oldSlot)), 0n)
      })

      it('retains slot values if saving a replacement account fails', async () => {
        const { state } = await setup()
        const error = new Error('account replacement failed')
        const replacement = new Account(0n, 11n)
        vi.spyOn(replacement, 'serialize').mockImplementationOnce(() => {
          throw error
        })

        await expect(state.putAccount(address, replacement)).rejects.toBe(error)
        assert.strictEqual(bytesToBigInt(await state.getStorage(address, oldSlot)), 5n)

        await state.putAccount(address, new Account(0n, 11n))
        assert.strictEqual(bytesToBigInt(await state.getStorage(address, oldSlot)), 0n)
      })

      it('clears pending storage and code when deleting via putAccount', async () => {
        const { state, trie } = await setup(false)
        await state.putAccount(address, undefined)
        await state.flush()

        assert.isUndefined(await state.getAccount(address))
        const reader = new MerkleStateManager({ trie, prefixStorageTrieKeys })
        assert.isUndefined(await reader.getAccount(address))
        assert.strictEqual(bytesToBigInt(await reader.getStorage(otherAddress, oldSlot)), 6n)
      })

      it.each([false, true])(
        'handles root replacement after cached tries are lost on nested revert (commit: %s)',
        async (commit) => {
          const { state, trie } = await setup()
          const root = await state.getStateRoot()
          await state.checkpoint()
          await state.putStorage(address, oldSlot, Uint8Array.of(42))
          await state.checkpoint()
          await state.revert()
          assert.strictEqual(bytesToBigInt(await state.getStorage(address, oldSlot)), 42n)

          await state.putAccount(address, new Account(0n, 11n))
          assert.strictEqual(bytesToBigInt(await state.getStorage(address, oldSlot)), 0n)
          if (commit) await state.commit()
          else await state.revert()

          assert.deepEqual(await state.getStateRoot(), commit ? await freshRoot() : root)
          const reader = new MerkleStateManager({ trie, prefixStorageTrieKeys })
          for (const view of [state, reader]) {
            assert.strictEqual(
              bytesToBigInt(await view.getStorage(address, oldSlot)),
              commit ? 0n : 5n,
            )
          }
        },
      )

      it.each([false, true])(
        'does not read storage from a deleted account after recreation (persisted: %s)',
        async (persist) => {
          const { state } = await setup(persist)
          await state.deleteAccount(address)
          await state.putAccount(address, new Account(0n, 11n))

          assert.strictEqual(bytesToBigInt(await state.getStorage(address, oldSlot)), 0n)
          assert.deepEqual(await state.getCode(address), new Uint8Array())
          assert.strictEqual(bytesToBigInt(await state.getStorage(otherAddress, oldSlot)), 6n)
          assert.deepEqual(await state.getStateRoot(), await freshRoot())
        },
      )

      it('does not persist old slots when the recreated account writes new storage', async () => {
        const { state, trie } = await setup()
        await state.checkpoint()
        await state.deleteAccount(address)
        await state.putAccount(address, new Account(0n, 11n))
        await state.putStorage(address, newSlot, Uint8Array.of(9))
        await state.commit()

        assert.deepEqual(await state.getStateRoot(), await freshRoot(true))
        state.clearCaches()
        const reader = new MerkleStateManager({ trie, prefixStorageTrieKeys })
        for (const view of [state, reader]) {
          assert.strictEqual(bytesToBigInt(await view.getStorage(address, oldSlot)), 0n)
          assert.strictEqual(bytesToBigInt(await view.getStorage(address, newSlot)), 9n)
          assert.strictEqual((await view.getAccount(address))?.balance, 11n)
          assert.deepEqual(await view.getCode(address), new Uint8Array())
          assert.strictEqual(bytesToBigInt(await view.getStorage(otherAddress, oldSlot)), 6n)
        }
      })

      it('keeps the rebuilt state root unchanged across reads and an empty checkpoint revert', async () => {
        const { state } = await setup()
        await state.deleteAccount(address)
        await state.putAccount(address, new Account(0n, 11n))
        const expected = await freshRoot()
        assert.deepEqual(await state.getStateRoot(), expected)

        assert.strictEqual(bytesToBigInt(await state.getStorage(address, newSlot)), 0n)
        assert.deepEqual(await state.getStateRoot(), expected)
        await state.checkpoint()
        await state.revert()

        assert.deepEqual(await state.getStateRoot(), expected)
        assert.strictEqual(bytesToBigInt(await state.getStorage(address, oldSlot)), 0n)
      })

      it('restores the original account and storage when deletion and recreation are reverted', async () => {
        const { state, trie } = await setup()
        const root = await state.getStateRoot()
        await state.checkpoint()
        await state.checkpoint()
        await state.deleteAccount(address)
        await state.putAccount(address, new Account(0n, 11n))
        await state.putStorage(address, newSlot, Uint8Array.of(9))
        await state.flush()
        await state.commit()
        await state.revert()

        assert.deepEqual(await state.getStateRoot(), root)
        const reader = new MerkleStateManager({ trie, prefixStorageTrieKeys })
        for (const view of [state, reader]) {
          assert.strictEqual((await view.getAccount(address))?.balance, 5n)
          assert.deepEqual(await view.getCode(address), oldCode)
          assert.strictEqual(bytesToBigInt(await view.getStorage(address, oldSlot)), 5n)
          assert.strictEqual(bytesToBigInt(await view.getStorage(address, newSlot)), 0n)
          assert.strictEqual(bytesToBigInt(await view.getStorage(otherAddress, oldSlot)), 6n)
        }
      })
    })
  },
)
