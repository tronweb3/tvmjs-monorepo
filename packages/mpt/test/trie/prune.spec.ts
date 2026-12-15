import {
  KECCAK256_RLP,
  MapDB,
  ValueEncoding,
  equalsBytes,
  hexToBytes,
  randomBytes,
  utf8ToBytes,
} from '@tvmjs/util'
import { assert, describe, expect, it, vi } from 'vitest'

import { MerklePatriciaTrie, createMPT, isRawMPTNode } from '../../src/index.ts'

import type { PrefixedHexString } from '@tvmjs/util'
import type { BranchMPTNode } from '../../src/index.ts'

describe('Pruned trie tests', () => {
  describe.each([0, 100])('pruning failure recovery with DB cache %s', (cacheSize) => {
    for (const operation of ['update', 'delete', 'sole-leaf delete'] as const) {
      it.each(['root persistence', 'pruning'] as const)(
        `keeps the published root readable after ${operation} fails during %s`,
        async (failurePhase) => {
          const db = new MapDB<string, string | Uint8Array>()
          const options = { db, cacheSize, useRootPersistence: true, useNodePruning: true }
          const trie = await createMPT(options)
          const key = Uint8Array.of(0x10)
          const otherKey = Uint8Array.of(0x20)
          const oldValue = new Uint8Array(32).fill(1)
          const newValue = new Uint8Array(32).fill(2)
          await trie.put(key, oldValue)
          if (operation !== 'sole-leaf delete') await trie.put(otherKey, oldValue)
          const oldRoot = trie.root().slice()
          const failure = new Error(`${failurePhase} failed`)
          const batch = db.batch.bind(db)
          const batchSpy = vi.spyOn(db, 'batch').mockImplementation(async (ops) => {
            if (failurePhase === 'pruning' && ops.some((op) => op.type === 'del')) throw failure
            return batch(ops)
          })
          const putSpy =
            failurePhase === 'root persistence'
              ? vi.spyOn(db, 'put').mockRejectedValueOnce(failure)
              : undefined

          try {
            const write = operation === 'update' ? trie.put(key, newValue) : trie.del(key)
            await expect(write).rejects.toBe(failure)
            const deletes = batchSpy.mock.calls.some(([ops]) => ops.some((op) => op.type === 'del'))
            assert.strictEqual(deletes, failurePhase === 'pruning')
          } finally {
            putSpy?.mockRestore()
            batchSpy.mockRestore()
          }

          const reopened = await createMPT(options)
          assert.deepEqual(
            reopened.root(),
            failurePhase === 'root persistence' ? oldRoot : trie.root(),
          )
          const expected =
            failurePhase === 'root persistence'
              ? oldValue
              : operation === 'update'
                ? newValue
                : null
          assert.deepEqual(await reopened.get(key, true), expected)
          if (operation !== 'sole-leaf delete') {
            assert.deepEqual(await reopened.get(otherKey, true), oldValue)
          }
        },
      )
    }
  })

  it('distinguishes an empty trie from a missing referenced node on deletion', async () => {
    const trie = new MerklePatriciaTrie()
    const key = Uint8Array.of(1)
    await trie.del(key)
    await trie.put(key, key)
    const partial = new MerklePatriciaTrie({ root: trie.root() })
    await expect(partial.del(key)).rejects.toThrow('Missing node in DB')
  })

  it.each([
    [false, false, false],
    [false, false, true],
    [false, true, false],
    [false, true, true],
    [true, false, false],
    [true, false, true],
    [true, true, false],
    [true, true, true],
  ])(
    'rebuilds copied DAG tracking in a changed prefix with the same root, empty=%s, checkpoints=%s, hashing=%s',
    async (empty, includeCheckpoints, useKeyHashing) => {
      const db = new MapDB<string, string | Uint8Array>()
      const options = {
        db,
        valueEncoding: ValueEncoding.Bytes,
        useNodePruning: true,
        useKeyHashing,
      }
      const source = new MerklePatriciaTrie({ ...options, keyPrefix: hexToBytes('0xaa') })
      const target = new MerklePatriciaTrie({ ...options, keyPrefix: hexToBytes('0xbb') })
      const a = hexToBytes('0x1010')
      const b = hexToBytes('0x2010')
      const value = new Uint8Array(32).fill(1)
      if (!empty) {
        for (const key of [a, b]) {
          await source.put(key, value)
          await target.put(key, value)
        }
      }
      const sourceRoot = source.root().slice()
      source.checkpoint()
      const copy = source.shallowCopy(includeCheckpoints, { keyPrefix: hexToBytes('0xbb') })
      copy.root(sourceRoot)
      assert.isFalse(copy['_dagTrackingComplete'])
      assert.strictEqual(copy['_activeNodeHashes']!.size, 0)
      assert.strictEqual(copy['_sharedNodeHashes']!.size, 0)
      copy.checkpoint()
      await copy.put(a, new Uint8Array(32).fill(2))
      await copy.revert()
      assert.deepEqual(copy.root(), sourceRoot)
      await copy.put(a, new Uint8Array(32).fill(3))
      if (includeCheckpoints) await copy.commit()
      assert.deepEqual(await copy.get(a, true), new Uint8Array(32).fill(3))
      if (!empty) assert.deepEqual(await copy.get(b, true), value)
      assert.deepEqual(await source.get(a), empty ? null : value)
      assert.deepEqual(source.root(), sourceRoot)
      assert.isTrue(await copy.verifyPrunedIntegrity())
      assert.isTrue(await source.verifyPrunedIntegrity())
      await source.revert()
    },
  )

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    'isolates integrity checks for nested DB prefixes, key hashing=%s, root persistence=%s',
    async (useKeyHashing, useRootPersistence) => {
      const db = new MapDB<string | Uint8Array, string | Uint8Array>()
      const options = { db, useNodePruning: true, useKeyHashing, useRootPersistence }
      const parent = new MerklePatriciaTrie({ ...options, keyPrefix: hexToBytes('0xaa') })
      const child = new MerklePatriciaTrie({ ...options, keyPrefix: hexToBytes('0xaabb') })
      const key = hexToBytes('0x1020')
      const value = new Uint8Array(32).fill(1)
      await parent.put(key, value)
      await child.put(key, new Uint8Array(32).fill(2))
      parent.checkpoint()
      await parent.put(hexToBytes('0x1030'), value)
      parent.checkpoint()
      await parent.del(key)
      await parent.revert()
      await parent.commit()
      assert.isTrue(await parent.verifyPrunedIntegrity())
      assert.isTrue(await child.verifyPrunedIntegrity())
      assert.deepEqual(await parent.get(key, true), value)
      assert.deepEqual(await child.get(key, true), new Uint8Array(32).fill(2))
      await db.put(new Uint8Array([0xaa, ...new Uint8Array(32).fill(0xff)]), value)
      assert.isFalse(await parent.verifyPrunedIntegrity(), 'detects garbage in the exact namespace')
      assert.isTrue(await child.verifyPrunedIntegrity(), 'ignores garbage in its parent namespace')
    },
  )

  it.each(['initial', 'update', 'delete'])(
    'preserves root and DAG references after a failed %s node write',
    async (operation) => {
      const trie = new MerklePatriciaTrie({ useNodePruning: true })
      const a = new Uint8Array([0x10])
      const b = new Uint8Array([0x11])
      const c = new Uint8Array([0x20])
      const value = new Uint8Array(32).fill(1)
      if (operation !== 'initial') {
        await trie.put(a, value)
        await trie.put(b, new Uint8Array(32).fill(2))
        await trie.put(c, new Uint8Array(32).fill(3))
      }
      const root = trie.root().slice()
      const active = new Set(trie['_activeNodeHashes'])
      const shared = new Set(trie['_sharedNodeHashes'])
      const db = trie.database()
      const put = db.put.bind(db)
      const batch = db.batch.bind(db)
      if (operation === 'initial')
        db.put = async () => {
          throw new Error('node write failed')
        }
      else
        db.batch = async () => {
          throw new Error('node write failed')
        }
      const write = () =>
        operation === 'delete' ? trie.del(c) : trie.put(a, new Uint8Array(32).fill(4))
      await expect(write()).rejects.toThrow('node write failed')
      assert.deepEqual(trie.root(), root)
      assert.deepEqual(trie['_activeNodeHashes'], active)
      assert.deepEqual(trie['_sharedNodeHashes'], shared)
      db.put = put
      db.batch = batch
      await write()
      assert.isTrue(await trie.verifyPrunedIntegrity())
      if (operation !== 'initial')
        assert.deepEqual(await trie.get(b, true), new Uint8Array(32).fill(2))
    },
  )

  it.each([
    ['root', 1],
    ['extension', 1],
    ['branch', 1],
    ['root', 32],
    ['extension', 32],
    ['branch', 32],
  ] as const)(
    'reuses branch children during collapse, parent=%s, value length=%s',
    async (parent, length) => {
      const trie = new MerklePatriciaTrie({ useNodePruning: true })
      const key = (byte: number) =>
        parent === 'extension'
          ? new Uint8Array([0xaa, byte])
          : parent === 'branch'
            ? new Uint8Array([0x10 | (byte >> 4), (byte << 4) & 0xff])
            : new Uint8Array([byte])
      for (const [byte, value] of [
        [0x10, 1],
        [0x11, 2],
        [0x20, 3],
      ]) {
        await trie.put(key(byte), new Uint8Array(length).fill(value))
      }
      if (parent === 'branch')
        await trie.put(new Uint8Array([0x20, 0]), new Uint8Array(length).fill(5))
      await trie.del(key(0x20))
      assert.strictEqual(trie['_sharedNodeHashes']!.size, 0)
      const walk = trie.walkTrie.bind(trie)
      let walks = 0
      trie.walkTrie = async (...args) => {
        walks++
        return walk(...args)
      }
      await trie.put(key(0x10), new Uint8Array(length).fill(4))
      assert.strictEqual(walks, 1, 'only the changed key path needs walking')
      assert.deepEqual(await trie.get(key(0x11), true), new Uint8Array(length).fill(2))
      assert.isTrue(await trie.verifyPrunedIntegrity())
    },
  )

  it.each(['root', 'batch'])(
    'keeps DB and DAG checkpoints aligned after a %s write failure',
    async (failure) => {
      const trie = new MerklePatriciaTrie({ useNodePruning: true, useRootPersistence: true })
      const a = new Uint8Array([0x10])
      const b = new Uint8Array([0x20])
      const value = new Uint8Array(32).fill(1)
      await trie.put(a, value)
      const originalRoot = trie.root().slice()
      trie.checkpoint()
      await trie.put(b, value)
      const db = trie.database()
      const persistRoot = trie.persistRoot.bind(trie)
      const batch = db.db.batch.bind(db.db)
      if (failure === 'root')
        trie.persistRoot = async () => {
          throw new Error('root failure')
        }
      else
        db.db.batch = async () => {
          throw new Error('batch failure')
        }
      await expect(trie.commit()).rejects.toThrow(`${failure} failure`)
      assert.strictEqual(db.checkpoints.length, 1)
      assert.strictEqual(trie['_dagDeltaStack'].length, 1)
      trie.persistRoot = persistRoot
      db.db.batch = batch
      await trie.revert()
      assert.deepEqual(trie.root(), originalRoot)
      assert.strictEqual(trie['_dagDeltaStack'].length, 0)
      trie.checkpoint()
      await trie.put(b, new Uint8Array(32).fill(2))
      await trie.commit()
      assert.strictEqual(db.checkpoints.length, 0)
      assert.strictEqual(trie['_dagDeltaStack'].length, 0)
      const reopened = await createMPT({
        db: db.db,
        useNodePruning: true,
        useRootPersistence: true,
      })
      assert.deepEqual(reopened.root(), trie.root())
      assert.deepEqual(await reopened.get(a, true), value)
      assert.deepEqual(await reopened.get(b, true), new Uint8Array(32).fill(2))
    },
  )

  it('does not mark unchanged nodes as shared when an identical value is put again', async () => {
    const trie = new MerklePatriciaTrie({ useNodePruning: true })
    const key = hexToBytes('0x10112233')
    const value = new Uint8Array(32).fill(0x42)
    await trie.put(key, value)
    const root = trie.root().slice()
    await trie.put(key, value)
    assert.deepEqual(trie.root(), root)
    assert.strictEqual(trie['_sharedNodeHashes']!.size, 0)
    // A changed value can now prune the old node without a full DAG scan.
    const walk = trie.walkTrie.bind(trie)
    let walks = 0
    trie.walkTrie = async (...args) => {
      walks++
      return walk(...args)
    }
    await trie.put(key, new Uint8Array(32).fill(0x99))
    assert.strictEqual(walks, 1, 'only the key path is walked')
    assert.isTrue(await trie.verifyPrunedIntegrity())
  })

  it.each([false, true])(
    'verifies prefixed pruning after nested checkpoint rollback, useKeyHashing=%s',
    async (useKeyHashing) => {
      const trie = new MerklePatriciaTrie({
        useNodePruning: true,
        useKeyHashing,
        keyPrefix: new Uint8Array([0xaa, 0xbb]),
      })
      const a = hexToBytes('0x10112233')
      const b = hexToBytes('0x20112233')
      const c = hexToBytes('0x20112299')
      const value = new Uint8Array(32).fill(0x42)
      await trie.put(a, value)
      await trie.put(b, value)
      assert.isTrue(await trie.verifyPrunedIntegrity())
      trie.checkpoint()
      await trie.put(c, new Uint8Array(32).fill(0x99))
      trie.checkpoint()
      trie.root(trie.EMPTY_TRIE_ROOT)
      await trie.revert()
      await trie.del(hexToBytes('0x40112299'))
      await trie.revert()
      await trie.put(c, new Uint8Array(32).fill(0x99))
      assert.deepEqual(await trie.get(a, true), value)
      assert.deepEqual(await trie.get(b, true), value)
      assert.isTrue(await trie.verifyPrunedIntegrity())
      await trie.del(c)
      assert.isTrue(await trie.verifyPrunedIntegrity())
      // An unreachable node in this namespace must still be detected.
      await trie
        .database()
        .put(new Uint8Array([0xaa, 0xbb, ...new Uint8Array(32).fill(0xff)]), value)
      assert.isFalse(await trie.verifyPrunedIntegrity())
    },
  )

  it('should default to not prune the trie', async () => {
    const trie = new MerklePatriciaTrie()
    const key = utf8ToBytes('test')
    await trie.put(key, utf8ToBytes('1'))
    await trie.put(key, utf8ToBytes('2'))
    await trie.put(key, utf8ToBytes('3'))
    await trie.put(key, utf8ToBytes('4'))
    await trie.put(key, utf8ToBytes('5'))
    await trie.put(key, utf8ToBytes('6'))

    assert.strictEqual((trie['_db'].db as any)._database.size, 6, 'DB size correct')
  })

  it('should prune simple trie', async () => {
    const trie = new MerklePatriciaTrie({ useNodePruning: true })
    const key = utf8ToBytes('test')
    await trie.put(key, utf8ToBytes('1'))
    await trie.put(key, utf8ToBytes('2'))
    await trie.put(key, utf8ToBytes('3'))
    await trie.put(key, utf8ToBytes('4'))
    await trie.put(key, utf8ToBytes('5'))
    await trie.put(key, utf8ToBytes('6'))

    assert.strictEqual((trie['_db'].db as any)._database.size, 1, 'DB size correct')
  })

  it('should prune simple trie', async () => {
    const trie = new MerklePatriciaTrie({ useNodePruning: true })
    const key = utf8ToBytes('test')
    await trie.put(key, utf8ToBytes('1'))
    assert.strictEqual((trie['_db'].db as any)._database.size, 1, 'DB size correct')

    await trie.del(key)
    assert.strictEqual((trie['_db'].db as any)._database.size, 0, 'DB size correct')

    await trie.put(key, utf8ToBytes('1'))
    assert.strictEqual((trie['_db'].db as any)._database.size, 1, 'DB size correct')
  })

  it('should prune trie with depth = 2', async () => {
    const trie = new MerklePatriciaTrie({ useNodePruning: true })
    // Create a MerklePatriciaTrie with
    const keys = ['01', '02', '0103', '0104', '0105']
    const values = ['00', '02', '03', '04', '05']

    for (let i = 0; i < keys.length; i++) {
      await trie.put(hexToBytes(`0x${keys[i]}`), hexToBytes(`0x${values[i]}`))
    }
  })

  it('should not prune if the same value is put twice', async () => {
    const trie = new MerklePatriciaTrie()
    const key = utf8ToBytes('01')
    const value = utf8ToBytes('02')

    await trie.put(key, value)
    await trie.put(key, value)
    const reported = await trie.get(key)
    assert.isTrue(equalsBytes(reported!, value), 'value matches expected value')
  })

  it('should not throw if a key is either non-existent or deleted twice', async () => {
    const trie = new MerklePatriciaTrie()
    const key = utf8ToBytes('01')
    const value = utf8ToBytes('02')

    // key does not exist (empty trie)
    await trie.del(key)

    const key2 = utf8ToBytes('AA')
    const value2 = utf8ToBytes('ee')
    await trie.put(key2, value2)
    // key does not exist (non-empty trie)
    await trie.del(key)

    await trie.put(key, value)
    await trie.del(key)
    await trie.del(key)
    const reported = await trie.get(key)
    assert.isNull(reported, 'value is null')
    const reported2 = await trie.get(key2)
    assert.isTrue(equalsBytes(reported2!, value2), 'value matches expected value')
  })

  it('should prune when keys are updated or deleted', async () => {
    for (let testID = 0; testID < 1; testID++) {
      const trie = new MerklePatriciaTrie({ useNodePruning: true })
      const keys: Uint8Array[] = []
      for (let i = 0; i < 100; i++) {
        keys.push(randomBytes(32))
      }

      const values: string[] = []
      for (let i = 0; i < 1000; i++) {
        let val = Math.floor(Math.random() * 16384)
        while (values.includes(val.toString(16))) {
          val = Math.floor(Math.random() * 16384)
        }
        values.push(val.toString(16))
      }
      // Fill trie with items
      for (let i = 0; i < keys.length; i++) {
        const idx = Math.floor(Math.random() * keys.length)
        const key = keys[idx]

        await trie.put(key, utf8ToBytes(values[i]))
      }

      assert.isTrue(await trie.verifyPrunedIntegrity(), 'trie is correctly pruned')

      // Randomly delete keys
      for (let i = 0; i < 20; i++) {
        const idx = Math.floor(Math.random() * keys.length)
        await trie.del(keys[idx])
      }

      assert.isTrue(await trie.verifyPrunedIntegrity(), 'trie is correctly pruned')

      // Fill trie with items or randomly delete them
      for (let i = 0; i < keys.length; i++) {
        const idx = Math.floor(Math.random() * keys.length)
        const key = keys[idx]
        if (Math.random() < 0.5) {
          await trie.put(key, utf8ToBytes(values[i]))
        } else {
          await trie.del(key)
        }
      }

      assert.isTrue(await trie.verifyPrunedIntegrity(), 'trie is correctly pruned')

      // Delete all keys
      for (let idx = 0; idx < 100; idx++) {
        await trie.del(keys[idx])
      }

      assert.isTrue(await trie.verifyPrunedIntegrity(), 'trie is correctly pruned')
      assert.isTrue(equalsBytes(trie.root(), KECCAK256_RLP), 'trie is empty')

      assert.isEmpty((trie['_db'].db as any)._database.keys(), 'db should be empty')
    }
  })

  it('should successfully delete branch nodes that are <32 bytes length with node pruning', async () => {
    // This test case was added after issue #3333 uncovered a problem with pruning trie paths that reference
    // nodes with their unhashed values (occurs when nodes are less than <32 bytes).
    const trie = new MerklePatriciaTrie({
      useNodePruning: true,
    })

    await trie.put(utf8ToBytes('key1'), utf8ToBytes('value1'))
    const initialRoot = trie.root()

    await trie.put(utf8ToBytes('key2'), utf8ToBytes('value2'))

    // Because of the small values, the leaf nodes will be less than 32 bytes in length.
    // As per the MPT spec, they will therefore be referenced directly and not by their hash.
    // We should therefore expect two BranchMPTNode branches that reference these 2 leaf nodes directly, instead of by their hashes.
    // If a node is referenced directly, the item will be a RawNode (a Uint8Array[]). If it's referenced by its hash, it will be a Uint8Array
    const path = await trie.findPath(utf8ToBytes('key1'))
    const parentBranchMPTNode = path.stack[1] as BranchMPTNode
    // Hex ASCII value for for `1` is 31, and for `2` is 32. We should expect a branching out at indexes 1 an 2.
    assert.isTrue(isRawMPTNode(parentBranchMPTNode._branches[1]!), 'key1 node is not a rawNode')
    assert.isTrue(isRawMPTNode(parentBranchMPTNode._branches[2]!), 'key2 node is not a rawNode')

    assert.isFalse(equalsBytes(trie.root(), initialRoot), 'Root should have changed')

    // Delete the branch node
    await trie.del(utf8ToBytes('key2'))

    assert.isTrue(
      equalsBytes(trie.root(), initialRoot),
      'Root should be the same as the initial root',
    )
  })

  it('verifyPrunedIntegrity() => should correctly report unpruned Tries', async () => {
    // Create empty MerklePatriciaTrie (is pruned)
    let trie = new MerklePatriciaTrie()
    // Create a new value (still is pruned)
    await trie.put(hexToBytes('0xaa'), hexToBytes('0xbb'))
    // Overwrite this value (trie is now not pruned anymore)
    await trie.put(hexToBytes('0xaa'), hexToBytes('0xaa'))
    assert.isFalse(await trie.verifyPrunedIntegrity(), 'trie is not pruned')

    // Create new empty MerklePatriciaTrie (is pruned)
    trie = new MerklePatriciaTrie()
    // An unreachable node hash in this namespace is not pruned.
    const garbageKey = new Uint8Array(32).fill(0xaa)
    await trie.database().put(garbageKey, utf8ToBytes('garbage'))
    assert.isFalse(await trie.verifyPrunedIntegrity(), 'trie is not pruned')
    await trie.database().del(garbageKey)
    assert.isTrue(await trie.verifyPrunedIntegrity(), 'trie is pruned')
    await trie.put(utf8ToBytes('aa'), utf8ToBytes('bb'))
    assert.isTrue(await trie.verifyPrunedIntegrity(), 'trie is pruned')
    await trie.database().put(garbageKey, utf8ToBytes('garbage'))
    assert.isFalse(await trie.verifyPrunedIntegrity(), 'trie is not pruned')
  })

  it('should prune when keys are updated or deleted (with `useRootPersistence` enabled)', async () => {
    for (let testID = 0; testID < 1; testID++) {
      const trie = await createMPT({ useNodePruning: true, useRootPersistence: true })
      const keys: Uint8Array[] = []
      for (let i = 0; i < 100; i++) {
        keys.push(randomBytes(32))
      }
      const values: string[] = []
      for (let i = 0; i < 1000; i++) {
        let val = Math.floor(Math.random() * 16384)
        while (values.includes(val.toString(16))) {
          val = Math.floor(Math.random() * 16384)
        }
        values.push(val.toString(16))
      }
      // Fill trie with items
      for (let i = 0; i < keys.length; i++) {
        const idx = Math.floor(Math.random() * keys.length)
        const key = keys[idx]
        await trie.put(key, utf8ToBytes(values[i]))
      }

      assert.isTrue(await trie.verifyPrunedIntegrity(), 'trie is correctly pruned')

      // Randomly delete keys
      for (let i = 0; i < 20; i++) {
        const idx = Math.floor(Math.random() * keys.length)
        await trie.del(keys[idx])
      }

      assert.isTrue(await trie.verifyPrunedIntegrity(), 'trie is correctly pruned')

      // Fill trie with items or randomly delete them
      for (let i = 0; i < keys.length; i++) {
        const idx = Math.floor(Math.random() * keys.length)
        const key = keys[idx]
        if (Math.random() < 0.5) {
          await trie.put(key, utf8ToBytes(values[i]))
        } else {
          await trie.del(key)
        }
      }

      assert.isTrue(await trie.verifyPrunedIntegrity(), 'trie is correctly pruned')

      // Delete all keys
      for (let idx = 0; idx < 100; idx++) {
        await trie.del(keys[idx])
      }

      assert.isTrue(await trie.verifyPrunedIntegrity(), 'trie is correctly pruned')
      assert.isTrue(equalsBytes(trie.root(), KECCAK256_RLP), 'trie is empty')

      let dbKeys = 0
      for (const _dbkey of (trie['_db'].db as any)._database.keys()) {
        dbKeys++
      }
      assert.strictEqual(dbKeys, 1, 'db is empty')
    }
  })

  describe('DAG safe pruning tests', () => {
    it('should not delete shared leaf node when another branch diverges via put()', async () => {
      const trie = new MerklePatriciaTrie({ useNodePruning: true, useKeyHashing: false })
      const sharedVal = new Uint8Array(32).fill(0x42)
      const key1 = hexToBytes('0x10112233')
      const key2 = hexToBytes('0x20112233')

      await trie.put(key1, sharedVal)
      await trie.put(key2, sharedVal)

      const key3 = hexToBytes('0x20112299')
      const val3 = new Uint8Array(32).fill(0x99)
      await trie.put(key3, val3)
      // After divergence the old leaf has just one incoming path.
      assert.strictEqual(trie['_sharedNodeHashes']!.size, 0)

      const val1 = await trie.get(key1)
      assert.isNotNull(val1, 'key1 should remain readable')
      assert.isTrue(equalsBytes(val1!, sharedVal), 'key1 value should match')
      assert.isTrue(await trie.verifyPrunedIntegrity(), 'trie should pass pruned integrity check')
    })

    it('should not delete shared leaf node when sibling key is deleted via del()', async () => {
      const trie = new MerklePatriciaTrie({ useNodePruning: true, useKeyHashing: false })
      const sharedVal = new Uint8Array(32).fill(0x55)
      const key1 = hexToBytes('0x10112233')
      const key2 = hexToBytes('0x20112233')
      const key3 = hexToBytes('0x30112233')

      await trie.put(key1, sharedVal)
      await trie.put(key2, sharedVal)
      await trie.put(key3, sharedVal)

      await trie.del(key2)

      const val1 = await trie.get(key1)
      const val3 = await trie.get(key3)
      assert.isNotNull(val1, 'key1 should remain readable')
      assert.isNotNull(val3, 'key3 should remain readable')
      assert.isTrue(equalsBytes(val1!, sharedVal), 'key1 value should match')
      assert.isTrue(equalsBytes(val3!, sharedVal), 'key3 value should match')

      await trie.del(key1)
      assert.isNotNull(await trie.get(key3), 'key3 should remain readable after key1 is deleted')

      await trie.del(key3)
      assert.isNull(await trie.get(key3), 'key3 should be null after deletion')
      assert.isTrue(equalsBytes(trie.root(), KECCAK256_RLP), 'trie should be empty')
      assert.strictEqual((trie['_db'].db as any)._database.size, 0, 'db should be empty')
    })

    it('should not delete a shared leaf reached from different branches when del() collapses a branch', async () => {
      // 0x000110 and 0x010210 sit under different branches but have the same
      // remaining key path and value, so both branches reference one leaf node.
      // Deleting 0x000110 used to prune that leaf in a second safe-prune pass
      // after the first pass had already cleared its shared mark.
      const trie = new MerklePatriciaTrie({ useNodePruning: true, useKeyHashing: false })
      const reference = new MerklePatriciaTrie({ useKeyHashing: false })
      const sharedVal = new Uint8Array(40).fill(0x07)
      const smallVal = utf8ToBytes('a')
      const entries: [PrefixedHexString, Uint8Array][] = [
        ['0x000110', sharedVal],
        ['0x000210', smallVal],
        ['0x010210', sharedVal],
        ['0x010010', smallVal],
      ]
      for (const [key, value] of entries) {
        await trie.put(hexToBytes(key), value)
        await reference.put(hexToBytes(key), value)
      }

      await trie.del(hexToBytes('0x000110'))
      await reference.del(hexToBytes('0x000110'))

      assert.isTrue(equalsBytes(trie.root(), reference.root()), 'root should match unpruned trie')
      const val = await trie.get(hexToBytes('0x010210'))
      assert.isNotNull(val, '0x010210 should remain readable')
      assert.isTrue(equalsBytes(val!, sharedVal), '0x010210 value should match')
      assert.isNull(await trie.get(hexToBytes('0x000110')), '0x000110 should be deleted')
      assert.isTrue(await trie.verifyPrunedIntegrity(), 'trie should pass pruned integrity check')
    })

    it('preserves both subtrees when an insertion splits a shared extension', async () => {
      const trie = new MerklePatriciaTrie({ useNodePruning: true, useKeyHashing: false })
      const first = new Uint8Array(40).fill(1)
      const second = new Uint8Array(40).fill(2)
      const entries: [PrefixedHexString, Uint8Array][] = [
        ['0x0000', first],
        ['0x0010', second],
        ['0x1000', first],
        ['0x1010', second],
        ['0x0100', second],
      ]
      for (const [key, value] of entries) await trie.put(hexToBytes(key), value)
      for (const [key, value] of entries)
        assert.deepEqual(await trie.get(hexToBytes(key), true), value)
      assert.isTrue(await trie.verifyPrunedIntegrity())
    })

    it('should not delete shared intermediate branch/extension node during branch collapse', async () => {
      const trie = new MerklePatriciaTrie({ useNodePruning: true, useKeyHashing: false })
      const val44 = new Uint8Array(32).fill(0x44)
      const val55 = new Uint8Array(32).fill(0x55)

      const k1a = hexToBytes('0x11003344')
      const k1b = hexToBytes('0x11003355')
      const k2a = hexToBytes('0x22003344')
      const k2b = hexToBytes('0x22003355')

      await trie.put(k1a, val44)
      await trie.put(k1b, val55)
      await trie.put(k2a, val44)
      await trie.put(k2b, val55)

      await trie.del(k2b)

      const v1a = await trie.get(k1a)
      const v1b = await trie.get(k1b)
      assert.isNotNull(v1a, 'k1a should remain readable after k2b collapse')
      assert.isNotNull(v1b, 'k1b should remain readable after k2b collapse')
      assert.isTrue(equalsBytes(v1a!, val44), 'k1a value should match')
      assert.isTrue(equalsBytes(v1b!, val55), 'k1b value should match')
      assert.isTrue(await trie.verifyPrunedIntegrity(), 'trie should pass pruned integrity check')
    })

    it('should defensively preserve candidate nodes when walk fails during pruning', async () => {
      const trie = new MerklePatriciaTrie({ useNodePruning: true, useKeyHashing: false })
      const sharedVal = new Uint8Array(32).fill(0x77)
      const key1 = hexToBytes('0x10112233')
      const key2 = hexToBytes('0x20112233')

      await trie.put(key1, sharedVal)
      await trie.put(key2, sharedVal)

      // Inject error into walkTrie only when called from pruning
      const originalWalk = trie.walkTrie.bind(trie)
      trie.walkTrie = (async (start: any, onFound: any) => {
        if (onFound.toString().includes('candidateMap')) {
          throw new Error('Simulated DB read error during DAG walk')
        }
        return originalWalk(start, onFound)
      }) as any

      // Modifying key2 would candidate-delete sharedVal if walk didn't preserve
      const key2Modified = hexToBytes('0x20112299')
      const valModified = new Uint8Array(32).fill(0x88)
      await trie.put(key2Modified, valModified)

      trie.walkTrie = originalWalk
      const val1 = await trie.get(key1)
      assert.isNotNull(val1, 'shared leaf should remain in DB despite walk error')
      assert.isTrue(equalsBytes(val1!, sharedVal), 'key1 value should still match')
    })

    it('does not scan the entire tree when updating a key without shared nodes', async () => {
      const trie = new MerklePatriciaTrie({ useNodePruning: true })
      // Populate 64 keys
      const keys: Uint8Array[] = []
      for (let i = 0; i < 64; i++) {
        const k = utf8ToBytes(`key-${i.toString().padStart(4, '0')}`)
        keys.push(k)
        await trie.put(k, utf8ToBytes(`val-${i}`))
      }

      let pruneWalkTrieCalls = 0
      const originalWalk = trie.walkTrie.bind(trie)
      trie.walkTrie = (async (start: any, onFound: any) => {
        if (onFound.toString().includes('candidateMap')) {
          pruneWalkTrieCalls++
        }
        return originalWalk(start, onFound)
      }) as any

      // Update key 0
      await trie.put(keys[0], utf8ToBytes('updated-val-0'))

      // Updating a non-shared key should NOT trigger full-tree walkTrie in prune ops
      assert.strictEqual(
        pruneWalkTrieCalls,
        0,
        'should not walk entire tree for non-shared key update',
      )
      const updated = await trie.get(keys[0])
      assert.isTrue(equalsBytes(updated!, utf8ToBytes('updated-val-0')))
    })

    it('does not delete shared nodes when reconstructed trie (db + root) is pruned', async () => {
      const db = new MapDB<string, Uint8Array>()
      const trie1 = new MerklePatriciaTrie({
        db,
        useNodePruning: true,
        useKeyHashing: false,
        valueEncoding: ValueEncoding.Bytes,
      })
      const val44 = new Uint8Array(32).fill(0x44)
      const val55 = new Uint8Array(32).fill(0x55)

      const k1a = hexToBytes('0x11003344')
      const k1b = hexToBytes('0x11003355')
      const k2a = hexToBytes('0x22003344')
      const k2b = hexToBytes('0x22003355')

      await trie1.put(k1a, val44)
      await trie1.put(k1b, val55)
      await trie1.put(k2a, val44)
      await trie1.put(k2b, val55)

      const root = trie1.root()

      // Reconstruct trie2 from existing db and root
      const trie2 = new MerklePatriciaTrie({
        db,
        root,
        useNodePruning: true,
        useKeyHashing: false,
        valueEncoding: ValueEncoding.Bytes,
      })

      // Deleting k2b must not prune shared nodes belonging to k1a, k1b, or k2a
      await trie2.del(k2b)

      const v1a = await trie2.get(k1a)
      const v1b = await trie2.get(k1b)
      const v2a = await trie2.get(k2a)
      const v2b = await trie2.get(k2b)

      assert.isNotNull(v1a, 'k1a should remain readable in reconstructed trie')
      assert.isNotNull(v1b, 'k1b should remain readable in reconstructed trie')
      assert.isNotNull(v2a, 'k2a should remain readable in reconstructed trie')
      assert.isNull(v2b, 'k2b should be deleted')
      assert.isTrue(equalsBytes(v1a!, val44), 'k1a value should match')
      assert.isTrue(equalsBytes(v1b!, val55), 'k1b value should match')
      assert.isTrue(equalsBytes(v2a!, val44), 'k2a value should match')
      assert.isTrue(await trie2.verifyPrunedIntegrity(), 'trie2 should pass pruned integrity check')

      // Subsequent update should also preserve sibling branches
      const val99 = new Uint8Array(32).fill(0x99)
      await trie2.put(k1a, val99)
      assert.isTrue(equalsBytes((await trie2.get(k1a))!, val99), 'k1a updated value')
      assert.isTrue(equalsBytes((await trie2.get(k1b))!, val55), 'k1b value should still match')
      assert.isTrue(equalsBytes((await trie2.get(k2a))!, val44), 'k2a value should still match')
    })

    it('tracks DAG modifications with delta stack without cloning entire node sets on checkpoint', async () => {
      const trie = new MerklePatriciaTrie({ useNodePruning: true })
      const keys: Uint8Array[] = []
      for (let i = 0; i < 200; i++) {
        const k = utf8ToBytes(`delta-key-${i.toString().padStart(4, '0')}`)
        keys.push(k)
        await trie.put(k, utf8ToBytes(`val-${i}`))
      }

      const totalActiveNodes = trie['_activeNodeHashes']!.size
      assert.isAbove(totalActiveNodes, 30, 'trie should have active nodes')

      // Checkpoint must be O(1) time and memory (empty delta sets pushed)
      trie.checkpoint()
      assert.strictEqual(trie['_dagDeltaStack'].length, 1)
      const topDelta = trie['_dagDeltaStack'][0]
      assert.strictEqual(topDelta.addedActive.size, 0)
      assert.strictEqual(topDelta.removedActive.size, 0)

      // Modify 1 key and add 1 key
      const newKey = utf8ToBytes('brand-new-key')
      await trie.put(newKey, utf8ToBytes('brand-new-val'))
      await trie.put(keys[0], utf8ToBytes('updated-val-0'))

      // Top delta should only reflect the modified nodes (not the whole tree)
      assert.isBelow(topDelta.addedActive.size, 10, 'delta should only record changed nodes')
      assert.isBelow(topDelta.removedActive.size, 10, 'delta should only record changed nodes')

      // Nested checkpoint
      trie.checkpoint()
      assert.strictEqual(trie['_dagDeltaStack'].length, 2)
      await trie.put(keys[1], utf8ToBytes('nested-update'))
      assert.isTrue(equalsBytes((await trie.get(keys[1]))!, utf8ToBytes('nested-update')))

      // Revert nested checkpoint
      await trie.revert()
      assert.strictEqual(trie['_dagDeltaStack'].length, 1)
      assert.isTrue(equalsBytes((await trie.get(keys[1]))!, utf8ToBytes('val-1')))
      assert.isTrue(equalsBytes((await trie.get(newKey))!, utf8ToBytes('brand-new-val')))

      // Revert outer checkpoint
      await trie.revert()
      assert.strictEqual(trie['_dagDeltaStack'].length, 0)
      assert.isNull(await trie.get(newKey))
      assert.isTrue(equalsBytes((await trie.get(keys[0]))!, utf8ToBytes('val-0')))
      assert.strictEqual(trie['_activeNodeHashes']!.size, totalActiveNodes, 'node count restored')
    })

    it('restores DAG tracking and node sets when checkpoint switches root and reverts', async () => {
      const trie = new MerklePatriciaTrie({ useNodePruning: true })
      // Create two distinct branches
      const k1 = utf8ToBytes('branch-alpha-123')
      const k2 = utf8ToBytes('branch-beta-456')
      const v1 = utf8ToBytes('val-alpha')
      const v2 = utf8ToBytes('val-beta')

      await trie.put(k1, v1)
      await trie.put(k2, v2)
      assert.isTrue(await trie.verifyPrunedIntegrity(), 'initial integrity valid')

      // Checkpoint and switch root to empty trie
      trie.checkpoint()
      trie.root(trie.EMPTY_TRIE_ROOT)
      assert.isTrue(equalsBytes(trie.root(), trie.EMPTY_TRIE_ROOT))

      // Revert checkpoint
      await trie.revert()
      assert.isFalse(equalsBytes(trie.root(), trie.EMPTY_TRIE_ROOT), 'root reverted to non-empty')

      // Now write to one branch; this must NOT prune the other branch
      await trie.put(k1, utf8ToBytes('updated-val-alpha'))

      // Both keys must be accessible and node lookup must not throw "Missing node in DB"
      const val1 = await trie.get(k1)
      const val2 = await trie.get(k2)
      assert.isNotNull(val1, 'k1 must be readable')
      assert.isNotNull(val2, 'k2 must be readable')
      assert.isTrue(equalsBytes(val1!, utf8ToBytes('updated-val-alpha')))
      assert.isTrue(equalsBytes(val2!, v2))
      assert.isTrue(await trie.verifyPrunedIntegrity(), 'post-revert put integrity valid')
    })

    it('preserves shared nodes after deleting all keys to empty root in checkpoint, reverting, and putting a new key', async () => {
      const trie = new MerklePatriciaTrie({ useNodePruning: true })
      // Keys with shared prefix / shared branch node
      const keyA = utf8ToBytes('shared-prefix-key-A')
      const keyB = utf8ToBytes('shared-prefix-key-B')
      const valA = utf8ToBytes('val-A')
      const valB = utf8ToBytes('val-B')

      await trie.put(keyA, valA)
      await trie.put(keyB, valB)
      assert.isTrue(await trie.verifyPrunedIntegrity(), 'initial integrity valid')

      // Checkpoint -> del(A) -> del(B) (which empties the trie) -> revert
      trie.checkpoint()
      await trie.del(keyA)
      await trie.del(keyB)
      assert.isTrue(
        equalsBytes(trie.root(), trie.EMPTY_TRIE_ROOT),
        'trie is empty after deleting both keys',
      )

      await trie.revert()
      assert.isFalse(equalsBytes(trie.root(), trie.EMPTY_TRIE_ROOT), 'root reverted to non-empty')

      // Put key C: must not prune key A or key B's nodes
      const keyC = utf8ToBytes('shared-prefix-key-C')
      const valC = utf8ToBytes('val-C')
      await trie.put(keyC, valC)

      // Both A and B must remain readable without "Missing node in DB"
      const readA = await trie.get(keyA)
      const readB = await trie.get(keyB)
      const readC = await trie.get(keyC)

      assert.isNotNull(readA, 'keyA must be readable after revert and put')
      assert.isNotNull(readB, 'keyB must be readable after revert and put')
      assert.isNotNull(readC, 'keyC must be readable')
      assert.isTrue(equalsBytes(readA!, valA))
      assert.isTrue(equalsBytes(readB!, valB))
      assert.isTrue(equalsBytes(readC!, valC))
      assert.isTrue(await trie.verifyPrunedIntegrity(), 'integrity check passes')
    })

    it('preserves DAG delta stack when db.commit() fails and allows successful revert', async () => {
      const trie = new MerklePatriciaTrie({ useNodePruning: true })
      const k1 = utf8ToBytes('key-preserve-1')
      const k2 = utf8ToBytes('key-preserve-2')
      const v1 = utf8ToBytes('val-preserve-1')
      const v2 = utf8ToBytes('val-preserve-2')

      await trie.put(k1, v1)
      await trie.put(k2, v2)
      assert.isTrue(await trie.verifyPrunedIntegrity())

      trie.checkpoint()
      const newKey = utf8ToBytes('key-temp')
      await trie.put(newKey, utf8ToBytes('val-temp'))

      // Simulate database commit failure
      const db = (trie as any)._db
      const origCommit = db.commit.bind(db)
      let injected = true
      db.commit = async () => {
        if (injected) {
          injected = false
          throw new Error('Simulated DB commit disk failure')
        }
        return await origCommit()
      }

      let commitThrew = false
      try {
        await trie.commit()
      } catch (err: any) {
        if (err.message.includes('Simulated DB commit disk failure')) {
          commitThrew = true
        } else {
          throw err
        }
      }
      assert.isTrue(commitThrew, 'trie.commit() should throw when db.commit fails')

      // Revert the checkpoint
      await trie.revert()

      // Subsequent update must not corrupt or prune remaining keys
      await trie.put(k1, utf8ToBytes('val-preserve-updated'))
      assert.isTrue(equalsBytes((await trie.get(k1))!, utf8ToBytes('val-preserve-updated')))
      assert.isTrue(equalsBytes((await trie.get(k2))!, v2))
      assert.isNull(await trie.get(newKey))
      assert.isTrue(await trie.verifyPrunedIntegrity())
    })

    it('preserves shared nodes after nested revert, dag tracking rebuild, outer revert, and re-insert', async () => {
      const trie = new MerklePatriciaTrie({ useNodePruning: true })
      // A and B share the exact same 32-byte value
      const sharedValue = new Uint8Array(32).fill(0x55)
      const keyA = utf8ToBytes('shared-val-A')
      const keyB = utf8ToBytes('shared-val-B')
      const keyC = utf8ToBytes('key-insert-C')
      const valC = utf8ToBytes('val-C')

      await trie.put(keyA, sharedValue)
      await trie.put(keyB, sharedValue)
      assert.isTrue(await trie.verifyPrunedIntegrity(), 'initial integrity valid')

      // Outer checkpoint: insert C
      trie.checkpoint()
      await trie.put(keyC, valC)

      // Inner checkpoint: root(empty) -> revert()
      trie.checkpoint()
      trie.root(trie.EMPTY_TRIE_ROOT)
      await trie.revert()

      // Delete non-existent key to trigger _ensureDagTracking()
      const nonExistent = utf8ToBytes('non-existent-key')
      await trie.del(nonExistent)

      // Outer revert
      await trie.revert()

      // Re-insert C
      await trie.put(keyC, valC)

      // Reading A must succeed without "Missing node in DB"
      const readA = await trie.get(keyA)
      const readB = await trie.get(keyB)
      const readC = await trie.get(keyC)

      assert.isNotNull(readA, 'keyA must remain readable')
      assert.isNotNull(readB, 'keyB must remain readable')
      assert.isNotNull(readC, 'keyC must be readable')
      assert.isTrue(equalsBytes(readA!, sharedValue))
      assert.isTrue(equalsBytes(readB!, sharedValue))
      assert.isTrue(equalsBytes(readC!, valC))
      assert.isTrue(await trie.verifyPrunedIntegrity(), 'integrity check passes')
    })

    it('respects target useNodePruning override on shallowCopy (both disabling and enabling)', async () => {
      // Disabling pruning on shallowCopy must not copy or populate pruning DAG sets.
      const pruned = new MerklePatriciaTrie({ useNodePruning: true })
      await pruned.put(utf8ToBytes('acct-a'), new Uint8Array(32).fill(0x11))
      await pruned.put(utf8ToBytes('acct-b'), new Uint8Array(32).fill(0x22))
      assert.isDefined(pruned['_activeNodeHashes'])
      assert.isAbove(pruned['_activeNodeHashes']!.size, 0)

      const unprunedCopy = pruned.shallowCopy(false, { useNodePruning: false })
      assert.isUndefined(unprunedCopy['_activeNodeHashes'])
      assert.isUndefined(unprunedCopy['_sharedNodeHashes'])
      await unprunedCopy.put(utf8ToBytes('slot-1'), new Uint8Array(32).fill(0x33))
      assert.isUndefined(unprunedCopy['_activeNodeHashes'])
      assert.isUndefined(unprunedCopy['_sharedNodeHashes'])

      // Enabling pruning on a checkpointed non-pruning trie whose checkpoint empties the root
      // must invalidate tracking on revert so shared nodes are preserved instead of deleted.
      const unpruned = new MerklePatriciaTrie({ useNodePruning: false })
      const val44 = new Uint8Array(32).fill(0x44)
      const val55 = new Uint8Array(32).fill(0x55)
      const k1a = hexToBytes('0x1001')
      const k1b = hexToBytes('0x1002')
      const k2a = hexToBytes('0x2001')
      const k2b = hexToBytes('0x2002')
      await unpruned.put(k1a, val44)
      await unpruned.put(k1b, val55)
      await unpruned.put(k2a, val44)
      await unpruned.put(k2b, val55)

      unpruned.checkpoint()
      await unpruned.del(k1a)
      await unpruned.del(k1b)
      await unpruned.del(k2a)
      await unpruned.del(k2b)
      assert.isTrue(equalsBytes(unpruned.root(), unpruned.EMPTY_TRIE_ROOT))

      const prunedCopy = unpruned.shallowCopy(true, { useNodePruning: true })
      await prunedCopy.revert()
      await prunedCopy.del(k2b)
      assert.isTrue(equalsBytes((await prunedCopy.get(k1a))!, val44))
      assert.isTrue(equalsBytes((await prunedCopy.get(k1b))!, val55))
      assert.isTrue(equalsBytes((await prunedCopy.get(k2a))!, val44))
      assert.isNull(await prunedCopy.get(k2b))
      // Subsequent overwrite of a shared branch must keep sibling keys readable (no shared-node deletion).
      const val99 = new Uint8Array(32).fill(0x99)
      await prunedCopy.put(k1a, val99)
      assert.isTrue(equalsBytes((await prunedCopy.get(k1a))!, val99))
      assert.isTrue(equalsBytes((await prunedCopy.get(k1b))!, val55))
      assert.isTrue(equalsBytes((await prunedCopy.get(k2a))!, val44))
    })
  })
})
