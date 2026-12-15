import { createBlock } from '@tvmjs/block'
import { bytesToHex, equalsBytes } from '@tvmjs/util'
import { assert, describe, expect, it, vi } from 'vitest'

import { setBlockchainAsyncLocalStorageForTesting } from '../src/blockchain.ts'
import { createBlockchain } from '../src/index.ts'

import { createTestDB, generateBlockchain, generateConsecutiveBlock, powCommon } from './util.ts'

import type { Block } from '@tvmjs/block'

describe('blockchain test', () => {
  it.skipIf(typeof window !== 'undefined')(
    'rejects a nested iterator that would release an enclosing lock',
    async () => {
      const { blockchain, blocks } = await generateBlockchain(3)
      let signal!: () => void
      const ready = new Promise<void>((resolve) => {
        signal = resolve
      })
      const order: string[] = []
      const outside = ready.then(async () => {
        await blockchain.setIteratorHead('outside', blocks[0].hash())
        order.push('outside')
      })
      await blockchain.iterator(
        'outer',
        async () => {
          signal()
          await expect(blockchain.iterator('inner', () => {}, 1, true)).rejects.toThrow(
            /nested iterator/,
          )
          await new Promise((resolve) => setTimeout(resolve, 0))
          assert.deepEqual(order, [])
          order.push('outer finished')
        },
        1,
      )
      await outside
      assert.deepEqual(order, ['outer finished', 'outside'])
    },
  )

  it.each([false, true])(
    'honors an explicit reset to the original cursor (copy=%s)',
    async (copy) => {
      const { blockchain, blocks } = await generateBlockchain(4)
      const original = blocks[1].hash()
      await blockchain.setIteratorHead('reset', original)
      const seen: bigint[] = []
      await blockchain.iterator(
        'reset',
        async (block, _reorg, context) => {
          seen.push(block.header.number)
          if (seen.length === 1)
            await context!.setIteratorHead('reset', copy ? original.slice() : original)
        },
        2,
      )
      assert.deepEqual(seen, [2n, 2n])
    },
  )

  it('continues from a valid callback cursor after deleting the current height', async () => {
    const { blockchain, blocks } = await generateBlockchain(6)
    await blockchain.setIteratorHead('rewind', blocks[3].hash())
    const seen: bigint[] = []
    const count = await blockchain.iterator('rewind', async (block, _reorg, context) => {
      seen.push(block.header.number)
      if (block.header.number === 4n) {
        await context!.delBlock(block.hash())
        await context!.setIteratorHead('rewind', blocks[1].hash())
      }
    })
    assert.deepEqual(seen, [4n, 2n, 3n])
    assert.strictEqual(count, 3, 'count includes every callback execution')
    assert.strictEqual((await blockchain.getIteratorHead('rewind')).header.number, 3n)
  })

  it('counts a deleted block against maxBlocks before following the rewound cursor', async () => {
    const { blockchain, blocks } = await generateBlockchain(6)
    await blockchain.setIteratorHead('rewind-limited', blocks[3].hash())
    const seen: bigint[] = []
    const count = await blockchain.iterator(
      'rewind-limited',
      async (block, _reorg, context) => {
        seen.push(block.header.number)
        await context!.delBlock(block.hash())
        await context!.setIteratorHead('rewind-limited', blocks[1].hash())
      },
      1,
    )

    assert.deepEqual(seen, [4n])
    assert.strictEqual(count, 1)
  })

  it.each([false, true])(
    'preserves the outer chain lock across another iterator, released=%s',
    async (released) => {
      const { blockchain: outer } = await generateBlockchain(2)
      const { blockchain: inner } = await generateBlockchain(2)
      let visited = false
      await outer.iterator(
        'outer',
        async (_block, _reorg, context) => {
          await inner.iterator(
            'inner',
            async () => {
              await outer.getCanonicalHeadHeader(
                typeof window === 'undefined' ? undefined : context,
              )
              visited = true
            },
            1,
            released,
          )
        },
        1,
      )
      assert.isTrue(visited)
    },
  )
  it('queues a released callback descendant while the iterator saves its head', async () => {
    const { blockchain, blocks } = await generateBlockchain(3)
    let startWrite!: () => void
    const ready = new Promise<void>((resolve) => {
      startWrite = resolve
    })
    let write: Promise<void> | undefined
    const order: string[] = []
    const saveHeads = blockchain['_saveHeads'].bind(blockchain)
    vi.spyOn(blockchain as any, '_saveHeads').mockImplementationOnce(async () => {
      startWrite()
      await new Promise((resolve) => setTimeout(resolve, 0))
      await saveHeads()
      order.push('iterator saved')
    })
    await blockchain.iterator(
      'released',
      () => {
        write = ready.then(async () => {
          await blockchain.setIteratorHead('other', blocks[1].hash())
          order.push('other saved')
        })
      },
      1,
      true,
    )
    await write
    assert.deepEqual(order, ['iterator saved', 'other saved'])
  })

  it('discards pending deleted-block events after a failed canonical import', async () => {
    const common = powCommon()
    const genesis = createBlock({}, { common })
    const chain = await createBlockchain({
      common,
      genesisBlock: genesis,
      validateBlocks: false,
      validateConsensus: false,
    })
    const child = (parent: Block, difficulty: bigint) =>
      createBlock(
        {
          header: {
            parentHash: parent.hash(),
            number: parent.header.number + 1n,
            timestamp: parent.header.timestamp + 1n,
            difficulty,
          },
        },
        { common },
      )
    const first = child(genesis, 1n)
    const second = child(first, 1n)
    await chain.putBlocks([first, second])
    const deleted = vi.fn()
    chain.events.on('deletedCanonicalBlocks', deleted)
    const replacement = child(genesis, 3n)
    vi.spyOn(chain.dbManager, 'batch').mockRejectedValueOnce(new Error('test batch failure'))
    await expect(chain.putBlock(replacement)).rejects.toThrow('test batch failure')
    await chain.putBlock(second)
    assert.strictEqual(deleted.mock.calls.length, 0)
    await chain.putBlock(replacement)
    assert.deepEqual(
      deleted.mock.calls.map(([blocks]) => (blocks as Block[]).map((b) => b.hash())),
      [[second.hash()]],
    )
  })
  it.each([false, true])(
    'supports context writes without ALS, released callback lock=%s',
    async (release) => {
      setBlockchainAsyncLocalStorageForTesting(true)
      try {
        const { blockchain, blocks } = await generateBlockchain(3)
        // Exercise the debug path as well, which reads the canonical head before reset.
        blockchain['DEBUG'] = true
        const third = generateConsecutiveBlock(blocks[2])
        const fourth = generateConsecutiveBlock(third)
        const fifth = generateConsecutiveBlock(fourth)
        const count = await blockchain.iterator(
          'context-writes',
          async (_block, _reorg, context) => {
            assert.isDefined(context)
            await context!.putBlock(third)
            await context!.putBlocks([fourth])
            await context!.putHeader(fifth.header)
            await context!.setIteratorHead('other', blocks[1].hash())
            await context!.resetCanonicalHead(2n)
          },
          1,
          release,
        )
        assert.strictEqual(count, 1)
        assert.strictEqual((await blockchain.getCanonicalHeadHeader()).number, 2n)
        assert.deepEqual((await blockchain.getIteratorHead('other')).hash(), blocks[1].hash())
      } finally {
        setBlockchainAsyncLocalStorageForTesting(false)
      }
    },
  )

  it('should iterate through 24 blocks without reorg', async () => {
    const { blockchain, blocks, error } = await generateBlockchain(25)
    assert.strictEqual(error, null, 'no error')
    let i = 0
    let reorged = 0
    const iterated = await blockchain.iterator('test', (block: Block, reorg: boolean) => {
      if (reorg) reorged++
      if (equalsBytes(block.hash(), blocks[i + 1].hash()) === true) {
        i++
      }
    })
    assert.strictEqual(iterated, 24)
    assert.strictEqual(i, 24)
    assert.strictEqual(reorged, 0)
  })

  it('should iterate through a longer TRON fork after reorg', async () => {
    const { blockchain, error } = await generateBlockchain(25)
    assert.strictEqual(error, null, 'no error')
    let reorged = 0
    const reorgedBlocks: Block[] = []
    let servedReorged = 0

    const iterated = await blockchain.iterator(
      'test',
      async (block: Block, reorg: boolean) => {
        if (reorg) reorged++
        if (reorged === 0) {
          if (block.header.number === BigInt(10)) {
            // let rewrite the chain from this block onwards to cause a reorg, but first
            // we need to get the parent of this block to build a new chain onwards
            let reorgParent = await blockchain.getBlock(4)
            // Generate and add blocks from block 5 till block num 25 to reorg the chain
            for (let j = 5; j < 26; j++) {
              const reorgedBlock = generateConsecutiveBlock(reorgParent, 1, BigInt(8000001))
              reorgedBlocks.push(reorgedBlock)
              reorgParent = reorgedBlock
            }
            // we can do putBlocks even though it also acquire lock because we started this
            // with releaseLockOnCallback=true, so in this callback there are no pending locks
            await blockchain.putBlocks(reorgedBlocks)
          }
        } else {
          if (equalsBytes(block.hash(), reorgedBlocks[Number(block.header.number) - 5].hash())) {
            servedReorged++
          }
        }
      },
      undefined,
      true,
    )
    assert.strictEqual(reorged, 1, 'should have reorged once')
    assert.strictEqual(
      servedReorged,
      reorgedBlocks.length,
      'should have served all 21 reorged blocks with head resetting',
    )
    assert.strictEqual(iterated, 31, 'should have iterated 10 + 21 blocks in total')
  })

  it('resumes at the common ancestor after a reorg in the first callback', async () => {
    const { blockchain, blocks } = await generateBlockchain(6)
    await blockchain.setIteratorHead('resumed', blocks[3].hash())
    const seen: [bigint, boolean][] = []
    await blockchain.iterator('resumed', async (block, reorg, context) => {
      seen.push([block.header.number, reorg])
      if (seen.length !== 1) return
      let parent = blocks[1]
      const fork: Block[] = []
      for (let i = 2; i <= 6; i++) {
        parent = generateConsecutiveBlock(parent, 1, 8000001n)
        fork.push(parent)
      }
      await context!.putBlocks(fork)
    })
    assert.deepEqual(seen, [
      [4n, false],
      [2n, true],
      [3n, false],
      [4n, false],
      [5n, false],
      [6n, false],
    ])
  })

  it('honors a same-tag cursor move in the callback', async () => {
    const { blockchain, blocks } = await generateBlockchain(6)
    const seen: bigint[] = []
    await blockchain.iterator('moved', async (block, _reorg, context) => {
      seen.push(block.header.number)
      if (seen.length === 1) await context!.setIteratorHead('moved', blocks[4].hash())
    })
    assert.deepEqual(seen, [1n, 5n])
  })

  it('should iterate through maxBlocks blocks if maxBlocks parameter is provided', async () => {
    const { blockchain, blocks, error } = await generateBlockchain(25)
    assert.strictEqual(error, null, 'no error')
    let i = 0
    const iterated = await blockchain.iterator(
      'test',
      (block: Block) => {
        if (equalsBytes(block.hash(), blocks[i + 1].hash())) {
          i++
        }
      },
      5,
    )
    assert.strictEqual(iterated, 5)
    assert.strictEqual(i, 5)
  })

  it('should iterate through 0 blocks in case 0 maxBlocks parameter is provided', async () => {
    const { blockchain, blocks, error } = await generateBlockchain(25)
    assert.strictEqual(error, null, 'no error')
    let i = 0
    const iterated = await blockchain
      .iterator(
        'test',
        (block: Block) => {
          if (equalsBytes(block.hash(), blocks[i + 1].hash())) {
            i++
          }
        },
        0,
      )
      .catch(() => {
        assert.fail('Promise cannot throw when running 0 blocks')
      })
    assert.strictEqual(iterated, 0)
    assert.strictEqual(i, 0)
  })

  it('should throw on a negative maxBlocks parameter in iterator', async () => {
    const { blockchain } = await generateBlockchain(25)
    let calls = 0
    await expect(
      blockchain.iterator(
        'test',
        () => {
          calls++
        },
        -1,
      ),
    ).rejects.toThrow()
    assert.strictEqual(calls, 0)
  })

  it('should test setIteratorHead method', async () => {
    const { blockchain, blocks, error } = await generateBlockchain(25)
    assert.strictEqual(error, null, 'no error')

    const headBlockIndex = 5

    const headHash = blocks[headBlockIndex].hash()
    await blockchain.setIteratorHead('myHead', headHash)
    const currentHeadBlock = await blockchain.getIteratorHead('myHead')

    assert.deepEqual(headHash, currentHeadBlock.hash(), 'head hash equals the provided head hash')

    let i = 0
    // check that iterator starts from this head block
    await blockchain.iterator(
      'myHead',
      (block: Block) => {
        if (equalsBytes(block.hash(), blocks[headBlockIndex + 1].hash())) {
          i++
        }
      },
      5,
    )

    assert.strictEqual(i, 1)
  })

  it('should catch iterator func error', async () => {
    const { blockchain } = await generateBlockchain(25)
    await expect(
      blockchain.iterator('error', () => {
        throw new Error('iterator func error')
      }),
    ).rejects.toThrow('iterator func error')
    assert.strictEqual((await blockchain.getIteratorHead('error')).header.number, 0n)
  })

  it('should not call iterator function in an empty blockchain', async () => {
    const blockchain = await createBlockchain({
      genesisBlock: createBlock(),
      validateBlocks: true,
      validateConsensus: false,
    })

    const numIterated = await blockchain.iterator('test', () => {
      assert.fail('should not call iterator function')
    })
    assert.strictEqual(numIterated, 0, 'should finish iterating')
  })

  it('should get heads', async () => {
    const [db, genesis] = await createTestDB()
    const blockchain = await createBlockchain({ db, genesisBlock: genesis })
    const head = await blockchain.getIteratorHead()

    if (typeof genesis !== 'undefined') {
      assert.deepEqual(head.hash(), genesis.hash(), 'should get head')
      assert.strictEqual(
        bytesToHex((blockchain as any)._heads['head0']),
        '0xabcd',
        'should get state root heads',
      )
    } else {
      assert.fail()
    }
  })

  it('should not deadlock when deleting block in iterator callback and not advance cursor to deleted block', async () => {
    const { blockchain, blocks, error } = await generateBlockchain(10)
    assert.strictEqual(error, null, 'no error')

    let deleted = false
    const count = await blockchain.iterator('test-del', async (block: Block, _reorg, context) => {
      if (block.header.number === 5n) {
        // Use context.delBlock (or pass context to delBlock) to delete block safely in callback
        await context?.delBlock(block.hash())
        deleted = true
      }
    })

    assert.isTrue(deleted, 'should have executed delBlock in callback without deadlocking')
    assert.strictEqual(count, 5, 'count includes the callback that deleted the current block')
    // Head should remain at block 4 (parent of deleted block 5), not pointing to deleted block 5
    const head = await blockchain.getIteratorHead('test-del')
    assert.strictEqual(head.header.number, 4n, 'iterator head must not advance to deleted block 5')
    assert.deepEqual(head.hash(), blocks[4].hash(), 'iterator head must match block 4')
  })

  it('should preserve mutual exclusion for concurrent external writes during iteration', async () => {
    const { blockchain, error } = await generateBlockchain(5)
    assert.strictEqual(error, null, 'no error')

    let inCallback = false
    let externalWriteStarted = false
    let externalWriteFinished = false

    // An external caller spawned outside the iterator's async context
    const externalTask = (async () => {
      while (!inCallback) {
        await new Promise((r) => setTimeout(r, 5))
      }
      externalWriteStarted = true
      await blockchain.resetCanonicalHead(1n)
      externalWriteFinished = true
    })()

    await blockchain.iterator('test-lock', async (block: Block) => {
      if (block.header.number === 2n) {
        inCallback = true
        // Wait while in callback; externalTask is attempting to acquire the lock
        await new Promise((r) => setTimeout(r, 40))
        assert.isTrue(
          externalWriteStarted,
          'external write should have started while iterator holds lock',
        )
        assert.isFalse(
          externalWriteFinished,
          'external write must be blocked by the lock while iterator is running',
        )
      }
    })

    await externalTask
    assert.isTrue(externalWriteFinished, 'external write completes after iterator releases lock')
  })

  it('enforces mutex for nested writes when releaseLockOnCallback=true without bypassing lock', async () => {
    const { blockchain, error } = await generateBlockchain(5)
    assert.strictEqual(error, null, 'no error')

    let concurrentWriteCount = 0
    let maxConcurrent = 0

    const lock = (blockchain as any)._lock
    const origAcquire = lock.acquire.bind(lock)
    lock.acquire = async () => {
      concurrentWriteCount++
      if (concurrentWriteCount > maxConcurrent) maxConcurrent = concurrentWriteCount
      return await origAcquire()
    }
    const origRelease = lock.release.bind(lock)
    lock.release = () => {
      concurrentWriteCount--
      return origRelease()
    }

    let nestedWriteExecuted = false

    await blockchain.iterator(
      'test-release-lock',
      async (block: Block) => {
        if (block.header.number === 2n) {
          // Calling delBlock inside callback with releaseLockOnCallback=true
          // must acquire lock properly and not bypass it as a false reentrancy
          await blockchain.delBlock(block.hash())
          nestedWriteExecuted = true
        }
      },
      undefined,
      true, // releaseLockOnCallback = true
    )

    assert.isTrue(nestedWriteExecuted, 'nested write in callback executed')
    assert.isTrue(maxConcurrent <= 1, 'mutex must never be acquired concurrently')
  })

  it('allows delBlock in iterator callback without deadlocking in simulated non-ALS environment', async () => {
    const { blockchain, blocks, error } = await generateBlockchain(6)
    assert.strictEqual(error, null, 'no error')

    // Simulate non-ALS / browser environment
    setBlockchainAsyncLocalStorageForTesting(true)
    let deleted = false

    try {
      await blockchain.iterator('test-browser-del', async (block: Block, _reorg, context) => {
        if (block.header.number === 5n) {
          await blockchain.delBlock(block.hash(), context)
          deleted = true
        }
      })
    } finally {
      setBlockchainAsyncLocalStorageForTesting(false)
    }

    assert.isTrue(
      deleted,
      'should execute delBlock without deadlocking in simulated browser environment',
    )
    const head = await blockchain.getIteratorHead('test-browser-del')
    assert.strictEqual(head.header.number, 4n, 'iterator head must not advance to deleted block 5')
    assert.deepEqual(head.hash(), blocks[4].hash(), 'iterator head must match block 4')
  })

  it('enforces instance-level mutex against concurrent external writes in non-ALS environment', async () => {
    const { blockchain, error } = await generateBlockchain(6)
    assert.strictEqual(error, null, 'no error')

    setBlockchainAsyncLocalStorageForTesting(true)
    let inCallback = false
    let externalWriteStarted = false
    let externalWriteFinished = false

    const externalTask = (async () => {
      while (!inCallback) {
        await new Promise((r) => setTimeout(r, 5))
      }
      externalWriteStarted = true
      // External write on the same chain without lockContext must be blocked by mutex
      await blockchain.resetCanonicalHead(1n)
      externalWriteFinished = true
    })()

    try {
      await blockchain.iterator('test-non-als-mutex', async (block: Block) => {
        if (block.header.number === 2n) {
          inCallback = true
          await new Promise((r) => setTimeout(r, 40))
          assert.isTrue(externalWriteStarted, 'external write should have been initiated')
          assert.isFalse(
            externalWriteFinished,
            'external write must be blocked by the lock while iterator is running in non-ALS mode',
          )
        }
      })
      await externalTask
      assert.isTrue(externalWriteFinished, 'external write completes after iterator releases lock')
    } finally {
      setBlockchainAsyncLocalStorageForTesting(false)
    }
  })

  it('enforces instance-level mutex when chain A is paused in iterator and chain B calls A.delBlock', async () => {
    const { blockchain: chainA } = await generateBlockchain(6)
    const { blockchain: chainB } = await generateBlockchain(6)

    let aFinished = false
    let bDelBlockFinished = false

    const promiseA = chainA.iterator('chainA-iter', async () => {
      // Chain A holds its lock and pauses
      await new Promise((r) => setTimeout(r, 40))
      aFinished = true
    })

    const promiseB = (async () => {
      await new Promise((r) => setTimeout(r, 10)) // Wait for chain A to acquire its lock
      await chainB.iterator('chainB-iter', async () => {
        // Chain B calls A.delBlock(): must NOT bypass chain A's lock
        const headA = await chainA.getCanonicalHeadBlock()
        await chainA.delBlock(headA.hash())
        bDelBlockFinished = true
        assert.isTrue(
          aFinished,
          'A must have finished releasing its lock before B.delBlock on A executes',
        )
      })
    })()

    await Promise.all([promiseA, promiseB])
    assert.isTrue(bDelBlockFinished, 'B call to A.delBlock should execute after A finishes')
  })
})
