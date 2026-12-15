import { OrderedMap } from '@js-sdsl/ordered-map'
import { EthereumJSErrorWithoutCode, bytesToUnprefixedHex, hexToBytes } from '@tvmjs/util'
import debugDefault from 'debug'
import { LRUCache } from 'lru-cache'

import { Cache } from './cache.ts'
import { CacheType } from './types.ts'

import type { Address } from '@tvmjs/util'
import type { CacheOpts } from './types.ts'

/**
 * key -> storage mapping
 *
 * undefined: storage value is known not to exist in the cache
 */
type DiffStorageCacheMap = Map<string, Uint8Array | undefined>
type StorageCacheMap = Map<string, Uint8Array>

export class StorageCache extends Cache {
  _lruCache: LRUCache<string, StorageCacheMap> | undefined
  _orderedMapCache: OrderedMap<string, StorageCacheMap> | undefined
  private _evicted = new Map<string, StorageCacheMap>()

  /**
   * Diff cache collecting the state of the cache
   * at the beginning of checkpoint height
   * (respectively: before a first modification)
   *
   * If the whole cache element is undefined (in contrast
   * to the account), the element didn't exist in the cache
   * before.
   */
  _diffCache: Map<string, DiffStorageCacheMap>[] = []

  constructor(opts: CacheOpts) {
    super()
    if (opts.type === CacheType.LRU) {
      this._lruCache = new LRUCache({
        max: opts.size,
        updateAgeOnGet: true,
        dispose: (value, addressHex, reason) => {
          if (reason !== 'evict') return
          for (const keyHex of value.keys()) {
            if (this._dirtyKeys.has(`${addressHex}:${keyHex}`)) {
              this._evicted.set(addressHex, value)
              break
            }
          }
        },
      })
    } else {
      this._orderedMapCache = new OrderedMap()
    }

    this._diffCache.push(new Map())

    if (this.DEBUG) {
      this._debug = debugDefault('statemanager:cache:storage')
    }
  }

  private _getStorageMap(addressHex: string): StorageCacheMap | undefined {
    return this._lruCache
      ? (this._lruCache.get(addressHex) ?? this._evicted.get(addressHex))
      : this._orderedMapCache!.getElementByKey(addressHex)
  }

  private _setStorageMap(addressHex: string, storage: StorageCacheMap): void {
    if (this._lruCache) {
      this._evicted.delete(addressHex)
      this._lruCache.set(addressHex, storage)
    } else {
      this._orderedMapCache!.setElement(addressHex, storage)
    }
  }

  /** Drop one unmodified slot read while preserving dirty writes to that slot. */
  invalidateClean(address: Address, key: Uint8Array): void {
    const addressHex = bytesToUnprefixedHex(address.bytes)
    const keyHex = bytesToUnprefixedHex(key)
    if (this._dirtyKeys.has(`${addressHex}:${keyHex}`)) return
    const storage = this._getStorageMap(addressHex)
    storage?.delete(keyHex)
  }

  /** Clear all clean observations for an address after its trie gains proof nodes. */
  invalidateCleanAddress(address: Address): void {
    const addressHex = bytesToUnprefixedHex(address.bytes)
    const storage = this._getStorageMap(addressHex)
    if (storage === undefined) return
    for (const keyHex of storage.keys()) {
      if (!this._dirtyKeys.has(`${addressHex}:${keyHex}`)) storage.delete(keyHex)
    }
  }

  _saveCachePreState(addressHex: string, keyHex: string) {
    if (this._checkpoints === 0) return
    const addressStoragePreState = this._diffCache[this._checkpoints].get(addressHex)
    const diffStorageMap: DiffStorageCacheMap = addressStoragePreState ?? new Map()

    if (!diffStorageMap.has(keyHex)) {
      diffStorageMap.set(keyHex, this._getStorageMap(addressHex)?.get(keyHex))
      this._diffCache[this._checkpoints].set(addressHex, diffStorageMap)
    }
  }

  /**
   * Puts storage value to cache under address_key cache key.
   * @param address - Account address
   * @param key - Storage key
   * @param val - RLP-encoded storage value
   */
  put(address: Address, key: Uint8Array, value: Uint8Array, dirty = true): void {
    // Using deprecated bytesToUnprefixedHex for performance: used as Map keys for cache lookups.
    const addressHex = bytesToUnprefixedHex(address.bytes)
    const keyHex = bytesToUnprefixedHex(key)
    this._saveCachePreState(addressHex, keyHex)
    if (dirty) this._setDirty(`${addressHex}:${keyHex}`, true)

    if (this.DEBUG) {
      this._debug(
        `Put storage for ${addressHex}: ${keyHex} -> ${
          value !== undefined ? bytesToUnprefixedHex(value) : ''
        }`,
      )
    }
    const storageMap = this._getStorageMap(addressHex) ?? new Map()
    storageMap.set(keyHex, value)
    this._setStorageMap(addressHex, storageMap)
    this._stats.writes += 1
  }

  /**
   * Returns the queried slot as the RLP encoded storage value
   * hexToBytes('0x80'): slot is known to be empty
   * undefined: slot is not in cache
   * @param address - Address of account
   * @param key - Storage key
   * @returns Storage value or undefined
   */
  get(address: Address, key: Uint8Array): Uint8Array | undefined {
    const addressHex = bytesToUnprefixedHex(address.bytes)
    const keyHex = bytesToUnprefixedHex(key)
    if (this.DEBUG) {
      this._debug(`Get storage for ${addressHex}`)
    }

    const storageMap = this._getStorageMap(addressHex)
    this._stats.reads += 1
    if (storageMap) {
      this._stats.hits += 1
      return storageMap.get(keyHex)
    }
  }

  /**
   * Marks storage key for address as deleted in cache.
   * @param address - Address
   * @param key - Storage key
   */
  del(address: Address, key: Uint8Array): void {
    const addressHex = bytesToUnprefixedHex(address.bytes)
    const keyHex = bytesToUnprefixedHex(key)
    this._saveCachePreState(addressHex, keyHex)
    this._setDirty(`${addressHex}:${keyHex}`, true)
    if (this.DEBUG) {
      this._debug(`Delete storage for ${addressHex}: ${keyHex}`)
    }
    const storageMap = this._getStorageMap(addressHex) ?? new Map()
    storageMap.set(keyHex, hexToBytes('0x80'))
    this._setStorageMap(addressHex, storageMap)

    this._stats.deletions += 1
  }

  /**
   * Deletes all storage slots for address from the cache
   * @param address
   */
  clearStorage(address: Address): void {
    const addressHex = bytesToUnprefixedHex(address.bytes)
    const storageMap = this._getStorageMap(addressHex)
    if (storageMap !== undefined) {
      for (const keyHex of storageMap.keys()) {
        this._saveCachePreState(addressHex, keyHex)
        this._setDirty(`${addressHex}:${keyHex}`, false)
      }
    }
    this._setStorageMap(addressHex, new Map())
  }

  /**
   * Flushes cache by returning storage slots that have been modified
   * or deleted, without discarding checkpoint rollback history.
   */
  flush(): [string, string, Uint8Array | undefined][] {
    const items = this.pendingWrites()
    this.markFlushed(items)
    return items
  }

  pendingWrites(): [string, string, Uint8Array | undefined][] {
    if (this.DEBUG) {
      this._debug(`Flushing cache on checkpoint ${this._checkpoints}`)
    }

    const items: [string, string, Uint8Array | undefined][] = []

    for (const cacheKey of this._dirtyKeys) {
      const [addressHex, keyHex] = cacheKey.split(':')
      const storageMap = this._getStorageMap(addressHex)

      if (storageMap !== undefined) {
        // A pending outer value must survive eviction before this checkpoint reverts.
        if (this._checkpoints > 0) this._saveCachePreState(addressHex, keyHex)
        items.push([addressHex, keyHex, storageMap.get(keyHex)])
      } else {
        throw EthereumJSErrorWithoutCode(
          'internal error: storage cache map for account should be defined',
        )
      }
    }
    return items
  }

  markFlushed(items: [string, string, Uint8Array | undefined][]) {
    for (const [address, key, value] of items) {
      if (this._getStorageMap(address)?.get(key) === value)
        this._setDirty(`${address}:${key}`, false)
    }
    if (this._dirtyKeys.size === 0) {
      this._evicted.clear()
      if (this._checkpoints === 0) this._diffCache[0].clear()
    }
  }

  /**
   * Revert changes to cache last checkpoint (no effect on trie).
   */
  revert(): void {
    super.revert()
    if (this.DEBUG) {
      this._debug(`Revert to checkpoint ${this._checkpoints}`)
    }
    const diffMap = this._diffCache.pop()!

    for (const entry of diffMap.entries()) {
      const addressHex = entry[0]
      const diffStorageMap = entry[1]

      for (const entry of diffStorageMap.entries()) {
        const keyHex = entry[0]
        const value = entry[1]
        const storageMap = this._getStorageMap(addressHex) ?? new Map()
        if (value === undefined) {
          storageMap.delete(keyHex)
        } else {
          storageMap.set(keyHex, value)
        }
        this._setStorageMap(addressHex, storageMap)
      }
    }
  }

  /**
   * Commits to current state of cache (no effect on trie).
   */
  commit(): void {
    super.commit()
    if (this.DEBUG) {
      this._debug(`Commit to checkpoint ${this._checkpoints}`)
    }
    const higherHeightDiffMap = this._diffCache.pop()!
    if (this._checkpoints === 0) return
    const lowerHeightDiffMap = this._diffCache[this._checkpoints]

    // Go through diffMap from the pre-commit checkpoint height.
    // 1. Iterate through all state pre states
    // 2. If state pre-state is not in the new (lower) height diff map, take pre commit pre state value
    // 3. If state is in new map, take this one, since this supersedes subsequent changes
    for (const entry of higherHeightDiffMap.entries()) {
      const addressHex = entry[0]
      const higherHeightStorageDiff = entry[1]

      const lowerHeightStorageDiff = lowerHeightDiffMap.get(addressHex) ?? new Map()

      for (const entry of higherHeightStorageDiff.entries()) {
        const keyHex = entry[0]
        if (!lowerHeightStorageDiff.has(keyHex)) {
          const elem = entry[1]
          lowerHeightStorageDiff.set(keyHex, elem)
        }
      }
      lowerHeightDiffMap.set(addressHex, lowerHeightStorageDiff)
    }
  }

  /**
   * Marks current state of cache as checkpoint, which can
   * later on be reverted or committed.
   */
  checkpoint(): void {
    super.checkpoint()
    if (this.DEBUG) {
      this._debug(`New checkpoint ${this._checkpoints}`)
    }
    this._diffCache.push(new Map())
  }

  /**
   * Returns the size of the cache
   * @returns
   */
  size() {
    if (this._lruCache) {
      return this._lruCache!.size
    } else {
      return this._orderedMapCache!.size()
    }
  }

  /**
   * Returns a dict with cache stats
   * @param reset
   */
  stats(reset = true) {
    const stats = { ...this._stats }
    stats.size = this.size()
    if (reset) {
      this._stats = {
        size: 0,
        reads: 0,
        hits: 0,
        writes: 0,
        deletions: 0,
      }
    }
    return stats
  }

  /**
   * Clears cache.
   */
  clear(): void {
    if (this._checkpoints > 0) {
      const entries = this._lruCache
        ? [...this._lruCache.entries()]
        : Array.from(this._orderedMapCache!)
      for (const [addressHex, storageMap] of entries) {
        for (const keyHex of storageMap.keys()) {
          this._saveCachePreState(addressHex, keyHex)
        }
      }
      for (const [addressHex, storageMap] of this._evicted.entries()) {
        for (const keyHex of storageMap.keys()) {
          this._saveCachePreState(addressHex, keyHex)
        }
      }
    }
    this._clearDirty()
    this._evicted.clear()
    if (this.DEBUG) {
      this._debug(`Clear cache`)
    }
    if (this._lruCache) {
      this._lruCache!.clear()
    } else {
      this._orderedMapCache!.clear()
    }
    if (this._checkpoints === 0) {
      this._diffCache[0].clear()
    }
  }

  /**
   * Dumps the RLP-encoded storage values for an `account` specified by `address`.
   * @param address - The address of the `account` to return storage for
   * @returns {StorageCacheMap | undefined} - The storage values for the `account` or undefined if the `account` is not in the cache
   */
  dump(address: Address): StorageCacheMap | undefined {
    return this._getStorageMap(bytesToUnprefixedHex(address.bytes))
  }
}
