import { keccak_256 } from '@noble/hashes/sha3.js'
import {
  KeyEncoding,
  ValueEncoding,
  bytesToUnprefixedHex,
  concatBytes,
  unprefixedHexToBytes,
} from '@tvmjs/util'

import { MerklePatriciaTrie, ROOT_DB_KEY, updateMPTFromMerkleProof } from './index.ts'

import type { MPTOpts, Proof } from './index.ts'

export async function createMPT(opts?: MPTOpts) {
  const keccakFunction =
    opts?.common?.customCrypto.keccak256 ?? opts?.useKeyHashingFunction ?? keccak_256
  let key = ROOT_DB_KEY

  const encoding =
    opts?.valueEncoding === ValueEncoding.Bytes ? ValueEncoding.Bytes : ValueEncoding.String

  if (opts?.useKeyHashing === true) {
    key = keccakFunction.call(undefined, ROOT_DB_KEY) as Uint8Array
  }
  if (opts?.keyPrefix !== undefined) {
    key = concatBytes(opts.keyPrefix, key)
  }

  let root = opts?.root
  if (opts?.db !== undefined && opts.useRootPersistence === true) {
    if (root === undefined) {
      // Using deprecated bytesToUnprefixedHex for performance: used as database keys (string encoding).
      const storedRoot = await opts.db.get(bytesToUnprefixedHex(key), {
        keyEncoding: KeyEncoding.String,
        valueEncoding: encoding,
      })
      root = typeof storedRoot === 'string' ? unprefixedHexToBytes(storedRoot) : storedRoot
    }
  }

  // Construct first so root() validates the supplied length before any
  // persistence marker is changed. An invalid root must not poison recovery.
  const trie = new MerklePatriciaTrie({ ...opts, root })
  if (opts?.db !== undefined && opts.useRootPersistence === true && opts.root !== undefined) {
    await trie.persistRoot()
  }
  return trie
}

/**
 * Create a trie from a given (EIP-1186)[https://eips.ethereum.org/EIPS/eip-1186] proof. A proof contains the encoded trie nodes
 * from the root node to the leaf node storing state data.
 * @param proof an EIP-1186 proof to create trie from
 * @param trieOpts trie opts to be applied to returned trie
 * @returns new trie created from given proof
 */
export async function createMPTFromProof(proof: Proof, trieOpts?: MPTOpts) {
  const shouldVerifyRoot = trieOpts?.root !== undefined
  const trie = new MerklePatriciaTrie(trieOpts)
  const root = await updateMPTFromMerkleProof(trie, proof, shouldVerifyRoot)
  trie.root(root)
  await trie.persistRoot()
  return trie
}
