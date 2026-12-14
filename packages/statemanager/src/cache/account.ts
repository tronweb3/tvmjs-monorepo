import { OrderedMap } from '@js-sdsl/ordered-map'
import { EthereumJSErrorWithoutCode, bytesToUnprefixedHex } from '@tvmjs/util'
import debugDefault from 'debug'
import { LRUCache } from 'lru-cache'

import { Cache } from './cache.ts'
import { CacheType } from './types.ts'

import type { Account, Address } from '@tvmjs/util'
import type { CacheOpts } from './types.ts'

/**
 * account: undefined
 *
 * Account is known to not exist in the trie
 */
type AccountCacheElement = {
  accountRLP: Uint8Array | undefined
}

export class AccountCache extends Cache {
  _lruCache: LRUCache<string, AccountCacheElement> | undefined
  _orderedMapCache: OrderedMap<string, AccountCacheElement> | undefined
  private _evicted = new Map<string, AccountCacheElement>()

  /**
   * Diff cache collecting the state of the cache
   * at the beginning of checkpoint height
   * (respectively: before a first modification)
   *
   * If the whole cache element is undefined (in contrast
   * to the account), the element didn't exist in the cache
   * before.
   */
  _diffCache: Map<string, AccountCacheElement | undefined>[] = []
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

    this._diffCache.push(new Map<string, AccountCacheElement | undefined>())
    this._debug = debugDefault('statemanager:cache:account')
  }

  private _getElement(key: string): AccountCacheElement | undefined {
    return this._lruCache
      ? (this._lruCache.get(key) ?? this._evicted.get(key))
      : this._orderedMapCache!.getElementByKey(key)
  }

  private _setElement(key: string, value: AccountCacheElement): void {
    if (this._lruCache) {
      this._evicted.delete(key)
      this._lruCache.set(key, value)
    } else {
      this._orderedMapCache!.setElement(key, value)
    }
  }

  /** Drop an unmodified cached read without disturbing pending writes. */
  invalidateClean(address: Address): void {
    const key = bytesToUnprefixedHex(address.bytes)
    if (this._dirtyKeys.has(key)) return
    this._evicted.delete(key)
    this._lruCache?.delete(key)
    this._orderedMapCache?.eraseElementByKey(key)
  }

  _saveCachePreState(cacheKeyHex: string) {
    if (this._checkpoints === 0) return
    const diffMap = this._diffCache[this._checkpoints]
    if (!diffMap.has(cacheKeyHex)) {
      diffMap.set(cacheKeyHex, this._getElement(cacheKeyHex))
    }
  }

  /**
   * Puts account to cache under its address.
   * @param address - Address of account
   * @param account - Account or undefined if account doesn't exist in the trie
   * @param couldBePartialAccount - Whether to serialize a partial account
   * @param dirty - Whether this is a pending write rather than a database read
   */
  put(
    address: Address,
    account: Account | undefined,
    couldBePartialAccount: boolean = false,
    dirty = true,
  ): void {
    // Using deprecated bytesToUnprefixedHex for performance: used as Map keys for cache lookups.
    const addressHex = bytesToUnprefixedHex(address.bytes)
    const elem = {
      accountRLP:
        account !== undefined
          ? couldBePartialAccount
            ? account.serializeWithPartialInfo()
            : account.serialize()
          : undefined,
    }
    this._saveCachePreState(addressHex)
    if (dirty) this._setDirty(addressHex, true)

    if (this.DEBUG) {
      this._debug(`Put account ${addressHex}`)
    }
    this._setElement(addressHex, elem)
    this._stats.writes += 1
  }

  /**
   * Returns the queried account or undefined if account doesn't exist
   * @param address - Address of account
   */
  get(address: Address): AccountCacheElement | undefined {
    // Using deprecated bytesToUnprefixedHex for performance: used as Map keys for cache lookups.
    const addressHex = bytesToUnprefixedHex(address.bytes)
    if (this.DEBUG) {
      this._debug(`Get account ${addressHex}`)
    }

    const elem = this._getElement(addressHex)
    this._stats.reads += 1
    if (elem) {
      this._stats.hits += 1
    }
    return elem
  }

  /**
   * Marks address as deleted in cache.
   * @param address - Address
   */
  del(address: Address): void {
    // Using deprecated bytesToUnprefixedHex for performance: used as Map keys for cache lookups.
    const addressHex = bytesToUnprefixedHex(address.bytes)
    this._saveCachePreState(addressHex)
    this._setDirty(addressHex, true)
    if (this.DEBUG) {
      this._debug(`Delete account ${addressHex}`)
    }
    this._setElement(addressHex, { accountRLP: undefined })

    this._stats.deletions += 1
  }

  /**
   * Flushes cache by returning accounts that have been modified
   * or deleted, without discarding checkpoint rollback history.
   */
  flush(): [string, AccountCacheElement][] {
    const items = this.pendingWrites()
    this.markFlushed(items)
    return items
  }

  pendingWrites(): [string, AccountCacheElement][] {
    if (this.DEBUG) {
      this._debug(`Flushing cache on checkpoint ${this._checkpoints}`)
    }

    const items: [string, AccountCacheElement][] = []

    for (const cacheKeyHex of this._dirtyKeys) {
      const elem = this._getElement(cacheKeyHex)
      if (elem === undefined) {
        throw EthereumJSErrorWithoutCode('internal error: pending account should be defined')
      }
      // A pending outer value must survive eviction before this checkpoint reverts.
      if (this._checkpoints > 0) this._saveCachePreState(cacheKeyHex)
      items.push([cacheKeyHex, elem])
    }
    return items
  }

  markFlushed(items: [string, AccountCacheElement][]) {
    for (const [address, value] of items) {
      if (this._getElement(address) === value) this._setDirty(address, false)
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
      const elem = entry[1]
      if (elem === undefined) {
        if (this._lruCache) {
          this._evicted.delete(addressHex)
          this._lruCache!.delete(addressHex)
        } else {
          this._orderedMapCache!.eraseElementByKey(addressHex)
        }
      } else {
        this._setElement(addressHex, elem)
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
   * Marks current state of cache as checkpoint, which can
   * later on be reverted or committed.
   */
  checkpoint(): void {
    super.checkpoint()
    if (this.DEBUG) {
      this._debug(`New checkpoint ${this._checkpoints}`)
    }
    this._diffCache.push(new Map<string, AccountCacheElement | undefined>())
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
      this._lruCache!.clear()
    } else {
      this._orderedMapCache!.clear()
    }
    if (this._checkpoints === 0) {
      this._diffCache[0].clear()
    }
  }
}
