import { ValueEncoding, hexToBytes } from '@tvmjs/util'
import { assert, describe, it } from 'vitest'

import { MerklePatriciaTrie } from '../../src/index.ts'

const shapes = [
  { name: 'extension parent', keys: ['0x12', '0x1230', '0x1240'] },
  { name: 'branch parent', keys: ['0x12', '0x1230', '0x1240', '0x13'] },
  { name: 'root branch', keys: ['0x', '0x10', '0x20'] },
]

describe('MPT-DELETE-EMPTY-ISOLATION-001', () => {
  it.each([false, true])(
    'preserves nonempty keys and the saved root (empty key present: %s)',
    async (present) => {
      const options = { useKeyHashing: false, useNodePruning: false }
      const trie = new MerklePatriciaTrie(options)
      const expected = new MerklePatriciaTrie(options)
      const emptyKey = new Uint8Array()
      const emptyValue = Uint8Array.of(1)
      const keys = [hexToBytes('0x12'), hexToBytes('0x1234'), new Uint8Array(80).fill(0x12)]
      const values = keys.map((_, index) => Uint8Array.of(index + 2))
      if (present) await trie.put(emptyKey, emptyValue)
      for (const [index, key] of keys.entries()) {
        await trie.put(key, values[index])
        await expected.put(key, values[index])
      }

      const originalValues = [present ? emptyValue : null, ...values]
      const readAll = () => Promise.all([emptyKey, ...keys].map((key) => trie.get(key)))
      assert.deepEqual(await readAll(), originalValues)
      const root = trie.root().slice()

      await trie.del(emptyKey)
      assert.deepEqual(await readAll(), [null, ...values])
      assert.deepEqual(trie.root(), expected.root())
      if (present) assert.notDeepEqual(trie.root(), root)
      else assert.deepEqual(trie.root(), root)

      trie.root(root)
      assert.deepEqual(await readAll(), originalValues)
    },
  )
})

for (const useNodePruning of [false, true]) {
  for (const valueLength of [1, 64]) {
    describe(`prefix deletion (pruning=${useNodePruning}, valueLength=${valueLength})`, () => {
      for (const { name, keys: keyStrings } of shapes) {
        const keys = keyStrings.map((key) => hexToBytes(key as `0x${string}`))
        const values = keys.map((_, index) => new Uint8Array(valueLength).fill(index + 1))

        for (const order of [
          { name: 'children first', indices: [2, 1, 0] },
          { name: 'prefix first', indices: [0, 2, 1] },
        ]) {
          it(`preserves surviving keys and canonical roots with ${name}, ${order.name}`, async () => {
            const trie = new MerklePatriciaTrie({ useNodePruning })
            for (const [index, key] of keys.entries()) await trie.put(key, values[index])

            const removed = new Set<number>()
            for (const index of order.indices) {
              await trie.del(keys[index])
              removed.add(index)

              const expected = new MerklePatriciaTrie()
              for (const [index, key] of keys.entries()) {
                if (!removed.has(index)) await expected.put(key, values[index])
              }
              assert.deepEqual(trie.root(), expected.root())

              // Reopen the database so cached nodes cannot hide missing persisted data.
              const reopened = new MerklePatriciaTrie({
                db: trie.database().db,
                root: trie.root(),
                valueEncoding: ValueEncoding.Bytes,
              })
              const throwIfMissing = removed.size !== keys.length
              for (const [index, key] of keys.entries()) {
                const value = removed.has(index) ? null : values[index]
                assert.deepEqual(await trie.get(key, throwIfMissing), value)
                assert.deepEqual(await reopened.get(key, throwIfMissing), value)
              }
            }
          })
        }

        it(`leaves the trie unchanged when deleting an absent prefix with ${name}`, async () => {
          const trie = new MerklePatriciaTrie({ useNodePruning, useRootPersistence: true })
          for (let index = 1; index < keys.length; index++) {
            await trie.put(keys[index], values[index])
          }
          const root = trie.root().slice()

          for (let attempt = 0; attempt < 2; attempt++) {
            await trie.del(keys[0])
            assert.deepEqual(trie.root(), root)
            for (let index = 1; index < keys.length; index++) {
              assert.deepEqual(await trie.get(keys[index], true), values[index])
            }
          }
        })
      }
    })
  }
}
