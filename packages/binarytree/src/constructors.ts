import { blake3 } from '@noble/hashes/blake3.js'
import {
  KeyEncoding,
  MapDB,
  ValueEncoding,
  bytesToUnprefixedHex,
  unprefixedHexToBytes,
} from '@tvmjs/util'

import { BinaryTree } from './binaryTree.ts'
import { ROOT_DB_KEY } from './types.ts'

import type { BinaryTreeOpts } from './types.ts'

export async function createBinaryTree(opts?: Partial<BinaryTreeOpts>) {
  // Match the unprefixed hex keys written by CheckpointDB in persistRoot().
  const key = bytesToUnprefixedHex(ROOT_DB_KEY)

  // Provide sensible default options
  const parsedOptions = {
    ...opts,
    db: opts?.db ?? new MapDB<string, Uint8Array>(),
    useRootPersistence: opts?.useRootPersistence ?? false,
    cacheSize: opts?.cacheSize ?? 0,
    hashFunction: opts?.hashFunction ?? blake3,
  }

  if (parsedOptions.useRootPersistence === true && parsedOptions.root === undefined) {
    const root = await parsedOptions.db.get(key, {
      keyEncoding: KeyEncoding.Bytes,
      valueEncoding: ValueEncoding.Bytes,
    })
    if (typeof root === 'string') {
      parsedOptions.root = unprefixedHexToBytes(root)
    } else {
      parsedOptions.root = root
    }
  }

  // Construct first so root() validates length before any persistence marker is overwritten.
  const tree = new BinaryTree(parsedOptions)
  if (parsedOptions.useRootPersistence === true && opts?.root !== undefined) {
    await tree.persistRoot()
  }
  // If the root node does not exist, initialize the empty root node
  if (parsedOptions.root === undefined) await tree.createRootNode()
  return tree
}
