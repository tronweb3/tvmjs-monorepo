import { KeyEncoding, ValueEncoding, bytesToUnprefixedHex, unprefixedHexToBytes } from '@tvmjs/util'
import { LRUCache } from 'lru-cache'

import type { BatchDBOp, DB, EncodingOpts } from '@tvmjs/util'
import type { Checkpoint, CheckpointDBOpts } from '../types.ts'

/**
 * DB is a thin wrapper around the underlying levelup db,
 * which validates inputs and sets encoding type.
 */
export class CheckpointDB implements DB {
  public checkpoints: Checkpoint[]
  public db: DB<string, string | Uint8Array>
  public readonly cacheSize: number
  private readonly valueEncoding: ValueEncoding

  // lru-cache v8+ does not store undefined: set(key, undefined) is an alias for delete(key).
  // Missing database values are therefore not negatively cached, and deletions explicitly evict
  // the corresponding entry.
  protected _cache?: LRUCache<string, Uint8Array>

  _stats = {
    cache: {
      reads: 0,
      hits: 0,
      writes: 0,
    },
    db: {
      reads: 0,
      hits: 0,
      writes: 0,
    },
  }

  /**
   * Initialize a DB instance.
   */
  constructor(opts: CheckpointDBOpts) {
    this.db = opts.db
    this.cacheSize = opts.cacheSize ?? 0
    this.valueEncoding = opts.valueEncoding ?? ValueEncoding.String
    // Roots of trie at the moment of checkpoint
    this.checkpoints = []

    if (this.cacheSize > 0) {
      this._cache = new LRUCache({
        max: this.cacheSize,
        updateAgeOnGet: true,
      })
    }
  }

  /**
   * Flush the checkpoints and use the given checkpoints instead.
   * @param {Checkpoint[]} checkpoints
   */
  setCheckpoints(checkpoints: Checkpoint[]) {
    this.checkpoints = []

    for (let i = 0; i < checkpoints.length; i++) {
      this.checkpoints.push({
        root: checkpoints[i].root,
        keyValueMap: new Map(checkpoints[i].keyValueMap),
      })
    }
  }

  /**
   * Is the DB during a checkpoint phase?
   */
  hasCheckpoints() {
    return this.checkpoints.length > 0
  }

  /**
   * Adds a new checkpoint to the stack
   * @param root
   */
  checkpoint(root: Uint8Array) {
    this.checkpoints.push({ keyValueMap: new Map(), root })
  }

  /**
   * Commits the latest checkpoint
   */
  async commit() {
    const { keyValueMap } = this.checkpoints[this.checkpoints.length - 1]
    if (this.checkpoints.length === 1) {
      // Keep the final checkpoint readable and recoverable until the batch succeeds.
      const batchOp: BatchDBOp[] = []
      for (const [key, value] of keyValueMap.entries()) {
        if (value === undefined) {
          batchOp.push({
            type: 'del',
            key: unprefixedHexToBytes(key),
          })
        } else {
          batchOp.push({
            type: 'put',
            key: unprefixedHexToBytes(key),
            value,
          })
        }
      }
      if (batchOp.length > 0) await this._writeBatch(batchOp)
    } else {
      // Merge into the parent checkpoint without writing to disk.
      const currentKeyValueMap = this.checkpoints[this.checkpoints.length - 2].keyValueMap
      for (const [key, value] of keyValueMap.entries()) {
        currentKeyValueMap.set(key, value)
      }
    }
    this.checkpoints.pop()
  }

  /**
   * Reverts the latest checkpoint
   */
  async revert() {
    const { root } = this.checkpoints.pop()!
    return root
  }

  /**
   * @inheritDoc
   */
  async get(key: Uint8Array): Promise<Uint8Array | undefined> {
    // Using deprecated bytesToUnprefixedHex for performance: used as cache/database keys (string encoding).
    const keyHex = bytesToUnprefixedHex(key)

    // Checkpointed values are newer than the shared read cache and must take precedence. Otherwise
    // a cached disk value can mask a put or deletion made by speculative execution.
    for (let index = this.checkpoints.length - 1; index >= 0; index--) {
      if (this.checkpoints[index].keyValueMap.has(keyHex)) {
        return this.checkpoints[index].keyValueMap.get(keyHex)
      }
    }

    if (this._cache !== undefined) {
      const value = this._cache.get(keyHex)
      this._stats.cache.reads += 1
      if (value !== undefined) {
        this._stats.cache.hits += 1
        return value
      }
    }

    // Only the LRU may cache backing reads. A checkpoint entry would replay a
    // hit as a put or a miss as a deletion over another writer's later update.
    const value = await this.db.get(keyHex, {
      keyEncoding: KeyEncoding.String,
      valueEncoding: this.valueEncoding,
    })
    this._stats.db.reads += 1
    if (value !== undefined) {
      this._stats.db.hits += 1
    }
    const returnValue =
      value !== undefined
        ? value instanceof Uint8Array
          ? value
          : unprefixedHexToBytes(value as string)
        : undefined
    if (returnValue !== undefined) {
      this._cache?.set(keyHex, returnValue)
    } else {
      this._cache?.delete(keyHex)
    }
    return returnValue
  }

  /**
   * @inheritDoc
   */
  async put(key: Uint8Array, value: Uint8Array): Promise<void> {
    // Using deprecated bytesToUnprefixedHex for performance: used as cache/database keys and values (string encoding).
    const keyHex = bytesToUnprefixedHex(key)
    if (this.hasCheckpoints()) {
      // put value in diff cache
      this.checkpoints[this.checkpoints.length - 1].keyValueMap.set(keyHex, value)
    } else {
      const valuePut =
        this.valueEncoding === ValueEncoding.Bytes ? value : bytesToUnprefixedHex(value)
      await this.db.put(keyHex, valuePut, {
        keyEncoding: KeyEncoding.String,
        valueEncoding: this.valueEncoding,
      })
      this._stats.db.writes += 1

      if (this._cache !== undefined) {
        this._cache.set(keyHex, value)
        this._stats.cache.writes += 1
      }
    }
  }

  /**
   * Persists a value to the shared backing DB even with open checkpoints.
   * Intended only for metadata (not trie nodes) that must survive reverting
   * the outermost checkpoint, such as restoring the durable root pointer.
   */
  async putToBackingStore(key: Uint8Array, value: Uint8Array): Promise<void> {
    await this._writeBatch([{ type: 'put', key, value }])
  }

  /**
   * @inheritDoc
   */
  async del(key: Uint8Array): Promise<void> {
    // Using deprecated bytesToUnprefixedHex for performance: used as cache/database keys (string encoding).
    const keyHex = bytesToUnprefixedHex(key)
    if (this.hasCheckpoints()) {
      // delete the value in the current diff cache
      this.checkpoints[this.checkpoints.length - 1].keyValueMap.set(keyHex, undefined)
    } else {
      // delete the value on disk
      await this.db.del(keyHex, {
        keyEncoding: KeyEncoding.String,
      })
      this._stats.db.writes += 1

      if (this._cache !== undefined) {
        this._cache.delete(keyHex)
        this._stats.cache.writes += 1
      }
    }
  }

  /**
   * @inheritDoc
   */
  async batch(opStack: BatchDBOp[]): Promise<void> {
    if (this.hasCheckpoints()) {
      for (const op of opStack) {
        if (op.type === 'put') {
          await this.put(op.key, op.value)
        } else if (op.type === 'del') {
          await this.del(op.key)
        }
      }
    } else {
      await this._writeBatch(opStack)
    }
  }

  /** Writes directly to the backing database, then updates the read cache. */
  private async _writeBatch(opStack: BatchDBOp[]): Promise<void> {
    // Using deprecated bytesToUnprefixedHex for performance: used as database keys/values (string encoding).
    const convertedOps = opStack.map((op) => {
      const convertedOp: {
        key: string
        value: Uint8Array | string | undefined
        type: 'put' | 'del'
        opts?: EncodingOpts
      } = {
        key: bytesToUnprefixedHex(op.key),
        value: op.type === 'put' ? op.value : undefined,
        type: op.type,
        opts: { ...op.opts, ...{ valueEncoding: this.valueEncoding } },
      }
      this._stats.db.writes += 1
      if (op.type === 'put' && this.valueEncoding === ValueEncoding.String) {
        convertedOp.value = bytesToUnprefixedHex(convertedOp.value as Uint8Array)
      }
      return convertedOp
    })
    await this.db.batch(convertedOps as any)

    // Keep the performance cache coherent with the successfully persisted batch. Final
    // checkpoint commits use this path, so omitting this update would leak stale values into
    // later transactions and blocks.
    if (this._cache !== undefined) {
      for (const op of opStack) {
        const keyHex = bytesToUnprefixedHex(op.key)
        if (op.type === 'put') {
          this._cache.set(keyHex, op.value)
        } else {
          this._cache.delete(keyHex)
        }
        this._stats.cache.writes += 1
      }
    }
  }

  stats(reset = true) {
    const stats = { ...this._stats, size: this._cache?.size ?? 0 }
    if (reset) {
      this._stats = {
        cache: {
          reads: 0,
          hits: 0,
          writes: 0,
        },
        db: {
          reads: 0,
          hits: 0,
          writes: 0,
        },
      }
    }
    return stats
  }

  /**
   * @inheritDoc
   */
  shallowCopy(): CheckpointDB {
    return new CheckpointDB({
      db: this.db,
      cacheSize: this.cacheSize,
      valueEncoding: this.valueEncoding,
    })
  }

  open() {
    return Promise.resolve()
  }
}
