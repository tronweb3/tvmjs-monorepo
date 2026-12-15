import { OrderedMap } from '@js-sdsl/ordered-map'
import { EthereumJSErrorWithoutCode, bytesToUnprefixedHex } from '@tvmjs/util'
import debugDefault from 'debug'
import { LRUCache } from 'lru-cache'

import { Cache } from './cache.ts'
import { CacheType } from './types.ts'

import type { Address } from '@tvmjs/util'
import type { CacheOpts } from './types.ts'

/**
 * Represents a cached code element.
 */
type CodeCacheElement = {
  code: Uint8Array | undefined
}

export class CodeCache extends Cache {
  _lruCache: LRUCache<string, CodeCacheElement> | undefined
  _orderedMapCache: OrderedMap<string, CodeCacheElement> | undefined
  private _evicted = new Map<string, CodeCacheElement>()

  /**
   * Diff cache collecting the state of the cache
   * at the beginning of checkpoint height
   * (respectively: before a first modification)
   *
   * If the whole cache element is undefined (in contrast
   * to the code), the element didn't exist in the cache
   * before.
   */
  _diffCache: Map<string, CodeCacheElement | undefined>[] = []

  constructor(opts: CacheOpts) {
    super()
    if (opts.type === CacheType.LRU) {
      this._lruCache = new LRUCache({
        max: opts.size,
        updateAgeOnGet: true,
        dispose: (value, key, reason) => {
          if (reason === 'evict' && this._dirtyKeys.has(key)) this._evicted.set(key, value)
        },
      })
    } else {
      this._orderedMapCache = new OrderedMap()
    }

    this._diffCache.push(new Map<string, CodeCacheElement | undefined>())
    this._debug = debugDefault('statemanager:cache:code')
  }

  private _getElement(key: string): CodeCacheElement | undefined {
    return this._lruCache
      ? (this._lruCache.get(key) ?? this._evicted.get(key))
      : this._orderedMapCache!.getElementByKey(key)
  }

  private _setElement(key: string, value: CodeCacheElement): void {
    if (this._lruCache) {
      this._evicted.delete(key)
      this._lruCache.set(key, value)
    } else {
      this._orderedMapCache!.setElement(key, value)
    }
  }

  /**
   * Saves the state of the code cache before making changes to it.
   *
   * @param cacheKeyHex Account key for which code is being modified.
   */
  _saveCachePreState(cacheKeyHex: string) {
    if (this._checkpoints === 0) return
    const diffMap = this._diffCache[this._checkpoints]
    if (!diffMap.has(cacheKeyHex)) {
      diffMap.set(cacheKeyHex, this._getElement(cacheKeyHex))
    }
  }

  /**
   * Puts code into the cache under its hash.
   *
   * @param address - Address of account code is being modified for.
   * @param code - Bytecode or undefined if code doesn't exist.
   * @param dirty - Whether this is a pending write rather than a database read.
   */
  put(address: Address, code: Uint8Array | undefined, dirty = true): void {
    // Using deprecated bytesToUnprefixedHex for performance: used as Map keys for cache lookups.
    const addressHex = bytesToUnprefixedHex(address.bytes)
    this._saveCachePreState(addressHex)
    if (dirty) this._setDirty(addressHex, true)
    const elem = {
      code,
    }

    if (this.DEBUG) {
      this._debug(`Put code ${addressHex}`)
    }
    this._setElement(addressHex, elem)
    this._stats.writes += 1
  }

  /**
   * Returns the queried code or undefined if it doesn't exist.
   *
   * @param address - Account address for which code is being fetched.
   */
  get(address: Address): CodeCacheElement | undefined {
    // Using deprecated bytesToUnprefixedHex for performance: used as Map keys for cache lookups.
    const addressHex = bytesToUnprefixedHex(address.bytes)
    if (this.DEBUG) {
      this._debug(`Get code ${addressHex}`)
    }

    const elem = this._getElement(addressHex)
    this._stats.reads += 1
    if (elem) {
      this._stats.hits += 1
    }
    return elem
  }

  /**
   * Marks code as deleted in the cache.
   *
   * @param address - Account address for which code is being fetched.
   */
  del(address: Address): void {
    // Using deprecated bytesToUnprefixedHex for performance: used as Map keys for cache lookups.
    const addressHex = bytesToUnprefixedHex(address.bytes)
    this._saveCachePreState(addressHex)
    this._setDirty(addressHex, true)
    if (this.DEBUG) {
      this._debug(`Delete code ${addressHex}`)
    }
    this._setElement(addressHex, { code: undefined })

    this._stats.deletions += 1
  }

  /**
   * Returns the cached entry without updating read/hit statistics.
   */
  peek(address: Address): CodeCacheElement | undefined {
    const addressHex = bytesToUnprefixedHex(address.bytes)
    return this._getElement(addressHex)
  }

  /**
   * Removes the cached code entry without storing an empty tombstone so a
   * subsequent read reloads bytecode from the database for the account's codeHash.
   */
  invalidate(address: Address): void {
    const addressHex = bytesToUnprefixedHex(address.bytes)
    if (this._getElement(addressHex) === undefined && !this._dirtyKeys.has(addressHex)) return
    this._saveCachePreState(addressHex)
    this._setDirty(addressHex, false)
    if (this._lruCache) {
      this._evicted.delete(addressHex)
      this._lruCache.delete(addressHex)
    } else {
      this._orderedMapCache!.eraseElementByKey(addressHex)
    }
  }

  /**
   * Flushes the cache by returning codes that have been modified
   * or deleted, without discarding checkpoint rollback history.
   */
  flush(): [string, CodeCacheElement][] {
    const items = this.pendingWrites()
    this.markFlushed(items)
    return items
  }

  pendingWrites(): [string, CodeCacheElement][] {
    if (this.DEBUG) {
      this._debug(`Flushing cache on checkpoint ${this._checkpoints}`)
    }

    const items: [string, CodeCacheElement][] = []

    for (const cacheKeyHex of this._dirtyKeys) {
      const elem = this._getElement(cacheKeyHex)
      if (elem === undefined) {
        throw EthereumJSErrorWithoutCode('internal error: pending code should be defined')
      }
      // A pending outer value must survive eviction before this checkpoint reverts.
      if (this._checkpoints > 0) this._saveCachePreState(cacheKeyHex)
      items.push([cacheKeyHex, elem])
    }
    return items
  }

  markFlushed(items: [string, CodeCacheElement][]) {
    for (const [address, value] of items) {
      if (this._getElement(address) === value) this._setDirty(address, false)
    }
    if (this._dirtyKeys.size === 0) {
      this._evicted.clear()
      if (this._checkpoints === 0) this._diffCache[0].clear()
    }
  }

  /**
   * Revert changes to the cache to the last checkpoint (no effect on trie).
   */
  revert(): void {
    super.revert()
    if (this.DEBUG) {
      this._debug(`Revert to checkpoint ${this._checkpoints}`)
    }
    const diffMap = this._diffCache.pop()!
    for (const entry of diffMap.entries()) {
      const addressHex = entry[0]
      const elem = entry[1]
      if (elem === undefined) {
        if (this._lruCache) {
          this._evicted.delete(addressHex)
          this._lruCache.delete(addressHex)
        } else {
          this._orderedMapCache!.eraseElementByKey(addressHex)
        }
      } else {
        this._setElement(addressHex, elem)
      }
    }
  }

  /**
   * Commits the current state of the cache (no effect on trie).
   */
  commit(): void {
    super.commit()
    if (this.DEBUG) {
      this._debug(`Commit to checkpoint ${this._checkpoints}`)
    }
    const diffMap = this._diffCache.pop()!
    if (this._checkpoints === 0) return
    for (const entry of diffMap.entries()) {
      const addressHex = entry[0]
      const oldEntry = this._diffCache[this._checkpoints].has(addressHex)
      if (!oldEntry) {
        const elem = entry[1]
        this._diffCache[this._checkpoints].set(addressHex, elem)
      }
    }
  }

  /**
   * Marks the current state of the cache as a checkpoint, which can
   * later be reverted or committed.
   */
  checkpoint(): void {
    super.checkpoint()
    if (this.DEBUG) {
      this._debug(`New checkpoint ${this._checkpoints}`)
    }
    this._diffCache.push(new Map<string, CodeCacheElement | undefined>())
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
   * Returns a dictionary with cache statistics.
   *
   * @param reset - Whether to reset statistics after retrieval.
   * @returns A dictionary with cache statistics.
   */
  stats(reset = true): any {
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
   * Clears the cache.
   */
  clear(): void {
    if (this._checkpoints > 0) {
      const keys = this._lruCache
        ? [...this._lruCache.keys()]
        : Array.from(this._orderedMapCache!, ([key]) => key)
      for (const key of keys) this._saveCachePreState(key)
      for (const key of this._evicted.keys()) this._saveCachePreState(key)
    }
    this._clearDirty()
    this._evicted.clear()
    if (this.DEBUG) {
      this._debug(`Clear cache`)
    }
    if (this._lruCache) {
      this._lruCache.clear()
    } else {
      this._orderedMapCache!.clear()
    }
    if (this._checkpoints === 0) {
      this._diffCache[0].clear()
    }
  }
}
