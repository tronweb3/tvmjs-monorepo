import { EthereumJSErrorWithoutCode, bytesToHex, equalsBytes } from '@tvmjs/util'

import { createBinaryTree } from './constructors.ts'
import { decodeBinaryNode, isStemBinaryNode } from './node/index.ts'

import type { BinaryTree } from './binaryTree.ts'
import type { BinaryNode } from './node/index.ts'

/**
 * Saves the nodes from a proof into the tree.
 * @param proof
 */
export async function binaryTreeFromProof(proof: Uint8Array[]): Promise<BinaryTree> {
  const proofTrie = await createBinaryTree()
  const putStack: [Uint8Array, BinaryNode][] = proof.map((bytes) => {
    const node = decodeBinaryNode(bytes)
    return [proofTrie['merkelize'](node), node]
  })
  await proofTrie.saveStack(putStack)
  const root = putStack[0][0]
  proofTrie.root(root)
  return proofTrie
}

/**
 * Verifies a proof.
 * @param rootHash
 * @param key
 * @param proof
 * @throws If proof is found to be invalid.
 * @returns The value from the key, or null if valid proof of non-existence.
 */
export async function verifyBinaryProof(
  rootHash: Uint8Array,
  key: Uint8Array,
  proof: Uint8Array[],
): Promise<Uint8Array | null> {
  if (key.length !== 32) {
    throw EthereumJSErrorWithoutCode('Invalid proof key length: expected 32 bytes')
  }
  // An empty proof can only prove non-existence in an empty tree.
  if (proof.length === 0) {
    if (!equalsBytes(rootHash, new Uint8Array(32))) {
      throw EthereumJSErrorWithoutCode('rootHash does not match proof root')
    }
    return null
  }
  const proofTrie = await binaryTreeFromProof(proof)
  if (!equalsBytes(proofTrie.root(), rootHash)) {
    throw EthereumJSErrorWithoutCode('rootHash does not match proof root')
  }
  const stem = key.slice(0, 31)
  const foundPath = await proofTrie.findPath(stem)
  const traversed = new Set(foundPath.stack.map(([node]) => bytesToHex(node.serialize())))
  if (foundPath.node !== null) traversed.add(bytesToHex(foundPath.node.serialize()))

  // Hash equality alone is insufficient: different path metadata can have the same hash.
  // Require every supplied encoding to occur on the authenticated traversal.
  for (const raw of proof) {
    if (!traversed.has(bytesToHex(raw))) {
      throw EthereumJSErrorWithoutCode('Proof is invalid: extraneous or conflicting node')
    }
  }
  if (foundPath.node === null) return null
  if (!isStemBinaryNode(foundPath.node) || !equalsBytes(foundPath.node.stem, stem)) {
    throw EthereumJSErrorWithoutCode('Proof is invalid: target stem mismatch')
  }
  return foundPath.node.getValue(key[31])
}
