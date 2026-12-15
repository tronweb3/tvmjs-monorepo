export type CacheType = (typeof CacheType)[keyof typeof CacheType]

export const CacheType = {
  LRU: 'lru',
  ORDERED_MAP: 'ordered_map',
} as const

export interface CacheOpts {
  /**
   * Size of the cache (only for LRU cache)
   *
   * Default: 100000 (account cache) / 20000 (storage cache) / 20000 (code cache)
   *
   * Pending writes evicted from the LRU are retained separately until flush or
   * rollback. Keep flush intervals bounded: pending writes and checkpoint
   * history can consume memory beyond the configured cache size.
   */
  size: number
  /**
   * Cache type to use.
   *
   * Available options:
   *
   * ORDERED_MAP: Cache with no fixed upper bound and dynamic allocation,
   * use for dynamic setups like testing or similar.
   *
   * LRU: LRU cache with pre-allocation of memory and a fixed size.
   * Use for larger and more persistent caches.
   */
  type: CacheType
}

export interface CachesStateManagerOpts {
  account?: Partial<CacheOpts>
  code?: Partial<CacheOpts>
  storage?: Partial<CacheOpts>
}
