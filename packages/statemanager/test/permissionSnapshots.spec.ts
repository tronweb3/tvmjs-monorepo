import { createAccount, createAddressFromString, createDefaultTronPermissions } from '@tvmjs/util'
import { assert, describe, it } from 'vitest'

import { Caches, MerkleStateManager, SimpleStateManager } from '../src/index.ts'

const owner = createAddressFromString(`0x${'11'.repeat(20)}`)
const permissionAccount = (threshold: bigint) => {
  const activePermissions = createDefaultTronPermissions(owner.bytes)
  activePermissions[1].threshold = threshold
  activePermissions[1].keys[0].weight = threshold
  return createAccount({ balance: 1n, activePermissions })
}

for (const [name, createState] of [
  ['simple', () => new SimpleStateManager()],
  ['merkle', () => new MerkleStateManager()],
  ['merkle cached', () => new MerkleStateManager({ caches: new Caches() })],
] as const) {
  describe(`permission snapshots: ${name}`, () => {
    it('isolates nested updates, copy mutations and deletion', async () => {
      const state = createState()
      const threshold = 9007199254740993n
      await state.putAccount(owner, permissionAccount(threshold))
      await state.flush()
      const copy = state.shallowCopy()
      const copiedAccount = (await copy.getAccount(owner))!
      copiedAccount.activePermissions[1].keys[0].weight = threshold + 1n
      await copy.putAccount(owner, copiedAccount)
      assert.strictEqual(
        BigInt((await state.getAccount(owner))!.getPermissionById(2)!.keys[0].weight),
        threshold,
      )

      await state.checkpoint()
      const changed = (await state.getAccount(owner))!
      changed.activePermissions[1].threshold = threshold + 2n
      changed.activePermissions[1].keys[0].address.fill(0)
      await state.putAccount(owner, changed)
      await state.checkpoint()
      await state.deleteAccount(owner)
      await state.revert()
      assert.strictEqual(
        BigInt((await state.getAccount(owner))!.getPermissionById(2)!.threshold),
        threshold + 2n,
      )
      await state.revert()
      const restored = (await state.getAccount(owner))!.getPermissionById(2)!
      assert.strictEqual(BigInt(restored.threshold), threshold)
      assert.deepEqual(restored.keys[0].address, owner.bytes)
    })
  })
}

it.each([false, true])(
  'restores permissions through roots and cold loading, cached=%s',
  async (cached) => {
    const state = new MerkleStateManager({ caches: cached ? new Caches() : undefined })
    const threshold = (1n << 63n) - 1n
    await state.putAccount(owner, permissionAccount(threshold))
    const root = await state.getStateRoot()
    await state.putAccount(owner, permissionAccount(1n))
    await state.getStateRoot()
    await state.setStateRoot(root)
    assert.strictEqual((await state.getAccount(owner))!.getPermissionById(2)!.threshold, threshold)
    const reader = new MerkleStateManager({ trie: state['_trie'].shallowCopy(false) })
    await reader.setStateRoot(root)
    assert.strictEqual(
      (await reader.getAccount(owner))!.getPermissionById(2)!.keys[0].weight,
      threshold,
    )
  },
)
