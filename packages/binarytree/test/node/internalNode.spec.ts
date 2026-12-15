import { equalsBytes, hexToBytes } from '@tvmjs/util'
import { assert, describe, expect, it } from 'vitest'

import { BinaryNodeType, InternalBinaryNode, decodeBinaryNode } from '../../src/index.ts'

describe('InternalBinaryNode', () => {
  it('should round-trip encode and decode an internal node', () => {
    // Create dummy child pointers:
    const leftCanonicalChild = {
      hash: hexToBytes(`0x${'11'.repeat(32)}`),
      path: [0, 1, 1, 0, 1, 0],
    }
    const rightCanonicalChild = {
      hash: hexToBytes(`0x${'22'.repeat(32)}`),
      path: [1, 1, 0, 0],
    }
    const node = InternalBinaryNode.create([leftCanonicalChild, rightCanonicalChild])
    const serialized = node.serialize()
    const decoded = decodeBinaryNode(serialized)

    // Verify the type
    assert.strictEqual(decoded.type, BinaryNodeType.Internal)
    const [leftRecoveredChild, rightRecoveredChild] = (decoded as InternalBinaryNode).children
    assert.isDefined(leftRecoveredChild, 'Left child should exist')
    assert.isDefined(rightRecoveredChild, 'Right child should exist')
    assert.isTrue(
      equalsBytes(leftRecoveredChild!.hash, leftCanonicalChild.hash),
      'Left child hash should round-trip',
    )

    assert.deepEqual(
      leftRecoveredChild!.path,
      leftCanonicalChild.path,
      'Left child path should round-trip',
    )
    assert.isTrue(
      equalsBytes(rightRecoveredChild!.hash, rightCanonicalChild.hash),
      'Right child hash should round-trip',
    )
    assert.deepEqual(
      rightRecoveredChild!.path,
      rightCanonicalChild.path,
      'Right child path should round-trip',
    )
  })

  it('rejects non-32-byte child hashes, empty internal nodes, and invalid empty child paths', () => {
    for (const badLen of [1, 16, 31, 33, 48, 64]) {
      const forged = InternalBinaryNode.create([
        { hash: new Uint8Array(badLen).fill(0x11), path: [0] },
        null,
      ])
      expect(() => InternalBinaryNode.fromRawNode(forged.raw())).toThrow(
        'Invalid child hash length: expected 32 bytes',
      )
      expect(() => decodeBinaryNode(forged.serialize())).toThrow(
        'Invalid child hash length: expected 32 bytes',
      )
    }

    const empty = InternalBinaryNode.create([null, null])
    expect(() => InternalBinaryNode.fromRawNode(empty.raw())).toThrow(
      'Invalid internal node: must contain at least one child',
    )
    expect(() => decodeBinaryNode(empty.serialize())).toThrow(
      'Invalid internal node: must contain at least one child',
    )

    const rawWithStrayPath = [
      new Uint8Array([BinaryNodeType.Internal]),
      new Uint8Array(),
      new Uint8Array(32).fill(0x22),
      new Uint8Array([0x01]),
      InternalBinaryNode.create([
        null,
        { hash: new Uint8Array(32).fill(0x22), path: [1] },
      ]).raw()[4],
    ]
    expect(() => InternalBinaryNode.fromRawNode(rawWithStrayPath)).toThrow(
      'Invalid empty child path',
    )
  })

  it('rejects all-zero child hashes because zero encodes an empty child', () => {
    const forged = InternalBinaryNode.create([
      { hash: new Uint8Array(32), path: [0] },
      { hash: new Uint8Array(32).fill(0x22), path: [1] },
    ])
    expect(() => InternalBinaryNode.fromRawNode(forged.raw())).toThrow(/zero hash/)
    expect(() => decodeBinaryNode(forged.serialize())).toThrow(/zero hash/)
  })
})
