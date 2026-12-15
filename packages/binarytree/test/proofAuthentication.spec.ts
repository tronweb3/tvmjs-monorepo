import { bytesToBits, concatBytes } from '@tvmjs/util'
import { assert, describe, expect, it } from 'vitest'

import {
  InternalBinaryNode,
  createBinaryTree,
  decodeBinaryNode,
  isInternalBinaryNode,
} from '../src/index.ts'
import { StemBinaryNode } from '../src/node/stemNode.ts'
import { binaryTreeFromProof, verifyBinaryProof } from '../src/proof.ts'

function keyAt(position: number, byte: number, suffix = 5) {
  const key = new Uint8Array(32)
  key[position] = byte
  key[31] = suffix
  return key
}

const value = new Uint8Array(32).fill(0xaa)

describe.each([0, 30])('binary proof authentication (branching at byte %i)', (position) => {
  async function fixture() {
    const tree = await createBinaryTree()
    const keys = [0x10, 0x20, 0x80].map((byte) => keyAt(position, byte))
    for (const key of keys) await tree.put(key.slice(0, 31), [key[31]], [value])
    const key = keys[0]
    const target = keyAt(position, 0x00)
    const proof = await tree.createBinaryProof(key)
    return { tree, key, target, proof, root: tree.root().slice() }
  }

  function changePath(proof: Uint8Array[], index: number, path: number[]) {
    const node = decodeBinaryNode(proof[index])
    assert.isTrue(isInternalBinaryNode(node))
    const internal = node as InternalBinaryNode
    const child = internal.getChild(0)!
    internal.setChild(0, { hash: child.hash, path })
    const changed = proof.slice()
    changed[index] = internal.serialize()
    return changed
  }

  it('rejects a forged existence proof without changing the trusted root', async () => {
    const { tree, target, proof, root } = await fixture()
    const index = proof.length - 2
    const forged = changePath(proof, index, bytesToBits(target.slice(0, 31)))
    assert.deepEqual(
      tree['merkelize'](decodeBinaryNode(forged[index])),
      tree['merkelize'](decodeBinaryNode(proof[index])),
    )
    const orphan = StemBinaryNode.create(target.slice(0, 31))
    orphan.setValue(target[31], value)
    forged.push(orphan.serialize())

    await expect(verifyBinaryProof(root, target, forged)).rejects.toThrow()
  })

  it('prevents imported path metadata from redirecting reads to another stem', async () => {
    const { target, proof } = await fixture()
    const forged = changePath(proof, proof.length - 2, bytesToBits(target.slice(0, 31)))
    const partial = await binaryTreeFromProof(forged)

    await expect(partial.get(target.slice(0, 31), [target[31]])).rejects.toThrow(/path/)
  })

  it('rejects a fake absence proof that skips from the root to an internal node', async () => {
    const { tree, key, proof, root } = await fixture()
    const forged = changePath(proof, 0, bytesToBits(key.slice(0, 31))).slice(0, 2)
    assert.deepEqual(tree['merkelize'](decodeBinaryNode(forged[0])), root)

    await expect(verifyBinaryProof(root, key, forged)).rejects.toThrow()
  })

  it.each(['shortened', 'different prefix'])(
    'rejects a fake absence proof with a %s stem path',
    async (change) => {
      const { key, proof, root } = await fixture()
      const path = bytesToBits(key.slice(0, 31))
      if (change === 'shortened') path.pop()
      else path[position * 8 + 3] ^= 1
      const forged = changePath(proof, proof.length - 2, path)

      await expect(verifyBinaryProof(root, key, forged)).rejects.toThrow()
    },
  )

  it('rejects orphan nodes appended to a valid absence proof', async () => {
    const { tree, target, root } = await fixture()
    const proof = await tree.createBinaryProof(target)
    const orphan = StemBinaryNode.create(target.slice(0, 31))
    orphan.setValue(target[31], value)

    await expect(verifyBinaryProof(root, target, [...proof, orphan.serialize()])).rejects.toThrow()
  })

  it('rejects conflicting encodings of a node with the same hash', async () => {
    const { key, proof, root } = await fixture()
    const changed = changePath(proof, 0, [0])
    const rootNode = decodeBinaryNode(proof[0]) as InternalBinaryNode
    const child = rootNode.getChild(0)!
    rootNode.setChild(0, { hash: child.hash, path: [...child.path, 0] })

    await expect(verifyBinaryProof(root, key, [...changed, rootNode.serialize()])).rejects.toThrow()
  })

  it('derives the result from the traversed stem even when the proof ends with the root', async () => {
    const { key, proof, root } = await fixture()
    assert.deepEqual(await verifyBinaryProof(root, key, [...proof, proof[0]]), value)
  })

  it('accepts valid existence and absence proofs after deletion', async () => {
    const { tree, key, target } = await fixture()
    for (const candidate of [key, target, keyAt(position, 0x10, 6)]) {
      const proof = await tree.createBinaryProof(candidate)
      const result = await verifyBinaryProof(tree.root(), candidate, proof)
      assert.deepEqual(result, candidate === key ? value : null)
    }
    await tree.del(key.slice(0, 31), [key[31]])
    assert.isNull(await verifyBinaryProof(tree.root(), key, await tree.createBinaryProof(key)))
  })

  it('rejects incomplete proofs instead of claiming absence', async () => {
    const { key, proof, root } = await fixture()
    await expect(verifyBinaryProof(root, key, proof.slice(0, -1))).rejects.toThrow()
  })
})

describe('binary proof node shape authentication', () => {
  it.each(['shortened', 'extended'])(
    'rejects a %s stem with the same padded hash input',
    async (change) => {
      const tree = await createBinaryTree()
      const key = keyAt(0, 0x10)
      const stem = key.slice(0, 31)
      await tree.put(stem, [key[31]], [value])
      const forged = StemBinaryNode.create(
        change === 'shortened' ? stem.slice(0, 30) : concatBytes(stem, new Uint8Array(1)),
      )
      forged.setValue(key[31], value)
      assert.deepEqual(tree['merkelize'](forged), tree.root())

      await expect(verifyBinaryProof(tree.root(), key, [forged.serialize()])).rejects.toThrow()
    },
  )

  it('rejects a 64-byte zero value that hashes identically to an absent value', async () => {
    const tree = await createBinaryTree()
    const key = keyAt(0, 0x10, 6)
    const forged = StemBinaryNode.create(key.slice(0, 31))
    await tree.put(forged.stem, [5], [value])
    forged.setValue(5, value)
    forged.setValue(key[31], new Uint8Array(64))
    assert.deepEqual(tree['merkelize'](forged), tree.root())

    await expect(verifyBinaryProof(tree.root(), key, [forged.serialize()])).rejects.toThrow()
  })

  it.each([0, 31, 33])('rejects a proof request with a %i-byte key', async (length) => {
    await expect(verifyBinaryProof(new Uint8Array(32), new Uint8Array(length), [])).rejects.toThrow(
      /key/i,
    )
  })

  it('rejects a forged all-null stem node proof', async () => {
    const tree = await createBinaryTree()
    const key = keyAt(0, 0x10, 5)
    const emptyStem = StemBinaryNode.create(key.slice(0, 31))
    const emptyStemRoot = tree['merkelize'](emptyStem)

    await expect(verifyBinaryProof(emptyStemRoot, key, [emptyStem.serialize()])).rejects.toThrow(
      'Invalid stem node: must contain at least one value',
    )
  })

  it('rejects an internal node whose split non-32-byte child hashes collide with the trusted root', async () => {
    const tree = await createBinaryTree()
    const leftKey = keyAt(0, 0x10)
    const rightKey = keyAt(0, 0x90)
    await tree.put(leftKey.slice(0, 31), [leftKey[31]], [value])
    await tree.put(rightKey.slice(0, 31), [rightKey[31]], [value])

    const proof = await tree.createBinaryProof(leftKey)
    const realRoot = decodeBinaryNode(proof[0]) as InternalBinaryNode
    const combined = concatBytes(realRoot.getChild(0)!.hash, realRoot.getChild(1)!.hash)
    const forgedRoot = InternalBinaryNode.create([
      { hash: combined.slice(0, 16), path: realRoot.getChild(0)!.path },
      { hash: combined.slice(16), path: realRoot.getChild(1)!.path },
    ])
    assert.deepEqual(tree['merkelize'](forgedRoot), tree.root())

    await expect(verifyBinaryProof(tree.root(), leftKey, [forgedRoot.serialize()])).rejects.toThrow(
      'Invalid child hash length: expected 32 bytes',
    )
  })
})
