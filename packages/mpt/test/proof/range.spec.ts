import {
  MapDB,
  compareBytes,
  concatBytes,
  hexToBytes,
  intToBytes,
  randomBytes,
  setLengthLeft,
} from '@tvmjs/util'
import { assert, describe, expect, it } from 'vitest'

import {
  BranchMPTNode,
  MerklePatriciaTrie,
  createMerkleProof,
  verifyMerkleRangeProof,
} from '../../src/index.ts'

import type { DB } from '@tvmjs/util'

// reference: https://github.com/ethereum/go-ethereum/blob/20356e57b119b4e70ce47665a71964434e15200d/trie/proof_test.go

const TRIE_SIZE = 512

/**
 * Create a random trie.
 * @param addKey - whether to add 100 ordered keys
 * @returns MerklePatriciaTrie object and sorted entries
 */
async function randomTrie(db: DB<string, string>, addKey: boolean = true) {
  const entries: [Uint8Array, Uint8Array][] = []
  const trie = new MerklePatriciaTrie({ db })

  if (addKey) {
    for (let i = 0; i < 100; i++) {
      const indexBytes = intToBytes(i)
      const key = setLengthLeft(indexBytes, 32)
      const val = indexBytes
      await trie.put(key, val)
      entries.push([key, val])
    }
  }

  for (let i = 0; i < TRIE_SIZE; i++) {
    const key = randomBytes(32)
    const val = randomBytes(20)
    if ((await trie.get(key)) === null) {
      await trie.put(key, val)
      entries.push([key, val])
    }
  }

  return {
    trie,
    entries: entries.sort(([k1], [k2]) => compareBytes(k1, k2)),
  }
}

function getRandomIntInclusive(min: number, max: number): number {
  min = Math.ceil(min)
  max = Math.floor(max)
  if (max < min) {
    throw new Error('The maximum value should be greater than the minimum value')
  }
  return Math.floor(Math.random() * (max - min + 1)) + min
}

function decreaseKey(key: Uint8Array) {
  for (let i = key.length - 1; i >= 0; i--) {
    if (key[i] > 0) {
      return concatBytes(key.slice(0, i), intToBytes(key[i] - 1), key.slice(i + 1))
    }
  }
}

function increaseKey(key: Uint8Array) {
  for (let i = key.length - 1; i >= 0; i--) {
    if (key[i] < 255) {
      return concatBytes(key.slice(0, i), intToBytes(key[i] + 1), key.slice(i + 1))
    }
  }
}

async function verify(
  trie: MerklePatriciaTrie,
  entries: [Uint8Array, Uint8Array][],
  start: number,
  end: number,
  startKey?: Uint8Array,
  endKey?: Uint8Array,
  keys?: Uint8Array[],
  values?: Uint8Array[],
) {
  startKey = startKey ?? entries[start][0]
  endKey = endKey ?? entries[end][0]
  const targetRange = entries.slice(start, end + 1)
  return verifyMerkleRangeProof(
    trie.root(),
    startKey,
    endKey,
    keys ?? targetRange.map(([key]) => key),
    values ?? targetRange.map(([, val]) => val),
    [...(await createMerkleProof(trie, startKey)), ...(await createMerkleProof(trie, endKey))],
  )
}

describe.each([
  { name: 'single leaf root', prefix: '', suffixes: ['15'], valueSize: 2 },
  { name: 'branch with embedded leaves', prefix: '', suffixes: ['00', '15'], valueSize: 2 },
  { name: 'branch with hashed leaves', prefix: '', suffixes: ['00', '15'], valueSize: 40 },
  { name: 'shared extension', prefix: '1234', suffixes: ['00', '15'], valueSize: 40 },
  { name: '32-byte keys', prefix: 'ab'.repeat(31), suffixes: ['00', '15'], valueSize: 40 },
])('zero element range proofs: $name', ({ prefix, suffixes, valueSize }) => {
  async function verifyEmptyRange(suffix: string) {
    const trie = new MerklePatriciaTrie()
    for (const [index, key] of suffixes.entries()) {
      await trie.put(hexToBytes(`0x${prefix}${key}`), new Uint8Array(valueSize).fill(index + 1))
    }
    const firstKey = hexToBytes(`0x${prefix}${suffix}`)
    const proof = await createMerkleProof(trie, firstKey)
    return verifyMerkleRangeProof(trie.root(), firstKey, null, [], [], proof)
  }

  it('rejects an empty range when a greater leaf exists', async () => {
    await expect(verifyEmptyRange('12')).rejects.toThrow(
      'invalid zero element proof: value mismatch',
    )
  })

  it('rejects an empty range when its boundary is an existing leaf', async () => {
    await expect(verifyEmptyRange('15')).rejects.toThrow(
      'invalid zero element proof: value mismatch',
    )
  })

  it('accepts an empty range beyond the greatest leaf', async () => {
    assert.strictEqual(await verifyEmptyRange('18'), false)
  })
})

describe('simple merkle range proofs generation and verification', () => {
  it('create a range proof and verify it', async () => {
    const { trie, entries } = await randomTrie(new MapDB())

    for (let i = 0; i < 10; i++) {
      const start = getRandomIntInclusive(0, entries.length - 2)
      const end = getRandomIntInclusive(start + 1, entries.length - 1)
      assert.strictEqual(await verify(trie, entries, start, end), end !== entries.length - 1)
    }

    assert.strictEqual(await verify(trie, entries, entries.length - 2, entries.length - 1), false)
  })

  it('create a non-existent range proof and verify it', async () => {
    const { trie, entries } = await randomTrie(new MapDB())

    for (let i = 0; i < 10; i++) {
      const start = getRandomIntInclusive(0, entries.length - 1)
      const end = getRandomIntInclusive(start, entries.length - 1)

      const startKey = decreaseKey(entries[start][0])
      if (
        startKey === undefined ||
        (start > 0 && compareBytes(entries[start - 1][0], startKey) >= 0)
      ) {
        continue
      }

      const endKey = increaseKey(entries[end][0])
      if (
        endKey === undefined ||
        (end < entries.length - 1 && compareBytes(endKey, entries[end + 1][0]) >= 0)
      ) {
        continue
      }

      assert.strictEqual(
        await verify(trie, entries, start, end, startKey, endKey),
        end !== entries.length - 1,
      )
    }

    // Special case, two edge proofs for two edge key.
    const startKey = hexToBytes(`0x${'00'.repeat(32)}`)
    const endKey = hexToBytes(`0x${'ff'.repeat(32)}`)
    assert.strictEqual(await verify(trie, entries, 0, entries.length - 1, startKey, endKey), false)
  })

  it('create invalid non-existent range proof and verify it', async () => {
    const { trie, entries } = await randomTrie(new MapDB())

    const start = 100
    const end = 200
    const startKey = entries[start][0]
    const endKey = entries[end][0]
    const decreasedStartKey = decreaseKey(startKey)!
    const increasedEndKey = increaseKey(endKey)!

    assert.strictEqual(await verify(trie, entries, start, end, decreasedStartKey, endKey), true)
    try {
      await verify(trie, entries, start + 5, end, decreasedStartKey)
      assert.fail()
    } catch {
      // Ignore
    }

    assert.strictEqual(await verify(trie, entries, start, end, startKey, increasedEndKey), true)
    try {
      await verify(trie, entries, start, end + 5, startKey, increasedEndKey)
      assert.fail()
    } catch {
      // Ignore
    }
  })

  it('create a one element range proof and verify it', async () => {
    const { trie, entries } = await randomTrie(new MapDB())

    const start = 255
    const startKey = entries[start][0]
    const endKey = startKey
    const decreasedStartKey = decreaseKey(startKey)!
    const increasedEndKey = increaseKey(endKey)!

    // One element with existent edge proof, both edge proofs
    // point to the SAME key.
    assert.strictEqual(await verify(trie, entries, start, start, startKey), true)

    // One element with left non-existent edge proof
    assert.strictEqual(await verify(trie, entries, start, start, decreasedStartKey), true)

    // One element with right non-existent edge proof
    assert.strictEqual(await verify(trie, entries, start, start, undefined, increasedEndKey), true)

    // One element with two non-existent edge proofs
    assert.strictEqual(
      await verify(trie, entries, start, start, decreasedStartKey, increasedEndKey),
      true,
    )

    // Test the mini trie with only a single element.
    const tinyTrie = new MerklePatriciaTrie()
    const tinyEntries: [Uint8Array, Uint8Array][] = [[randomBytes(32), randomBytes(20)]]
    await tinyTrie.put(tinyEntries[0][0], tinyEntries[0][1])

    const tinyStartKey = hexToBytes(`0x${'00'.repeat(32)}`)
    assert.strictEqual(await verify(tinyTrie, tinyEntries, 0, 0, tinyStartKey), false)
  })

  it('create all element range proof and verify it', async () => {
    const { trie, entries } = await randomTrie(new MapDB())

    assert.strictEqual(
      await verifyMerkleRangeProof(
        trie.root(),
        null,
        null,
        entries.map(([key]) => key),
        entries.map(([, val]) => val),
        null,
      ),
      false,
    )

    // With edge proofs, it should still work.
    assert.strictEqual(await verify(trie, entries, 0, entries.length - 1), false)

    // Even with non-existent edge proofs, it should still work.
    assert.strictEqual(
      await verify(
        trie,
        entries,
        0,
        entries.length - 1,
        hexToBytes(`0x${'00'.repeat(32)}`),
        hexToBytes(`0x${'ff'.repeat(32)}`),
      ),
      false,
    )
  })

  it('create a single side range proof and verify it', async () => {
    const startKey = hexToBytes(`0x${'00'.repeat(32)}`)
    const { trie, entries } = await randomTrie(new MapDB(), false)

    const cases = [0, 1, 200, entries.length - 1]
    for (const end of cases) {
      assert.strictEqual(await verify(trie, entries, 0, end, startKey), end !== entries.length - 1)
    }
  })

  it('create a revert single side range proof and verify it', async () => {
    const endKey = hexToBytes(`0x${'ff'.repeat(32)}`)
    const { trie, entries } = await randomTrie(new MapDB(), false)

    const cases = [0, 1, 200, entries.length - 1]
    for (const start of cases) {
      assert.strictEqual(
        await verify(trie, entries, start, entries.length - 1, undefined, endKey),
        false,
      )
    }
  })

  it('create a bad range proof and verify it', async () => {
    const runTest = async (
      cb: (trie: MerklePatriciaTrie, entries: [Uint8Array, Uint8Array][]) => Promise<void>,
    ) => {
      const { trie, entries } = await randomTrie(new MapDB(), false)

      let result = false
      try {
        await cb(trie, entries)
        result = true
      } catch {
        // Ignore
      }
      assert.isFalse(result)
    }

    // Modified key
    await runTest(async (trie, entries) => {
      const start = getRandomIntInclusive(0, entries.length - 2)
      const end = getRandomIntInclusive(start + 1, entries.length - 1)
      const targetIndex = getRandomIntInclusive(start, end)
      entries[targetIndex][0] = randomBytes(32)
      await verify(trie, entries, start, end)
    })

    // Modified val
    await runTest(async (trie, entries) => {
      const start = getRandomIntInclusive(0, entries.length - 2)
      const end = getRandomIntInclusive(start + 1, entries.length - 1)
      const targetIndex = getRandomIntInclusive(start, end)
      entries[targetIndex][1] = randomBytes(20)
      await verify(trie, entries, start, end)
    })

    // Gapped entry slice
    await runTest(async (trie, entries) => {
      const start = getRandomIntInclusive(0, entries.length - 3)
      const end = getRandomIntInclusive(start + 2, entries.length - 1)
      const targetIndex = getRandomIntInclusive(start + 1, end - 1)
      entries = entries.slice(0, targetIndex).concat(entries.slice(targetIndex + 1))
      await verify(trie, entries, start, end)
    })

    // Out of order
    await runTest(async (trie, entries) => {
      const start = getRandomIntInclusive(0, entries.length - 2)
      const end = getRandomIntInclusive(start + 1, entries.length - 1)
      let targetIndex1!: number
      let targetIndex2!: number
      while (targetIndex1 === targetIndex2) {
        targetIndex1 = getRandomIntInclusive(start, end)
        targetIndex2 = getRandomIntInclusive(start, end)
      }
      const temp = entries[targetIndex1]
      entries[targetIndex1] = entries[targetIndex2]
      entries[targetIndex2] = temp
      await verify(trie, entries, start, end)
    })
  })

  it('create a gapped range proof and verify it', async () => {
    const trie = new MerklePatriciaTrie()
    const entries: [Uint8Array, Uint8Array][] = []
    for (let i = 0; i < 10; i++) {
      const indexBytes = intToBytes(i)
      const key = setLengthLeft(indexBytes, 32)
      const val = indexBytes
      await trie.put(key, val)
      entries.push([key, val])
    }

    const start = 2
    const end = 8
    const targetRange: [Uint8Array, Uint8Array][] = []
    for (let i = start; i <= end; i++) {
      if (i === (start + end) / 2) {
        continue
      }
      targetRange.push(entries[i])
    }

    let result = false
    try {
      await verify(
        trie,
        entries,
        start,
        end,
        undefined,
        undefined,
        targetRange.map(([key]) => key),
        targetRange.map(([, val]) => val),
      )
      result = true
    } catch {
      // Ignore
    }
    assert.isFalse(result)
  })

  it('create a same side range proof and verify it', async () => {
    const { trie, entries } = await randomTrie(new MapDB())

    const start = 200
    const end = 200
    const startKey = entries[start][0]
    const endKey = entries[end][0]
    const decreasedStartKey = decreaseKey(decreaseKey(startKey)!)!
    const decreasedEndKey = decreaseKey(endKey)!

    let result = false
    try {
      await verify(trie, entries, start, end, decreasedStartKey, decreasedEndKey)
      result = true
    } catch {
      // Ignore
    }
    assert.isFalse(result)

    const increasedStartKey = increaseKey(startKey)!
    const increasedEndKey = increaseKey(increaseKey(endKey)!)!

    result = false
    try {
      await verify(trie, entries, start, end, increasedStartKey, increasedEndKey)
      result = true
    } catch {
      // Ignore
    }
    assert.isFalse(result)
  })

  it('should hasRightElement succeed', async () => {
    const { trie, entries } = await randomTrie(new MapDB(), false)

    const cases: { start: number; end: number; expect: boolean }[] = [
      {
        start: -1,
        end: 1,
        expect: true,
      },
      {
        start: 0,
        end: 1,
        expect: true,
      },
      {
        start: 0,
        end: 10,
        expect: true,
      },
      {
        start: 50,
        end: 100,
        expect: true,
      },
      {
        start: 400,
        end: TRIE_SIZE - 1,
        expect: false,
      },
      {
        start: TRIE_SIZE - 2,
        end: TRIE_SIZE - 1,
        expect: false,
      },
      {
        start: TRIE_SIZE - 1,
        end: -1,
        expect: false,
      },
      {
        start: 0,
        end: TRIE_SIZE - 1,
        expect: false,
      },
      {
        start: -1,
        end: TRIE_SIZE - 1,
        expect: false,
      },
      {
        start: -1,
        end: -1,
        expect: false,
      },
    ]

    // eslint-disable-next-line prefer-const
    for (let { start, end, expect } of cases) {
      let startKey: Uint8Array
      let endKey: Uint8Array

      if (start === -1) {
        start = 0
        startKey = hexToBytes(`0x${'00'.repeat(32)}`)
      } else {
        startKey = entries[start][0]
      }

      if (end === -1) {
        end = entries.length - 1
        endKey = hexToBytes(`0x${'ff'.repeat(32)}`)
      } else {
        endKey = entries[end][0]
      }

      assert.strictEqual(await verify(trie, entries, start, end, startKey, endKey), expect)
    }
  })

  it('create a bloated range proof and verify it', async () => {
    const { trie, entries } = await randomTrie(new MapDB(), false)

    let bloatedProof: Uint8Array[] = []
    for (let i = 0; i < TRIE_SIZE; i++) {
      bloatedProof = bloatedProof.concat(await createMerkleProof(trie, entries[i][0]))
    }

    assert.strictEqual(await verify(trie, entries, 0, entries.length - 1), false)
  })

  it.each([
    { name: 'hashed sibling subtrees', valueSize: 40 },
    { name: 'inline sibling subtrees', valueSize: 2 },
  ])(
    'clears intermediate subtrees when left and right branches share an identical subtree hash ($name)',
    async ({ valueSize }) => {
      const trie = new MerklePatriciaTrie()
      const vA = new Uint8Array(valueSize).fill(0xaa)
      const vB = new Uint8Array(valueSize).fill(0xbb)
      const vMid1 = new Uint8Array(valueSize).fill(0x11)
      const vMid2 = new Uint8Array(valueSize).fill(0x22)

      const k01 = hexToBytes('0x0010')
      const k02 = hexToBytes('0x0020')
      const kMid1 = hexToBytes('0x1010')
      const kMid2 = hexToBytes('0x1020')
      const k21 = hexToBytes('0x2010')
      const k22 = hexToBytes('0x2020')

      await trie.put(k01, vA)
      await trie.put(k02, vB)
      await trie.put(kMid1, vMid1)
      await trie.put(kMid2, vMid2)
      await trie.put(k21, vA)
      await trie.put(k22, vB)

      // Confirm root branches 0 and 2 actually share the exact same encoded child reference.
      const rootNode = await trie.lookupNode(trie.root())
      assert.instanceOf(rootNode, BranchMPTNode)
      assert.deepEqual(rootNode.getBranch(0), rootNode.getBranch(2))

      // Full range across branches 0..2: omitting intermediate branch 1 must fail.
      const fullProof = [
        ...(await createMerkleProof(trie, k01)),
        ...(await createMerkleProof(trie, k22)),
      ]
      await expect(
        verifyMerkleRangeProof(
          trie.root(),
          k01,
          k22,
          [k01, k02, k21, k22],
          [vA, vB, vA, vB],
          fullProof,
        ),
      ).rejects.toThrow('invalid two edge elements proof: root mismatch')

      // Providing all intermediate entries succeeds.
      assert.strictEqual(
        await verifyMerkleRangeProof(
          trie.root(),
          k01,
          k22,
          [k01, k02, kMid1, kMid2, k21, k22],
          [vA, vB, vMid1, vMid2, vA, vB],
          fullProof,
        ),
        false,
      )

      // Partial range [k02, k21] keeps k01 on the left and k22 on the right.
      const partialProof = [
        ...(await createMerkleProof(trie, k02)),
        ...(await createMerkleProof(trie, k21)),
      ]
      await expect(
        verifyMerkleRangeProof(trie.root(), k02, k21, [k02, k21], [vB, vA], partialProof),
      ).rejects.toThrow('invalid two edge elements proof: root mismatch')

      assert.strictEqual(
        await verifyMerkleRangeProof(
          trie.root(),
          k02,
          k21,
          [k02, kMid1, kMid2, k21],
          [vB, vMid1, vMid2, vA],
          partialProof,
        ),
        true,
      )
    },
  )

  it('rejects empty key lists and out-of-bounds key injection in two-edge range proofs', async () => {
    const trie = new MerklePatriciaTrie()
    const k1 = hexToBytes('0x10')
    const k2 = hexToBytes('0x20')
    const k3 = hexToBytes('0x30')
    const k4 = hexToBytes('0x40')
    const v1 = new Uint8Array(40).fill(1)
    const v2 = new Uint8Array(40).fill(2)
    const v3 = new Uint8Array(40).fill(3)
    const v4 = new Uint8Array(40).fill(4)

    await trie.put(k1, v1)
    await trie.put(k2, v2)
    await trie.put(k3, v3)
    await trie.put(k4, v4)

    // Bloated proof contains all leaf paths so out-of-bounds puts would otherwise recreate the root.
    const bloatedProof = [
      ...(await createMerkleProof(trie, k1)),
      ...(await createMerkleProof(trie, k2)),
      ...(await createMerkleProof(trie, k3)),
      ...(await createMerkleProof(trie, k4)),
    ]

    // Empty key list with two edge boundaries must reject (both occupied and empty sub-ranges).
    await expect(verifyMerkleRangeProof(trie.root(), k1, k2, [], [], bloatedProof)).rejects.toThrow(
      'invalid two edge elements proof: keys must not be empty',
    )
    await expect(
      verifyMerkleRangeProof(
        trie.root(),
        hexToBytes('0x15'),
        hexToBytes('0x16'),
        [],
        [],
        bloatedProof,
      ),
    ).rejects.toThrow('invalid two edge elements proof: keys must not be empty')

    // Injecting keys[0] < firstKey (skipping k2) must reject instead of matching rootHash.
    await expect(
      verifyMerkleRangeProof(trie.root(), k3, k4, [k1, k3, k4], [v1, v3, v4], bloatedProof),
    ).rejects.toThrow('invalid two edge elements proof: first key is less than firstKey')

    // Injecting keys[last] > lastKey (skipping k3 and forging hasRightElement = false) must reject.
    await expect(
      verifyMerkleRangeProof(trie.root(), k1, k2, [k1, k2, k4], [v1, v2, v4], bloatedProof),
    ).rejects.toThrow('invalid two edge elements proof: last key is greater than lastKey')
  })
})
