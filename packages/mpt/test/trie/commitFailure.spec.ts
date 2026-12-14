import { MapDB, utf8ToBytes } from '@tvmjs/util'
import { assert, afterEach, describe, expect, it, vi } from 'vitest'

import { MerklePatriciaTrie, createMPT } from '../../src/index.ts'

afterEach(() => vi.restoreAllMocks())

describe.each([0, 100])('MPT final commit failure (cacheSize: %s)', (cacheSize) => {
  describe.each([false, true])('root persistence: %s', (useRootPersistence) => {
    it.each(['commit', 'revert'] as const)(
      'keeps the trie readable and allows %s',
      async (recovery) => {
        const db = new MapDB<string, string | Uint8Array>()
        const trie = await createMPT({ db, cacheSize, useRootPersistence, useNodePruning: true })
        const key = utf8ToBytes('existing')
        const removed = utf8ToBytes('removed')
        const added = utf8ToBytes('added')
        const original = utf8ToBytes('original')
        const updated = utf8ToBytes('updated')
        await trie.put(key, original)
        await trie.put(removed, original)
        const oldRoot = trie.root().slice()
        const stored = new Map(db._database)

        trie.checkpoint()
        await trie.put(key, updated)
        await trie.del(removed)
        await trie.put(added, updated)
        const newRoot = trie.root().slice()
        assert.notDeepEqual(newRoot, oldRoot)
        const failure = new Error('Injected batch failure before any writes')
        vi.spyOn(db, 'batch').mockRejectedValueOnce(failure)

        await expect(trie.commit()).rejects.toBe(failure)

        assert.isTrue(trie.hasCheckpoints())
        assert.deepEqual(trie.root(), newRoot)
        assert.deepEqual(await trie.get(key), updated)
        assert.deepEqual(await trie.get(key, true), updated)
        assert.isNull(await trie.get(removed, true))
        assert.deepEqual(await trie.get(added, true), updated)
        assert.deepEqual(db._database, stored)

        // The failed batch has not pruned any of the previously committed nodes.
        const committed = new MerklePatriciaTrie({ db, root: oldRoot })
        assert.deepEqual(await committed.get(key, true), original)
        assert.deepEqual(await committed.get(removed, true), original)
        assert.isNull(await committed.get(added, true))
        if (useRootPersistence) {
          const reopened = await createMPT({ db, useRootPersistence })
          assert.deepEqual(reopened.root(), oldRoot)
          assert.deepEqual(await reopened.get(key, true), original)
        }

        await trie[recovery]()
        const expectedRoot = recovery === 'commit' ? newRoot : oldRoot
        assert.isFalse(trie.hasCheckpoints())
        assert.deepEqual(trie.root(), expectedRoot)
        const reopened = await createMPT({
          db,
          useRootPersistence,
          root: useRootPersistence ? undefined : expectedRoot,
        })
        for (const view of [trie, reopened]) {
          assert.deepEqual(view.root(), expectedRoot)
          assert.deepEqual(await view.get(key, true), recovery === 'commit' ? updated : original)
          assert.deepEqual(await view.get(removed, true), recovery === 'commit' ? null : original)
          assert.deepEqual(await view.get(added, true), recovery === 'commit' ? updated : null)
        }
      },
    )
  })
})

it('keeps the outer checkpoint intact when restoring its durable root fails', async () => {
  const db = new MapDB<string, string | Uint8Array>()
  const trie = await createMPT({ db, useRootPersistence: true })
  const key = utf8ToBytes('root-revert')
  await trie.put(key, utf8ToBytes('before'))
  const oldRoot = trie.root().slice()
  trie.checkpoint()
  await trie.put(key, utf8ToBytes('after'))
  const newRoot = trie.root().slice()
  const failure = new Error('root metadata write failed')
  vi.spyOn(db, 'batch').mockRejectedValueOnce(failure)

  await expect(trie.revert()).rejects.toBe(failure)
  assert.isTrue(trie.hasCheckpoints())
  assert.deepEqual(trie.root(), newRoot)
  assert.deepEqual(
    await createMPT({ db, useRootPersistence: true }).then((cold) => cold.root()),
    oldRoot,
  )

  await trie.revert()
  assert.isFalse(trie.hasCheckpoints())
  assert.deepEqual(trie.root(), oldRoot)
  const reopened = await createMPT({ db, useRootPersistence: true })
  assert.deepEqual(reopened.root(), oldRoot)
})

it.each([
  ['commit', 'commit'],
  ['commit', 'revert'],
  ['revert', 'commit'],
  ['revert', 'revert'],
] as const)(
  'serializes competing %s()/ %s() calls and rejects the second after the checkpoint is consumed',
  async (firstOperation, secondOperation) => {
    const trie = await createMPT()
    const key = utf8ToBytes('competing-checkpoint-operation')
    await trie.put(key, utf8ToBytes('before'))
    const previousRoot = trie.root().slice()
    trie.checkpoint()
    await trie.put(key, utf8ToBytes('after'))
    const changedRoot = trie.root().slice()

    const first = trie[firstOperation]()
    const second = trie[secondOperation]()
    await first

    await expect(second).rejects.toThrow(
      secondOperation === 'commit'
        ? 'trying to commit when not checkpointed'
        : 'trying to revert when not checkpointed',
    )
    assert.isFalse(trie.hasCheckpoints())
    assert.deepEqual(trie.root(), firstOperation === 'commit' ? changedRoot : previousRoot)
  },
)

it('rejects synchronous checkpoint() and flushCheckpoints() while async revert() is in flight', async () => {
  const db = new MapDB<string, string | Uint8Array>()
  const trie = await createMPT({ db, useRootPersistence: true })
  await trie.put(utf8ToBytes('k'), utf8ToBytes('v1'))
  const oldRoot = trie.root().slice()
  trie.checkpoint()
  await trie.put(utf8ToBytes('k'), utf8ToBytes('v2'))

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

  const reverting = trie.revert()
  await waiting
  assert.throws(() => trie.checkpoint(), /commit or revert is in progress/)
  assert.throws(() => trie.flushCheckpoints(), /commit or revert is in progress/)
  resume()
  await reverting
  spy.mockRestore()
  assert.isFalse(trie.hasCheckpoints())
  assert.deepEqual(trie.root(), oldRoot)
})

it('rejects same-tick checkpoint() and flushCheckpoints() before commit()/revert() acquires the lock and persists the committed root', async () => {
  const db = new MapDB<string, string | Uint8Array>()
  const trie = await createMPT({ db, useRootPersistence: true })
  const key = utf8ToBytes('same-tick-commit')
  await trie.put(key, utf8ToBytes('v1'))

  trie.checkpoint()
  await trie.put(key, utf8ToBytes('v2'))
  const expectedRoot = trie.root().slice()

  // Immediately after starting commit(), before any microtask runs, lock acquisition has not resolved yet.
  const committing = trie.commit()
  assert.throws(() => trie.checkpoint(), /commit or revert is in progress/)
  assert.throws(() => trie.flushCheckpoints(), /commit or revert is in progress/)
  await committing

  assert.isFalse(trie.hasCheckpoints())
  const reopened = await createMPT({ db, useRootPersistence: true })
  assert.deepEqual(reopened.root(), expectedRoot)
  assert.deepEqual(await reopened.get(key), utf8ToBytes('v2'))

  // Counter also remains > 0 across queued commits until all settle, then allows new checkpoints.
  trie.checkpoint()
  trie.checkpoint()
  const c1 = trie.commit()
  const c2 = trie.commit()
  await c1
  assert.throws(() => trie.checkpoint(), /commit or revert is in progress/)
  await c2
  trie.checkpoint()
  await trie.revert()
})
