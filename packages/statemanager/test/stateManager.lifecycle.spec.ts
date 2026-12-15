import { Account, Address, bytesToHex, hexToBytes } from '@tvmjs/util'
import { assert, afterEach, describe, it, vi } from 'vitest'

import {
  MerkleStateManager,
  RPCStateManager,
  SimpleStateManager,
  getMerkleStateProof,
} from '../src/index.ts'

import { mockRPC, provider } from './rpcHelpers.ts'

const address = new Address(new Uint8Array(20).fill(1))
const neighbor = new Address(new Uint8Array(20).fill(2))
const slots = [new Uint8Array(32), new Uint8Array(32).fill(1)]
const code = hexToBytes('0x6001600055')
const value = hexToBytes('0x63')

async function seed(state: SimpleStateManager | MerkleStateManager) {
  for (const target of [address, neighbor]) {
    await state.putAccount(target, new Account(0n, 10n))
    await state.putCode(target, code)
    for (const slot of slots) await state.putStorage(target, slot, value)
  }
}

afterEach(() => vi.unstubAllGlobals())

describe.each(['simple', 'rpc'] as const)('%s account lifecycle', (kind) => {
  async function setup() {
    if (kind === 'simple') {
      const state = new SimpleStateManager()
      await seed(state)
      return state
    }
    const source = new MerkleStateManager()
    await seed(source)
    mockRPC(async ({ method, params }) => {
      const target = new Address(hexToBytes(params[0] as `0x${string}`))
      switch (method) {
        case 'eth_getProof':
          return getMerkleStateProof(source, target, [])
        case 'eth_getCode':
          return bytesToHex(await source.getCode(target))
        case 'eth_getStorageAt':
          return bytesToHex(await source.getStorage(target, hexToBytes(params[1] as `0x${string}`)))
        default:
          throw new Error(`Unexpected RPC method: ${method}`)
      }
    })
    return new RPCStateManager({ provider, blockTag: 1n })
  }

  async function assertEmpty(state: SimpleStateManager | RPCStateManager) {
    assert.isUndefined(await state.getAccount(address))
    assert.deepEqual(await state.getCode(address), new Uint8Array())
    assert.strictEqual(await state.getCodeSize(address), 0)
    for (const slot of slots) {
      assert.deepEqual(await state.getStorage(address, slot), new Uint8Array())
    }
  }

  it.each([false, true])('deletes code and storage (preloaded=%s)', async (preloaded) => {
    const state = await setup()
    if (preloaded) {
      await state.getAccount(address)
      await state.getCode(address)
      // Leave the other provider slot uncached to test that it cannot reappear.
      await state.getStorage(address, slots[0])
    }
    await state.deleteAccount(address)
    await assertEmpty(state)
    await state.deleteAccount(address)
    await assertEmpty(state)
    assert.deepEqual(await state.getCode(neighbor), code)
    assert.deepEqual(await state.getStorage(neighbor, slots[0]), value)

    await state.putAccount(address, new Account())
    assert.deepEqual(await state.getCode(address), new Uint8Array())
    for (const slot of slots) {
      assert.deepEqual(await state.getStorage(address, slot), new Uint8Array())
    }
    await state.putCode(address, hexToBytes('0x6002'))
    await state.putStorage(address, slots[0], hexToBytes('0x02'))
    assert.deepEqual(await state.getCode(address), hexToBytes('0x6002'))
    assert.deepEqual(await state.getStorage(address, slots[0]), hexToBytes('0x02'))
    assert.deepEqual(await state.getStorage(address, slots[1]), new Uint8Array())
  })

  it('keeps matching code and restores it after reverting a codeHash replacement', async () => {
    const state = await setup()
    const localCode = hexToBytes('0x6002')
    await state.putCode(address, localCode)
    await state.modifyAccountFields(address, { balance: 12n })
    assert.deepEqual(await state.getCode(address), localCode)

    await state.checkpoint()
    const account = (await state.getAccount(address))!
    account.codeHash = new Uint8Array(32).fill(7)
    await state.putAccount(address, account)
    assert.isEmpty(await state.getCode(address))
    assert.strictEqual(await state.getCodeSize(address), 0)
    await state.revert()
    assert.deepEqual(await state.getCode(address), localCode)

    await state.putAccount(address, new Account(0n, 13n))
    assert.isEmpty(await state.getCode(address))
    assert.deepEqual(await state.getCode(neighbor), code)
  })

  it('clears cached and uncached storage while retaining code and other accounts', async () => {
    const state = await setup()
    await state.getStorage(address, slots[0])
    await state.clearStorage(address)
    assert.deepEqual(await state.getCode(address), code)
    for (const slot of slots) {
      assert.deepEqual(await state.getStorage(address, slot), new Uint8Array())
      assert.deepEqual(await state.getStorage(neighbor, slot), value)
    }
  })

  it.each(['deleteAccount', 'clearStorage'] as const)(
    'restores all state after an inner %s commit and outer revert',
    async (operation) => {
      const state = await setup()
      await state.checkpoint()
      await state.checkpoint()
      await state[operation](address)
      await state.commit()
      for (const slot of slots) {
        assert.deepEqual(await state.getStorage(address, slot), new Uint8Array())
      }
      await state.revert()
      assert.strictEqual((await state.getAccount(address))!.balance, 10n)
      assert.deepEqual(await state.getCode(address), code)
      for (const slot of slots) assert.deepEqual(await state.getStorage(address, slot), value)
    },
  )

  it('retains deletion through commit and flush, then isolates the next transaction', async () => {
    const state = await setup()
    await state.checkpoint()
    await state.deleteAccount(address)
    await state.commit()
    await state.flush()
    await assertEmpty(state)

    await state.checkpoint()
    await state.putAccount(address, new Account())
    await state.putCode(address, hexToBytes('0x6002'))
    await state.putStorage(address, slots[0], hexToBytes('0x02'))
    await state.revert()
    await assertEmpty(state)
  })

  if (kind === 'simple') {
    it('keeps code when putCode creates the account', async () => {
      const state = new SimpleStateManager()
      await state.putCode(address, code)
      assert.deepEqual(await state.getCode(address), code)
      assert.isTrue((await state.getAccount(address))!.isContract())
    })

    it('keeps deletion and storage clearing isolated from a shallow copy', async () => {
      const state = await setup()
      const copy = state.shallowCopy()
      await copy.deleteAccount(address)
      await copy.clearStorage(neighbor)
      assert.deepEqual(await state.getCode(address), code)
      for (const slot of slots) {
        assert.deepEqual(await state.getStorage(address, slot), value)
        assert.deepEqual(await state.getStorage(neighbor, slot), value)
      }
    })
  } else {
    it('reloads provider bytecode when its codeHash is restored locally', async () => {
      const state = await setup()
      const original = (await state.getAccount(address))!
      await state.putCode(address, hexToBytes('0x6002'))
      await state.putAccount(address, original)
      assert.deepEqual(await state.getCode(address), code)
    })

    it('treats a code deletion marker as a cache hit', async () => {
      const state = await setup()
      assert.instanceOf(state, RPCStateManager)
      state['_caches'].code!.del(address)
      assert.deepEqual(await state.getCode(address), new Uint8Array())
    })

    it('resets deletion overlays when selecting a new provider snapshot', async () => {
      const state = await setup()
      assert.instanceOf(state, RPCStateManager)
      await state.deleteAccount(address)
      await assertEmpty(state)
      state.setBlockTag(2n)
      assert.deepEqual(await state.getCode(address), code)
      for (const slot of slots) assert.deepEqual(await state.getStorage(address, slot), value)
    })
  }
})
