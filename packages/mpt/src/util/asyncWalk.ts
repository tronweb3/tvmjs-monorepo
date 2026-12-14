import { bytesToHex, equalsBytes } from '@tvmjs/util'

import { BranchMPTNode } from '../node/branch.ts'
import { ExtensionMPTNode } from '../node/extension.ts'

import type { MerklePatriciaTrie } from '../mpt.ts'
import type { MPTNode, NodeReferenceOrRawMPTNode } from '../types.ts'

export type NodeFilter = (node: MPTNode, key: number[]) => Promise<boolean>
export type OnFound = (node: MPTNode, key: number[]) => Promise<any>

export interface WalkOptions {
  /**
   * Stop at missing descendants instead of rejecting. This is useful for walking sparse proof
   * tries. The requested root is always required, even when this option is enabled.
   * Defaults to `true` for compatibility with sparse-trie traversal.
   */
  allowMissingNodes?: boolean
}

/**
 * Walk MerklePatriciaTrie via async generator
 * @param nodeHash - The root key to walk on.
 * @param currentKey - The current (partial) key.
 * @param onFound - Called on every node found (before filter)
 * @param filter - Filter nodes yielded by the generator.
 * @param visited - Nodes on the current path, for cycle detection
 * @param options - Traversal behavior for missing descendants.
 * @returns AsyncIterable<{ node: MPTNode; currentKey: number[] }>
 * Iterate through nodes with
 * `for await (const { node, currentKey } of trie._walkTrie(root)) { ... }`
 */
export async function* _walkTrie(
  this: MerklePatriciaTrie,
  nodeHash: NodeReferenceOrRawMPTNode,
  currentKey: number[] = [],
  onFound: OnFound = async (_trieNode: MPTNode, _key: number[]) => {},
  filter: NodeFilter = async (_trieNode: MPTNode, _key: number[]) => true,
  visited: Set<string> = new Set<string>(),
  options: WalkOptions = {},
): AsyncIterable<{ node: MPTNode; currentKey: number[] }> {
  yield* walkTrieNode.call(
    this,
    nodeHash,
    currentKey,
    onFound,
    filter,
    visited,
    true,
    options.allowMissingNodes ?? true,
  )
}

async function* walkTrieNode(
  this: MerklePatriciaTrie,
  nodeHash: NodeReferenceOrRawMPTNode,
  currentKey: number[],
  onFound: OnFound,
  filter: NodeFilter,
  visited: Set<string>,
  isRoot: boolean,
  allowMissingNodes: boolean,
): AsyncIterable<{ node: MPTNode; currentKey: number[] }> {
  if (isRoot && nodeHash instanceof Uint8Array && equalsBytes(nodeHash, this.EMPTY_TRIE_ROOT)) {
    return
  }

  let node: MPTNode
  try {
    node = await this.lookupNode(nodeHash)
  } catch (error) {
    // Sparse proof tries intentionally omit unrelated descendants. Do not treat a missing root,
    // a database/decode failure, or a caller callback error as an empty traversal.
    if (
      !isRoot &&
      allowMissingNodes &&
      error instanceof Error &&
      error.message === 'Missing node in DB'
    ) {
      return
    }
    throw error
  }

  const nodeId = bytesToHex(this.hash(node.serialize()))
  if (visited.has(nodeId)) return
  visited.add(nodeId)
  try {
    await onFound(node, currentKey)
    if (await filter(node, currentKey)) {
      yield { node, currentKey }
    }
    if (node instanceof BranchMPTNode) {
      for (const [nibble, childNode] of node.getChildren()) {
        const nextKey = [...currentKey, nibble]
        yield* walkTrieNode.call(
          this,
          childNode,
          nextKey,
          onFound,
          filter,
          visited,
          false,
          allowMissingNodes,
        )
      }
    } else if (node instanceof ExtensionMPTNode) {
      const childNode = node.value()
      const nextKey = [...currentKey, ...node._nibbles]
      yield* walkTrieNode.call(
        this,
        childNode,
        nextKey,
        onFound,
        filter,
        visited,
        false,
        allowMissingNodes,
      )
    }
  } finally {
    // Identical subtrees may legitimately occur under different key prefixes.
    visited.delete(nodeId)
  }
}
