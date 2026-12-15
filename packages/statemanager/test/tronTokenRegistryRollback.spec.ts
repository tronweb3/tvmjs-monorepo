import { createAccount, createAddressFromString, tokenIdToKey } from '@tvmjs/util'
import { assert, describe, expect, it, vi } from 'vitest'

import { CacheType, Caches, MerkleStateManager, SimpleStateManager } from '../src/index.ts'

const address = createAddressFromString(`0x${'33'.repeat(20)}`)
const TOKEN = 2n ** 53n + 1n

function tokenAccount() {
  return createAccount({ asset: { [tokenIdToKey(TOKEN)]: 1n } })
}

for (const StateManager of [MerkleStateManager, SimpleStateManager]) {
  describe(`${StateManager.name} token registry with nested checkpoints`, () => {
    it('discards registrations committed inside a reverted outer checkpoint', async () => {
      const sm = new StateManager()
      await sm.checkpoint()
      await sm.checkpoint()
      await sm.putAccount(address, tokenAccount())
      await sm.commit()
      assert.isTrue(await sm.tokenIdExists(TOKEN))

      await sm.revert()
      assert.isUndefined(await sm.getAccount(address))
      assert.isFalse(await sm.tokenIdExists(TOKEN))
    })

    it('discards registrations reverted inside a committed outer checkpoint', async () => {
      const sm = new StateManager()
      await sm.checkpoint()
      await sm.checkpoint()
      await sm.putAccount(address, tokenAccount())
      await sm.revert()
      await sm.commit()
      assert.isFalse(await sm.tokenIdExists(TOKEN))
    })

    it('keeps registrations once the outermost checkpoint commits', async () => {
      const sm = new StateManager()
      await sm.checkpoint()
      await sm.checkpoint()
      await sm.putAccount(address, tokenAccount())
      await sm.commit()
      assert.isTrue(await sm.tokenIdExists(TOKEN))
      await sm.commit()
      assert.isTrue(await sm.tokenIdExists(TOKEN))

      await sm.checkpoint()
      await sm.revert()
      assert.isTrue(await sm.tokenIdExists(TOKEN))
      assert.strictEqual((await sm.getAccount(address))!.getTokenBalance(TOKEN), 1n)
    })
  })
}

describe('MerkleStateManager token registration write failures', () => {
  it.each([undefined, CacheType.ORDERED_MAP, CacheType.LRU])(
    'keeps the token registry unchanged after serialization fails (cache %s)',
    async (type) => {
      const caches = type === undefined ? undefined : new Caches({ account: { type } })
      const sm = new MerkleStateManager({ caches })
      const root = await sm.getStateRoot()
      const account = tokenAccount()
      const failure = new Error('serialization failed')
      vi.spyOn(account, 'serialize').mockImplementationOnce(() => {
        throw failure
      })

      await expect(sm.putAccount(address, account)).rejects.toBe(failure)
      assert.isFalse(await sm.tokenIdExists(TOKEN))
      await sm.flush()
      assert.deepEqual(await sm.getStateRoot(), root)
      assert.isUndefined(await sm.getAccount(address))

      await sm.putAccount(address, account)
      await sm.flush()
      const reader = new MerkleStateManager({ trie: sm['_trie'] })
      assert.isTrue(await reader.tokenIdExists(TOKEN))
    },
  )

  it('does not publish token registrations when the account trie write fails', async () => {
    const sm = new MerkleStateManager()
    const failure = new Error('account trie write failed')
    const put = vi.spyOn(sm['_trie'], 'put').mockRejectedValueOnce(failure)

    await expect(sm.putAccount(address, tokenAccount())).rejects.toBe(failure)
    assert.isFalse(await sm.tokenIdExists(TOKEN))

    put.mockRestore()
    await sm.putAccount(address, tokenAccount())
    assert.isTrue(await sm.tokenIdExists(TOKEN))
  })
})
