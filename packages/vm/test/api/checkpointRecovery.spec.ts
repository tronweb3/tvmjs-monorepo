import { createBlock } from '@tvmjs/block'
import { Common, TronMainnet } from '@tvmjs/common'
import { MerklePatriciaTrie } from '@tvmjs/mpt'
import { MerkleStateManager } from '@tvmjs/statemanager'
import { SIGNER_A } from '@tvmjs/testdata'
import { createLegacyTx } from '@tvmjs/tx'
import { Account, Address, MapDB } from '@tvmjs/util'
import { assert, describe, expect, it, vi } from 'vitest'

import { buildBlock, createVM, runBlock, runTx } from '../../src/index.ts'

class FailingDB extends MapDB<string, string | Uint8Array> {
  failNext = false
  batchCalls = 0
  override async batch(...args: Parameters<MapDB<string, string | Uint8Array>['batch']>) {
    this.batchCalls++
    if (this.failNext) {
      this.failNext = false
      throw new Error('injected batch failure')
    }
    return super.batch(...args)
  }
}

const recipient = new Address(new Uint8Array(20).fill(2))
async function fixture() {
  const common = new Common({ chain: TronMainnet })
  const db = new FailingDB()
  const trie = new MerklePatriciaTrie({ db, useKeyHashing: true })
  const state = new MerkleStateManager({ trie, common })
  const vm = await createVM({ common, stateManager: state })
  await state.putAccount(SIGNER_A.address, new Account(0n, 10000000000n))
  const root = await state.getStateRoot()
  const tx = (nonce = 0) =>
    createLegacyTx(
      {
        nonce,
        to: recipient,
        value: 7n,
        gasLimit: 21000n,
        gasPrice: 10n,
      },
      { common },
    ).sign(SIGNER_A.privateKey)
  return { vm, state, trie, db, common, root, tx }
}

describe('checkpoint consumption on persistence failure', () => {
  it('tracks a BlockBuilder checkpoint opened during EIP-2935 initialization', async () => {
    const { vm, state, common, root } = await fixture()
    const isActivatedSpy = vi
      .spyOn(common, 'isActivatedEIP')
      .mockImplementation((eip) => eip === 2935)
    const paramSpy = vi.spyOn(common, 'param').mockImplementation((paramName) => {
      if (paramName === 'historyStorageAddress') return 0x2935n
      if (paramName === 'historyServeWindow') return 8192n

      return 0n
    })

    try {
      const builder = await buildBlock(vm, {
        parentBlock: createBlock({ header: { gasLimit: 50000n } }, { common }),
        blockOpts: { putBlockIntoBlockchain: false },
      })
      assert.strictEqual(vm.tvm.journal.checkpointDepth, 1)

      await builder.revert()

      assert.strictEqual(vm.tvm.journal.checkpointDepth, 0)
      assert.strictEqual(state.checkpointDepth, 0)
      assert.deepEqual(await state.getStateRoot(), root)
    } finally {
      isActivatedSpy.mockRestore()
      paramSpy.mockRestore()
    }
  })

  it('reverts its EIP-2935 initialization checkpoint when accumulateParentBlockHash fails', async () => {
    const { vm, state, common } = await fixture()
    const historyAddress = new Address(
      Uint8Array.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x29, 0x35]),
    )
    await state.putCode(historyAddress, Uint8Array.of(0x00))
    const root = await state.getStateRoot()
    const isActivatedSpy = vi
      .spyOn(common, 'isActivatedEIP')
      .mockImplementation((eip) => eip === 2935)
    const paramSpy = vi.spyOn(common, 'param').mockImplementation((paramName) => {
      if (paramName === 'historyStorageAddress') return 0x2935n
      if (paramName === 'historyServeWindow') return 8192n
      return 0n
    })
    const putStorageSpy = vi
      .spyOn(state, 'putStorage')
      .mockRejectedValueOnce(new Error('history storage write failed'))
    try {
      await expect(
        buildBlock(vm, {
          parentBlock: createBlock({ header: { gasLimit: 50000n } }, { common }),
          blockOpts: { putBlockIntoBlockchain: false },
        }),
      ).rejects.toThrow('history storage write failed')
      assert.strictEqual(vm.tvm.journal.checkpointDepth, 0)
      assert.strictEqual(state.checkpointDepth, 0)
      assert.deepEqual(await state.getStateRoot(), root)
    } finally {
      putStorageSpy.mockRestore()
      isActivatedSpy.mockRestore()
      paramSpy.mockRestore()
    }
  })

  it('rejects addTransaction and revert when a foreign checkpoint sits above the builder baseline', async () => {
    const { vm, state, common, root, tx } = await fixture()
    const builderA = await buildBlock(vm, {
      parentBlock: createBlock({ header: { gasLimit: 100000n } }, { common }),
      blockOpts: { putBlockIntoBlockchain: false },
    })
    await builderA.addTransaction(tx(0))
    await vm.tvm.journal.checkpoint()
    await expect(builderA.addTransaction(tx(1))).rejects.toThrow(
      'checkpoint depth does not match its baseline',
    )
    assert.strictEqual(builderA.getStatus().status, 'failed')
    // Foreign checkpoint and builder checkpoint remain untouched.
    assert.strictEqual(vm.tvm.journal.checkpointDepth, 2)
    await vm.tvm.journal.revert()
    await vm.tvm.journal.revert()
    assert.deepEqual(await state.getStateRoot(), root)

    const builderB = await buildBlock(vm, {
      parentBlock: createBlock({ header: { gasLimit: 100000n } }, { common }),
      blockOpts: { putBlockIntoBlockchain: false },
    })
    await builderB.addTransaction(tx(0))
    await vm.tvm.journal.checkpoint()
    await expect(builderB.revert()).rejects.toThrow('checkpoint depth does not match its baseline')
    assert.strictEqual(vm.tvm.journal.checkpointDepth, 2)
    await vm.tvm.journal.revert()
    await vm.tvm.journal.revert()
    assert.deepEqual(await state.getStateRoot(), root)
  })

  it('rejects overlapping addTransaction calls without leaking checkpoints', async () => {
    const { vm, state, common, tx } = await fixture()
    const builder = await buildBlock(vm, {
      parentBlock: createBlock({ header: { gasLimit: 100000n } }, { common }),
      blockOpts: { putBlockIntoBlockchain: false },
    })
    const [first, second] = await Promise.allSettled([
      builder.addTransaction(tx(0)),
      builder.addTransaction(tx(1)),
    ])
    assert.strictEqual(first.status, 'fulfilled')
    assert.strictEqual(second.status, 'rejected')
    assert.include((second as PromiseRejectedResult).reason.message, 'already in progress')
    assert.strictEqual(vm.tvm.journal.checkpointDepth, 1)
    assert.strictEqual(state.checkpointDepth, 1)
    const built = await builder.build()
    assert.strictEqual(built.block.transactions.length, 1)
    assert.strictEqual(vm.tvm.journal.checkpointDepth, 0)
    assert.strictEqual(state.checkpointDepth, 0)
  })

  it('reverts the block checkpoint after a real DB failure and accepts a retry', async () => {
    const { vm, state, trie, db, common, root, tx } = await fixture()
    const block = createBlock({ header: { gasLimit: 1000000n }, transactions: [tx()] }, { common })
    const options = { block, generate: true, skipBlockValidation: true }
    db.failNext = true
    await expect(runBlock(vm, options)).rejects.toThrow('injected batch failure')
    assert.strictEqual(vm.tvm.journal.checkpointDepth, 0)
    assert.strictEqual(state.checkpointDepth, 0)
    assert.strictEqual(trie.database().checkpoints.length, 0)
    assert.deepEqual(await state.getStateRoot(), root)
    assert.isUndefined(await state.getAccount(recipient))
    await runBlock(vm, options)
    assert.strictEqual((await state.getAccount(recipient))?.balance, 7n)
    assert.strictEqual((await state.getAccount(SIGNER_A.address))?.nonce, 1n)
  })

  it.each([false, true])(
    'preserves an enclosing checkpoint after block commit rejects (consumed=%s)',
    async (consumed) => {
      const { vm, state, trie, common, root, tx } = await fixture()
      await vm.tvm.journal.checkpoint()
      const commit = state.commit.bind(state)
      const failure = new Error('block commit failed')
      const spy = vi.spyOn(state, 'commit').mockImplementation(async () => {
        if (state.checkpointDepth === 2) {
          if (consumed) await commit()
          throw failure
        }
        await commit()
      })
      try {
        await expect(
          runBlock(vm, {
            block: createBlock(
              { header: { gasLimit: 1000000n }, transactions: [tx()] },
              { common },
            ),
            generate: true,
            skipBlockValidation: true,
          }),
        ).rejects.toBe(failure)
      } finally {
        spy.mockRestore()
      }
      assert.strictEqual(vm.tvm.journal.checkpointDepth, 1)
      assert.strictEqual(state.checkpointDepth, 1)
      assert.strictEqual(trie.database().checkpoints.length, 1)
      assert.strictEqual((await state.getAccount(SIGNER_A.address))?.nonce, consumed ? 1n : 0n)
      await vm.tvm.journal.revert()
      assert.deepEqual(await state.getStateRoot(), root)
    },
  )

  it('rolls back a failed DB batch and persists subsequent successful transactions', async () => {
    const { vm, state, trie, db, root, tx } = await fixture()
    db.failNext = true
    await expect(runTx(vm, { tx: tx() })).rejects.toThrow('injected batch failure')
    assert.strictEqual(
      (vm.tvm.journal as typeof vm.tvm.journal & { checkpointDepth: number }).checkpointDepth,
      0,
    )
    assert.strictEqual((state as typeof state & { checkpointDepth: number }).checkpointDepth, 0)
    assert.strictEqual(trie.database().checkpoints.length, 0)
    assert.deepEqual(await state.getStateRoot(), root)
    const failedCalls = db.batchCalls
    await runTx(vm, { tx: tx() })
    await runTx(vm, { tx: tx(1) })
    assert.isAbove(db.batchCalls, failedCalls)
    const cold = new MerkleStateManager({
      trie: new MerklePatriciaTrie({ db, useKeyHashing: true, root: await state.getStateRoot() }),
    })
    assert.strictEqual((await cold.getAccount(recipient))?.balance, 14n)
    assert.strictEqual((await cold.getAccount(SIGNER_A.address))?.nonce, 2n)
  })

  for (const consumed of [false, true]) {
    for (const outer of [false, true]) {
      it(`aligns all layers when commit rejects (consumed=${consumed}, outer=${outer})`, async () => {
        const { vm, state, trie, root, tx } = await fixture()
        const journal = vm.tvm.journal
        if (outer) await journal.checkpoint()
        const commit = state.commit.bind(state)
        let spy: ReturnType<typeof vi.spyOn> | undefined
        vm.events.once('afterTx', () => {
          spy = vi.spyOn(state, 'commit').mockImplementationOnce(async () => {
            if (consumed) await commit()
            throw new Error('injected commit failure')
          })
        })
        await expect(runTx(vm, { tx: tx() })).rejects.toThrow('injected commit failure')
        spy?.mockRestore()
        assert.strictEqual(
          (journal as typeof journal & { checkpointDepth: number }).checkpointDepth,
          Number(outer),
        )
        assert.strictEqual(
          (state as typeof state & { checkpointDepth: number }).checkpointDepth,
          Number(outer),
        )
        assert.strictEqual(trie.database().checkpoints.length, Number(outer))
        assert.strictEqual((await state.getAccount(SIGNER_A.address))?.nonce, consumed ? 1n : 0n)
        if (outer) {
          await journal.revert()
          assert.deepEqual(await state.getStateRoot(), root)
        }
      })
    }
  }

  it('aligns Journal after the real StateManager consumes a checkpoint then fails to flush', async () => {
    const { vm, state, trie, tx } = await fixture()
    vm.events.once('afterTx', () => {
      // Fail the registry write after CheckpointDB has committed the trie batch.
      vi.spyOn(trie.database(), 'put').mockRejectedValueOnce(new Error('injected flush failure'))
    })
    await expect(runTx(vm, { tx: tx() })).rejects.toThrow('injected flush failure')
    assert.strictEqual(
      (vm.tvm.journal as typeof vm.tvm.journal & { checkpointDepth: number }).checkpointDepth,
      0,
    )
    assert.strictEqual((state as typeof state & { checkpointDepth: number }).checkpointDepth, 0)
    assert.strictEqual(trie.database().checkpoints.length, 0)
    assert.isUndefined(state['_preCheckpointTokenIdsCache'])
    await state.flush()
    await runTx(vm, { tx: tx(1) })
    assert.strictEqual((await state.getAccount(SIGNER_A.address))?.nonce, 2n)
  })

  for (const outer of [false, true]) {
    it(`releases only builder checkpoints after a real DB failure (outer=${outer})`, async () => {
      const { vm, state, trie, db, common, root, tx } = await fixture()
      if (outer) await vm.tvm.journal.checkpoint()
      const builder = await buildBlock(vm, {
        parentBlock: createBlock({ header: { gasLimit: 50000n } }, { common }),
        blockOpts: { putBlockIntoBlockchain: false },
      })
      await builder.addTransaction(tx())
      // An enclosing checkpoint prevents a disk write. Inject the same failure
      // at the builder commit boundary in that case.
      if (outer) {
        const commit = state.commit.bind(state)
        let commits = 0
        vi.spyOn(state, 'commit').mockImplementation(async () => {
          if (++commits === 2) throw new Error('injected batch failure')
          await commit()
        })
      } else db.failNext = true
      await expect(builder.build()).rejects.toThrow('injected batch failure')
      assert.strictEqual(builder.getStatus().status, 'failed')
      assert.strictEqual(
        (vm.tvm.journal as typeof vm.tvm.journal & { checkpointDepth: number }).checkpointDepth,
        Number(outer),
      )
      assert.strictEqual(
        (state as typeof state & { checkpointDepth: number }).checkpointDepth,
        Number(outer),
      )
      assert.strictEqual(trie.database().checkpoints.length, Number(outer))
      assert.strictEqual((await state.getAccount(SIGNER_A.address))?.nonce, 0n)
      if (outer) await vm.tvm.journal.revert()
      assert.deepEqual(await state.getStateRoot(), root)
    })
  }

  it('marks BlockBuilder failed and clears checkpointed when revert throws after consuming its checkpoint', async () => {
    const { vm, state, common, root, tx } = await fixture()
    await vm.tvm.journal.checkpoint()
    const builder = await buildBlock(vm, {
      parentBlock: createBlock({ header: { gasLimit: 50000n } }, { common }),
      blockOpts: { putBlockIntoBlockchain: false },
    })
    await builder.addTransaction(tx())
    const realRevert = state.revert.bind(state)
    vi.spyOn(state, 'revert').mockImplementationOnce(async () => {
      await realRevert()
      throw new Error('post-pop flush error')
    })
    await expect(builder.revert()).rejects.toThrow('post-pop flush error')
    assert.strictEqual(builder.getStatus().status, 'failed')
    assert.strictEqual(vm.tvm.journal.checkpointDepth, 1)
    assert.strictEqual(state.checkpointDepth, 1)
    await expect(builder.revert()).rejects.toThrow('Block finalization failed')
    // Enclosing caller checkpoint remains intact.
    assert.strictEqual(vm.tvm.journal.checkpointDepth, 1)
    await vm.tvm.journal.revert()
    assert.deepEqual(await state.getStateRoot(), root)
  })

  it('unwinds a failed transaction checkpoint when its first rollback attempt fails', async () => {
    const { vm, state, common, root, tx } = await fixture()
    const builder = await buildBlock(vm, {
      parentBlock: createBlock({ header: { gasLimit: 50000n } }, { common }),
      blockOpts: { putBlockIntoBlockchain: false },
    })
    vi.spyOn(vm.tvm, 'runCall').mockImplementationOnce(async (_opts) => {
      await vm.tvm.journal.checkpoint()
      await vm.tvm.journal.putAccount(recipient, new Account(0n, 999n))
      throw new Error('failed transaction after opening an inner checkpoint')
    })
    vi.spyOn(vm.tvm.journal, 'revert').mockImplementationOnce(async () => {
      throw new Error('transient rollback failure')
    })

    await expect(builder.addTransaction(tx())).rejects.toThrow('transient rollback failure')
    assert.strictEqual(vm.tvm.journal.checkpointDepth, 1)
    assert.strictEqual(state.checkpointDepth, 1)
    assert.isUndefined(await state.getAccount(recipient))
    await builder.revert()
    assert.strictEqual(vm.tvm.journal.checkpointDepth, 0)
    assert.deepEqual(await state.getStateRoot(), root)
  })

  it('unwinds multiple leaked inner checkpoints in runTx and cleans up reporting state on checkpoint failure', async () => {
    const { vm, state, root, tx } = await fixture()

    // Failing journal.checkpoint() must still clear reportAccessList / reportPreimages.
    vi.spyOn(vm.tvm.journal, 'checkpoint').mockRejectedValueOnce(new Error('checkpoint boom'))
    await expect(
      runTx(vm, { tx: tx(), reportAccessList: true, reportPreimages: true }),
    ).rejects.toThrow('checkpoint boom')
    assert.isUndefined(vm.tvm.journal.accessList)
    assert.isUndefined(vm.tvm.journal.preimages)
    assert.strictEqual(vm.tvm.journal.checkpointDepth, 0)

    // Multiple leaked inner checkpoints opened before an error are all unwound by runTx.
    vi.spyOn(vm.tvm, 'runCall').mockImplementationOnce(async () => {
      await vm.tvm.journal.checkpoint()
      throw new Error('leaked inner checkpoint error')
    })
    await expect(runTx(vm, { tx: tx() })).rejects.toThrow('leaked inner checkpoint error')
    assert.strictEqual(vm.tvm.journal.checkpointDepth, 0)
    assert.strictEqual(state.checkpointDepth, 0)
    assert.deepEqual(await state.getStateRoot(), root)
  })

  it('unwinds multiple leaked inner checkpoints in runBlock', async () => {
    const { vm, state, common, root, tx } = await fixture()
    const block = createBlock({ header: { gasLimit: 50000n }, transactions: [tx()] }, { common })
    const realCommit = vm.tvm.journal.commit.bind(vm.tvm.journal)
    let commits = 0
    vi.spyOn(vm.tvm.journal, 'commit').mockImplementation(async () => {
      if (++commits === 2) {
        await vm.tvm.journal.checkpoint()
        throw new Error('block leaked checkpoint error')
      }
      await realCommit()
    })
    await expect(
      runBlock(vm, { block, skipBlockValidation: true, generate: true }),
    ).rejects.toThrow('block leaked checkpoint error')
    assert.strictEqual(vm.tvm.journal.checkpointDepth, 0)
    assert.strictEqual(state.checkpointDepth, 0)
    assert.deepEqual(await state.getStateRoot(), root)
  })
})
