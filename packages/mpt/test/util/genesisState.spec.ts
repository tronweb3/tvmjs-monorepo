import { keccak_256 } from '@noble/hashes/sha3.js'
import { RLP } from '@tvmjs/rlp'
import { Account, bytesToHex, hexToBytes } from '@tvmjs/util'
import { assert, describe, it } from 'vitest'

import { MerklePatriciaTrie, genesisMPTStateRoot } from '../../src/index.ts'

import type { GenesisState } from '@tvmjs/common'
import type { PrefixedHexString } from '@tvmjs/util'

describe('[Util/genesisStateRoot]', () => {
  it('returns EMPTY_TRIE_ROOT for an empty genesis allocation', async () => {
    const emptyTrie = new MerklePatriciaTrie({ useKeyHashing: true })
    assert.deepEqual(await genesisMPTStateRoot({}), emptyTrie.EMPTY_TRIE_ROOT)
  })

  it('derives the exact TRON 6-field Account state root for balances, code, nonce and storage', async () => {
    const addr1: PrefixedHexString = '0x1111111111111111111111111111111111111111'
    const addr2: PrefixedHexString = '0x2222222222222222222222222222222222222222'
    const codeHex: PrefixedHexString = '0x600160005500'
    const slotKey: PrefixedHexString = `0x${'01'.repeat(32)}`
    const slotVal: PrefixedHexString = '0x00002a'

    const genesisState: GenesisState = {
      [addr1]: '0xf4240',
      [addr2]: ['0x2625a0', codeHex, [[slotKey, slotVal]], '0x7'],
    }

    // Build the expected TRON 6-field MPT root independently from Account.serialize().
    const expectedTrie = new MerklePatriciaTrie({ useKeyHashing: true })
    const acct1 = new Account()
    acct1.balance = 1_000_000n
    await expectedTrie.put(hexToBytes(addr1), acct1.serialize())

    const expectedStorage = new MerklePatriciaTrie({ useKeyHashing: true })
    await expectedStorage.put(hexToBytes(slotKey), RLP.encode(Uint8Array.of(0x2a)))
    const acct2 = new Account()
    acct2.balance = 2_500_000n
    acct2.nonce = 7n
    acct2.codeHash = keccak_256(hexToBytes(codeHex))
    acct2.storageRoot = expectedStorage.root()
    await expectedTrie.put(hexToBytes(addr2), acct2.serialize())

    const stateRoot = await genesisMPTStateRoot(genesisState)
    assert.strictEqual(bytesToHex(stateRoot), bytesToHex(expectedTrie.root()))
    assert.strictEqual(
      bytesToHex(stateRoot),
      '0x610ffd473b97b1506c65dbdd18688ae38a87dace1a4f505e3021b69ee8735f89',
    )
  })

  it('omits zero-valued genesis storage slots and clears overwritten slots', async () => {
    const addr: PrefixedHexString = '0x3333333333333333333333333333333333333333'
    const slotA: PrefixedHexString = `0x${'0a'.repeat(32)}`
    const slotB: PrefixedHexString = `0x${'0b'.repeat(32)}`
    const slotC: PrefixedHexString = `0x${'0c'.repeat(32)}`
    const zeroWord: PrefixedHexString = `0x${'00'.repeat(32)}`

    const emptyStorageRoot = await genesisMPTStateRoot({
      [addr]: ['0x64', '0x6000', [], '0x1'],
    })
    const cleanRoot = await genesisMPTStateRoot({
      [addr]: ['0x64', '0x6000', [[slotA, '0x05']], '0x1'],
    })
    assert.notStrictEqual(bytesToHex(cleanRoot), bytesToHex(emptyStorageRoot))
    const withZerosRoot = await genesisMPTStateRoot({
      [addr]: [
        '0x64',
        '0x6000',
        [
          [slotA, '0x05'],
          [slotB, '0x00'],
          [slotC, zeroWord],
          [slotB, '0x09'],
          [slotB, '0x00'],
        ],
        '0x1',
      ],
    })
    assert.strictEqual(bytesToHex(withZerosRoot), bytesToHex(cleanRoot))
  })
})
