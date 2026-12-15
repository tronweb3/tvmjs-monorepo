import { bytesToHex, equalsBytes, hexToBytes, isHexString, utf8ToBytes } from '@tvmjs/util'
import { assert, describe, expect, it } from 'vitest'

import {
  LeafMPTNode,
  MerklePatriciaTrie,
  createMPTFromProof,
  createMerkleProof,
  verifyMerkleProof,
} from '../../src/index.ts'
import { bytesToNibbles } from '../../src/util/nibbles.ts'
import { trieTestData } from '../fixtures/trieTest.ts'

import type { PrefixedHexString } from '@tvmjs/util'

describe('inline and shared trie children', () => {
  it.each(['', 'aaaa'])(
    'visits every key with prefix %s, including identical inline leaves',
    async (prefix) => {
      const trie = new MerklePatriciaTrie()
      const entries = [
        [`0x${prefix}00`, '0x01'],
        [`0x${prefix}10`, '0x01'],
        [`0x${prefix}20`, '0x01'],
        [`0x${prefix}30`, `0x${'02'.repeat(40)}`],
      ] as [PrefixedHexString, PrefixedHexString][]
      for (const [key, value] of entries) await trie.put(hexToBytes(key), hexToBytes(value))
      const seen: number[][] = []
      for await (const { node, currentKey } of trie.walkTrieIterable(trie.root())) {
        if (node instanceof LeafMPTNode) seen.push([...currentKey, ...node.key()])
      }
      assert.deepEqual(
        seen,
        entries.map(([key]) => bytesToNibbles(hexToBytes(key))),
      )
      assert.deepEqual((await trie.getValueMap()).values, Object.fromEntries(entries))
      const first = await trie.getValueMap(0n, 2)
      assert.deepEqual(first.values, Object.fromEntries(entries.slice(0, 2)))
      const second = await trie.getValueMap(BigInt(first.nextKey!), 2)
      assert.deepEqual(second.values, Object.fromEntries(entries.slice(2)))
      let leaves = 0
      await trie.walkAllNodes(async (node) => {
        if (node instanceof LeafMPTNode) leaves++
      })
      assert.strictEqual(leaves, entries.length)
    },
  )
})

describe('trie walk failures', () => {
  it.each(['walkAllNodes', 'walkAllValueNodes'] as const)(
    '%s rejects when the non-empty root node is missing',
    async (walkMethod) => {
      const trie = new MerklePatriciaTrie()
      await trie.put(hexToBytes('0x10'), utf8ToBytes('value'))
      await trie.database().del(trie['_getDbKey'](trie.root()))

      let callbackCount = 0
      await expect(
        trie[walkMethod](async () => {
          callbackCount++
        }),
      ).rejects.toThrow('Missing node in DB')
      assert.strictEqual(callbackCount, 0)
    },
  )

  it.each([
    ['walkAllNodes', 'database read failed'],
    ['walkAllNodes', 'Missing node in DB'],
    ['walkAllValueNodes', 'database read failed'],
    ['walkAllValueNodes', 'Missing node in DB'],
  ] as const)('%s propagates descendant lookup failure: %s', async (walkMethod, errorMessage) => {
    const trie = new MerklePatriciaTrie()
    await trie.put(hexToBytes('0x10'), new Uint8Array(32).fill(1))
    await trie.put(hexToBytes('0x20'), new Uint8Array(32).fill(2))

    const lookupNode = trie.lookupNode.bind(trie)
    let lookupCount = 0
    trie.lookupNode = async (nodeRef) => {
      lookupCount++
      if (lookupCount === 2) throw new Error(errorMessage)
      return lookupNode(nodeRef)
    }

    const walk = walkMethod === 'walkAllNodes' ? trie.walkAllNodes : trie.walkAllValueNodes
    await expect(walk.call(trie, async () => {})).rejects.toThrow(errorMessage)
  })

  it.each(['walkAllNodes', 'walkAllValueNodes'] as const)(
    '%s propagates callback failures',
    async (walkMethod) => {
      const trie = new MerklePatriciaTrie()
      await trie.put(hexToBytes('0x10'), utf8ToBytes('value'))
      const callbackError = new Error('callback failed')

      await expect(
        trie[walkMethod](async () => {
          throw callbackError
        }),
      ).rejects.toBe(callbackError)
    },
  )

  it('throws on a corrupt descendant referencing EMPTY_TRIE_ROOT when allowMissingNodes is false', async () => {
    const trie = new MerklePatriciaTrie()
    const { BranchMPTNode } = await import('../../src/index.ts')
    const branch = new BranchMPTNode()
    branch.setBranch(0, trie.EMPTY_TRIE_ROOT)
    const raw = branch.serialize()
    const hash = trie['hash'](raw)
    await trie.database().put(hash, raw)
    trie.root(hash)

    await expect(trie.walkAllNodes(async () => {})).rejects.toThrow('Missing node in DB')
  })
})

describe('walk the tries from official tests', async () => {
  const testNames = Object.keys(trieTestData.tests) as (keyof typeof trieTestData.tests)[]

  for await (const testName of testNames) {
    const trie = new MerklePatriciaTrie()
    describe(testName, async () => {
      const inputs = trieTestData.tests[testName].in
      const expect = trieTestData.tests[testName].root
      const testKeys: Map<PrefixedHexString, Uint8Array | null> = new Map()
      const testStrings: Map<string, [string, string | null]> = new Map()
      for await (const [idx, input] of inputs.entries()) {
        const stringPair: [string, string] = [inputs[idx][0]!, inputs[idx][1] ?? 'null']
        describe(`put: ${stringPair}`, async () => {
          const processedInput = input.map((item) => {
            if (item === null) {
              return null
            }

            return isHexString(item) ? hexToBytes(item) : utf8ToBytes(item)
          }) as [Uint8Array, Uint8Array | null]

          try {
            await trie.put(processedInput[0], processedInput[1])
            assert(true)
          } catch (e) {
            assert(false, (e as any).message)
          }
          trie.checkpoint()
          await trie.commit()
          trie.flushCheckpoints()
          testKeys.set(bytesToHex(processedInput[0]), processedInput[1])
          testStrings.set(bytesToHex(processedInput[0]), stringPair)
          describe(`should get all keys`, async () => {
            for await (const [key, val] of testKeys.entries()) {
              const retrieved = await trie.get(hexToBytes(key))
              it(`should get ${testStrings.get(key)}`, async () => {
                assert.deepEqual(retrieved, val)
              })
            }
          })
        })
      }
      it(`should have root ${expect}`, async () => {
        assert.strictEqual(bytesToHex(trie.root()), expect)
      })
    })
  }
})

describe('walk a sparse trie', async () => {
  const trie = new MerklePatriciaTrie()
  const inputs = trieTestData.tests.jeff.in
  const expect = trieTestData.tests.jeff.root

  // Build a Trie
  for await (const input of inputs) {
    const processedInput = input.map((item) => {
      if (item === null) {
        return item
      }

      return isHexString(item) ? hexToBytes(item) : utf8ToBytes(item)
    }) as [Uint8Array, Uint8Array | null]

    await trie.put(processedInput[0], processedInput[1])
  }
  // Check the root
  it(`should have root ${expect}`, async () => {
    assert.strictEqual(bytesToHex(trie.root()), expect)
  })
  // Generate a proof for inputs[0]
  const rawProofKey = inputs[0][0] as string
  const proofKey = isHexString(rawProofKey) ? hexToBytes(rawProofKey) : utf8ToBytes(rawProofKey)
  const proof = await createMerkleProof(trie, proofKey)
  assert.isNotNull(await verifyMerkleProof(proofKey, proof))

  // Build a sparse trie from the proof
  const fromProof = await createMPTFromProof(proof, { root: trie.root() })

  // Walk the sparse trie
  const walker = fromProof.walkTrieIterable(fromProof.root())
  let found = 0
  for await (const { currentKey, node } of walker) {
    if (equalsBytes((fromProof as any).hash(node.serialize()), fromProof.root())) {
      // The root of proof trie should be same as original
      assert.deepEqual(fromProof.root(), trie.root())
    }
    if (node instanceof LeafMPTNode) {
      // The only leaf node should be leaf from the proof
      const fullKeyNibbles = [...currentKey, ...node._nibbles]
      assert.deepEqual(fullKeyNibbles, bytesToNibbles(proofKey))
      const rawNodeValue = inputs[0][1] as string
      const nodeValue = isHexString(rawNodeValue)
        ? hexToBytes(rawNodeValue)
        : utf8ToBytes(rawNodeValue)
      assert.deepEqual(node.value(), nodeValue)
    }
    // Count the nodes...nodes from the proof should be only nodes in the trie
    found++
  }
  assert.strictEqual(
    found,
    proof.length,
    `found: ${found} should equal proof length: ${proof.length}`,
  )
  assert.isTrue(true, 'Walking sparse trie should not throw error')

  // Walk the same sparse trie with WalkController
  try {
    await fromProof.walkTrie(fromProof.root(), async (_, node, __, wc) => {
      wc.allChildren(node!)
    })
    assert.fail('Will throw when it meets a missing node in a sparse trie')
  } catch (err) {
    assert.strictEqual((err as any).message, 'Missing node in DB')
  }
})
