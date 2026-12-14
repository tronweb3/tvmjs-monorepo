import { assert, describe, it } from 'vitest'

import { Memory } from '../src/memory.ts'

const CONTAINER_SIZE = 8192

describe('Memory', () => {
  const m = new Memory()
  it('should have CONTAINER_SIZE capacity initially', () => {
    assert.strictEqual(m._store.length, CONTAINER_SIZE)
  })

  it('should return zeros from empty memory', () => {
    assert.deepEqual(m.read(0, 3), Uint8Array.from([0, 0, 0]))
  })

  it('should extend capacity to CONTAINER_SIZE + CONTAINER_SIZE bytes', () => {
    m.extend(CONTAINER_SIZE, 3)
    assert.strictEqual(m._store.length, CONTAINER_SIZE * 2)
  })

  it('should return zeros before writing', () => {
    assert.deepEqual(m.read(0, 2), Uint8Array.from([0, 0]))
  })

  it('should write value', () => {
    m.write(29, 3, Uint8Array.from([1, 2, 3]))
    assert.deepEqual(m.read(29, 5), Uint8Array.from([1, 2, 3, 0, 0]))
  })

  it('should fail when value len and size are inconsistent', () => {
    assert.throws(() => m.write(0, 5, Uint8Array.from([8, 8, 8])), /size/)
  })

  it('should expand by container (8192 bytes) properly when writing to previously untouched location', () => {
    const memory = new Memory()
    memory.write(0, CONTAINER_SIZE, new Uint8Array(CONTAINER_SIZE))
    assert.strictEqual(
      memory._store.length,
      CONTAINER_SIZE,
      'memory should remain in CONTAINER_SIZE length',
    )
    memory.write(CONTAINER_SIZE, 1, Uint8Array.from([1]))
    assert.strictEqual(
      memory._store.length,
      8192 * 2,
      'memory buffer length expanded by CONTAINER_SIZE bytes',
    )
  })

  it('should expand by container (8192 bytes) when reading a previously untouched location', () => {
    const memory = new Memory()
    memory.write(0, CONTAINER_SIZE, new Uint8Array(CONTAINER_SIZE))
    memory.read(CONTAINER_SIZE, 8)
    assert.strictEqual(memory._store.length, CONTAINER_SIZE * 2)

    memory.read(CONTAINER_SIZE - 2, 8193)
    assert.strictEqual(memory._store.length, 16384)
  })

  it('should reject negative offset or size across extend, write, read, and peek', () => {
    const memory = new Memory()
    assert.throws(() => memory.extend(-1, 1), /Invalid memory offset or size/)
    assert.throws(() => memory.extend(0, -1), /Invalid memory offset or size/)
    assert.throws(() => memory.write(-1, 1, Uint8Array.of(1)), /Invalid memory offset or size/)
    assert.throws(() => memory.write(0, -1, new Uint8Array(0)), /Invalid memory offset or size/)
    assert.throws(() => memory.read(-1, 1), /Invalid memory offset or size/)
    assert.throws(() => memory.read(0, -1), /Invalid memory offset or size/)
    assert.throws(() => memory.peek(-1, 1), /Invalid memory offset or size/)
    assert.throws(() => memory.peek(-1, 0), /Invalid memory offset or size/)
    assert.throws(() => memory.peek(0, -1), /Invalid memory offset or size/)
    assert.throws(() => memory.snapshot(-1), /Invalid memory offset or size/)
  })

  it('rejects non-finite, fractional, and unsafe memory ranges before mutation', () => {
    const memory = new Memory()
    memory.write(0, 1, Uint8Array.of(0xaa))

    for (const invalid of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      0.5,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      assert.throws(() => memory.extend(invalid, 1), /Invalid memory offset or size/)
      assert.throws(() => memory.extend(0, invalid), /Invalid memory offset or size/)
      assert.throws(
        () => memory.write(invalid, 1, Uint8Array.of(0xbb)),
        /Invalid memory offset or size/,
      )
      assert.throws(() => memory.read(0, invalid), /Invalid memory offset or size/)
      assert.throws(() => memory.peek(invalid, 1), /Invalid memory offset or size/)
      assert.throws(() => memory.snapshot(invalid), /Invalid memory offset or size/)
    }
    assert.throws(() => memory.read(Number.MAX_SAFE_INTEGER, 1), /Invalid memory offset or size/)
    assert.strictEqual(memory._store[0], 0xaa)
  })

  it('snapshot isolates deferred reads across subsequent writes and extends', () => {
    const memory = new Memory()
    memory.write(0, 1, Uint8Array.of(0x11))
    const snap1 = memory.snapshot(32)
    const snap2 = memory.snapshot(32)

    // Subsequent write detaches _store via copy-on-write before mutating.
    memory.write(0, 1, Uint8Array.of(0x22))
    const snapAfter = memory.snapshot(CONTAINER_SIZE + 64)

    const bytes1 = snap1()
    const bytes2 = snap2()
    assert.strictEqual(bytes1[0], 0x11)
    assert.strictEqual(bytes2[0], 0x11)
    // Mutating one materialized snapshot must not affect another snapshot from the same generation.
    bytes1[0] = 0x99
    assert.strictEqual(bytes2[0], 0x11)

    const bytesAfter = snapAfter()
    assert.strictEqual(bytesAfter.length, CONTAINER_SIZE + 64)
    assert.strictEqual(bytesAfter[0], 0x22)
    assert.strictEqual(bytesAfter[CONTAINER_SIZE + 63], 0)
  })
})
