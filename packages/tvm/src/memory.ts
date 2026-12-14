import { EthereumJSErrorWithoutCode, concatBytes } from '@tvmjs/util'

const ceil = (value: number, ceiling: number): number => {
  const r = value % ceiling
  if (r === 0) {
    return value
  } else {
    return value + ceiling - r
  }
}

const CONTAINER_SIZE = 8192

function validateMemoryRange(offset: number, size: number): void {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(size) ||
    size < 0 ||
    !Number.isSafeInteger(offset + size)
  ) {
    throw EthereumJSErrorWithoutCode('Invalid memory offset or size')
  }
}

/**
 * Memory implements a simple memory model
 * for the ethereum virtual machine.
 */
export class Memory {
  _store: Uint8Array
  private _cow = false

  constructor() {
    this._store = new Uint8Array(CONTAINER_SIZE)
  }

  /**
   * Extends the memory given an offset and size. Rounds extended
   * memory to word-size.
   */
  extend(offset: number, size: number) {
    validateMemoryRange(offset, size)
    if (size === 0) {
      return
    }

    const newSize = ceil(offset + size, 32)
    const sizeDiff = newSize - this._store.length
    if (sizeDiff > 0) {
      const expandBy = Math.ceil(sizeDiff / CONTAINER_SIZE) * CONTAINER_SIZE
      this._store = concatBytes(this._store, new Uint8Array(expandBy))
      this._cow = false
    }
  }

  /**
   * Writes a byte array with length `size` to memory, starting from `offset`.
   * @param offset - Starting position
   * @param size - How many bytes to write
   * @param value - Value
   */
  write(offset: number, size: number, value: Uint8Array) {
    validateMemoryRange(offset, size)
    if (size === 0) {
      return
    }

    if (value.length !== size) throw EthereumJSErrorWithoutCode('Invalid value size')
    this.extend(offset, size)
    if (offset + size > this._store.length)
      throw EthereumJSErrorWithoutCode('Value exceeds memory capacity')

    if (this._cow) {
      this._store = this._store.slice()
      this._cow = false
    }

    this._store.set(value, offset)
  }

  /**
   * Reads a slice of memory from `offset` till `offset + size` as a `Uint8Array`.
   * It fills up the difference between memory's length and `offset + size` with zeros.
   * @param offset - Starting position
   * @param size - How many bytes to read
   * @param avoidCopy - Avoid memory copy if possible for performance reasons (optional)
   */
  read(offset: number, size: number, avoidCopy?: boolean): Uint8Array<ArrayBuffer> {
    this.extend(offset, size)

    const loaded = this._store.subarray(offset, offset + size) as Uint8Array<ArrayBuffer>
    if (avoidCopy === true) {
      return loaded
    }
    const returnBytes = new Uint8Array(size)
    // Copy the stored "buffer" from memory into the return Uint8Array
    returnBytes.set(loaded)

    return returnBytes
  }

  /**
   * Reads a slice of memory from `offset` till `offset + size` without mutating or extending `_store`.
   * Any bytes beyond the currently allocated `_store` are read as zero.
   * @param offset - Starting position
   * @param size - How many bytes to read
   */
  peek(offset: number, size: number): Uint8Array {
    validateMemoryRange(offset, size)
    if (size === 0) {
      return new Uint8Array(0)
    }
    const storeLen = this._store.length
    if (offset >= storeLen) {
      return new Uint8Array(size)
    }
    const available = Math.min(size, storeLen - offset)
    const result = new Uint8Array(size)
    result.set(this._store.subarray(offset, offset + available))
    return result
  }

  /**
   * Captures a copy-on-write snapshot accessor for bytes `[0, size)` without copying `_store`
   * unless a later write mutates memory or the caller materializes the snapshot.
   */
  snapshot(size: number): () => Uint8Array {
    validateMemoryRange(0, size)
    if (size === 0) {
      return () => new Uint8Array(0)
    }
    let store: Uint8Array | undefined = this._store
    this._cow = true
    let materialized: Uint8Array | undefined
    return () => {
      if (materialized === undefined) {
        const current = store!
        store = undefined
        if (size <= current.length) {
          materialized = current.slice(0, size)
        } else {
          materialized = new Uint8Array(size)
          materialized.set(current)
        }
      }
      return materialized
    }
  }
}
