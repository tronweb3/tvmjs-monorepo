import { MapDB } from '@tvmjs/util'
import { assert, describe, expect, it, vi } from 'vitest'

import { createBinaryTree } from '../src/index.ts'

const stems = [0x00, 0x80, 0x40, 0xc0].map((byte) => new Uint8Array(31).fill(byte))
const original = new Uint8Array(32).fill(1)
const updated = new Uint8Array(32).fill(2)

it('keeps the checkpoint available when staging the persistent root fails', async () => {
  const tree = await createBinaryTree({ useRootPersistence: true })
  tree.checkpoint()
  await tree.put(stems[0], [0], [updated])
  vi.spyOn(tree, 'persistRoot').mockRejectedValueOnce(new Error('root write failed'))
  await expect(tree.commit()).rejects.toThrow('root write failed')
  assert.isTrue(tree.hasCheckpoints())
  await tree.revert()
  assert.deepEqual(tree.root(), tree.EMPTY_TREE_ROOT)
})

describe.each([0, 32])('BinaryTree checkpoint recovery (cacheSize: %i)', (cacheSize) => {
  describe.each([false, true])('root persistence: %s', (useRootPersistence) => {
    async function fixture() {
      const db = new MapDB<string, string | Uint8Array>()
      const tree = await createBinaryTree({ db, cacheSize, useRootPersistence })
      await tree.put(stems[0], [0, 1], [original, original])
      return { db, tree, root: tree.root().slice(), stored: new Map(db._database) }
    }

    async function modify(tree: Awaited<ReturnType<typeof createBinaryTree>>) {
      await tree.put(stems[0], [0], [updated])
      await tree.del(stems[0], [1])
      await tree.put(stems[1], [0], [updated])
    }

    async function assertInitial(tree: Awaited<ReturnType<typeof createBinaryTree>>) {
      assert.isFalse(tree.hasCheckpoints())
      assert.deepEqual(await tree.get(stems[0], [0, 1]), [original, original])
      for (const stem of stems.slice(1)) assert.deepEqual(await tree.get(stem, [0]), [])
    }

    it('restores modified checkpoints and permits later reads, writes and deletions', async () => {
      const { tree, db, root, stored } = await fixture()
      tree.checkpoint()
      await modify(tree)
      assert.notDeepEqual(tree.root(), root)

      tree.flushCheckpoints()

      assert.deepEqual(tree.root(), root)
      assert.deepEqual(db._database, stored)
      await assertInitial(tree)
      const reopened = await createBinaryTree({
        db,
        useRootPersistence,
        root: useRootPersistence ? undefined : root,
      })
      assert.deepEqual(reopened.root(), root)
      await assertInitial(reopened)

      await tree.put(stems[3], [0], [updated])
      assert.deepEqual(await tree.get(stems[3], [0]), [updated])
      await tree.del(stems[3], [0])
      assert.deepEqual(tree.root(), root)
      await assertInitial(tree)
    })

    it.each(['open', 'commit', 'revert'] as const)(
      'restores the outermost checkpoint after an inner checkpoint is %s',
      async (action) => {
        const { tree, db, root, stored } = await fixture()
        tree.checkpoint()
        await modify(tree)
        tree.checkpoint()
        await tree.del(stems[0], [0])
        await tree.put(stems[2], [0], [updated])
        if (action !== 'open') await tree[action]()

        tree.flushCheckpoints()

        assert.deepEqual(tree.root(), root)
        assert.deepEqual(db._database, stored)
        await assertInitial(tree)
        tree.checkpoint()
        await tree.put(stems[3], [0], [updated])
        await tree.revert()
        assert.deepEqual(tree.root(), root)
        await assertInitial(tree)
      },
    )

    it('restores an empty tree after discarding writes', async () => {
      const tree = await createBinaryTree({ cacheSize, useRootPersistence })
      tree.checkpoint()
      await tree.put(stems[0], [0], [original])

      tree.flushCheckpoints()

      assert.deepEqual(tree.root(), tree.EMPTY_TREE_ROOT)
      assert.deepEqual(await tree.get(stems[0], [0]), [])
      await tree.put(stems[1], [0], [updated])
      assert.deepEqual(await tree.get(stems[1], [0]), [updated])
    })

    it('copies committed state without pending checkpoints and leaves the source usable', async () => {
      const { tree, db, root, stored } = await fixture()
      tree.checkpoint()
      await modify(tree)
      tree.checkpoint()
      await tree.put(stems[2], [0], [updated])
      const pendingRoot = tree.root().slice()

      const copy = tree.shallowCopy(false)

      assert.deepEqual(copy.root(), root)
      await assertInitial(copy)
      assert.deepEqual(db._database, stored)
      await copy.put(stems[3], [0], [original])
      assert.deepEqual(await copy.get(stems[3], [0]), [original])
      assert.deepEqual(tree.root(), pendingRoot)
      assert.isTrue(tree.hasCheckpoints())
      assert.deepEqual(await tree.get(stems[0], [0, 1]), [updated, null])
      assert.deepEqual(await tree.get(stems[2], [0]), [updated])
      assert.deepEqual(await tree.get(stems[3], [0]), [])
    })

    it('keeps copied checkpoints independent when the source is flushed', async () => {
      const { tree, root } = await fixture()
      tree.checkpoint()
      await modify(tree)
      const outerRoot = tree.root().slice()
      tree.checkpoint()
      await tree.put(stems[2], [0], [updated])
      const copy = tree.shallowCopy()

      tree.flushCheckpoints()

      assert.deepEqual(tree.root(), root)
      await assertInitial(tree)
      assert.deepEqual(await copy.get(stems[0], [0, 1]), [updated, null])
      assert.deepEqual(await copy.get(stems[2], [0]), [updated])
      await copy.revert()
      assert.deepEqual(copy.root(), outerRoot)
      assert.deepEqual(await copy.get(stems[2], [0]), [])
      copy.flushCheckpoints()
      assert.deepEqual(copy.root(), root)
      await assertInitial(copy)
    })

    it('preserves committed state when there are no checkpoints or no pending writes', async () => {
      const { tree } = await fixture()
      tree.checkpoint()
      await modify(tree)
      await tree.commit()
      const root = tree.root().slice()

      tree.flushCheckpoints()
      tree.checkpoint()
      tree.flushCheckpoints()
      tree.flushCheckpoints()

      for (const view of [tree, tree.shallowCopy(false)]) {
        assert.isFalse(view.hasCheckpoints())
        assert.deepEqual(view.root(), root)
        assert.deepEqual(await view.get(stems[0], [0, 1]), [updated, null])
        assert.deepEqual(await view.get(stems[1], [0]), [updated])
      }
    })
  })
})
