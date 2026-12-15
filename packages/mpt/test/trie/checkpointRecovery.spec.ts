import { MapDB } from '@tvmjs/util'
import { assert, describe, it } from 'vitest'

import { createMPT } from '../../src/index.ts'

const keys = [0x00, 0x40, 0x80, 0xc0, 0xff].map((byte) => new Uint8Array([byte]))
const original = new Uint8Array(40).fill(1)
const updated = new Uint8Array(40).fill(2)
const otherOriginal = new Uint8Array(40).fill(3)

describe.each([0, 32])('MPT checkpoint recovery (cacheSize: %i)', (cacheSize) => {
  describe.each([false, true])('root persistence: %s', (useRootPersistence) => {
    describe.each([false, true])('node pruning: %s', (useNodePruning) => {
      const options = { cacheSize, useRootPersistence, useNodePruning }

      async function fixture() {
        const db = new MapDB<string, string | Uint8Array>()
        const trie = await createMPT({ ...options, db })
        await trie.put(keys[0], original)
        await trie.put(keys[1], otherOriginal)
        return { db, trie, root: trie.root().slice(), stored: new Map(db._database) }
      }

      async function modify(trie: Awaited<ReturnType<typeof createMPT>>) {
        await trie.put(keys[0], updated)
        await trie.del(keys[1])
        await trie.put(keys[2], updated)
      }

      async function assertInitial(trie: Awaited<ReturnType<typeof createMPT>>) {
        assert.isFalse(trie.hasCheckpoints())
        assert.deepEqual(await trie.get(keys[0], true), original)
        assert.deepEqual(await trie.get(keys[1], true), otherOriginal)
        for (const key of keys.slice(2)) assert.isNull(await trie.get(key, true))
      }

      it('restores modified checkpoints and permits later reads, writes and deletions', async () => {
        const { trie, db, root, stored } = await fixture()
        trie.checkpoint()
        await modify(trie)
        assert.notDeepEqual(trie.root(), root)

        trie.flushCheckpoints()

        assert.deepEqual(trie.root(), root)
        assert.deepEqual(db._database, stored)
        await assertInitial(trie)
        const reopened = await createMPT({
          db,
          useRootPersistence,
          root: useRootPersistence ? undefined : root,
        })
        assert.deepEqual(reopened.root(), root)
        await assertInitial(reopened)

        await trie.put(keys[4], updated)
        assert.deepEqual(await trie.get(keys[4], true), updated)
        await trie.del(keys[4])
        assert.deepEqual(trie.root(), root)
        await assertInitial(trie)
      })

      it.each(['open', 'commit', 'revert'] as const)(
        'restores the outermost checkpoint after an inner checkpoint is %s',
        async (action) => {
          const { trie, db, root, stored } = await fixture()
          trie.checkpoint()
          await modify(trie)
          trie.checkpoint()
          await trie.del(keys[0])
          await trie.put(keys[3], updated)
          if (action !== 'open') await trie[action]()

          trie.flushCheckpoints()

          assert.deepEqual(trie.root(), root)
          assert.deepEqual(db._database, stored)
          await assertInitial(trie)
          trie.checkpoint()
          await trie.put(keys[4], updated)
          await trie.revert()
          assert.deepEqual(trie.root(), root)
          await assertInitial(trie)
        },
      )

      it('restores an empty trie after discarding writes', async () => {
        const trie = await createMPT(options)
        trie.checkpoint()
        await trie.put(keys[0], original)

        trie.flushCheckpoints()

        assert.deepEqual(trie.root(), trie.EMPTY_TRIE_ROOT)
        assert.isNull(await trie.get(keys[0]))
        await trie.put(keys[2], updated)
        assert.deepEqual(await trie.get(keys[2], true), updated)
      })

      it('copies committed state without pending checkpoints and leaves the source usable', async () => {
        const { trie, db, root, stored } = await fixture()
        trie.checkpoint()
        await modify(trie)
        trie.checkpoint()
        await trie.put(keys[3], updated)
        const pendingRoot = trie.root().slice()

        const copy = trie.shallowCopy(false)

        assert.deepEqual(copy.root(), root)
        await assertInitial(copy)
        assert.deepEqual(db._database, stored)
        await copy.put(keys[4], original)
        assert.deepEqual(await copy.get(keys[4], true), original)
        assert.deepEqual(trie.root(), pendingRoot)
        assert.isTrue(trie.hasCheckpoints())
        assert.deepEqual(await trie.get(keys[0], true), updated)
        assert.deepEqual(await trie.get(keys[3], true), updated)
        assert.isNull(await trie.get(keys[4], true))
      })

      it('keeps copied checkpoints independent when the source is flushed', async () => {
        const { trie, root } = await fixture()
        trie.checkpoint()
        await modify(trie)
        const outerRoot = trie.root().slice()
        trie.checkpoint()
        await trie.put(keys[3], updated)
        const copy = trie.shallowCopy()

        trie.flushCheckpoints()

        assert.deepEqual(trie.root(), root)
        await assertInitial(trie)
        assert.deepEqual(await copy.get(keys[0], true), updated)
        assert.deepEqual(await copy.get(keys[3], true), updated)
        await copy.revert()
        assert.deepEqual(copy.root(), outerRoot)
        assert.isNull(await copy.get(keys[3], true))
        copy.flushCheckpoints()
        assert.deepEqual(copy.root(), root)
        await assertInitial(copy)
      })

      it('preserves committed state when there are no checkpoints or no pending writes', async () => {
        const { trie } = await fixture()
        trie.checkpoint()
        await modify(trie)
        await trie.commit()
        const root = trie.root().slice()

        trie.flushCheckpoints()
        trie.checkpoint()
        trie.flushCheckpoints()
        trie.flushCheckpoints()

        for (const view of [trie, trie.shallowCopy(false)]) {
          assert.isFalse(view.hasCheckpoints())
          assert.deepEqual(view.root(), root)
          assert.deepEqual(await view.get(keys[0], true), updated)
          assert.isNull(await view.get(keys[1], true))
          assert.deepEqual(await view.get(keys[2], true), updated)
        }
      })
    })
  })
})
