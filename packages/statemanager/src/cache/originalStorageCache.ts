import { bytesToUnprefixedHex, unprefixedHexToBytes } from '@tvmjs/util'

import type { Address } from '@tvmjs/util'

export type OriginalStorageLookupResult = Uint8Array | { value: Uint8Array; provisional: boolean }
type getStorage = (address: Address, key: Uint8Array) => Promise<OriginalStorageLookupResult>

/**
 * Helper class to cache original storage values (so values already being present in
 * the pre-state of a call), mainly for correct gas cost calculation in TVM/VM.
 *
 * TODO: Usage of this class is very implicit through the injected `getStorage()`
 * method bound to the calling state manager. It should be examined if there are alternative
 * designs being more transparent and direct along the next breaking release round.
 *
 */
export class OriginalStorageCache {
  private map: Map<string, Map<string, Uint8Array>>
  private provisional: Map<string, Set<string>>
  private getStorage: getStorage
  constructor(getStorage: getStorage) {
    this.map = new Map()
    this.provisional = new Map()
    this.getStorage = getStorage
  }

  async get(address: Address, key: Uint8Array): Promise<Uint8Array> {
    // Using deprecated bytesToUnprefixedHex for performance: used as Map keys for cache lookups.
    const addressHex = bytesToUnprefixedHex(address.bytes)
    const snapshot = this.map
    const map = snapshot.get(addressHex)
    if (map !== undefined) {
      const keyHex = bytesToUnprefixedHex(key)
      const value = map.get(keyHex)
      if (value !== undefined) {
        return value
      }
    }
    const result = await this.getStorage(address, key)
    const value = result instanceof Uint8Array ? result : result.value
    const provisional = !(result instanceof Uint8Array) && result.provisional
    if (snapshot === this.map) this.put(address, key, value, provisional)
    return value
  }

  put(address: Address, key: Uint8Array, value: Uint8Array, provisional = false) {
    // Using deprecated bytesToUnprefixedHex for performance: used as Map keys for cache lookups.
    const addressHex = bytesToUnprefixedHex(address.bytes)
    let map = this.map.get(addressHex)
    if (map === undefined) {
      map = new Map()
      this.map.set(addressHex, map)
    }
    const keyHex = bytesToUnprefixedHex(key)
    if (map!.has(keyHex) === false) {
      map!.set(keyHex, value)
      if (provisional) {
        let keys = this.provisional.get(addressHex)
        if (keys === undefined) {
          keys = new Set()
          this.provisional.set(addressHex, keys)
        }
        keys.add(keyHex)
      }
    }
  }

  /** Return keys currently cached only because a partial trie was missing proof nodes. */
  getProvisionalKeys(address: Address): Uint8Array[] {
    const addressHex = bytesToUnprefixedHex(address.bytes)
    const keys = this.provisional.get(addressHex)
    if (keys === undefined || keys.size === 0) return []
    return Array.from(keys, (keyHex) => unprefixedHexToBytes(keyHex))
  }

  /** Replace a missing-node placeholder with an authenticated pre-state value once proof nodes arrive. */
  resolveProvisional(address: Address, key: Uint8Array, value: Uint8Array): void {
    const addressHex = bytesToUnprefixedHex(address.bytes)
    const keyHex = bytesToUnprefixedHex(key)
    const keys = this.provisional.get(addressHex)
    if (!keys?.has(keyHex)) return
    keys.delete(keyHex)
    if (keys.size === 0) this.provisional.delete(addressHex)
    const map = this.map.get(addressHex)
    if (map !== undefined) {
      map.set(keyHex, value)
    }
  }

  invalidate(address: Address, key: Uint8Array): void {
    const addressHex = bytesToUnprefixedHex(address.bytes)
    const keyHex = bytesToUnprefixedHex(key)
    const map = this.map.get(addressHex)
    map?.delete(keyHex)
    if (map?.size === 0) this.map.delete(addressHex)
    const keys = this.provisional.get(addressHex)
    keys?.delete(keyHex)
    if (keys?.size === 0) this.provisional.delete(addressHex)
  }

  invalidateAddress(address: Address): void {
    const addressHex = bytesToUnprefixedHex(address.bytes)
    this.map.delete(addressHex)
    this.provisional.delete(addressHex)
  }

  clear(): void {
    this.map = new Map()
    this.provisional = new Map()
  }
}
