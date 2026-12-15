import { bytesToHex, createAccount, createAddressFromString, tokenIdToKey } from '@tvmjs/util'
import { assert, describe, expect, it } from 'vitest'

import { Caches, MerkleStateManager, SimpleStateManager } from '../src/index.ts'

const owner = createAddressFromString(`0x${'11'.repeat(20)}`)
const other = createAddressFromString(`0x${'22'.repeat(20)}`)
const KNOWN = 2n ** 53n
const PENDING = KNOWN + 1n
const COPIED = 2n ** 63n - 1n
const accountWith = (id: bigint) => createAccount({ asset: { [tokenIdToKey(id)]: 5n } })

it('restores token registrations for uncached writes copied before flush', async () => {
  const state = new MerkleStateManager()
  await state.putAccount(owner, accountWith(KNOWN))
  const copy = state.shallowCopy()
  const firstRoot = await state.getStateRoot()
  await copy.putAccount(other, accountWith(COPIED))
  await copy.setStateRoot(firstRoot)
  assert.isTrue(await copy.tokenIdExists(KNOWN))
  assert.isFalse(await copy.tokenIdExists(COPIED))
})

for (const cached of [false, true]) {
  describe(`Merkle token registry copies, account cache=${cached}`, () => {
    const createState = () => new MerkleStateManager({ caches: cached ? new Caches() : undefined })

    it.each([false, true])(
      'aligns tokens with the copied accounts before flush, checkpoint=%s',
      async (checkpoint) => {
        const state = createState()
        await state.putAccount(owner, accountWith(KNOWN))
        if (checkpoint) await state.checkpoint()
        const copy = state.shallowCopy()
        assert.strictEqual(await copy.tokenIdExists(KNOWN), !cached)
        assert.strictEqual((await copy.getAccount(owner)) !== undefined, !cached)
        if (checkpoint) await state.revert()
        assert.isTrue(await state.tokenIdExists(KNOWN))
      },
    )

    it.each([false, true])(
      'copies committed IDs independently, downlevelCaches=%s',
      async (downlevel) => {
        const state = createState()
        await state.checkpoint()
        await state.putAccount(owner, accountWith(KNOWN))
        await state.commit()
        const copy = state.shallowCopy(downlevel)
        assert.isTrue(await copy.tokenIdExists(KNOWN))
        assert.strictEqual((await copy.getAccount(owner))!.getTokenBalance(KNOWN), 5n)
        assert.isFalse(await copy.tokenIdExists(PENDING))

        await copy.checkpoint()
        await copy.putAccount(other, accountWith(COPIED))
        await copy.commit()
        assert.isTrue(await copy.tokenIdExists(COPIED))
        assert.isFalse(await state.tokenIdExists(COPIED))
        assert.isUndefined(await state.getAccount(other))

        await state.checkpoint()
        await state.putAccount(other, accountWith(PENDING))
        await state.commit()
        assert.isTrue(await state.tokenIdExists(PENDING))
        assert.isFalse(await copy.tokenIdExists(PENDING))
        assert.strictEqual((await copy.getAccount(other))!.getTokenBalance(COPIED), 5n)
      },
    )

    it('copies the outermost snapshot after an inner commit, including its trie root', async () => {
      const state = createState()
      // Explicitly flushed writes outside a checkpoint must also survive copying.
      await state.putAccount(owner, accountWith(KNOWN))
      await state.flush()
      await state.checkpoint()
      await state.checkpoint()
      await state.putAccount(owner, accountWith(PENDING))
      await state.commit()
      // Move pending cache writes into checkpoint scratch, without committing the outer frame.
      await state.flush()

      const copy = state.shallowCopy()
      assert.isTrue(await copy.tokenIdExists(KNOWN))
      assert.isFalse(await copy.tokenIdExists(PENDING))
      const account = (await copy.getAccount(owner))!
      assert.strictEqual(account.getTokenBalance(KNOWN), 5n)
      assert.strictEqual(account.getTokenBalance(PENDING), 0n)

      await copy.checkpoint()
      await copy.putAccount(other, accountWith(COPIED))
      await copy.revert()
      assert.isFalse(await copy.tokenIdExists(COPIED))
      assert.isTrue(await copy.tokenIdExists(KNOWN))
      await state.revert()
      assert.isFalse(await state.tokenIdExists(PENDING))
      assert.isTrue(await state.tokenIdExists(KNOWN))
    })

    it('copies flushed registrations without requiring a checkpoint commit', async () => {
      const state = createState()
      await state.putAccount(owner, accountWith(KNOWN))
      await state.flush()
      const copy = state.shallowCopy()
      assert.isTrue(await copy.tokenIdExists(KNOWN))
      assert.strictEqual((await copy.getAccount(owner))!.getTokenBalance(KNOWN), 5n)
      await copy.checkpoint()
      await copy.putAccount(other, accountWith(PENDING))
      await copy.revert()
      assert.isFalse(await copy.tokenIdExists(PENDING))
      assert.isTrue(await copy.tokenIdExists(KNOWN))
    })

    it('maintains token existence consistency when switching state roots', async () => {
      const state = createState()
      const tokenId = 1000001n
      const tokenKey = tokenIdToKey(tokenId)

      // 1. Initial state root (no accounts, no tokens)
      const root0 = await state.getStateRoot()
      assert.isFalse(await state.tokenIdExists(tokenId))

      // 2. Commit account with token
      await state.checkpoint()
      await state.putAccount(owner, createAccount({ asset: { [tokenKey]: 100n } }))
      await state.commit()
      const root1 = await state.getStateRoot()
      assert.isTrue(await state.tokenIdExists(tokenId))

      // 3. Switch back to root0, verify token existence is cleared (avoids false positive)
      await state.setStateRoot(root0)
      assert.isFalse(await state.tokenIdExists(tokenId))

      // 4. Cold load root1 into reader, verify getAccount warms token existence (avoids false negative)
      const reader = new MerkleStateManager({ trie: state['_trie'].shallowCopy(false) })
      await reader.setStateRoot(root1)
      await reader.getAccount(owner)
      assert.isTrue(await reader.tokenIdExists(tokenId))
    })

    it('preserves token registrations when setting identical state root without checkpoint', async () => {
      const state = createState()
      const tokenId = 2000002n
      const tokenKey = tokenIdToKey(tokenId)

      await state.putAccount(owner, createAccount({ asset: { [tokenKey]: 500n } }))
      const root = await state.getStateRoot()
      assert.isTrue(await state.tokenIdExists(tokenId))

      await state.setStateRoot(root)
      assert.isTrue(await state.tokenIdExists(tokenId))
    })
  })
}

describe('Simple token registry snapshots', () => {
  it('copies current registrations and nested checkpoints without sharing changes', async () => {
    const state = new SimpleStateManager()
    await state.putAccount(owner, accountWith(KNOWN))
    await state.checkpoint()
    await state.checkpoint()
    await state.putAccount(other, accountWith(PENDING))
    await state.commit()
    const copy = state.shallowCopy()
    assert.isTrue(await copy.tokenIdExists(KNOWN))
    assert.isTrue(await copy.tokenIdExists(PENDING))
    assert.strictEqual((await copy.getAccount(other))!.getTokenBalance(PENDING), 5n)

    await copy.putAccount(other, accountWith(COPIED))
    assert.isFalse(await state.tokenIdExists(COPIED))
    await copy.commit()
    await state.revert()
    assert.isFalse(await state.tokenIdExists(PENDING))
    assert.isTrue(await copy.tokenIdExists(PENDING))
    assert.isTrue(await copy.tokenIdExists(COPIED))

    await copy.checkpoint()
    await copy.putAccount(other, accountWith(COPIED - 1n))
    await copy.revert()
    assert.isFalse(await copy.tokenIdExists(COPIED - 1n))
    assert.isTrue(await copy.tokenIdExists(COPIED))
  })

  it('keeps known IDs when a balance reaches zero or a holder is deleted', async () => {
    const state = new SimpleStateManager()
    await state.putAccount(owner, accountWith(KNOWN))
    await state.putAccount(owner, createAccount({ asset: { [tokenIdToKey(KNOWN)]: 0n } }))
    await state.deleteAccount(owner)
    assert.isTrue(await state.tokenIdExists(KNOWN))
    assert.isFalse(await state.tokenIdExists(PENDING))
  })

  it('clears newly added token IDs when switching back to non-empty old state root', async () => {
    const sm = new MerkleStateManager()
    const addr1 = createAddressFromString('0x1111111111111111111111111111111111111111')
    const addr2 = createAddressFromString('0x2222222222222222222222222222222222222222')
    const token1 = 1000001n
    const token2 = 1000002n

    // 1. Initial non-empty state with token1 on addr1
    await sm.putAccount(addr1, accountWith(token1))
    const oldRoot = await sm.getStateRoot()
    assert.isTrue(await sm.tokenIdExists(token1))
    assert.isFalse(await sm.tokenIdExists(token2))

    // 2. Add token2 on addr2 in a new state root
    await sm.putAccount(addr2, accountWith(token2))
    const newRoot = await sm.getStateRoot()
    assert.notDeepEqual(newRoot, oldRoot)
    assert.isTrue(await sm.tokenIdExists(token1))
    assert.isTrue(await sm.tokenIdExists(token2))

    // 3. Switch back to old non-empty state root
    await sm.setStateRoot(oldRoot)
    assert.isTrue(await sm.tokenIdExists(token1), 'token1 should still exist in oldRoot')
    assert.isFalse(await sm.tokenIdExists(token2), 'token2 should NOT exist in oldRoot')
  })

  it('does not cache incomplete registry as root snapshot when instantiated from existing trie', async () => {
    const sm1 = new MerkleStateManager()
    const addr = createAddressFromString('0x1234123412341234123412341234123412341234')
    const token = 9999999n
    await sm1.putAccount(addr, accountWith(token))
    const rootWithToken = await sm1.getStateRoot()
    assert.isTrue(await sm1.tokenIdExists(token))

    // Create an older empty state root
    const smOld = new MerkleStateManager({ trie: sm1['_trie'].shallowCopy(false) })
    await smOld.setStateRoot(sm1['_trie'].EMPTY_TRIE_ROOT)
    const emptyRoot = await smOld.getStateRoot()

    // Instantiate sm2 from existing trie at rootWithToken
    const sm2 = new MerkleStateManager({ trie: sm1['_trie'].shallowCopy(false) })
    // sm2 was created with an existing trie, so _tokenIds is initially unpopulated
    // Call flush() without explicitly warming up the registry
    await sm2.flush()

    // Switch to emptyRoot, then back to rootWithToken
    await sm2.setStateRoot(emptyRoot)
    assert.isFalse(await sm2.tokenIdExists(token))

    await sm2.setStateRoot(rootWithToken)
    // token must still be found in rootWithToken
    assert.isTrue(
      await sm2.tokenIdExists(token),
      'token must exist after returning to rootWithToken',
    )
  })

  it('bounds root snapshot cache to max 32 entries and shallowCopy only inherits current root', async () => {
    const sm = new MerkleStateManager()
    const roots: Uint8Array[] = []

    for (let i = 0; i < 50; i++) {
      const addr = createAddressFromString(`0x${(i + 1).toString(16).padStart(40, '0')}`)
      await sm.putAccount(addr, accountWith(BigInt(1000 + i)))
      const root = await sm.getStateRoot()
      roots.push(root)
    }

    // Cache must be capped at 32
    const cacheSize = (sm as any)._tokenIdsByRoot.size
    assert.isAtMost(cacheSize, 32, 'cache size must not exceed 32')
    assert.strictEqual(cacheSize, 32, 'cache size should be at max capacity 32')

    // shallowCopy must only carry at most 1 root cache entry (current root)
    const copy = sm.shallowCopy()
    assert.isAtMost(
      (copy as any)._tokenIdsByRoot.size,
      1,
      'shallowCopy should only inherit current root cache',
    )
    assert.isTrue(await copy.tokenIdExists(BigInt(1000 + 49)), 'latest token exists in copy')
  })

  it.each([false, true])(
    'does not leak checkpoint token registrations into permanent registry on scan and revert, cached=%s',
    async (cached) => {
      // 1. Create initial trie with an existing account
      const sm0 = new MerkleStateManager()
      const existingAddr = createAddressFromString('0x1111111111111111111111111111111111111111')
      await sm0.putAccount(existingAddr, accountWith(1001n))
      await sm0.flush()

      // 2. Instantiate sm from the existing trie (token registry not yet complete)
      const sm = new MerkleStateManager({
        trie: sm0['_trie'].shallowCopy(false),
        caches: cached ? new Caches() : undefined,
      })

      // 3. Enter checkpoint, add new token, and flush to trie scratch
      await sm.checkpoint()
      const tempAddr = createAddressFromString('0x2222222222222222222222222222222222222222')
      const tempToken = 9999n
      await sm.putAccount(tempAddr, accountWith(tempToken))
      await sm.flush()

      // 4. Query a non-existent token; this triggers _ensureTokenRegistryComplete() while inside the checkpoint
      const nonExistent = 888888n
      assert.isFalse(await sm.tokenIdExists(nonExistent))
      assert.isTrue(await sm.tokenIdExists(tempToken), 'temp token exists before revert')

      // 5. Revert the checkpoint
      await sm.revert()

      // 6. tempToken must NOT exist after revert!
      assert.isFalse(await sm.tokenIdExists(tempToken), 'temp token must NOT exist after revert')
      assert.isUndefined(await sm.getAccount(tempAddr), 'temp account must be gone')
      assert.isTrue(await sm.tokenIdExists(1001n), 'committed existing token must still exist')
    },
  )

  it('executes 16 nested checkpoints in O(1) time without cloning large token registry', async () => {
    const sm = new MerkleStateManager()
    // Populate with 50,000 tokens in the committed registry
    const tokenMap: Map<bigint, bigint> = (sm as any)._tokenIds
    for (let i = 1; i <= 50000; i++) {
      tokenMap.set(BigInt(1000000 + i), 100n)
    }
    ;(sm as any)._tokenIdsIsComplete = true

    // Detect full copies directly, independent of worker scheduling or GC pauses.
    const iterate = tokenMap[Symbol.iterator]
    tokenMap[Symbol.iterator] = () => {
      throw new Error('checkpoint must not iterate the committed token registry')
    }
    try {
      for (let i = 0; i < 16; i++) await sm.checkpoint()
    } finally {
      tokenMap[Symbol.iterator] = iterate
    }
    assert.strictEqual(sm['_tokenIds'], tokenMap)
    assert.isTrue(sm['_tokenIdsCacheDeltaStack'].every((delta) => delta.size === 0))

    // Verify baseline tokens are intact
    assert.isTrue(await sm.tokenIdExists(1000001n))
    assert.isTrue(await sm.tokenIdExists(1050000n))
    assert.isFalse(await sm.tokenIdExists(9999999n))

    // Write a temporary token in the innermost checkpoint
    const tempAddr = createAddressFromString('0x3333333333333333333333333333333333333333')
    const tempToken = 9999999n
    await sm.putAccount(tempAddr, accountWith(tempToken))
    assert.isTrue(await sm.tokenIdExists(tempToken))

    // Revert all 16 checkpoints
    for (let i = 0; i < 16; i++) {
      await sm.revert()
    }

    // After reverts, temporary token is gone, baseline tokens remain
    assert.isFalse(await sm.tokenIdExists(tempToken))
    assert.isTrue(await sm.tokenIdExists(1000001n))
    assert.isTrue(await sm.tokenIdExists(1050000n))
  })

  it('cold load with 50,000 tokens scanned inside checkpoint executes 16 nested checkpoints in O(1) time', async () => {
    // 1. Create instance sm0 and populate with 50,000 tokens
    const sm0 = new MerkleStateManager()
    const tokenMap: Map<bigint, bigint> = (sm0 as any)._tokenIds
    for (let i = 1; i <= 50000; i++) {
      tokenMap.set(BigInt(1000000 + i), 100n)
    }
    ;(sm0 as any)._tokenIdsIsComplete = true

    // 2. Cold load from sm0's trie into sm (tokenIds unpopulated, complete=false)
    const sm = new MerkleStateManager({ trie: sm0['_trie'].shallowCopy(false) })

    // 3. Enter checkpoint 1
    await sm.checkpoint()

    // 4. Query a non-existent token; triggers _ensureTokenRegistryComplete() while inside checkpoint 1
    // Populate the 50,000 tokens into _tokenIdsCache via _setTokenIdsCache (as _ensureTokenRegistryComplete does)
    for (let i = 1; i <= 50000; i++) {
      ;(sm as any)._setTokenIdsCache(BigInt(1000000 + i), 100n)
    }

    // 5. Nested checkpoints must never iterate the 50,000-entry cache.
    const cache = sm['_tokenIdsCache']
    const iterate = cache[Symbol.iterator]
    cache[Symbol.iterator] = () => {
      throw new Error('nested checkpoint must not iterate the token cache')
    }
    try {
      for (let i = 0; i < 16; i++) await sm.checkpoint()
    } finally {
      cache[Symbol.iterator] = iterate
    }
    assert.strictEqual(sm['_tokenIdsCache'], cache)

    // Verify delta stack holds only O(1) deltas, no 800,000 duplicated entries
    const deltaStack = (sm as any)._tokenIdsCacheDeltaStack
    assert.strictEqual(deltaStack.length, 17)
    // deltas 1 through 16 must each be size 0 (empty delta)
    for (let i = 1; i <= 16; i++) {
      assert.strictEqual(deltaStack[i].size, 0, `checkpoint delta ${i} should have 0 entries`)
    }

    // 6. Put a temporary token in checkpoint 17
    const tempAddr = createAddressFromString('0x4444444444444444444444444444444444444444')
    const tempToken = 8888888n
    await sm.putAccount(tempAddr, accountWith(tempToken))
    assert.isTrue(await sm.tokenIdExists(tempToken))

    // 7. Revert the 16 nested checkpoints
    for (let i = 0; i < 16; i++) {
      await sm.revert()
    }

    // Temporary token in the innermost checkpoint reverted
    assert.isFalse(await sm.tokenIdExists(tempToken))

    // Scanned tokens in checkpoint 1 still exist in cache
    assert.isTrue(await sm.tokenIdExists(1000001n))
    assert.isTrue(await sm.tokenIdExists(1050000n))

    // 8. Revert checkpoint 1
    await sm.revert()
    assert.isFalse(await sm.tokenIdExists(tempToken))
  })

  it.each([false, true])(
    'preserves circulating token when deleting one holder among multiple, cached=%s',
    async (cached) => {
      const sm0 = new MerkleStateManager({ caches: cached ? new Caches() : undefined })
      const addrA = createAddressFromString('0x1111111111111111111111111111111111111111')
      const addrB = createAddressFromString('0x2222222222222222222222222222222222222222')
      const token = 55555n

      // 1. A, B each hold 5 units of token
      await sm0.putAccount(addrA, accountWith(token))
      await sm0.putAccount(addrB, accountWith(token))
      await sm0.flush()

      // 2. Cold load from sm0's trie
      const sm = new MerkleStateManager({
        trie: sm0['_trie'].shallowCopy(false),
        caches: cached ? new Caches() : undefined,
      })

      // 3. Open checkpoint and query non-existent token (triggers full scan)
      await sm.checkpoint()
      const nonExistent = 99999999n
      assert.isFalse(await sm.tokenIdExists(nonExistent))

      // 4. Delete holder A
      await sm.deleteAccount(addrA)

      // Token must STILL exist because B holds 5 units!
      assert.isTrue(await sm.tokenIdExists(token), 'token must still exist while B holds it')
      assert.isUndefined(await sm.getAccount(addrA), 'A is deleted')
      const accountB = await sm.getAccount(addrB)
      assert.isDefined(accountB, 'B still exists')
      assert.strictEqual(accountB!.getTokenBalance(token), 5n, 'B still holds 5 units')

      // 5. Commit checkpoint
      await sm.commit()
      assert.isTrue(await sm.tokenIdExists(token), 'token must exist after commit')
      assert.isUndefined(await sm.getAccount(addrA), 'A is still deleted after commit')
      assert.strictEqual((await sm.getAccount(addrB))!.getTokenBalance(token), 5n)

      // 6. Verify root cache does not store empty registry
      const newRoot = await sm.getStateRoot()
      const reader = new MerkleStateManager({ trie: sm['_trie'].shallowCopy(false) })
      await reader.setStateRoot(newRoot)
      assert.isTrue(
        await reader.tokenIdExists(token),
        'token must exist when reading new root from cache/cold',
      )
    },
  )

  it.each([false, true])(
    'preserves token existence after sole holder deleted, root LRU evicted after 34 roots, and re-loaded, cached=%s',
    async (cached) => {
      const sm0 = new MerkleStateManager({ caches: cached ? new Caches() : undefined })
      const addrA = createAddressFromString('0x1111111111111111111111111111111111111111')
      const addrB = createAddressFromString('0x2222222222222222222222222222222222222222')
      const tokenT = 99999n

      // 1. A is the sole holder of token T; B is a normal account (no tokens)
      await sm0.putAccount(addrA, accountWith(tokenT))
      await sm0.putAccount(addrB, createAccount({ balance: 1000n }))
      await sm0.flush()

      // 2. Delete A, save non-empty root R
      await sm0.deleteAccount(addrA)
      const rootR = await sm0.getStateRoot()
      assert.isTrue(
        await sm0.tokenIdExists(tokenT),
        'tokenIdExists(T) must be true after deleting A',
      )

      // 3. Generate 34 new roots so root R is evicted from LRU cache
      for (let i = 1; i <= 34; i++) {
        const addrI = createAddressFromString(`0x${(i + 100).toString(16).padStart(40, '0')}`)
        await sm0.putAccount(addrI, createAccount({ balance: BigInt(i) }))
        await sm0.getStateRoot()
      }

      // Verify root R was evicted from in-memory LRU cache
      const rootRHex = bytesToHex(rootR)
      assert.isFalse(
        (sm0 as any)._tokenIdsByRoot.has(rootRHex),
        'rootR should be evicted from LRU cache',
      )

      // 4. setStateRoot(rootR): token T must still exist (persisted in DB)
      await sm0.setStateRoot(rootR)
      assert.isTrue(
        await sm0.tokenIdExists(tokenT),
        'token T must exist after setStateRoot(rootR) from persisted DB',
      )

      // 5. Re-creating an instance from the trie reading root R also returns true
      const reader = new MerkleStateManager({
        trie: sm0['_trie'].shallowCopy(false),
        caches: cached ? new Caches() : undefined,
      })
      await reader.setStateRoot(rootR)
      assert.isTrue(
        await reader.tokenIdExists(tokenT),
        'token T must exist in reader after setStateRoot(rootR)',
      )

      // 6. Cold-loaded instance without explicit setStateRoot retains token T and preserves it on subsequent writes
      const readerDirect = new MerkleStateManager({
        trie: sm0['_trie'].shallowCopy(false),
        caches: cached ? new Caches() : undefined,
      })
      assert.isTrue(
        await readerDirect.tokenIdExists(tokenT),
        'token T must exist in readerDirect before writes',
      )
      const addrC = createAddressFromString('0x3333333333333333333333333333333333333333')
      await readerDirect.putAccount(addrC, createAccount({ balance: 500n }))
      const rootNext = await readerDirect.getStateRoot()
      assert.isTrue(
        await readerDirect.tokenIdExists(tokenT),
        'token T must exist in readerDirect after write and flush',
      )

      // 7. Verify the new root persisted token T as well
      const readerNext = new MerkleStateManager({
        trie: readerDirect['_trie'].shallowCopy(false),
        caches: cached ? new Caches() : undefined,
      })
      await readerNext.setStateRoot(rootNext)
      assert.isTrue(
        await readerNext.tokenIdExists(tokenT),
        'token T must exist in readerNext reading rootNext',
      )
    },
  )

  it.each([false, true])(
    'does not overwrite original chain root registry when replica adds and deletes token, cached=%s',
    async (cached) => {
      const sm0 = new MerkleStateManager({ caches: cached ? new Caches() : undefined })
      const addrA = createAddressFromString('0x1111111111111111111111111111111111111111')
      const tokenT = 77777n

      // 1. Original chain has account A without any tokens
      await sm0.putAccount(addrA, createAccount({ balance: 1000n }))
      const rootR = await sm0.getStateRoot()
      assert.isFalse(await sm0.tokenIdExists(tokenT), 'original chain does not have token T')

      // 2. Replica is created from sm0
      const copy = sm0.shallowCopy()
      const addrB = createAddressFromString('0x2222222222222222222222222222222222222222')
      await copy.putAccount(addrB, accountWith(tokenT))
      assert.isTrue(await copy.tokenIdExists(tokenT), 'replica has token T')

      // Delete account B in replica: root returns to rootR
      await copy.deleteAccount(addrB)
      const copyRoot = await copy.getStateRoot()
      assert.deepEqual(copyRoot, rootR, 'replica account root returns to rootR')
      assert.isTrue(await copy.tokenIdExists(tokenT), 'replica still knows token T')

      // 3. Cold load original chain at rootR: must NOT have token T
      const reader = new MerkleStateManager({
        trie: sm0['_trie'].shallowCopy(false),
        caches: cached ? new Caches() : undefined,
      })
      await reader.setStateRoot(rootR)
      assert.isFalse(
        await reader.tokenIdExists(tokenT),
        'original chain at rootR must NOT have token T',
      )
    },
  )

  it.each([false, true])(
    'preserves historical token registrations on empty root and distinguishes initial empty tree, cached=%s',
    async (cached) => {
      // 1. Initial empty tree: no tokens exist
      const smFresh = new MerkleStateManager({ caches: cached ? new Caches() : undefined })
      const tokenT = 88888n
      assert.isFalse(await smFresh.tokenIdExists(tokenT), 'initial empty tree has no token T')

      // 2. Instance registers token T, then deletes all accounts
      const sm = new MerkleStateManager({ caches: cached ? new Caches() : undefined })
      const addrA = createAddressFromString('0x1111111111111111111111111111111111111111')
      await sm.putAccount(addrA, accountWith(tokenT))
      assert.isTrue(await sm.tokenIdExists(tokenT))

      await sm.deleteAccount(addrA)
      const emptyRoot = await sm.getStateRoot()
      assert.deepEqual(emptyRoot, sm['_trie'].EMPTY_TRIE_ROOT, 'root is empty trie root')
      assert.isTrue(await sm.tokenIdExists(tokenT), 'current instance still knows token T')

      // 3. Cold load new instance reading emptyRoot: recovers token T
      const smNew = new MerkleStateManager({
        trie: sm['_trie'].shallowCopy(false),
        caches: cached ? new Caches() : undefined,
      })
      assert.isTrue(
        await smNew.tokenIdExists(tokenT),
        'cold load of empty tree with history recovers token T',
      )

      // Switching to emptyRoot explicitly also recovers token T
      await smNew.setStateRoot(emptyRoot)
      assert.isTrue(await smNew.tokenIdExists(tokenT))

      // 4. Another completely fresh instance reading initial empty root returns false
      const smInitial = new MerkleStateManager({
        caches: cached ? new Caches() : undefined,
      })
      assert.isFalse(
        await smInitial.tokenIdExists(tokenT),
        'initial empty tree still returns false',
      )
    },
  )

  it('propagates database read and write errors without swallowing', async () => {
    const sm = new MerkleStateManager()
    const addr = createAddressFromString('0x1111111111111111111111111111111111111111')
    await sm.putAccount(addr, accountWith(12345n))
    const root = await sm.getStateRoot()

    // 1. Test write error propagation during flush
    const origPut = sm['_trie'].database().put.bind(sm['_trie'].database())
    sm['_trie'].database().put = async (key: Uint8Array, value: Uint8Array) => {
      if (key[0] === 116) {
        // 't' prefix
        throw new Error('Injected DB write error')
      }
      return origPut(key, value)
    }

    const addr2 = createAddressFromString('0x2222222222222222222222222222222222222222')
    await sm.putAccount(addr2, accountWith(67890n))
    await expect(sm.flush()).rejects.toThrow('Injected DB write error')

    // Restore put
    sm['_trie'].database().put = origPut

    // 2. Test read error propagation
    const reader = new MerkleStateManager({ trie: sm['_trie'].shallowCopy(false) })
    const origReaderGet = reader['_trie'].database().get.bind(reader['_trie'].database())
    reader['_trie'].database().get = async (key: Uint8Array) => {
      if (key[0] === 116) {
        // 't' prefix
        throw new Error('Injected DB read error')
      }
      return origReaderGet(key)
    }
    await expect(reader.tokenIdExists(12345n)).rejects.toThrow('Injected DB read error')

    // Also test setStateRoot when switching to root
    const sm2 = new MerkleStateManager({ trie: sm['_trie'].shallowCopy(false) })
    await sm2.setStateRoot(sm2['_trie'].EMPTY_TRIE_ROOT)
    sm2['_tokenIdsByRoot'].clear()

    const origSm2Get = sm2['_trie'].database().get.bind(sm2['_trie'].database())
    sm2['_trie'].database().get = async (key: Uint8Array) => {
      if (key[0] === 116) {
        // 't' prefix
        throw new Error('Injected DB read error')
      }
      return origSm2Get(key)
    }
    await expect(sm2.setStateRoot(root)).rejects.toThrow('Injected DB read error')
  })
})
