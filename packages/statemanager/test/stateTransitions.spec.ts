import { type MerklePatriciaTrie, createMPT } from '@tvmjs/mpt'
import { MapDB, createAccount, createAddressFromString, tokenIdToKey } from '@tvmjs/util'
import { assert, describe, expect, it, vi } from 'vitest'

import { Caches, MerkleStateManager } from '../src/index.ts'

const owner = createAddressFromString(`0x${'11'.repeat(20)}`)
const other = createAddressFromString(`0x${'22'.repeat(20)}`)
const holding = (id: bigint) => createAccount({ asset: { [tokenIdToKey(id)]: 5n } })

function gate() {
  let enter!: () => void
  let release!: () => void
  const entered = new Promise<void>((resolve) => {
    enter = resolve
  })
  const resume = new Promise<void>((resolve) => {
    release = resolve
  })
  return {
    entered,
    release,
    pause: () => {
      enter()
      return resume
    },
  }
}

function pauseRootCheck(trie: MerklePatriciaTrie, pause: () => Promise<void>) {
  const check = trie.checkRoot.bind(trie)
  vi.spyOn(trie, 'checkRoot').mockImplementationOnce(async (root) => {
    await pause()
    return check(root)
  })
}

async function fixture(cached = false) {
  const db = new MapDB<string, string | Uint8Array>()
  const options = { db, useKeyHashing: true, useRootPersistence: true }
  const trie = await createMPT(options)
  const state = new MerkleStateManager({ trie, caches: cached ? new Caches() : undefined })
  const source = state.shallowCopy()
  await source.putAccount(owner, holding(123n))
  const target = await source.getStateRoot()
  const reopen = async () => new MerkleStateManager({ trie: await createMPT(options) })
  return { db, trie, state, source, target, reopen }
}

describe('Merkle state transitions', () => {
  it.each(['flush', 'checkRoot'])('captures the source before receiver %s', async (step) => {
    const { state, source, trie, target, reopen } = await fixture()
    const gatekeeper = gate()
    if (step === 'flush') {
      const db = trie.database()
      const put = db.put.bind(db)
      vi.spyOn(db, 'put').mockImplementationOnce(async (...args) => {
        await gatekeeper.pause()
        return put(...args)
      })
    } else {
      pauseRootCheck(trie, gatekeeper.pause)
    }
    const adoption = state.adoptState(source)
    await gatekeeper.entered
    await source.putAccount(other, holding(456n))
    if (step === 'checkRoot') await source.flush()
    gatekeeper.release()
    await adoption

    for (const view of [state, await reopen()]) {
      // Account reads can warm the registry. Check membership first.
      assert.isTrue(await view.tokenIdExists(123n))
      assert.isFalse(await view.tokenIdExists(456n))
      assert.isUndefined(await view.getAccount(other))
      assert.deepEqual(await view.getStateRoot(), target)
    }
    assert.isTrue(await source.tokenIdExists(456n))
  })

  it('waits for an uncached source write to finish registering its tokens', async () => {
    const { state, source, reopen } = await fixture()
    const gatekeeper = gate()
    const trie = source['_trie']
    const put = trie.put.bind(trie)
    vi.spyOn(trie, 'put').mockImplementationOnce(async (...args) => {
      await put(...args)
      await gatekeeper.pause()
    })
    const write = source.putAccount(other, holding(456n))
    await gatekeeper.entered
    const adoption = state.adoptState(source)
    gatekeeper.release()
    await Promise.all([write, adoption])
    for (const view of [state, await reopen()]) {
      assert.isTrue(await view.tokenIdExists(456n))
      assert.deepEqual(await view.getStateRoot(), await source.getStateRoot())
    }
  })

  for (const cached of [false, true]) {
    it.each(['adoptState', 'setStateRoot', 'setStateSnapshot', 'batch'])(
      `keeps a concurrent checkpoint rollback intact during %s (cache=${cached})`,
      async (step) => {
        const { db, trie, state, source, target } = await fixture(cached)
        const snapshot = await source.getStateSnapshot()
        const gatekeeper = gate()
        if (step === 'batch') {
          const batch = db.batch.bind(db)
          vi.spyOn(db, 'batch').mockImplementationOnce(async (ops) => {
            await gatekeeper.pause()
            return batch(ops)
          })
        } else {
          pauseRootCheck(trie, gatekeeper.pause)
        }
        const transition =
          step === 'setStateRoot'
            ? state.setStateRoot(target)
            : step === 'setStateSnapshot'
              ? state.setStateSnapshot(snapshot)
              : state.adoptState(source)
        await gatekeeper.entered
        const checkpoint = state.checkpoint()
        const depthWhileSwitching = state.checkpointDepth
        gatekeeper.release()
        await Promise.all([transition, checkpoint])
        assert.strictEqual(depthWhileSwitching, 0)
        assert.strictEqual(state.checkpointDepth, 1)
        assert.strictEqual(trie.database().checkpoints.length, 1)
        await state.putAccount(other, holding(456n))
        await state.revert()
        assert.strictEqual(state.checkpointDepth, 0)
        assert.isFalse(trie.hasCheckpoints())
        assert.isFalse(await state.tokenIdExists(456n))
        assert.isTrue(await state.tokenIdExists(123n))
        assert.deepEqual(await state.getStateRoot(), target)
      },
    )
  }

  it('releases a queued checkpoint on the previous root after a failed batch and permits retry', async () => {
    const { state, source, trie, db, target, reopen } = await fixture()
    const initial = await state.getStateRoot()
    const gatekeeper = gate()
    const failure = new Error('adoption batch failed')
    vi.spyOn(db, 'batch').mockImplementationOnce(async () => {
      await gatekeeper.pause()
      throw failure
    })
    const adoption = state.adoptState(source)
    await gatekeeper.entered
    const checkpoint = state.checkpoint()
    gatekeeper.release()
    await expect(adoption).rejects.toBe(failure)
    await checkpoint
    assert.strictEqual(state.checkpointDepth, 1)
    assert.strictEqual(trie.database().checkpoints.length, 1)
    await state.putAccount(other, holding(456n))
    await state.revert()
    assert.deepEqual(await state.getStateRoot(), initial)
    assert.isFalse(await state.tokenIdExists(456n))
    assert.isFalse(await state.tokenIdExists(123n))
    assert.deepEqual(await (await reopen()).getStateRoot(), initial)
    await state.adoptState(source)
    assert.deepEqual(await (await reopen()).getStateRoot(), target)
  })

  it('orders reciprocal adoptions and permits self-adoption', async () => {
    const { state, source, target } = await fixture()
    await Promise.all([state.adoptState(source), source.adoptState(state)])
    await state.adoptState(state)
    for (const view of [state, source]) {
      assert.deepEqual(await view.getStateRoot(), target)
      assert.isTrue(await view.tokenIdExists(123n))
    }
  })

  it.each(['setStateRoot', 'setStateSnapshot'])(
    'pins caller-owned root bytes while %s is waiting',
    async (step) => {
      const { state, source, trie, target } = await fixture()
      const snapshot = await source.getStateSnapshot()
      const gatekeeper = gate()
      pauseRootCheck(trie, gatekeeper.pause)
      const transition =
        step === 'setStateRoot'
          ? state.setStateRoot(snapshot.stateRoot)
          : state.setStateSnapshot(snapshot)
      await gatekeeper.entered
      snapshot.stateRoot.fill(0)
      snapshot.tokenRegistryRoot.fill(0)
      gatekeeper.release()
      await transition
      assert.deepEqual(await state.getStateRoot(), target)
      assert.isTrue(await state.tokenIdExists(123n))
    },
  )

  it('rejects a transition queued behind a checkpoint and leaves the checkpoint reversible', async () => {
    const { state, source, target } = await fixture()
    const initial = await state.getStateRoot()
    const checkpoint = state.checkpoint()
    const adoption = state.adoptState(source)
    await checkpoint
    await expect(adoption).rejects.toThrow('uncommitted checkpoints')
    await state.putAccount(other, holding(456n))
    await state.revert()
    assert.deepEqual(await state.getStateRoot(), initial)
    assert.isFalse(await state.tokenIdExists(456n))
    await state.adoptState(source)
    assert.deepEqual(await state.getStateRoot(), target)
  })

  it('does not consume an underlying checkpoint opened during root validation', async () => {
    const { state, source, trie, reopen } = await fixture()
    const initial = await state.getStateRoot()
    const check = trie.checkRoot.bind(trie)
    vi.spyOn(trie, 'checkRoot').mockImplementationOnce(async (root) => {
      const exists = await check(root)
      trie.checkpoint()
      return exists
    })
    await expect(state.adoptState(source)).rejects.toThrow('uncommitted checkpoints')
    assert.isTrue(trie.hasCheckpoints())
    await trie.revert()
    assert.deepEqual(await state.getStateRoot(), initial)
    assert.deepEqual(await (await reopen()).getStateRoot(), initial)
    await state.adoptState(source)
    assert.isTrue(await state.tokenIdExists(123n))
  })
})
