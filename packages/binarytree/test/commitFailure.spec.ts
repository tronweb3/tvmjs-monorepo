import { MapDB } from '@tvmjs/util'
import { assert, afterEach, describe, expect, it, vi } from 'vitest'

import { createBinaryTree } from '../src/index.ts'

afterEach(() => vi.restoreAllMocks())

describe.each([0, 100])('BinaryTree final commit failure (cacheSize: %s)', (cacheSize) => {
  describe.each([false, true])('root persistence: %s', (useRootPersistence) => {
    it.each(['commit', 'revert'] as const)(
      'keeps the tree readable and allows %s',
      async (recovery) => {
        const db = new MapDB<string, string | Uint8Array>()
        const tree = await createBinaryTree({ db, cacheSize, useRootPersistence })
        const stem = new Uint8Array(31).fill(1)
        const original = new Uint8Array(32).fill(1)
        const updated = new Uint8Array(32).fill(2)
        await tree.put(stem, [0, 1], [original, original])
        const oldRoot = tree.root().slice()
        const stored = new Map(db._database)

        tree.checkpoint()
        await tree.put(stem, [0], [updated])
        tree.checkpoint()
        await tree.del(stem, [1])
        await tree.put(stem, [2], [updated])
        await tree.commit()
        const newRoot = tree.root().slice()
        assert.notDeepEqual(newRoot, oldRoot)
        const failure = new Error('Injected batch failure before any writes')
        vi.spyOn(db, 'batch').mockRejectedValueOnce(failure)

        await expect(tree.commit()).rejects.toBe(failure)

        assert.isTrue(tree.hasCheckpoints())
        assert.deepEqual(tree.root(), newRoot)
        assert.deepEqual(await tree.get(stem, [0, 1, 2]), [updated, null, updated])
        assert.deepEqual(db._database, stored)
        const committed = await createBinaryTree({ db, root: oldRoot })
        assert.deepEqual(await committed.get(stem, [0, 1, 2]), [original, original, null])
        if (useRootPersistence) {
          const reopened = await createBinaryTree({ db, useRootPersistence })
          assert.deepEqual(reopened.root(), oldRoot)
          assert.deepEqual(await reopened.get(stem, [0, 1, 2]), [original, original, null])
        }

        await tree[recovery]()
        const expectedRoot = recovery === 'commit' ? newRoot : oldRoot
        assert.isFalse(tree.hasCheckpoints())
        assert.deepEqual(tree.root(), expectedRoot)
        const reopened = await createBinaryTree({
          db,
          useRootPersistence,
          root: useRootPersistence ? undefined : expectedRoot,
        })
        for (const view of [tree, reopened]) {
          assert.deepEqual(view.root(), expectedRoot)
          assert.deepEqual(
            await view.get(stem, [0, 1, 2]),
            recovery === 'commit' ? [updated, null, updated] : [original, original, null],
          )
        }
      },
    )
  })
})

describe.each([false, true])(
  'BinaryTree direct write failure (root persistence: %s)',
  (useRootPersistence) => {
    const stemA = new Uint8Array(31).fill(1)
    const stemB = new Uint8Array(31).fill(2)
    const val1 = new Uint8Array(32).fill(1)
    const val2 = new Uint8Array(32).fill(2)

    it('preserves previous root on initial put, subsequent put, and stem delete failures so retries succeed', async () => {
      const db = new MapDB<string, string | Uint8Array>()
      const tree = await createBinaryTree({ db, useRootPersistence })
      const diskFull = new Error('disk full')

      // 1) Initial put (_createInitialNode) fails on db.put
      vi.spyOn(db, 'put').mockRejectedValueOnce(diskFull)
      await expect(tree.put(stemA, [0], [val1])).rejects.toBe(diskFull)
      assert.deepEqual(tree.root(), tree.EMPTY_TREE_ROOT)
      assert.deepEqual(await tree.get(stemA, [0]), [])

      // Retry initial put succeeds
      await tree.put(stemA, [0], [val1])
      const rootAfterFirst = tree.root().slice()
      assert.deepEqual(await tree.get(stemA, [0]), [val1])

      // 2) Subsequent put (_put) fails on db.batch
      vi.spyOn(db, 'batch').mockRejectedValueOnce(diskFull)
      await expect(tree.put(stemB, [0], [val2])).rejects.toBe(diskFull)
      assert.deepEqual(tree.root(), rootAfterFirst)
      assert.deepEqual(await tree.get(stemA, [0]), [val1])
      assert.deepEqual(await tree.get(stemB, [0]), [])

      // Retry second put succeeds without manually restoring root
      await tree.put(stemB, [0], [val2])
      const rootAfterSecond = tree.root().slice()
      assert.deepEqual(await tree.get(stemA, [0]), [val1])
      assert.deepEqual(await tree.get(stemB, [0]), [val2])

      // 3) Stem delete (_deleteStem) fails on db.batch
      vi.spyOn(db, 'batch').mockRejectedValueOnce(diskFull)
      await expect(tree.del(stemB, [0])).rejects.toBe(diskFull)
      assert.deepEqual(tree.root(), rootAfterSecond)
      assert.deepEqual(await tree.get(stemA, [0]), [val1])
      assert.deepEqual(await tree.get(stemB, [0]), [val2])

      // Retry delete succeeds
      await tree.del(stemB, [0])
      assert.deepEqual(tree.root(), rootAfterFirst)
      assert.deepEqual(await tree.get(stemA, [0]), [val1])
      assert.deepEqual(await tree.get(stemB, [0]), [])
    })

    it('validates root length in persistRoot and createBinaryTree before overwriting persisted root', async () => {
      const db = new MapDB<string, string | Uint8Array>()
      const tree = await createBinaryTree({ db, useRootPersistence: true })
      const stem = new Uint8Array(31).fill(0x55)
      const val = new Uint8Array(32).fill(0xaa)
      await tree.put(stem, [0], [val])
      const validRoot = tree.root().slice()

      await expect(tree.persistRoot(new Uint8Array(31))).rejects.toThrow(
        'Invalid root length. Roots are 32 bytes',
      )
      await expect(
        createBinaryTree({ db, useRootPersistence: true, root: new Uint8Array(31) }),
      ).rejects.toThrow('Invalid root length. Roots are 32 bytes')

      const reopened = await createBinaryTree({ db, useRootPersistence: true })
      assert.deepEqual(reopened.root(), validRoot)
      assert.deepEqual(await reopened.get(stem, [0]), [val])
    })

    it('rejects synchronous checkpoint() and flushCheckpoints() while async revert() is in flight', async () => {
      const db = new MapDB<string, string | Uint8Array>()
      const tree = await createBinaryTree({ db, useRootPersistence: true })
      const stem = new Uint8Array(31).fill(0x66)
      await tree.put(stem, [0], [new Uint8Array(32).fill(1)])
      const oldRoot = tree.root().slice()
      tree.checkpoint()
      await tree.put(stem, [0], [new Uint8Array(32).fill(2)])

      let entered!: () => void
      let resume!: () => void
      const waiting = new Promise<void>((resolve) => {
        entered = resolve
      })
      const gate = new Promise<void>((resolve) => {
        resume = resolve
      })
      const origBatch = db.batch.bind(db)
      const spy = vi.spyOn(db, 'batch').mockImplementationOnce(async (ops) => {
        entered()
        await gate
        return origBatch(ops)
      })

      const reverting = tree.revert()
      await waiting
      assert.throws(() => tree.checkpoint(), /commit or revert is in progress/)
      assert.throws(() => tree.flushCheckpoints(), /commit or revert is in progress/)
      resume()
      await reverting
      spy.mockRestore()
      assert.isFalse(tree.hasCheckpoints())
      assert.deepEqual(tree.root(), oldRoot)
    })

    it('rejects same-tick checkpoint() and flushCheckpoints() before commit()/revert() acquires the lock and persists the committed root', async () => {
      const db = new MapDB<string, string | Uint8Array>()
      const tree = await createBinaryTree({ db, useRootPersistence: true })
      const stem = new Uint8Array(31).fill(0x77)
      const val1 = new Uint8Array(32).fill(1)
      const val2 = new Uint8Array(32).fill(2)
      await tree.put(stem, [0], [val1])

      tree.checkpoint()
      await tree.put(stem, [0], [val2])
      const expectedRoot = tree.root().slice()

      const committing = tree.commit()
      assert.throws(() => tree.checkpoint(), /commit or revert is in progress/)
      assert.throws(() => tree.flushCheckpoints(), /commit or revert is in progress/)
      await committing

      assert.isFalse(tree.hasCheckpoints())
      const reopened = await createBinaryTree({ db, useRootPersistence: true })
      assert.deepEqual(reopened.root(), expectedRoot)
      assert.deepEqual(await reopened.get(stem, [0]), [val2])

      // Counter stays > 0 across queued commits until every pending operation finishes.
      tree.checkpoint()
      tree.checkpoint()
      const c1 = tree.commit()
      const c2 = tree.commit()
      await c1
      assert.throws(() => tree.checkpoint(), /commit or revert is in progress/)
      await c2
      tree.checkpoint()
      await tree.revert()
    })
  },
)
