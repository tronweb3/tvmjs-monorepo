// Some more secure presets when using e.g. JS `call`
'use strict'

import { keccak_256 } from '@noble/hashes/sha3.js'
import { RLP } from '@tvmjs/rlp'
import {
  BIGINT_0,
  EthereumJSErrorWithoutCode,
  KeyEncoding,
  Lock,
  MapDB,
  RLP_EMPTY_STRING,
  ValueEncoding,
  bytesToBigInt,
  bytesToHex,
  bytesToUnprefixedHex,
  bytesToUtf8,
  concatBytes,
  equalsBytes,
  isDebugEnabled,
} from '@tvmjs/util'
import debug from 'debug'

import { CheckpointDB } from './db/checkpointDB.ts'
import {
  BranchMPTNode,
  ExtensionMPTNode,
  LeafMPTNode,
  decodeMPTNode,
  decodeRawMPTNode,
  isRawMPTNode,
} from './node/index.ts'
import { ROOT_DB_KEY } from './types.ts'
import { _walkTrie } from './util/asyncWalk.ts'
import { bytesToNibbles, matchingNibbleLength, nibblesTypeToPackedBytes } from './util/nibbles.ts'
import { WalkController } from './util/walkController.ts'

import type { BatchDBOp, DB } from '@tvmjs/util'
import type { Debugger } from 'debug'
import type {
  BranchMPTNodeBranchValue,
  FoundNodeFunction,
  MPTNode,
  MPTOpts,
  MPTOptsWithDefaults,
  Nibbles,
  NodeReferenceOrRawMPTNode,
  Path,
  TrieShallowCopyOpts,
} from './types.ts'
import type { OnFound } from './util/asyncWalk.ts'

/**
 * The basic trie interface, use with `import { MerklePatriciaTrie } from '@tvmjs/mpt'`.
 *
 * A MerklePatriciaTrie object can be created with the constructor method:
 *
 * - {@link createMPT}
 *
 * A sparse MerklePatriciaTrie object can be created from a merkle proof:
 *
 * - {@link createMPTFromProof}
 */
/**
 * Merkle Patricia Trie - a space-optimized trie where each node with only one child
 * is merged with its parent. Used for Ethereum state and storage.
 *
 * Node types:
 * - Branch: 16-way branch + optional value (for keys ending at this node)
 * - Extension: short path (nibbles) → child node
 * - Leaf: remaining path (nibbles) → value
 */
interface DagDelta {
  addedActive: Set<string>
  removedActive: Set<string>
  addedShared: Set<string>
  removedShared: Set<string>
  prevDagTrackingComplete: boolean
  savedActive?: Set<string>
  savedShared?: Set<string>
  trackingInvalidated?: boolean
}

export class MerklePatriciaTrie {
  /** Options with defaults applied */
  protected readonly _opts: MPTOptsWithDefaults = {
    useKeyHashing: false,
    useKeyHashingFunction: keccak_256,
    keyPrefix: undefined,
    useRootPersistence: false,
    useNodePruning: false,
    cacheSize: 0,
    valueEncoding: ValueEncoding.String,
  }

  /** The root for an empty trie */
  EMPTY_TRIE_ROOT: Uint8Array

  /** The backend DB */
  protected _db!: CheckpointDB
  protected _hashLen: number
  protected _lock = new Lock()
  private _pendingCheckpointOps = 0
  protected _root: Uint8Array
  protected _activeNodeHashes?: Set<string>
  protected _sharedNodeHashes?: Set<string>
  protected _dagDeltaStack: DagDelta[] = []
  protected _dagTrackingComplete: boolean = true

  /** Debug logging */
  protected DEBUG: boolean
  protected _debug: Debugger = debug('mpt:#')
  protected debug: (...args: any) => void

  /**
   * Creates a new trie.
   * @param opts Options for instantiating the trie
   *
   * Note: in most cases, {@link createMPT} constructor should be used.  It uses the same API but provides sensible defaults
   */
  constructor(opts?: MPTOpts) {
    if (opts?.valueEncoding !== undefined && opts.db === undefined) {
      throw EthereumJSErrorWithoutCode('`valueEncoding` can only be set if a `db` is provided')
    }
    if (opts !== undefined) {
      this._opts = { ...this._opts, ...opts }
      this._opts.useKeyHashingFunction =
        opts.common?.customCrypto.keccak256 ?? opts.useKeyHashingFunction ?? keccak_256
    }
    const valueEncoding =
      opts?.db !== undefined ? (opts.valueEncoding ?? ValueEncoding.String) : ValueEncoding.Bytes

    this.DEBUG = isDebugEnabled('tvmjs')
    this.debug = this.DEBUG
      ? (message: string, namespaces: string[] = []) => {
          let logger = this._debug
          for (const namespace of namespaces) {
            logger = logger.extend(namespace)
          }
          logger(message)
        }
      : (..._args: unknown[]) => {}

    this.database(opts?.db ?? new MapDB<string, Uint8Array>(), valueEncoding)

    this.EMPTY_TRIE_ROOT = this.hash(RLP_EMPTY_STRING)
    this._hashLen = this.EMPTY_TRIE_ROOT.length
    this._root = this.EMPTY_TRIE_ROOT

    if (opts?.root) {
      this.root(opts.root)
    }
    if (this._opts.useNodePruning) {
      this._activeNodeHashes = new Set()
      this._sharedNodeHashes = new Set()
      this._dagTrackingComplete =
        opts?.root === undefined || equalsBytes(this.root(), this.EMPTY_TRIE_ROOT)
    }
    this.DEBUG &&
      this.debug(`Trie created:
    || Root: ${bytesToHex(this.root())}
    || Secure: ${this._opts.useKeyHashing}
    || Persistent: ${this._opts.useRootPersistence}
    || Pruning: ${this._opts.useNodePruning}
    || CacheSize: ${this._opts.cacheSize}
    || ----------------`)
  }

  database(db?: DB<string, string | Uint8Array>, valueEncoding?: ValueEncoding) {
    if (db !== undefined) {
      if (db instanceof CheckpointDB) {
        throw EthereumJSErrorWithoutCode('Cannot pass in an instance of CheckpointDB')
      }

      this._db = new CheckpointDB({ db, cacheSize: this._opts.cacheSize, valueEncoding })
      // Storage tries and historical views must keep the backing database's encoding.
      this._opts.valueEncoding = valueEncoding ?? ValueEncoding.String
    }

    return this._db
  }

  private _validateRootLength(root: Uint8Array): void {
    if (root.length !== this._hashLen) {
      throw EthereumJSErrorWithoutCode(
        `Invalid root length. Roots are ${this._hashLen} bytes, got ${root.length} bytes`,
      )
    }
  }

  /**
   * Gets and/or Sets the current root of the `trie`
   */
  root(value?: Uint8Array | null): Uint8Array {
    if (value !== undefined) {
      if (value === null) {
        value = this.EMPTY_TRIE_ROOT
      }
      this.DEBUG && this.debug(`Setting root to ${bytesToHex(value)}`)
      this._validateRootLength(value)

      if (this._opts.useNodePruning && !equalsBytes(this._root, value)) {
        if (this._dagDeltaStack.length > 0) {
          const top = this._dagDeltaStack[this._dagDeltaStack.length - 1]
          if (top.savedActive === undefined) {
            const sActive: Set<string> =
              this._activeNodeHashes !== undefined
                ? new Set(this._activeNodeHashes)
                : new Set<string>()
            const sShared: Set<string> =
              this._sharedNodeHashes !== undefined
                ? new Set(this._sharedNodeHashes)
                : new Set<string>()
            for (const hex of top.addedActive) sActive.delete(hex)
            for (const hex of top.removedActive) sActive.add(hex)
            for (const hex of top.addedShared) sShared.delete(hex)
            for (const hex of top.removedShared) sShared.add(hex)
            top.savedActive = sActive
            top.savedShared = sShared
          }
          for (const d of this._dagDeltaStack) {
            d.trackingInvalidated = true
          }
        }
        if (equalsBytes(value, this.EMPTY_TRIE_ROOT)) {
          this._activeNodeHashes?.clear()
          this._sharedNodeHashes?.clear()
          this._dagTrackingComplete = true
        } else {
          this._activeNodeHashes?.clear()
          this._sharedNodeHashes?.clear()
          this._dagTrackingComplete = false
        }
      }

      this._root = value
    }
    return this._root
  }

  /**
   * Checks if a given root exists.
   */
  async checkRoot(root: Uint8Array): Promise<boolean> {
    try {
      const value = await this.lookupNode(root)
      return value !== null
    } catch (error: any) {
      if (error.message === 'Missing node in DB') {
        return equalsBytes(root, this.EMPTY_TRIE_ROOT)
      } else {
        throw error
      }
    }
  }

  /**
   * Gets a value given a `key`
   * @param key - the key to search for
   * @param throwIfMissing - if true, throws if any nodes are missing. Used for verifying proofs. (default: false)
   * @returns A Promise that resolves to `Uint8Array` if a value was found or `null` if no value was found.
   */
  async get(key: Uint8Array, throwIfMissing = false): Promise<Uint8Array | null> {
    this.DEBUG && this.debug(`Key: ${bytesToHex(key)}`, ['get'])
    if (equalsBytes(this.root(), this.EMPTY_TRIE_ROOT)) return null
    const { node, remaining } = await this.findPath(this.appliedKey(key), throwIfMissing)
    let value: Uint8Array | null = null
    if (node && remaining.length === 0) {
      value = node.value()
    }
    this.DEBUG && this.debug(`Value: ${value === null ? 'null' : bytesToHex(value)}`, ['get'])
    return value
  }

  /**
   * Stores a given `value` at the given `key` or do a delete if `value` is empty
   * (delete operations are only executed on DB with `deleteFromDB` set to `true`)
   * @param key
   * @param value
   * @returns A Promise that resolves once value is stored.
   * @throws If a node required to store the value is missing from the database.
   */
  async put(
    key: Uint8Array,
    value: Uint8Array | null,
    skipKeyTransform: boolean = false,
  ): Promise<void> {
    this.DEBUG && this.debug(`Key: ${bytesToHex(key)}`, ['put'])
    this.DEBUG && this.debug(`Value: ${value === null ? 'null' : bytesToHex(value)}`, ['put'])
    if (this._opts.useRootPersistence && equalsBytes(key, ROOT_DB_KEY)) {
      throw EthereumJSErrorWithoutCode(
        `Attempted to set '${bytesToUtf8(ROOT_DB_KEY)}' key but it is not allowed.`,
      )
    }

    // If value is empty, delete
    if (value === null || value.length === 0) {
      return this.del(key, skipKeyTransform)
    }

    await this._lock.acquire()
    try {
      await this._ensureDagTracking()
      const appliedKey = skipKeyTransform ? key : this.appliedKey(key)
      if (equalsBytes(this.root(), this.EMPTY_TRIE_ROOT)) {
        await this._createInitialNode(appliedKey, value)
      } else {
        // A missing referenced node is an incomplete trie, not an absent key.
        // Reject it before updating or pruning any part of the path.
        const { node, remaining, stack } = await this.findPath(appliedKey, true)
        const previousValue = node?.value()
        if (
          (node instanceof LeafMPTNode || node instanceof BranchMPTNode) &&
          remaining.length === 0 &&
          previousValue &&
          equalsBytes(previousValue, value)
        ) {
          return
        }
        const pruneOps = this._opts.useNodePruning ? this._createPruneDeleteOps(stack) : []
        await this._updateNode(appliedKey, value, remaining, stack, pruneOps)
      }
    } finally {
      this._lock.release()
    }
  }

  /**
   * Deletes a value given a `key` from the trie
   * (delete operations are only executed on DB with `deleteFromDB` set to `true`)
   * @param key
   * @returns A Promise that resolves once value is deleted.
   */
  async del(key: Uint8Array, skipKeyTransform: boolean = false): Promise<void> {
    this.DEBUG && this.debug(`Key: ${bytesToHex(key)}`, ['del'])
    await this._lock.acquire()
    try {
      await this._ensureDagTracking()
      const appliedKey = skipKeyTransform ? key : this.appliedKey(key)
      if (equalsBytes(this.root(), this.EMPTY_TRIE_ROOT)) return
      const { node, remaining, stack } = await this.findPath(appliedKey, true)
      const keyExists = node !== null && remaining.length === 0 && node.value() !== null

      let ops: BatchDBOp[] = []
      // Only delete if the `key` currently has any value
      if (this._opts.useNodePruning && keyExists) {
        ops = this._createPruneDeleteOps(stack)
      }
      if (keyExists) {
        // Prune candidates for the replaced path are filtered together with the
        // nodes _deleteNode removes, in a single safe-prune pass after the new root
        // is set. Filtering them in a second pass would see shared marks already
        // expired by the first pass and delete nodes that are still referenced.
        await this._deleteNode(appliedKey, stack, ops)
      } else {
        await this.persistRoot()
      }
    } finally {
      this._lock.release()
    }
  }

  // ─── Path finding ───────────────────────────────────────────────────────────

  /**
   * Finds the path from root to the node for the given key.
   * Walks the trie, matching nibbles at each level. Returns the target node (if found)
   * and the stack of nodes along the path (needed for updates/deletes).
   *
   * @param key - the search key (bytes)
   * @param throwIfMissing - if true, throws when nodes are missing (e.g. proof verification)
   * @param partialPath - optional pre-loaded stack for resuming from a mid-path node
   */
  async findPath(
    key: Uint8Array,
    throwIfMissing = false,
    partialPath: {
      stack: MPTNode[]
    } = {
      stack: [],
    },
  ): Promise<Path> {
    const targetKey = bytesToNibbles(key)
    const keyLen = targetKey.length
    const stack: MPTNode[] = Array.from({ length: keyLen })

    // Pre-fill stack from partialPath when resuming a previous walk
    let pathProgress = 0
    for (let stackIndex = 0; stackIndex < partialPath.stack.length - 1; stackIndex++) {
      stack[stackIndex] = partialPath.stack[stackIndex]
      pathProgress +=
        stack[stackIndex] instanceof BranchMPTNode
          ? 1
          : (stack[stackIndex] as ExtensionMPTNode).keyLength()
    }

    this.DEBUG && this.debug(`Target (${targetKey.length}): [${targetKey}]`, ['find_path'])
    let result: Path | null = null

    const onFound: FoundNodeFunction = async (
      _nodeRef,
      node,
      currentKeyNibbles,
      walkController,
    ) => {
      stack[pathProgress] = node as MPTNode

      if (node instanceof BranchMPTNode) {
        if (pathProgress === keyLen) {
          result = { node, remaining: [], stack }
        } else {
          const branchIndex = targetKey[pathProgress]
          const branchNode = node.getBranch(branchIndex)
          this.DEBUG &&
            this.debug(
              branchNode === null
                ? 'NULL'
                : `Branch ${branchIndex}: ${branchNode instanceof Uint8Array ? bytesToHex(branchNode) : 'raw'}`,
              ['find_path', 'branch_node'],
            )
          if (!branchNode) {
            result = { node: null, remaining: targetKey.slice(pathProgress), stack }
          } else {
            pathProgress++
            walkController.onlyBranchIndex(node, currentKeyNibbles, branchIndex)
          }
        }
      } else if (node instanceof LeafMPTNode) {
        const leafStartProgress = pathProgress
        if (keyLen - pathProgress > node.key().length) {
          result = { node: null, remaining: targetKey.slice(leafStartProgress), stack }
          return
        }
        for (const nibble of node.key()) {
          if (nibble !== targetKey[pathProgress]) {
            result = { node: null, remaining: targetKey.slice(leafStartProgress), stack }
            return
          }
          pathProgress++
        }
        result = { node, remaining: [], stack }
      } else if (node instanceof ExtensionMPTNode) {
        const extensionStartProgress = pathProgress
        this.DEBUG &&
          this.debug(
            `Extension key: [${node.key()}] vs expected [${targetKey.slice(pathProgress, pathProgress + node.key().length)}]`,
            ['find_path', 'extension_node'],
          )
        for (const nibble of node.key()) {
          if (nibble !== targetKey[pathProgress]) {
            result = { node: null, remaining: targetKey.slice(extensionStartProgress), stack }
            return
          }
          pathProgress++
        }
        walkController.allChildren(node, currentKeyNibbles)
      }
    }
    const startingNode = partialPath.stack[partialPath.stack.length - 1]
    const start = startingNode !== undefined ? this.hash(startingNode.serialize()) : this.root()
    try {
      this.DEBUG &&
        this.debug(
          `Walking trie from ${startingNode === undefined ? 'ROOT' : 'NODE'}: ${bytesToHex(start)}`,
          ['find_path'],
        )
      await this.walkTrie(start, onFound)
    } catch (error: any) {
      if (error.message !== 'Missing node in DB' || throwIfMissing) {
        throw error
      }
    }

    if (result === null) {
      result = { node: null, remaining: [], stack }
    }
    this.DEBUG &&
      this.debug(
        result.node !== null
          ? `Target Node FOUND for ${bytesToNibbles(key)}`
          : `Target Node NOT FOUND`,
        ['find_path'],
      )

    result.stack = result.stack.filter((stackEntry) => stackEntry !== undefined)
    this.DEBUG &&
      this.debug(
        `Result:
        || Node: ${result.node === null ? 'null' : result.node.constructor.name}
        || Remaining: [${result.remaining}]\n|| Stack: ${result.stack
          .map((stackEntry) => stackEntry.constructor.name)
          .join(', ')}`,
        ['find_path'],
      )
    return result
  }

  /**
   * Walks a trie until finished.
   * @param root
   * @param onFound - callback to call when a node is found. This schedules new tasks. If no tasks are available, the Promise resolves.
   * @returns Resolves when finished walking trie.
   */
  async walkTrie(root: Uint8Array, onFound: FoundNodeFunction): Promise<void> {
    await WalkController.newWalk(onFound, this, root)
  }

  walkTrieIterable = _walkTrie.bind(this)

  /**
   * Executes a callback for each node in the trie.
   * @param onFound - callback to call when a node is found.
   * @returns Resolves when finished walking trie.
   */
  async walkAllNodes(onFound: OnFound): Promise<void> {
    for await (const { node, currentKey } of this.walkTrieIterable(
      this.root(),
      [],
      undefined,
      undefined,
      undefined,
      { allowMissingNodes: false },
    )) {
      await onFound(node, currentKey)
    }
  }

  /**
   * Executes a callback for each value node in the trie.
   * @param onFound - callback to call when a node is found.
   * @returns Resolves when finished walking trie.
   */
  async walkAllValueNodes(onFound: OnFound): Promise<void> {
    for await (const { node, currentKey } of this.walkTrieIterable(
      this.root(),
      [],
      undefined,
      async (node) => {
        return (
          node instanceof LeafMPTNode || (node instanceof BranchMPTNode && node.value() !== null)
        )
      },
      undefined,
      { allowMissingNodes: false },
    )) {
      await onFound(node, currentKey)
    }
  }

  // ─── Node persistence (internal) ─────────────────────────────────────────────

  /**
   * Rebuilds active and shared node sets from the current root when a trie
   * was instantiated or root was set from an existing DB without complete DAG tracking.
   */
  protected async _ensureDagTracking(): Promise<void> {
    if (!this._opts.useNodePruning || this._dagTrackingComplete) return
    if (equalsBytes(this.root(), this.EMPTY_TRIE_ROOT)) {
      this._dagTrackingComplete = true
      return
    }

    const active = new Set<string>()
    const shared = new Set<string>()
    try {
      await this.walkTrie(this.root(), async (nodeRef, node, _nibbles, walkController) => {
        if (nodeRef !== null && nodeRef !== undefined && !Array.isArray(nodeRef)) {
          const hex = bytesToUnprefixedHex(nodeRef as Uint8Array)
          if (active.has(hex)) {
            shared.add(hex)
          } else {
            active.add(hex)
          }
        }
        if (node !== null) {
          walkController.allChildren(node, _nibbles)
        }
      })
      this._activeNodeHashes = active
      this._sharedNodeHashes = shared
      this._dagTrackingComplete = true
      if (this._dagDeltaStack.length > 0) {
        for (const d of this._dagDeltaStack) {
          d.trackingInvalidated = true
        }
      }
    } catch {
      // If walk fails (e.g. missing node in partial proof trie), keep _dagTrackingComplete false
      // so pruning falls back to conservative checks without deleting candidates
      this._dagTrackingComplete = false
    }
  }

  protected _recordDeltaAddedActive(hex: string) {
    if (this._dagDeltaStack.length === 0) return
    const top = this._dagDeltaStack[this._dagDeltaStack.length - 1]
    if (top.removedActive.has(hex)) {
      top.removedActive.delete(hex)
    } else {
      top.addedActive.add(hex)
    }
  }

  protected _recordDeltaRemovedActive(hex: string) {
    if (this._dagDeltaStack.length === 0) return
    const top = this._dagDeltaStack[this._dagDeltaStack.length - 1]
    if (top.addedActive.has(hex)) {
      top.addedActive.delete(hex)
    } else {
      top.removedActive.add(hex)
    }
  }

  protected _recordDeltaAddedShared(hex: string) {
    if (this._dagDeltaStack.length === 0) return
    const top = this._dagDeltaStack[this._dagDeltaStack.length - 1]
    if (top.removedShared.has(hex)) {
      top.removedShared.delete(hex)
    } else {
      top.addedShared.add(hex)
    }
  }

  protected _recordDeltaRemovedShared(hex: string) {
    if (this._dagDeltaStack.length === 0) return
    const top = this._dagDeltaStack[this._dagDeltaStack.length - 1]
    if (top.addedShared.has(hex)) {
      top.addedShared.delete(hex)
    } else {
      top.removedShared.add(hex)
    }
  }

  protected _registerNodeRef(rawHash: Uint8Array) {
    if (this._activeNodeHashes === undefined || this._sharedNodeHashes === undefined) return
    const hex = bytesToUnprefixedHex(rawHash)
    if (this._activeNodeHashes.has(hex)) {
      if (!this._sharedNodeHashes.has(hex)) {
        this._sharedNodeHashes.add(hex)
        this._recordDeltaAddedShared(hex)
      }
    } else {
      this._activeNodeHashes.add(hex)
      this._recordDeltaAddedActive(hex)
    }
  }

  /**
   * Creates the initial leaf node when inserting into an empty trie.
   * @private
   */
  protected async _createInitialNode(key: Uint8Array, value: Uint8Array): Promise<void> {
    const newNode = new LeafMPTNode(bytesToNibbles(key), value)

    const encoded = newNode.serialize()
    const root = this.hash(encoded)
    await this._db.put(this._getDbKey(root), encoded)
    await this.persistRoot(root)
    this._root = root
    this._registerNodeRef(root)
  }

  /**
   * Retrieves a node from db by hash.
   */
  async lookupNode(node: Uint8Array | Uint8Array[]): Promise<MPTNode> {
    if (isRawMPTNode(node)) {
      const decoded = decodeRawMPTNode(node)
      this.DEBUG && this.debug(`${decoded.constructor.name}`, ['lookup_node', 'raw_node'])
      return decoded
    }
    this.DEBUG && this.debug(`${bytesToHex(node)}`, ['lookup_node', 'by_hash'])
    const value = (await this._db.get(this._getDbKey(node))) ?? null

    if (value === null) {
      // Dev note: this error message text is used for error checking in `checkRoot`, `verifyMPTWithMerkleProof`, and `findPath`
      throw EthereumJSErrorWithoutCode('Missing node in DB')
    }

    const decoded = decodeMPTNode(value)
    this.DEBUG && this.debug(`${decoded.constructor.name} found in DB`, ['lookup_node', 'by_hash'])
    return decoded
  }

  /**
   * True when we're updating an existing leaf value (key already exists, no structural change).
   * @private
   */
  protected _isMatchingLeafUpdate(
    lastNode: MPTNode,
    stack: MPTNode[],
    fullKeyNibbles: Nibbles,
    keyRemainder: Nibbles,
  ): boolean {
    if (!(lastNode instanceof LeafMPTNode) || keyRemainder.length !== 0) {
      return false
    }
    let keyOffset = 0
    for (const stackNode of stack) {
      keyOffset += stackNode instanceof BranchMPTNode ? 1 : stackNode.key().length
    }
    return (
      matchingNibbleLength(lastNode.key(), fullKeyNibbles.slice(keyOffset)) ===
      lastNode.key().length
    )
  }

  /**
   * Applies a value update given the path from findPath. Modifies the stack in-place
   * to represent the new structure, then calls saveStack to persist.
   *
   * Three cases:
   * 1. Match leaf: key exists, just update value (no structure change)
   * 2. Branch: add new leaf to branch, or set branch value
   * 3. Extension/Leaf with diverging path: create new branch at divergence, re-hang old + new leaf
   *
   * @private
   */
  protected async _updateNode(
    keyBytes: Uint8Array,
    value: Uint8Array,
    keyRemainder: Nibbles,
    stack: MPTNode[],
    opStack: BatchDBOp[] = [],
  ): Promise<void> {
    const lastNode = stack.pop()
    if (!lastNode) {
      throw EthereumJSErrorWithoutCode('Stack underflow')
    }

    const fullKeyNibbles = bytesToNibbles(keyBytes)
    const matchLeaf = this._isMatchingLeafUpdate(lastNode, stack, fullKeyNibbles, keyRemainder)

    if (matchLeaf) {
      // Case 1: Key already exists at this leaf – update value in place
      lastNode.value(value)
      stack.push(lastNode)
    } else if (lastNode instanceof BranchMPTNode) {
      // Case 2: Insert into branch – either new leaf on empty slot or set branch value
      stack.push(lastNode)
      if (keyRemainder.length !== 0) {
        keyRemainder.shift()
        stack.push(new LeafMPTNode(keyRemainder, value))
      } else {
        lastNode.value(value)
      }
    } else {
      // Case 3: Last node is Extension or Leaf – path diverges. Create branch at divergence point
      const lastKey = lastNode.key()
      const matchingLength = matchingNibbleLength(lastKey, keyRemainder)
      const newBranchMPTNode = new BranchMPTNode()

      if (matchingLength !== 0) {
        const newExtNode = new ExtensionMPTNode(lastNode.key().slice(0, matchingLength), value)
        stack.push(newExtNode)
        lastKey.splice(0, matchingLength)
        keyRemainder.splice(0, matchingLength)
      }

      stack.push(newBranchMPTNode)

      if (lastKey.length !== 0) {
        const branchKey = lastKey.shift()!
        if (lastKey.length !== 0 || lastNode instanceof LeafMPTNode) {
          lastNode.key(lastKey)
          const formattedNode = this._formatNode(
            lastNode,
            false,
            opStack,
          ) as NodeReferenceOrRawMPTNode
          newBranchMPTNode.setBranch(branchKey, formattedNode)
        } else {
          this._formatNode(lastNode, false, opStack, true)
          newBranchMPTNode.setBranch(branchKey, lastNode.value())
        }
      } else {
        newBranchMPTNode.value(lastNode.value())
      }

      if (keyRemainder.length !== 0) {
        keyRemainder.shift()
        stack.push(new LeafMPTNode(keyRemainder, value))
      } else {
        newBranchMPTNode.value(value)
      }
    }

    await this.saveStack(fullKeyNibbles, stack, opStack)
  }

  /**
   * Removes a key from the trie. Handles two main cases:
   * - Deleting from a leaf: remove leaf, possibly collapse parent branch
   * - Deleting from a branch value: clear value, possibly collapse if branch has single child
   *
   * A branch with one child can only collapse when it has no value of its own.
   * A branch with a value and no children becomes a leaf.
   *
   * @private
   */
  protected async _deleteNode(
    keyBytes: Uint8Array,
    stack: MPTNode[],
    pruneOps: BatchDBOp[] = [],
  ): Promise<void> {
    /**
     * Collapses a branch with one child into a simpler structure.
     * Parent can be: Branch (branch→branch), Extension (ext→branch), or null (branch is root).
     */
    const collapseBranchWithOneChild = (
      pathNibbles: Nibbles,
      branchIndex: number,
      childNode: MPTNode,
      parentNode: MPTNode | null | undefined,
      nodeStack: MPTNode[],
      reusedChildRef?: Uint8Array,
    ): Nibbles => {
      const parentIsBranchOrRoot =
        parentNode === null || parentNode === undefined || parentNode instanceof BranchMPTNode

      if (parentIsBranchOrRoot) {
        if (parentNode instanceof BranchMPTNode) nodeStack.push(parentNode)
        if (childNode instanceof BranchMPTNode) {
          const extensionNode = new ExtensionMPTNode([branchIndex], reusedChildRef!)
          nodeStack.push(extensionNode)
          pathNibbles.push(branchIndex)
          return pathNibbles
        } else {
          const childNodeKey = childNode.key()
          childNodeKey.unshift(branchIndex)
          childNode.key(childNodeKey.slice(0))
          nodeStack.push(childNode)
          return pathNibbles.concat(childNodeKey)
        }
      }

      if (!(parentNode instanceof ExtensionMPTNode)) {
        throw EthereumJSErrorWithoutCode('Expected extension node')
      }
      const parentKey = parentNode.key()
      if (childNode instanceof BranchMPTNode) {
        parentKey.push(branchIndex)
        pathNibbles.push(branchIndex)
        parentNode.key(parentKey)
        parentNode.value(reusedChildRef!)
        nodeStack.push(parentNode)
        return pathNibbles
      } else {
        const childNodeKey = childNode.key()
        childNodeKey.unshift(branchIndex)
        const fullPath = parentKey.concat(childNodeKey)
        childNode.key(fullPath)
        nodeStack.push(childNode)
        return pathNibbles.concat(childNodeKey)
      }
    }

    let lastNode = stack.pop()
    if (lastNode === undefined) throw EthereumJSErrorWithoutCode('missing last node')
    let parentNode = stack.pop()
    // Seed with the caller's prune candidates so saveStack filters every
    // candidate of this deletion in one safe-prune pass.
    const opStack: BatchDBOp[] = [...pruneOps]
    let pathNibbles = bytesToNibbles(keyBytes)

    if (parentNode === undefined && lastNode instanceof LeafMPTNode) {
      // Publish the new root before deleting the sole leaf. If pruning fails,
      // the persisted root still points at a valid empty trie. Propagate the
      // prune error without rolling back the published root.
      await this.persistRoot(this.EMPTY_TRIE_ROOT)
      this.root(this.EMPTY_TRIE_ROOT)
      if (this._opts.useNodePruning && pruneOps.length > 0) {
        await this._executeSafePruneOps(pruneOps)
      }
      return
    }

    if (lastNode instanceof BranchMPTNode) {
      lastNode.value(null)
    } else {
      // Deleting a leaf: remove it from parent branch, then consider collapsing
      if (!(parentNode instanceof BranchMPTNode)) {
        throw EthereumJSErrorWithoutCode('Expected branch node')
      }
      const lastNodeKey = lastNode.key()
      pathNibbles.splice(pathNibbles.length - lastNodeKey.length)
      this._formatNode(lastNode, false, opStack, true)
      parentNode.setBranch(pathNibbles.pop()!, null)
      lastNode = parentNode
      parentNode = stack.pop()
    }

    const branchNodes: [number, NodeReferenceOrRawMPTNode][] = lastNode.getChildren()
    const branchValue = lastNode.value()

    if (branchNodes.length === 1 && branchValue === null) {
      // add the one remaining branch node to node above it
      const branchNode = branchNodes[0][1]
      const branchNodeKey = branchNodes[0][0]

      // Collapsing the parent preserves a child branch's incoming reference.
      const foundNode = await this.lookupNode(branchNode)
      const reusedChildRef =
        foundNode instanceof BranchMPTNode ? (branchNode as Uint8Array) : undefined
      if (this._opts.useNodePruning && reusedChildRef === undefined) {
        // The collapsed child node is replaced in this path. Queue it for deletion;
        // _executeSafePruneOps will ensure it is retained if still referenced elsewhere in a Merkle DAG.
        const hashToDelete = isRawMPTNode(branchNode)
          ? this.hash(RLP.encode(branchNode))
          : branchNode
        opStack.push({ type: 'del', key: this._getDbKey(hashToDelete) })
      }

      pathNibbles = collapseBranchWithOneChild(
        pathNibbles,
        branchNodeKey,
        foundNode,
        parentNode as MPTNode,
        stack,
        reusedChildRef,
      )
      await this.saveStack(pathNibbles, stack, opStack)
    } else if (branchNodes.length === 0 && branchValue !== null) {
      const leafNode = new LeafMPTNode([], branchValue)
      if (parentNode instanceof ExtensionMPTNode) {
        leafNode.key(parentNode.key())
      } else if (parentNode instanceof BranchMPTNode) {
        stack.push(parentNode)
      }
      stack.push(leafNode)
      await this.saveStack(pathNibbles, stack, opStack)
    } else {
      // Keep branches with multiple children, or one child and a prefix value.
      if (parentNode) {
        stack.push(parentNode)
      }

      stack.push(lastNode)
      await this.saveStack(pathNibbles, stack, opStack)
    }
  }

  /**
   * Persists the modified node stack to the DB. Processes nodes from leaf toward root,
   * wiring each node's references (extension value, branch slot) to its child's hash.
   *
   * @param key - nibble path that corresponds to the stack
   * @param stack - nodes from findPath/update, bottom (leaf) to top (root)
   * @param opStack - put/del operations accumulated by _formatNode
   */
  async saveStack(pathNibbles: Nibbles, stack: MPTNode[], opStack: BatchDBOp[]): Promise<void> {
    let childHash: Uint8Array | undefined

    while (stack.length > 0) {
      const node = stack.pop()
      if (node === undefined) {
        throw EthereumJSErrorWithoutCode('saveStack: missing node')
      }
      if (node instanceof LeafMPTNode || node instanceof ExtensionMPTNode) {
        pathNibbles.splice(pathNibbles.length - node.key().length)
      }
      if (node instanceof ExtensionMPTNode && childHash !== undefined) {
        node.value(childHash)
      }
      if (node instanceof BranchMPTNode && childHash !== undefined) {
        const branchIndex = pathNibbles.pop()
        node.setBranch(branchIndex!, childHash)
      }
      childHash = this._formatNode(node, stack.length === 0, opStack) as Uint8Array
    }

    const putOps: BatchDBOp[] = []
    const delOps: BatchDBOp[] = []
    for (const op of opStack) {
      if (op.type === 'del') {
        delOps.push(op)
      } else {
        putOps.push(op)
      }
    }
    if (putOps.length > 0) {
      await this._db.batch(putOps)
    }
    if (childHash !== undefined) {
      this.DEBUG && this.debug(`Setting root to ${bytesToHex(childHash)}`)
      await this.persistRoot(childHash)
      this._root = childHash
      if (this._opts.useNodePruning && equalsBytes(childHash, this.EMPTY_TRIE_ROOT)) {
        this._activeNodeHashes?.clear()
        this._sharedNodeHashes?.clear()
        this._dagTrackingComplete = true
      }
    }
    for (const op of putOps) {
      const rawHash = this._opts.keyPrefix ? op.key.slice(this._opts.keyPrefix.length) : op.key
      this._registerNodeRef(rawHash)
    }
    // Root persistence happened before mutating the live root and DAG sets.
    // Only now is it safe to run destructive pruning.
    if (this._opts.useNodePruning && delOps.length > 0) {
      await this._executeSafePruneOps(delOps)
    }
  }

  /**
   * Serializes a node and either stores it (put) or schedules removal (del).
   * Nodes ≥32 bytes (or top-level) are hashed and stored; smaller nodes are inlined as raw.
   *
   * @param node - the node to persist
   * @param topLevel - if true, always store (root must be in DB)
   * @param opStack - accumulates put/del operations for batch commit
   * @param remove - if true, schedule del (used when pruning)
   * @returns hash (for references) or raw encoding (for inline)
   */
  _formatNode(
    node: MPTNode,
    topLevel: boolean,
    opStack: BatchDBOp[],
    remove: boolean = false,
  ): Uint8Array | NodeReferenceOrRawMPTNode | BranchMPTNodeBranchValue[] {
    const encoded = node.serialize()

    if (encoded.length >= 32 || topLevel) {
      const nodeHash = this.hash(encoded)
      const dbKey = this._getDbKey(nodeHash)

      if (remove) {
        if (this._opts.useNodePruning) {
          opStack.push({ type: 'del', key: dbKey })
        }
      } else {
        opStack.push({ type: 'put', key: dbKey, value: encoded })
      }
      return nodeHash
    }

    return node.raw()
  }

  /**
   * The given hash of operations (key additions or deletions) are executed on the trie
   * (delete operations are only executed on DB with `deleteFromDB` set to `true`)
   * @example
   * const ops = [
   *    { type: 'del', key: Uint8Array.from('father') }
   *  , { type: 'put', key: Uint8Array.from('name'), value: Uint8Array.from('Yuri Irsenovich Kim') } // cspell:disable-line
   *  , { type: 'put', key: Uint8Array.from('dob'), value: Uint8Array.from('16 February 1941') }
   *  , { type: 'put', key: Uint8Array.from('spouse'), value: Uint8Array.from('Kim Young-sook') } // cspell:disable-line
   *  , { type: 'put', key: Uint8Array.from('occupation'), value: Uint8Array.from('Clown') }
   * ]
   * await trie.batch(ops)
   * @param ops
   */
  async batch(ops: BatchDBOp[], skipKeyTransform?: boolean): Promise<void> {
    for (const op of ops) {
      if (op.type === 'put') {
        if (op.value === null || op.value === undefined) {
          throw EthereumJSErrorWithoutCode('Invalid batch db operation')
        }
        await this.put(op.key, op.value, skipKeyTransform)
      } else if (op.type === 'del') {
        await this.del(op.key, skipKeyTransform)
      }
    }
    await this.persistRoot()
  }

  /**
   * Verifies that every stored node hash in this trie's namespace is reachable
   * from the root. Metadata and other trie prefixes are outside this check.
   */
  async verifyPrunedIntegrity(): Promise<boolean> {
    const active = new Set<string>()
    try {
      if (!equalsBytes(this.root(), this.EMPTY_TRIE_ROOT)) {
        await this.walkTrie(this.root(), async (nodeRef, node, nibbles, controller) => {
          if (nodeRef !== null && !Array.isArray(nodeRef)) {
            active.add(bytesToUnprefixedHex(nodeRef))
          }
          if (node !== null) controller.allChildren(node, nibbles)
        })
      }
    } catch {
      return false
    }
    const prefix = this._opts.keyPrefix ? bytesToUnprefixedHex(this._opts.keyPrefix) : ''
    const rootKey = bytesToUnprefixedHex(this.appliedKey(ROOT_DB_KEY))
    for (const dbKey of (this._db.db as any)._database.keys() as Iterable<string>) {
      // Ignore other trie namespaces, but detect every unreachable entry in ours.
      if (!dbKey.startsWith(prefix)) continue
      const hash = dbKey.slice(prefix.length)
      if (hash === rootKey) continue
      // A longer prefix can start with ours while belonging to another trie.
      // Only keys with exactly one node hash after our prefix are in scope.
      if (hash.length !== this._hashLen * 2) continue
      if (!active.has(hash)) return false
    }
    return true
  }

  /**
   * Returns a copy of the underlying trie.
   *
   * Note on db: the copy will create a reference to the
   * same underlying database.
   *
   * Note on cache: for memory reasons a copy will by default
   * not recreate a new LRU cache but initialize with cache
   * being deactivated. This behavior can be overwritten by
   * explicitly setting `cacheSize` as an option on the method.
   *
   * @param includeCheckpoints - If true and during a checkpoint, the copy will contain the checkpointing metadata and will use the same scratch as underlying db.
   * If false, the copy uses the state before the outermost pending checkpoint.
   */
  shallowCopy(includeCheckpoints = true, opts?: TrieShallowCopyOpts): MerklePatriciaTrie {
    const root =
      !includeCheckpoints && this.hasCheckpoints() ? this._db.checkpoints[0].root : this.root()
    const trie = new MerklePatriciaTrie({
      ...this._opts,
      db: this._db.db.shallowCopy(),
      root,
      cacheSize: 0,
      ...(opts ?? {}),
    })
    if (includeCheckpoints && this.hasCheckpoints()) {
      trie._db.setCheckpoints(this._db.checkpoints)
    }
    const samePrefix = equalsBytes(
      this._opts.keyPrefix ?? new Uint8Array(),
      trie._opts.keyPrefix ?? new Uint8Array(),
    )
    if (!trie._opts.useNodePruning) {
      return trie
    }
    if (!this._opts.useNodePruning || !samePrefix || this._activeNodeHashes === undefined) {
      // A new namespace or newly enabled pruning must establish its own
      // tracking baseline, including when root() receives the same hash or is checkpointed.
      trie._activeNodeHashes = new Set()
      trie._sharedNodeHashes = new Set()
      trie._dagTrackingComplete = false
      trie._dagDeltaStack =
        includeCheckpoints && this.hasCheckpoints()
          ? this._db.checkpoints.map(() => ({
              addedActive: new Set<string>(),
              removedActive: new Set<string>(),
              addedShared: new Set<string>(),
              removedShared: new Set<string>(),
              prevDagTrackingComplete: false,
              trackingInvalidated: true,
            }))
          : []
    } else {
      trie._activeNodeHashes = new Set(this._activeNodeHashes)
      trie._sharedNodeHashes = new Set(this._sharedNodeHashes)
      trie._dagTrackingComplete = this._dagTrackingComplete
      if (includeCheckpoints && this.hasCheckpoints()) {
        trie._dagDeltaStack = this._dagDeltaStack.map((d) => ({
          addedActive: new Set(d.addedActive),
          removedActive: new Set(d.removedActive),
          addedShared: new Set(d.addedShared),
          removedShared: new Set(d.removedShared),
          prevDagTrackingComplete: d.prevDagTrackingComplete,
          savedActive: d.savedActive !== undefined ? new Set(d.savedActive) : undefined,
          savedShared: d.savedShared !== undefined ? new Set(d.savedShared) : undefined,
          trackingInvalidated: d.trackingInvalidated,
        }))
      } else if (!includeCheckpoints && this.hasCheckpoints()) {
        const hasInvalidated = this._dagDeltaStack.some(
          (d) => d.trackingInvalidated || !d.prevDagTrackingComplete || d.savedActive !== undefined,
        )
        if (hasInvalidated) {
          trie._activeNodeHashes.clear()
          trie._sharedNodeHashes.clear()
          trie._dagTrackingComplete = false
        } else {
          trie._dagTrackingComplete = true
          for (let i = this._dagDeltaStack.length - 1; i >= 0; i--) {
            const delta = this._dagDeltaStack[i]
            for (const hex of delta.addedActive) trie._activeNodeHashes.delete(hex)
            for (const hex of delta.removedActive) trie._activeNodeHashes.add(hex)
            for (const hex of delta.addedShared) trie._sharedNodeHashes.delete(hex)
            for (const hex of delta.removedShared) trie._sharedNodeHashes.add(hex)
          }
        }
        trie._dagDeltaStack = []
      } else {
        trie._dagDeltaStack = []
      }
    }
    return trie
  }

  /**
   * Persists the current root or stages a candidate root without changing the live trie.
   */
  async persistRoot(root = this.root()) {
    if (this._opts.useRootPersistence) {
      this._validateRootLength(root)
      this.DEBUG &&
        this.debug(
          `Persisting root: \n|| RootHash: ${bytesToHex(root)}\n|| RootKey: ${bytesToHex(
            this.appliedKey(ROOT_DB_KEY),
          )}`,
          ['persist_root'],
        )
      await this._db.put(this._getDbKey(this.appliedKey(ROOT_DB_KEY)), root)
    }
  }

  /**
   * Finds all nodes that are stored directly in the db
   * (some nodes are stored raw inside other nodes)
   * called by {@link ScratchReadStream}
   * @private
   */
  protected async _findDbNodes(onFound: FoundNodeFunction): Promise<void> {
    const outerOnFound: FoundNodeFunction = async (nodeRef, node, key, walkController) => {
      if (isRawMPTNode(nodeRef)) {
        if (node !== null) {
          walkController.allChildren(node, key)
        }
      } else {
        onFound(nodeRef, node, key, walkController)
      }
    }
    await this.walkTrie(this.root(), outerOnFound)
  }

  // ─── DB helpers ─────────────────────────────────────────────────────────────

  /** Applies keyPrefix to a hash when multiple tries share a DB. */
  protected _getDbKey(hash: Uint8Array): Uint8Array {
    return this._opts.keyPrefix ? concatBytes(this._opts.keyPrefix, hash) : hash
  }

  /** Builds del ops for nodes that will be replaced (pruning). */
  protected _createPruneDeleteOps(stack: MPTNode[]): BatchDBOp[] {
    return stack.map((node) => {
      const deletedHash = this.hash(node.serialize())
      return {
        type: 'del' as const,
        key: this._getDbKey(deletedHash),
        opts: { keyEncoding: KeyEncoding.Bytes },
      }
    })
  }

  /**
   * Filters and executes prune deletion operations, ensuring no node still referenced
   * in the active Merkle DAG is removed from the underlying database.
   */
  protected async _executeSafePruneOps(candidateOps: BatchDBOp[]): Promise<void> {
    const delOps = candidateOps.filter((op) => op.type === 'del')
    if (delOps.length === 0) return

    const candidateMap = new Map<string, BatchDBOp>()
    for (const op of delOps) {
      const rawHash = this._opts.keyPrefix ? op.key.slice(this._opts.keyPrefix.length) : op.key
      candidateMap.set(bytesToUnprefixedHex(rawHash), op)
    }

    // If candidate equals current root, it is definitely active
    const currentRootHex = bytesToUnprefixedHex(this.root())
    candidateMap.delete(currentRootHex)

    if (candidateMap.size === 0) return

    // If tracking is incomplete, or shared hashes undefined, or any candidate in _sharedNodeHashes,
    // we must defensively inspect the tree DAG
    const mayContainSharedNode =
      !this._dagTrackingComplete ||
      this._sharedNodeHashes === undefined ||
      Array.from(candidateMap.keys()).some((hash) => this._sharedNodeHashes!.has(hash))

    if (
      mayContainSharedNode &&
      candidateMap.size > 0 &&
      !equalsBytes(this.root(), this.EMPTY_TRIE_ROOT)
    ) {
      const walkedActive = !this._dagTrackingComplete ? new Set<string>() : undefined
      const walkedShared = !this._dagTrackingComplete ? new Set<string>() : undefined
      const singleRefs = new Set<string>()
      const uncertain = new Set(
        Array.from(candidateMap.keys()).filter((hash) => this._sharedNodeHashes?.has(hash)),
      )

      try {
        await this.walkTrie(this.root(), async (nodeRef, node, _nibbles, walkController) => {
          if (this._dagTrackingComplete && candidateMap.size === 0 && uncertain.size === 0) {
            return
          }
          if (nodeRef !== null && nodeRef !== undefined && !Array.isArray(nodeRef)) {
            const refHex = bytesToUnprefixedHex(nodeRef as Uint8Array)
            if (uncertain.has(refHex)) {
              if (singleRefs.has(refHex)) {
                singleRefs.delete(refHex)
                uncertain.delete(refHex)
              } else {
                singleRefs.add(refHex)
              }
            }
            if (candidateMap.has(refHex)) {
              candidateMap.delete(refHex)
            }
            if (walkedActive !== undefined && walkedShared !== undefined) {
              if (walkedActive.has(refHex)) {
                walkedShared.add(refHex)
              } else {
                walkedActive.add(refHex)
              }
            }
          }
          if (
            node !== null &&
            (!this._dagTrackingComplete || candidateMap.size > 0 || uncertain.size > 0)
          ) {
            walkController.allChildren(node, _nibbles)
          }
        })

        // A conservative shared mark expires when only one live path still uses the hash.
        for (const hash of singleRefs) {
          this._sharedNodeHashes?.delete(hash)
          this._recordDeltaRemovedShared(hash)
        }
        if (
          !this._dagTrackingComplete &&
          walkedActive !== undefined &&
          walkedShared !== undefined
        ) {
          this._activeNodeHashes = walkedActive
          this._sharedNodeHashes = walkedShared
          this._dagTrackingComplete = true
        }
      } catch {
        // On read errors during walk, preserve candidates defensively
        candidateMap.clear()
        return
      }
    }

    const safeOps = Array.from(candidateMap.values())
    if (safeOps.length > 0) {
      await this._db.batch(safeOps)
      if (this._activeNodeHashes !== undefined) {
        for (const op of safeOps) {
          const rawHash = this._opts.keyPrefix ? op.key.slice(this._opts.keyPrefix.length) : op.key
          const hex = bytesToUnprefixedHex(rawHash)
          if (this._activeNodeHashes.has(hex)) {
            this._activeNodeHashes.delete(hex)
            this._recordDeltaRemovedActive(hex)
          }
          if (this._sharedNodeHashes?.has(hex)) {
            this._sharedNodeHashes.delete(hex)
            this._recordDeltaRemovedShared(hex)
          }
        }
      }
    }
  }

  /** Applies key hashing (keccak) when useKeyHashing is enabled (Ethereum-style). */
  protected appliedKey(key: Uint8Array) {
    if (this._opts.useKeyHashing) {
      return this.hash(key)
    }
    return key
  }

  protected hash(inputBytes: Uint8Array): Uint8Array {
    return Uint8Array.from(this._opts.useKeyHashingFunction.call(undefined, inputBytes))
  }

  /**
   * Is the trie during a checkpoint phase?
   */
  hasCheckpoints() {
    return this._db.hasCheckpoints()
  }

  /**
   * Creates a checkpoint that can later be reverted to or committed.
   * After this is called, all changes can be reverted until `commit` is called.
   */
  checkpoint() {
    if (this._pendingCheckpointOps > 0) {
      throw EthereumJSErrorWithoutCode(
        'Cannot modify checkpoints while commit or revert is in progress',
      )
    }
    this.DEBUG && this.debug(`${bytesToHex(this.root())}`, ['checkpoint'])
    if (this._opts.useNodePruning && this._activeNodeHashes !== undefined) {
      this._dagDeltaStack.push({
        addedActive: new Set(),
        removedActive: new Set(),
        addedShared: new Set(),
        removedShared: new Set(),
        prevDagTrackingComplete: this._dagTrackingComplete,
      })
    }
    this._db.checkpoint(this.root())
  }

  /**
   * Commits a checkpoint to disk, if current checkpoint is not nested.
   * If nested, only sets the parent checkpoint as current checkpoint.
   * @throws If not during a checkpoint phase
   */
  async commit(): Promise<void> {
    if (!this.hasCheckpoints()) {
      throw EthereumJSErrorWithoutCode('trying to commit when not checkpointed')
    }
    this.DEBUG && this.debug(`${bytesToHex(this.root())}`, ['commit'])
    this._pendingCheckpointOps++
    try {
      await this._lock.acquire()
      try {
        // Another queued commit/revert may have consumed the last checkpoint
        // after the fast check above but before this call acquired the lock.
        if (!this.hasCheckpoints()) {
          throw EthereumJSErrorWithoutCode('trying to commit when not checkpointed')
        }
        // Stage the root with the nodes so either failure keeps both stacks intact.
        await this.persistRoot()
        await this._db.commit()

        if (this._opts.useNodePruning && this._dagDeltaStack.length > 0) {
          const childDelta = this._dagDeltaStack.pop()!
          if (this._dagDeltaStack.length > 0) {
            const parentDelta = this._dagDeltaStack[this._dagDeltaStack.length - 1]
            if (childDelta.savedActive !== undefined) {
              if (parentDelta.savedActive === undefined) {
                const sActive = new Set(childDelta.savedActive)
                const sShared = new Set(childDelta.savedShared ?? [])
                for (const hex of parentDelta.addedActive) sActive.delete(hex)
                for (const hex of parentDelta.removedActive) sActive.add(hex)
                for (const hex of parentDelta.addedShared) sShared.delete(hex)
                for (const hex of parentDelta.removedShared) sShared.add(hex)
                parentDelta.savedActive = sActive
                parentDelta.savedShared = sShared
              }
              parentDelta.addedActive.clear()
              parentDelta.removedActive.clear()
              parentDelta.addedShared.clear()
              parentDelta.removedShared.clear()
              for (const hex of childDelta.addedActive) parentDelta.addedActive.add(hex)
              for (const hex of childDelta.removedActive) parentDelta.removedActive.add(hex)
              for (const hex of childDelta.addedShared) parentDelta.addedShared.add(hex)
              for (const hex of childDelta.removedShared) parentDelta.removedShared.add(hex)
            } else {
              for (const hex of childDelta.addedActive) {
                if (parentDelta.removedActive.has(hex)) {
                  parentDelta.removedActive.delete(hex)
                } else {
                  parentDelta.addedActive.add(hex)
                }
              }
              for (const hex of childDelta.removedActive) {
                if (parentDelta.addedActive.has(hex)) {
                  parentDelta.addedActive.delete(hex)
                } else {
                  parentDelta.removedActive.add(hex)
                }
              }
              for (const hex of childDelta.addedShared) {
                if (parentDelta.removedShared.has(hex)) {
                  parentDelta.removedShared.delete(hex)
                } else {
                  parentDelta.addedShared.add(hex)
                }
              }
              for (const hex of childDelta.removedShared) {
                if (parentDelta.addedShared.has(hex)) {
                  parentDelta.addedShared.delete(hex)
                } else {
                  parentDelta.removedShared.add(hex)
                }
              }
            }
          }
        }
      } finally {
        this._lock.release()
      }
    } finally {
      this._pendingCheckpointOps--
    }
  }

  /**
   * Reverts the trie to the state it was at when `checkpoint` was first called.
   * If during a nested checkpoint, sets root to most recent checkpoint, and sets
   * parent checkpoint as current.
   */
  async revert(): Promise<void> {
    if (!this.hasCheckpoints()) {
      throw EthereumJSErrorWithoutCode('trying to revert when not checkpointed')
    }

    this.DEBUG && this.debug(`${bytesToHex(this.root())}`, ['revert', 'before'])
    this._pendingCheckpointOps++
    try {
      await this._lock.acquire()
      try {
        // A competing operation may have consumed the last checkpoint while
        // this call was waiting for the trie lock.
        if (!this.hasCheckpoints()) {
          throw EthereumJSErrorWithoutCode('trying to revert when not checkpointed')
        }
        const outermost = this._db.checkpoints.length === 1
        const targetRoot = this._db.checkpoints[this._db.checkpoints.length - 1].root
        if (outermost && this._opts.useRootPersistence) {
          await this._db.putToBackingStore(this._getDbKey(this.appliedKey(ROOT_DB_KEY)), targetRoot)
        }
        if (this._opts.useNodePruning && this._dagDeltaStack.length > 0) {
          const delta = this._dagDeltaStack.pop()!
          if (delta.savedActive !== undefined) {
            this._activeNodeHashes = delta.savedActive
            this._sharedNodeHashes = delta.savedShared ?? new Set()
            this._dagTrackingComplete = false
            if (this._dagDeltaStack.length > 0) {
              for (const d of this._dagDeltaStack) {
                d.trackingInvalidated = true
              }
            }
          } else if (!delta.prevDagTrackingComplete || delta.trackingInvalidated) {
            this._activeNodeHashes?.clear()
            this._sharedNodeHashes?.clear()
            this._dagTrackingComplete = false
            if (this._dagDeltaStack.length > 0) {
              for (const d of this._dagDeltaStack) {
                d.trackingInvalidated = true
              }
            }
          } else {
            this._dagTrackingComplete = true
            if (this._activeNodeHashes !== undefined) {
              for (const hex of delta.addedActive) {
                this._activeNodeHashes.delete(hex)
              }
              for (const hex of delta.removedActive) {
                this._activeNodeHashes.add(hex)
              }
            }
            if (this._sharedNodeHashes !== undefined) {
              for (const hex of delta.addedShared) {
                this._sharedNodeHashes.delete(hex)
              }
              for (const hex of delta.removedShared) {
                this._sharedNodeHashes.add(hex)
              }
            }
          }
        }
        this._root = await this._db.revert()
        if (!outermost) await this.persistRoot()
      } finally {
        this._lock.release()
      }
    } finally {
      this._pendingCheckpointOps--
    }
    this.DEBUG && this.debug(`${bytesToHex(this.root())}`, ['revert', 'after'])
  }

  /**
   * Flushes all checkpoints, restoring the initial checkpoint state.
   */
  flushCheckpoints() {
    if (this._pendingCheckpointOps > 0) {
      throw EthereumJSErrorWithoutCode(
        'Cannot modify checkpoints while commit or revert is in progress',
      )
    }
    this.DEBUG &&
      this.debug(`Deleting ${this._db.checkpoints.length} checkpoints.`, ['flush_checkpoints'])
    if (this.hasCheckpoints()) {
      this._root = this._db.checkpoints[0].root
    }
    if (this._opts.useNodePruning && this._dagDeltaStack.length > 0) {
      const hasInvalidated = this._dagDeltaStack.some(
        (d) => d.trackingInvalidated || !d.prevDagTrackingComplete || d.savedActive !== undefined,
      )
      if (hasInvalidated) {
        this._activeNodeHashes?.clear()
        this._sharedNodeHashes?.clear()
        this._dagTrackingComplete = false
      } else {
        this._dagTrackingComplete = true
        for (let i = this._dagDeltaStack.length - 1; i >= 0; i--) {
          const delta = this._dagDeltaStack[i]
          if (this._activeNodeHashes !== undefined) {
            for (const hex of delta.addedActive) this._activeNodeHashes.delete(hex)
            for (const hex of delta.removedActive) this._activeNodeHashes.add(hex)
          }
          if (this._sharedNodeHashes !== undefined) {
            for (const hex of delta.addedShared) this._sharedNodeHashes.delete(hex)
            for (const hex of delta.removedShared) this._sharedNodeHashes.add(hex)
          }
        }
      }
      this._dagDeltaStack = []
    }
    this._db.checkpoints = []
  }

  /**
   * Returns a list of values stored in the trie
   * @param startKey first unhashed key in the range to be returned (defaults to 0).  Note, all keys must be of the same length or undefined behavior will result
   * @param limit - the number of keys to be returned (undefined means all keys)
   * @returns an object with two properties (a map of all key/value pairs in the trie - or in the specified range) and then a `nextKey` reference if a range is specified
   */
  async getValueMap(
    startKey = BIGINT_0,
    limit?: number,
  ): Promise<{ values: { [key: string]: string }; nextKey: null | string }> {
    let inRange = limit !== undefined ? false : true
    let valueCount = 0
    const values: { [key: string]: string } = {}
    let nextKey: string | null = null
    await this.walkAllValueNodes(async (node: MPTNode, currentKey: number[]) => {
      if (node instanceof LeafMPTNode) {
        const keyBytes = nibblesTypeToPackedBytes(currentKey.concat(node.key()))
        if (!inRange) {
          // Check if the key is already in the correct range.
          if (bytesToBigInt(keyBytes) >= startKey) {
            inRange = true
          } else {
            return
          }
        }

        if (limit === undefined || valueCount < limit) {
          values[bytesToHex(keyBytes)] = bytesToHex(node._value)
          valueCount++
        } else if (valueCount === limit && nextKey === null) {
          nextKey = bytesToHex(keyBytes)
        }
      }
    })
    return {
      values,
      nextKey,
    }
  }
}
