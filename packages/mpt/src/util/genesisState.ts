import { keccak_256 } from '@noble/hashes/sha3.js'
import { RLP } from '@tvmjs/rlp'
import { Account, hexToBytes, isHexString, unpadBytes, unprefixedHexToBytes } from '@tvmjs/util'

import { MerklePatriciaTrie } from '../mpt.ts'

import type { AccountState, GenesisState } from '@tvmjs/common'

/**
 * Derives the stateRoot of the genesis block based on genesis allocations
 */
export async function genesisMPTStateRoot(genesisState: GenesisState) {
  const trie = new MerklePatriciaTrie({ useKeyHashing: true })
  for (const [key, value] of Object.entries(genesisState)) {
    const address = isHexString(key) ? hexToBytes(key) : unprefixedHexToBytes(key)
    const account = new Account()
    if (typeof value === 'string') {
      account.balance = BigInt(value)
    } else {
      const [balance, code, storage, nonce] = value as Partial<AccountState>
      if (balance !== undefined) {
        account.balance = BigInt(balance)
      }
      if (code !== undefined) {
        const codeBytes = isHexString(code) ? hexToBytes(code) : unprefixedHexToBytes(code)
        account.codeHash = keccak_256(codeBytes)
      }
      if (storage !== undefined) {
        const storageTrie = new MerklePatriciaTrie({ useKeyHashing: true })
        for (const [k, val] of storage) {
          const storageKey = isHexString(k) ? hexToBytes(k) : unprefixedHexToBytes(k)
          const storageVal = unpadBytes(
            isHexString(val) ? hexToBytes(val) : unprefixedHexToBytes(val),
          )
          if (storageVal.length === 0) {
            await storageTrie.del(storageKey)
          } else {
            await storageTrie.put(storageKey, RLP.encode(storageVal))
          }
        }
        account.storageRoot = storageTrie.root()
      }
      if (nonce !== undefined) {
        account.nonce = BigInt(nonce)
      }
    }
    await trie.put(address, account.serialize())
  }
  return trie.root()
}
