import { Account, Address, bytesToHex, hexToBytes } from '@tvmjs/util'
import { assert, describe, expect, it } from 'vitest'

import {
  Caches,
  MerkleStateManager,
  addMerkleStateProofData,
  addMerkleStateStorageProof,
  fromMerkleStateProof,
  getMerkleStateProof,
  verifyMerkleStateProof,
} from '../src/index.ts'

import type { MapDB } from '@tvmjs/util'

const address = new Address(new Uint8Array(20).fill(1))
const otherAddress = new Address(new Uint8Array(20).fill(2))
const absentAddress = new Address(new Uint8Array(20).fill(3))
const slots = [new Uint8Array(32), new Uint8Array(32).fill(1)]
const values = [hexToBytes('0xdeadbeef'), hexToBytes('0xabcd')]

async function fixture() {
  const source = new MerkleStateManager()
  await source.putAccount(address, new Account(1n, 10n))
  await source.putAccount(otherAddress, new Account(2n, 20n))
  for (const [index, slot] of slots.entries()) {
    await source.putStorage(otherAddress, slot, values[index])
  }
  const accountProof = await getMerkleStateProof(source, address)
  const storageProof = await getMerkleStateProof(source, otherAddress, slots)
  const absentProof = await getMerkleStateProof(source, absentAddress)
  const forged = {
    ...accountProof,
    storageHash: storageProof.storageHash,
    storageProof: storageProof.storageProof,
  }
  return { source, accountProof, storageProof, absentProof, forged }
}

function snapshot(state: MerkleStateManager) {
  const db = state['_trie'].database().db as MapDB<string, Uint8Array>
  return {
    root: state['_trie'].root().slice(),
    nodes: new Map(db._database),
    storageRoots: Object.fromEntries(
      Object.entries(state['_storageTries']).map(([key, trie]) => [key, bytesToHex(trie.root())]),
    ),
  }
}

for (const prefixStorageTrieKeys of [false, true]) {
  for (const cached of [false, true]) {
    describe(`safe proof import (storage prefix=${prefixStorageTrieKeys}, caches=${cached})`, () => {
      function options() {
        return { prefixStorageTrieKeys, caches: cached ? new Caches() : undefined }
      }

      it('rejects another account storage root when constructing a state manager', async () => {
        const { forged } = await fixture()
        await expect(fromMerkleStateProof(forged, true, options())).rejects.toThrow(/storageHash/)
      })

      it('rejects another account storage root without changing an existing state manager', async () => {
        const { accountProof, forged } = await fixture()
        const state = await fromMerkleStateProof(accountProof, true, options())
        assert.deepEqual(await state.getStorage(address, slots[0]), new Uint8Array())
        const before = snapshot(state)

        await expect(addMerkleStateProofData(state, forged, true)).rejects.toThrow(/storageHash/)

        assert.deepEqual(snapshot(state), before)
        assert.deepEqual(await state.getStorage(address, slots[0]), new Uint8Array())
        assert.strictEqual((await state.getAccount(address))!.balance, 10n)
      })

      it('binds the direct storage importer to the authenticated account', async () => {
        const { accountProof, storageProof } = await fixture()
        const state = await fromMerkleStateProof(accountProof, true, options())
        const before = snapshot(state)

        await expect(
          addMerkleStateStorageProof(
            state,
            storageProof.storageProof,
            storageProof.storageHash,
            address,
            true,
          ),
        ).rejects.toThrow(/storageHash/)

        assert.deepEqual(snapshot(state), before)
      })

      it.each(['add', 'construct'] as const)(
        'validates the whole batch before importing any nodes (%s)',
        async (entry) => {
          const { source, storageProof, forged } = await fixture()
          const state = new MerkleStateManager(options())
          state['_trie'].root(await source.getStateRoot())
          const before = snapshot(state)
          const batch = [storageProof, forged]

          await expect(
            entry === 'add'
              ? addMerkleStateProofData(state, batch, true)
              : fromMerkleStateProof(batch, true, { ...options(), trie: state['_trie'] }),
          ).rejects.toThrow(/storageHash/)

          assert.deepEqual(snapshot(state), before)
        },
      )

      it('rejects a later invalid storage proof without importing earlier valid slots', async () => {
        const { source, accountProof, storageProof } = await fixture()
        const state = await fromMerkleStateProof(accountProof, true, options())
        await addMerkleStateProofData(state, { ...storageProof, storageProof: [] }, true)
        const before = snapshot(state)
        const invalid = [
          storageProof.storageProof[0],
          { ...storageProof.storageProof[1], value: '0xff' as const },
        ]

        await expect(
          addMerkleStateStorageProof(state, invalid, storageProof.storageHash, otherAddress, true),
        ).rejects.toThrow(/does not match storage/)

        assert.deepEqual(snapshot(state), before)
        assert.deepEqual(state['_trie'].root(), await source.getStateRoot())
      })

      it('imports valid accounts and storage slots through all entry points', async () => {
        const { accountProof, storageProof, absentProof } = await fixture()
        const state = await fromMerkleStateProof(
          [accountProof, storageProof, absentProof],
          true,
          options(),
        )
        assert.strictEqual((await state.getAccount(address))!.nonce, 1n)
        assert.strictEqual((await state.getAccount(otherAddress))!.balance, 20n)
        assert.isUndefined(await state.getAccount(absentAddress))
        for (const [index, slot] of slots.entries()) {
          assert.deepEqual(await state.getStorage(address, slot), new Uint8Array())
          assert.deepEqual(await state.getStorage(otherAddress, slot), values[index])
        }

        const partial = await fromMerkleStateProof(accountProof, true, options())
        await addMerkleStateProofData(partial, { ...storageProof, storageProof: [] }, true)
        await addMerkleStateStorageProof(
          partial,
          storageProof.storageProof,
          storageProof.storageHash,
          otherAddress,
          true,
        )
        for (const [index, slot] of slots.entries()) {
          assert.deepEqual(await partial.getStorage(otherAddress, slot), values[index])
        }
      })

      it('accepts empty storage proofs for existing accounts', async () => {
        const { source } = await fixture()
        const proof = await getMerkleStateProof(source, address, slots)
        const state = await fromMerkleStateProof(proof, true, options())
        assert.isTrue(await verifyMerkleStateProof(state, proof))
        for (const slot of slots)
          assert.deepEqual(await state.getStorage(address, slot), new Uint8Array())
      })

      it('rejects storage entries for an authenticated nonexistent account', async () => {
        const { absentProof, storageProof } = await fixture()
        const proof = { ...absentProof, storageProof: storageProof.storageProof }
        await expect(fromMerkleStateProof(proof, true, options())).rejects.toThrow(
          /nonexistent account/,
        )
      })

      it('does not treat a missing account path as proof of nonexistence', async () => {
        const { source } = await fixture()
        const state = new MerkleStateManager(options())
        state['_trie'].root(await source.getStateRoot())
        const before = snapshot(state)
        await expect(
          addMerkleStateStorageProof(
            state,
            [],
            bytesToHex(state['_trie'].EMPTY_TRIE_ROOT),
            absentAddress,
            true,
          ),
        ).rejects.toThrow(/Missing node/)
        assert.deepEqual(snapshot(state), before)
      })
    })
  }
}

it('does not authenticate storage roots from pending cached account changes', async () => {
  const { accountProof, storageProof } = await fixture()
  const state = await fromMerkleStateProof(accountProof, true, { caches: new Caches() })
  const account = (await state.getAccount(address))!
  account.storageRoot = hexToBytes(storageProof.storageHash)
  await state.putAccount(address, account)
  const before = snapshot(state)

  await expect(
    addMerkleStateStorageProof(
      state,
      storageProof.storageProof,
      storageProof.storageHash,
      address,
      true,
    ),
  ).rejects.toThrow(/storageHash/)

  assert.deepEqual(snapshot(state), before)
  assert.deepEqual((await state.getAccount(address))!.storageRoot, account.storageRoot)
})

it('preserves the explicit unsafe storage import behavior', async () => {
  const { forged } = await fixture()
  const state = await fromMerkleStateProof(forged, false)
  assert.deepEqual(await state.getStorage(address, slots[0]), values[0])
})

it('applies safe=false consistently to every proof in a batch', async () => {
  const { source, accountProof } = await fixture()
  await source.putAccount(address, new Account(3n, 99n))
  const laterProof = await getMerkleStateProof(source, address)
  const state = await fromMerkleStateProof([accountProof, laterProof], false)
  assert.strictEqual((await state.getAccount(address))!.balance, 10n)
  await state.setStateRoot(await source.getStateRoot())
  assert.strictEqual((await state.getAccount(address))!.balance, 99n)
})

it('invalidates clean negative account and storage cache entries after proof nodes arrive', async () => {
  const { accountProof, storageProof } = await fixture()
  const accountState = await fromMerkleStateProof(accountProof, true, { caches: new Caches() })

  // The partial trie is missing the other account path, so the default MPT
  // read returns null and creates a clean negative cache entry.
  assert.isUndefined(await accountState.getAccount(otherAddress))
  await addMerkleStateProofData(accountState, storageProof, true)
  assert.strictEqual((await accountState.getAccount(otherAddress))?.balance, 20n)

  const partialStorage = {
    ...storageProof,
    storageProof: [],
  }
  const storageState = await fromMerkleStateProof(partialStorage, true, { caches: new Caches() })
  assert.deepEqual(await storageState.getStorage(otherAddress, slots[0]), new Uint8Array())
  await addMerkleStateStorageProof(
    storageState,
    storageProof.storageProof,
    storageProof.storageHash,
    otherAddress,
    true,
  )
  assert.deepEqual(await storageState.getStorage(otherAddress, slots[0]), values[0])
})

it('serializes proof imports with state-root transitions', async () => {
  const { accountProof, storageProof } = await fixture()
  const state = await fromMerkleStateProof(accountProof, true, { caches: new Caches() })
  const before = snapshot(state)
  let enter!: () => void
  let release!: () => void
  const entered = new Promise<void>((resolve) => {
    enter = resolve
  })
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  const holdingLock = state['_withStateLock'](async () => {
    enter()
    await blocked
  })
  await entered

  let importFinished = false
  const importing = addMerkleStateProofData(state, storageProof, true).then(() => {
    importFinished = true
  })
  const switchingRoot = state.setStateRoot(state['_trie'].EMPTY_TRIE_ROOT)
  await Promise.resolve()

  assert.isFalse(importFinished)
  assert.deepEqual(snapshot(state), before)
  release()
  await Promise.all([holdingLock, importing, switchingRoot])
  assert.deepEqual(await state.getStateRoot(), state['_trie'].EMPTY_TRIE_ROOT)
})

it('serializes direct storage-proof imports with state operations', async () => {
  const { storageProof } = await fixture()
  const state = await fromMerkleStateProof(storageProof, true, { caches: new Caches() })
  const before = snapshot(state)
  let enter!: () => void
  let release!: () => void
  const entered = new Promise<void>((resolve) => {
    enter = resolve
  })
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  const holdingLock = state['_withStateLock'](async () => {
    enter()
    await blocked
  })
  await entered

  let importFinished = false
  const importing = addMerkleStateStorageProof(
    state,
    storageProof.storageProof,
    storageProof.storageHash,
    otherAddress,
    true,
  ).then(() => {
    importFinished = true
  })
  await Promise.resolve()

  assert.isFalse(importFinished)
  assert.deepEqual(snapshot(state), before)
  release()
  await Promise.all([holdingLock, importing])
})

it('does not rewind a dirty storage trie when importing a safe storage proof', async () => {
  const { storageProof } = await fixture()
  const state = await fromMerkleStateProof(storageProof, true, { caches: new Caches() })
  await state.clearStorage(otherAddress)
  await addMerkleStateStorageProof(
    state,
    storageProof.storageProof,
    storageProof.storageHash,
    otherAddress,
    true,
  )
  assert.deepEqual(await state.getStorage(otherAddress, slots[0]), new Uint8Array())
  await state.putStorage(otherAddress, slots[1], values[1])
  await state.flush()
  state.clearCaches()
  assert.deepEqual(await state.getStorage(otherAddress, slots[0]), new Uint8Array())
  assert.deepEqual(await state.getStorage(otherAddress, slots[1]), values[1])
})

describe('originalStorageCache preservation across storage proof imports', () => {
  for (const cached of [false, true]) {
    it(`preserves pre-tx original storage across cross-slot, same-slot, and nested checkpoints (caches=${cached})`, async () => {
      const { source } = await fixture()
      const emptySlot = new Uint8Array(32).fill(2)
      const fullProof = await getMerkleStateProof(source, otherAddress, [
        slots[0],
        slots[1],
        emptySlot,
      ])
      // Start with proof for slots[0] and emptySlot already present, but slots[1] omitted.
      const initialProof = {
        ...fullProof,
        storageProof: [fullProof.storageProof[0], fullProof.storageProof[2]],
      }
      const state = await fromMerkleStateProof(initialProof, true, {
        caches: cached ? new Caches() : undefined,
      })

      await state.checkpoint()
      // Cache authoritative original values before writes (both non-empty and proven-empty).
      assert.deepEqual(await state.originalStorageCache.get(otherAddress, slots[0]), values[0])
      assert.deepEqual(
        await state.originalStorageCache.get(otherAddress, emptySlot),
        new Uint8Array(),
      )

      const updated0 = Uint8Array.of(9)
      const updatedEmpty = Uint8Array.of(0x42)
      await state.putStorage(otherAddress, slots[0], updated0)
      await state.putStorage(otherAddress, emptySlot, updatedEmpty)

      let proofForImport = fullProof
      if (!cached) {
        // In uncached mode, putStorage already advanced otherAddress's storageRoot in _trie.
        // Mirror the same writes on source so safe=true authenticates against the current root.
        await source.putStorage(otherAddress, slots[0], updated0)
        await source.putStorage(otherAddress, emptySlot, updatedEmpty)
        proofForImport = await getMerkleStateProof(source, otherAddress, [
          slots[0],
          slots[1],
          emptySlot,
        ])
      }

      // 1) Cross-slot proof import (slots[1]) must preserve original values of slots[0] and emptySlot.
      await addMerkleStateStorageProof(
        state,
        [proofForImport.storageProof[1]],
        proofForImport.storageHash,
        otherAddress,
        true,
      )
      assert.deepEqual(await state.getStorage(otherAddress, slots[0]), updated0)
      assert.deepEqual(await state.originalStorageCache.get(otherAddress, slots[0]), values[0])
      assert.deepEqual(await state.getStorage(otherAddress, emptySlot), updatedEmpty)
      assert.deepEqual(
        await state.originalStorageCache.get(otherAddress, emptySlot),
        new Uint8Array(),
      )
      assert.deepEqual(await state.originalStorageCache.get(otherAddress, slots[1]), values[1])

      // 2) Nested checkpoint + same-slot proof re-import must still preserve pre-tx original values.
      await state.checkpoint()
      await addMerkleStateStorageProof(
        state,
        [proofForImport.storageProof[0], proofForImport.storageProof[2]],
        proofForImport.storageHash,
        otherAddress,
        true,
      )
      assert.deepEqual(await state.originalStorageCache.get(otherAddress, slots[0]), values[0])
      assert.deepEqual(
        await state.originalStorageCache.get(otherAddress, emptySlot),
        new Uint8Array(),
      )
      await state.putStorage(otherAddress, slots[0], Uint8Array.of(0x0b))
      await state.revert()
      assert.deepEqual(await state.getStorage(otherAddress, slots[0]), updated0)
      assert.deepEqual(await state.originalStorageCache.get(otherAddress, slots[0]), values[0])

      // Outer commit clears originalStorageCache; subsequent read reflects committed state.
      await state.commit()
      assert.deepEqual(await state.originalStorageCache.get(otherAddress, slots[0]), updated0)
      assert.deepEqual(await state.originalStorageCache.get(otherAddress, emptySlot), updatedEmpty)
    })

    it(`upgrades missing-node provisional originalStorageCache entries when proof nodes arrive (caches=${cached})`, async () => {
      const { storageProof } = await fixture()
      const partialStorage = {
        ...storageProof,
        storageProof: [],
      }
      const state = await fromMerkleStateProof(partialStorage, true, {
        caches: cached ? new Caches() : undefined,
      })

      await state.checkpoint()
      // Both getStorage() and originalStorageCache.get() observe missing proof nodes -> empty placeholder.
      assert.deepEqual(await state.getStorage(otherAddress, slots[0]), new Uint8Array())
      assert.deepEqual(
        await state.originalStorageCache.get(otherAddress, slots[0]),
        new Uint8Array(),
      )

      // Import only slots[0]'s proof first; slots[0] upgrades to its proven pre-state value.
      await addMerkleStateStorageProof(
        state,
        [storageProof.storageProof[0]],
        storageProof.storageHash,
        otherAddress,
        true,
      )
      assert.deepEqual(await state.originalStorageCache.get(otherAddress, slots[0]), values[0])
      assert.deepEqual(await state.getStorage(otherAddress, slots[0]), values[0])

      // Now mutate slots[0] and read missing slots[1] before importing slots[1].
      await state.putStorage(otherAddress, slots[0], Uint8Array.of(0x55))
      assert.deepEqual(
        await state.originalStorageCache.get(otherAddress, slots[1]),
        new Uint8Array(),
      )
      if (cached) {
        await addMerkleStateStorageProof(
          state,
          [storageProof.storageProof[1]],
          storageProof.storageHash,
          otherAddress,
          true,
        )
        assert.deepEqual(await state.originalStorageCache.get(otherAddress, slots[0]), values[0])
        assert.deepEqual(await state.originalStorageCache.get(otherAddress, slots[1]), values[1])
      }
      await state.revert()
    })
  }
})
