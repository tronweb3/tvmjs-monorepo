import {
  cliqueSigner,
  cliqueVerifySignature,
  createBlock,
  createSealedCliqueBlock,
} from '@tvmjs/block'
import { createBlockchain } from '@tvmjs/blockchain'
import { Common, TronMainnet } from '@tvmjs/common'
import { TronOutOfTimeError } from '@tvmjs/tvm'
import { createFeeMarket1559Tx, createLegacyTx } from '@tvmjs/tx'
import {
  GWEI_TO_WEI,
  bigIntToHex,
  concatBytes,
  createAccount,
  createBlockLevelAccessList,
  createZeroAddress,
} from '@tvmjs/util'
import { assert, describe, expect, it, vi } from 'vitest'

import { buildBlock, createVM, runBlock } from '../../src/index.ts'

import { setBalance } from './utils.ts'

import { SIGNER_A } from '@tvmjs/testdata'

describe('BlockBuilder', () => {
  it('settles a timed-out deployment and consumes its transaction nonce', async () => {
    const common = new Common({ chain: TronMainnet })
    const vm = await createVM({ common })
    const sender = SIGNER_A.address
    await setBalance(vm, sender)
    const before = (await vm.stateManager.getAccount(sender))!.balance
    const builder = await buildBlock(vm, {
      parentBlock: createBlock({ header: { gasLimit: 500000n } }, { common }),
    })
    const tx = createLegacyTx({ gasLimit: 100000n, gasPrice: 10n, data: '0x00' }, { common }).sign(
      SIGNER_A.privateKey,
    )
    vm.tvm.events!.once('step', () => {
      throw new TronOutOfTimeError('test execution timeout')
    })
    const afterMessage = vi.fn()
    vm.tvm.events!.on('afterMessage', afterMessage)
    const result = await builder.addTransaction(tx)
    assert.strictEqual(result.execResult.exceptionError?.detail, 'test execution timeout')
    assert.isDefined(result.createdAddress)
    assert.isUndefined(await vm.stateManager.getAccount(result.createdAddress!))
    assert.strictEqual(afterMessage.mock.calls.length, 1)
    assert.deepEqual(afterMessage.mock.calls[0][0].createdAddress, result.createdAddress)
    assert.strictEqual(result.amountSpent, tx.gasPrice * tx.gasLimit)
    const account = await vm.stateManager.getAccount(sender)
    assert.strictEqual(account?.balance, before - result.amountSpent)
    assert.strictEqual(account?.nonce, 1n)
    await expect(builder.addTransaction(tx)).rejects.toThrow(/nonce/)
    const { block } = await builder.build()
    assert.lengthOf(block.transactions, 1)
  })

  it('leaves the caller checkpoint intact when TRON rejects withdrawals on an empty block', async () => {
    const common = new Common({ chain: TronMainnet })
    const vm = await createVM({ common })
    const address = SIGNER_A.address
    const initialRoot = await vm.stateManager.getStateRoot()
    await vm.tvm.journal.checkpoint()
    await vm.stateManager.putAccount(address, createAccount({ balance: 7n }))
    const beforeBuild = await vm.stateManager.getStateRoot()
    const builder = await buildBlock(vm, {
      parentBlock: createBlock({}, { common }),
      withdrawals: [{ index: 0n, validatorIndex: 1n, address, amount: 1n }],
    })
    await expect(builder.build()).rejects.toThrow(/4895/)
    assert.strictEqual((await vm.stateManager.getAccount(address))?.balance, 7n)
    assert.deepEqual(await vm.stateManager.getStateRoot(), beforeBuild)
    assert.strictEqual(builder.getStatus().status, 'pending')
    await builder.revert()
    assert.deepEqual(await vm.stateManager.getStateRoot(), beforeBuild)
    await vm.tvm.journal.revert()
    assert.deepEqual(await vm.stateManager.getStateRoot(), initialRoot)
  })

  it.each([0, 1])(
    'settles withdrawals once after a failed insertion with %i transactions',
    async (count) => {
      // Exercise withdrawals and their EIP-7928 balance changes together.
      const isActivated = Common.prototype.isActivatedEIP
      const spy = vi.spyOn(Common.prototype, 'isActivatedEIP').mockImplementation(function (
        this: Common,
        eip,
      ) {
        return eip === 4895 || eip === 7928 || isActivated.call(this, eip)
      })
      try {
        const common = new Common({ chain: TronMainnet })
        const parentBlock = createBlock({ header: { gasLimit: 50000 } }, { common })
        const vm = await createVM({ common })
        // The synthetic withdrawals/BAL header is outside the TRON chain's wire format.
        // Use a validating publisher fixture to exercise the builder's pre-commit rollback.
        const publish = vi.fn(async (_block: unknown, commitState: () => Promise<void>) =>
          commitState(),
        )
        vm.blockchain.putBlockWithState = publish
        const bal = createBlockLevelAccessList()
        vm.tvm.blockLevelAccessList = bal
        const address = SIGNER_A.address
        await setBalance(vm, address)
        const builder = await buildBlock(vm, {
          parentBlock,
          withdrawals: [{ index: 0n, validatorIndex: 1n, address, amount: 1n }],
        })
        if (count === 1) {
          const tx = createLegacyTx(
            { to: createZeroAddress(), gasLimit: 21000, gasPrice: 10 },
            { common },
          )
          await builder.addTransaction(tx.sign(SIGNER_A.privateKey))
        }
        bal.blockAccessIndex = count + 1
        const balBefore = bal.serialize()
        const root = await vm.stateManager.getStateRoot()
        const balance = (await vm.stateManager.getAccount(address))!.balance
        const error = new Error('block insertion failed')
        publish.mockImplementationOnce(async () => {
          assert.notDeepEqual(bal.serialize(), balBefore)
          throw error
        })
        await expect(builder.build()).rejects.toBe(error)
        assert.deepEqual(bal.serialize(), balBefore)
        assert.deepEqual(await vm.stateManager.getStateRoot(), root)
        assert.strictEqual((await vm.stateManager.getAccount(address))?.balance, balance)
        assert.strictEqual(builder.getStatus().status, 'pending')
        assert.lengthOf(builder.transactionReceipts, count)

        const { block } = await builder.build()
        assert.strictEqual(
          bal.accesses[address.toString()].balanceChanges.get(count + 1),
          bigIntToHex(balance + GWEI_TO_WEI),
        )
        assert.lengthOf(block.transactions, count)
        assert.strictEqual((await vm.stateManager.getAccount(address))?.nonce, BigInt(count))
        assert.strictEqual(
          (await vm.stateManager.getAccount(address))?.balance,
          balance + GWEI_TO_WEI,
        )
        assert.deepEqual(block.header.stateRoot, await vm.stateManager.getStateRoot())
      } finally {
        spy.mockRestore()
      }
    },
  )

  it.each([1, 2])('reports failure if journal commit %i rejects', async (failedCommit) => {
    const common = new Common({ chain: TronMainnet })
    const parentBlock = createBlock({ header: { gasLimit: 50000 } }, { common })
    const blockchain = await createBlockchain({
      common,
      genesisBlock: parentBlock,
      validateBlocks: false,
      validateConsensus: false,
    })
    const vm = await createVM({ common, blockchain })
    await setBalance(vm, SIGNER_A.address)
    const builder = await buildBlock(vm, { parentBlock })
    const tx = createLegacyTx(
      { to: createZeroAddress(), gasLimit: 21000, gasPrice: 10 },
      { common },
    ).sign(SIGNER_A.privateKey)
    await builder.addTransaction(tx)

    const { journal } = vm.tvm
    const commit = journal.commit.bind(journal)
    const error = new Error('state commit failed')
    const commits = vi.spyOn(journal, 'commit')
    if (failedCommit === 2) commits.mockImplementationOnce(commit)
    commits.mockImplementationOnce(async () => {
      assert.strictEqual(builder.getStatus().status, 'building')
      await expect(builder.build()).rejects.toThrow(/in progress/)
      await expect(builder.revert()).rejects.toThrow(/in progress/)
      // A backend can reject after consuming the checkpoint.
      await commit()
      throw error
    })
    await expect(builder.build()).rejects.toBe(error)
    assert.deepEqual((await blockchain.getCanonicalHeadBlock()).hash(), parentBlock.hash())
    assert.strictEqual(builder.getStatus().status, 'failed')
    await expect(builder.build()).rejects.toThrow(/failed/)
    await expect(builder.addTransaction(tx)).rejects.toThrow(/failed/)
    await expect(builder.revert()).rejects.toThrow(/failed/)
    expect(commits).toHaveBeenCalledTimes(failedCommit)
  })

  it('retries publication after a chain database failure without settling state again', async () => {
    const common = new Common({ chain: TronMainnet })
    const parentBlock = createBlock({ header: { gasLimit: 50000 } }, { common })
    const blockchain = await createBlockchain({
      common,
      genesisBlock: parentBlock,
      validateBlocks: false,
      validateConsensus: false,
    })
    const vm = await createVM({ common, blockchain })
    await setBalance(vm, SIGNER_A.address)
    const builder = await buildBlock(vm, { parentBlock })
    const tx = createLegacyTx(
      { to: createZeroAddress(), gasLimit: 21000, gasPrice: 10 },
      { common },
    ).sign(SIGNER_A.privateKey)
    await builder.addTransaction(tx)
    const commits = vi.spyOn(vm.tvm.journal, 'commit')
    const error = new Error('chain storage unavailable')
    vi.spyOn(blockchain.dbManager, 'batch').mockRejectedValueOnce(error)
    await expect(builder.build()).rejects.toBe(error)
    assert.strictEqual(builder.getStatus().status, 'unpublished')
    assert.deepEqual((await blockchain.getCanonicalHeadBlock()).hash(), parentBlock.hash())
    const root = await vm.stateManager.getStateRoot()
    const { block } = await builder.build()
    assert.strictEqual(builder.getStatus().status, 'build')
    assert.deepEqual((await blockchain.getCanonicalHeadBlock()).hash(), block.hash())
    assert.deepEqual(root, block.header.stateRoot)
    assert.strictEqual((await vm.stateManager.getAccount(SIGNER_A.address))?.nonce, 1n)
    assert.lengthOf(builder.transactionReceipts, 1)
    expect(commits).toHaveBeenCalledTimes(2)
  })

  it('rejects an invalid transaction ID policy without changing the builder checkpoint', async () => {
    const common = new Common({ chain: TronMainnet })
    const parentBlock = createBlock({ header: { gasLimit: 1000000n } }, { common })
    const vm = await createVM({ common })
    const blockBuilder = await buildBlock(vm, { parentBlock })
    const checkpointed = (blockBuilder as any).checkpointed
    const journalHeight = (vm.tvm.journal as any).journalHeight
    const tx = createLegacyTx({ gasLimit: 100000n, gasPrice: 10n }, { common }).sign(
      SIGNER_A.privateKey,
    )

    await expect(
      blockBuilder.addTransaction(tx, { tronTransactionIdPolicy: 'invalid' as any }),
    ).rejects.toThrow('Invalid TRON transaction ID policy')

    assert.strictEqual((blockBuilder as any).checkpointed, checkpointed)
    assert.strictEqual((vm.tvm.journal as any).journalHeight, journalHeight)
  })

  it('forwards the TRON transaction ID policy to runTx', async () => {
    const common = new Common({ chain: TronMainnet })
    const parentBlock = createBlock({ header: { gasLimit: 1000000n } }, { common })
    const vm = await createVM({ common })
    await setBalance(vm, SIGNER_A.address)
    const blockBuilder = await buildBlock(vm, { parentBlock })
    const tx = createLegacyTx({ gasLimit: 100000n, gasPrice: 10n, data: '0x00' }, { common }).sign(
      SIGNER_A.privateKey,
    )

    await expect(
      blockBuilder.addTransaction(tx, {
        tronTransactionIdPolicy: 'require-explicit',
      }),
    ).rejects.toThrow(/rootTransactionId is required/)

    const result = await blockBuilder.addTransaction(tx)
    assert.isDefined(result.createdAddress)
    await blockBuilder.revert()
  })

  it('should build a valid block', async () => {
    const common = new Common({ chain: TronMainnet })
    const genesisBlock = createBlock({ header: { gasLimit: 50000 } }, { common })
    const blockchain = await createBlockchain({ genesisBlock, common, validateConsensus: false })
    const vm = await createVM({ common, blockchain })

    await setBalance(vm, SIGNER_A.address)

    const vmCopy = await vm.shallowCopy()

    const blockBuilder = await buildBlock(vm, {
      parentBlock: genesisBlock,
      headerData: { coinbase: '0x96dc73c8b5969608c77375f085949744b5177660', timestamp: 1n },
      blockOpts: { freeze: false },
    })

    // Set up tx
    const tx = createLegacyTx(
      { to: createZeroAddress(), value: 1000, gasLimit: 21000, gasPrice: 10 },
      { common, freeze: false },
    ).sign(SIGNER_A.privateKey)

    await blockBuilder.addTransaction(tx)
    const { block } = await blockBuilder.build()
    assert.strictEqual(
      blockBuilder.transactionReceipts.length,
      1,
      'should have the correct number of tx receipts',
    )
    const result = await runBlock(vmCopy, { block })
    assert.strictEqual(result.gasUsed, block.header.gasUsed)
    assert.deepEqual(result.receiptsRoot, block.header.receiptTrie)
    assert.deepEqual(result.stateRoot, block.header.stateRoot)
    assert.deepEqual(result.logsBloom, block.header.logsBloom)
  })

  it('should throw if adding a transaction exceeds the block gas limit', async () => {
    const common = new Common({ chain: TronMainnet })
    const vm = await createVM({ common })
    const genesis = createBlock({}, { common })

    const blockBuilder = await buildBlock(vm, { parentBlock: genesis })
    const gasLimit = genesis.header.gasLimit + BigInt(1)
    const tx = createLegacyTx({ gasLimit }, { common })
    try {
      await blockBuilder.addTransaction(tx)
      assert.fail('should throw error')
    } catch (error: any) {
      if (
        (error.message as string).includes(
          'tx has a higher gas limit than the remaining gas in the block',
        )
      ) {
        assert.isTrue(true, 'correct error thrown')
      } else {
        assert.fail('wrong error thrown')
      }
    }
    assert.strictEqual(
      blockBuilder.transactionReceipts.length,
      0,
      'should have the correct number of tx receipts',
    )
  })

  it('should correctly seal a block with explicit Clique metadata', async () => {
    // Synthetic consensus fixture; this does not define TRON network consensus.
    const common = new Common({
      chain: {
        ...TronMainnet,
        name: 'clique-sealing-fixture',
        chainId: 123456,
        consensus: {
          type: 'poa',
          algorithm: 'clique',
          clique: { period: 10, epoch: 30000 },
        },
      },
    })

    // extraData: [vanity, activeSigner, seal]
    const extraData = concatBytes(
      new Uint8Array(32),
      SIGNER_A.address.toBytes(),
      new Uint8Array(65),
    )
    const cliqueSignerKey = SIGNER_A.privateKey
    const genesisBlock = createSealedCliqueBlock(
      { header: { gasLimit: 50000, extraData } },
      cliqueSignerKey,
      { common },
    )
    const blockchain = await createBlockchain({ genesisBlock, common })
    const vm = await createVM({ common, blockchain })

    // add balance for tx
    await vm.stateManager.putAccount(SIGNER_A.address, createAccount({ balance: 1000000 }))

    const blockBuilder = await buildBlock(vm, {
      parentBlock: genesisBlock,
      headerData: { difficulty: 2, extraData: new Uint8Array(97) },
      blockOpts: { cliqueSigner: cliqueSignerKey, freeze: false },
    })

    // Set up tx
    const tx = createLegacyTx(
      { to: createZeroAddress(), value: 1000, gasLimit: 21000, gasPrice: 10 },
      { common, freeze: false },
    ).sign(SIGNER_A.privateKey)

    await blockBuilder.addTransaction(tx)

    const { block } = await blockBuilder.build()

    assert.isTrue(
      cliqueVerifySignature(block.header, [SIGNER_A.address]),
      'should verify signature',
    )
    assert.deepEqual(
      cliqueSigner(block.header),
      SIGNER_A.address,
      'should recover the correct signer address',
    )
  })

  it('should throw if block already built or reverted', async () => {
    const common = new Common({ chain: TronMainnet })
    const genesisBlock = createBlock({ header: { gasLimit: 50000 } }, { common })
    const blockchain = await createBlockchain({ genesisBlock, common, validateConsensus: false })
    const vm = await createVM({ common, blockchain })

    await setBalance(vm, SIGNER_A.address)

    let blockBuilder = await buildBlock(vm, {
      parentBlock: genesisBlock,
      headerData: { timestamp: 1n },
    })

    const tx = createLegacyTx(
      { to: createZeroAddress(), value: 1000, gasLimit: 21000, gasPrice: 10 },
      { common, freeze: false },
    ).sign(SIGNER_A.privateKey)

    await blockBuilder.addTransaction(tx)
    await blockBuilder.build()
    await expect(blockBuilder.addTransaction(tx)).rejects.toThrow(/already been built/)
    await expect(blockBuilder.build()).rejects.toThrow(/already been built/)

    try {
      await blockBuilder.revert()
      assert.strictEqual(
        blockBuilder.getStatus().status,
        'reverted',
        'block should be in reverted status',
      )
    } catch {
      assert.fail('should not throw')
    }

    blockBuilder = await buildBlock(vm, { parentBlock: genesisBlock })

    const tx2 = createLegacyTx(
      { to: createZeroAddress(), value: 1000, gasLimit: 21000, gasPrice: 10, nonce: 1 },
      { common, freeze: false },
    ).sign(SIGNER_A.privateKey)

    const root = await vm.stateManager.getStateRoot()
    await blockBuilder.addTransaction(tx2)
    await blockBuilder.revert()
    assert.deepEqual(await vm.stateManager.getStateRoot(), root)
    await expect(blockBuilder.addTransaction(tx2)).rejects.toThrow(/reverted/)
    await expect(blockBuilder.build()).rejects.toThrow(/reverted/)

    try {
      await blockBuilder.revert()
      assert.strictEqual(
        blockBuilder.getStatus().status,
        'reverted',
        'block should be in reverted status',
      )
    } catch {
      assert.fail('should not throw')
    }
  })

  it('should build a block without any txs', async () => {
    const common = new Common({ chain: TronMainnet })
    const genesisBlock = createBlock({ header: { gasLimit: 50000 } }, { common })
    const blockchain = await createBlockchain({ genesisBlock, common, validateConsensus: false })
    const vm = await createVM({ common, blockchain })
    const vmCopy = await vm.shallowCopy()

    const blockBuilder = await buildBlock(vm, {
      parentBlock: genesisBlock,
      headerData: { timestamp: 1n },
      blockOpts: { freeze: false },
    })

    const { block } = await blockBuilder.build()

    // block should successfully execute with VM.runBlock and have same outputs
    const result = await runBlock(vmCopy, { block })
    assert.strictEqual(result.gasUsed, block.header.gasUsed)
    assert.deepEqual(result.receiptsRoot, block.header.receiptTrie)
    assert.deepEqual(result.stateRoot, block.header.stateRoot)
    assert.deepEqual(result.logsBloom, block.header.logsBloom)
  })

  it('should build a 1559 block with legacy and 1559 txs', async () => {
    const common = new Common({ chain: TronMainnet, eips: [1559] })
    const genesisBlock = createBlock(
      { header: { gasLimit: 50000, baseFeePerGas: 100 } },
      { common },
    )
    const blockchain = await createBlockchain({ genesisBlock, common, validateConsensus: false })
    const vm = await createVM({ common, blockchain })

    await setBalance(vm, SIGNER_A.address)

    const vmCopy = await vm.shallowCopy()

    const blockBuilder = await buildBlock(vm, {
      parentBlock: genesisBlock,
      headerData: { coinbase: '0x96dc73c8b5969608c77375f085949744b5177660', timestamp: 1n },
      blockOpts: { freeze: false },
    })

    // Set up underpriced txs to test error response
    const tx1 = createLegacyTx(
      { to: createZeroAddress(), value: 1000, gasLimit: 21000, gasPrice: 10 },
      { common, freeze: false },
    ).sign(SIGNER_A.privateKey)

    const tx2 = createFeeMarket1559Tx(
      { to: createZeroAddress(), value: 1000, gasLimit: 21000, maxFeePerGas: 10 },
      { common, freeze: false },
    ).sign(SIGNER_A.privateKey)

    for (const tx of [tx1, tx2]) {
      await expect(async () => {
        await blockBuilder.addTransaction(tx)
        assert.fail('should throw error')
      }).rejects.toThrow(/is less than the block's baseFeePerGas/)
    }

    // Set up correctly priced txs
    const tx3 = createLegacyTx(
      { to: createZeroAddress(), value: 1000, gasLimit: 21000, gasPrice: 101 },
      { common, freeze: false },
    ).sign(SIGNER_A.privateKey)

    const tx4 = createFeeMarket1559Tx(
      { to: createZeroAddress(), value: 1000, gasLimit: 21000, maxFeePerGas: 101, nonce: 1 },
      { common, freeze: false },
    ).sign(SIGNER_A.privateKey)

    for (const tx of [tx3, tx4]) {
      await blockBuilder.addTransaction(tx)
      assert.isTrue(true, 'should pass')
    }

    const { block } = await blockBuilder.build()
    assert.strictEqual(
      blockBuilder.transactionReceipts.length,
      2,
      'should have the correct number of tx receipts',
    )

    assert.strictEqual(
      block.header.baseFeePerGas,
      genesisBlock.header.calcNextBaseFee(),
      "baseFeePerGas should equal parentHeader's calcNextBaseFee",
    )

    const result = await runBlock(vmCopy, { block })
    assert.strictEqual(result.gasUsed, block.header.gasUsed)
    assert.deepEqual(result.receiptsRoot, block.header.receiptTrie)
    assert.deepEqual(result.stateRoot, block.header.stateRoot)
    assert.deepEqual(result.logsBloom, block.header.logsBloom)
  })
})
