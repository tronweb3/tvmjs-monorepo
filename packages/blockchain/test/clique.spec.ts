import { cliqueEpochTransitionSigners, createBlock, createSealedCliqueBlock } from '@tvmjs/block'
import { ConsensusAlgorithm } from '@tvmjs/common'
import { RLP } from '@tvmjs/rlp'
import type { Address } from '@tvmjs/util'
import {
  KeyEncoding,
  ValueEncoding,
  bigIntToBytes,
  bytesToHex,
  concatBytes,
  createAddressFromString,
  createZeroAddress,
} from '@tvmjs/util'
import { assert, describe, expect, it, vi } from 'vitest'

import { Blockchain, setBlockchainAsyncLocalStorageForTesting } from '../src/blockchain.ts'
import { CLIQUE_NONCE_AUTH, CLIQUE_NONCE_DROP, CliqueConsensus } from '../src/consensus/clique.ts'
import { createBlockchain } from '../src/index.ts'

import {
  SIGNER_A,
  SIGNER_B,
  SIGNER_C,
  SIGNER_D,
  SIGNER_E,
  SIGNER_F,
  type Signer,
} from '@tvmjs/testdata'

import type { Block } from '@tvmjs/block'
import type { Common } from '@tvmjs/common'
import type { ConsensusDict } from '../src/index.ts'
import { cliqueCommon } from './util.ts'

const COMMON = cliqueCommon()
const EXTRA_DATA = new Uint8Array(97)
const GAS_LIMIT = BigInt(8000000)

const initWithSigners = async (signers: Signer[], common?: Common) => {
  common = common ?? COMMON
  const blocks: Block[] = []

  const extraData = concatBytes(
    new Uint8Array(32),
    ...signers.map((s) => s.address.toBytes()),
    new Uint8Array(65),
  )
  const genesisBlock = createBlock({ header: { gasLimit: GAS_LIMIT, extraData } }, { common })
  blocks.push(genesisBlock)

  const consensusDict: ConsensusDict = {}
  consensusDict[ConsensusAlgorithm.Clique] = new CliqueConsensus()

  const blockchain = await createBlockchain({
    validateBlocks: true,
    validateConsensus: true,
    consensusDict,
    genesisBlock,
    common,
  })
  return { blocks, blockchain }
}

function getBlock(
  blockchain: Blockchain,
  lastBlock: Block,
  signer: Signer,
  beneficiary?: [Signer, boolean],
  checkpointSigners?: Signer[],
  common?: Common,
) {
  common = common ?? COMMON
  const number = lastBlock.header.number + BigInt(1)

  let coinbase = createZeroAddress()
  let nonce = CLIQUE_NONCE_DROP
  let extraData = EXTRA_DATA
  if (beneficiary) {
    coinbase = beneficiary[0].address
    if (beneficiary[1]) {
      nonce = CLIQUE_NONCE_AUTH
    }
  } else if (checkpointSigners) {
    extraData = concatBytes(
      new Uint8Array(32),
      ...checkpointSigners.map((s) => s.address.toBytes()),
      new Uint8Array(65),
    )
  }

  const blockData = {
    header: {
      number,
      parentHash: lastBlock.hash(),
      coinbase,
      timestamp: lastBlock.header.timestamp + BigInt(15),
      extraData,
      gasLimit: GAS_LIMIT,
      baseFeePerGas: lastBlock.header.calcNextBaseFee(),
      difficulty: BigInt(2),
      nonce,
    },
  }

  // calculate difficulty
  const signers = (blockchain.consensus as CliqueConsensus).cliqueActiveSigners(number)
  const signerIndex = signers.findIndex((address: Address) => address.equals(signer.address))
  const inTurn = Number(number) % signers.length === signerIndex
  blockData.header.difficulty = inTurn ? BigInt(2) : BigInt(1)

  // set signer
  const cliqueSigner = signer.privateKey

  return createSealedCliqueBlock(blockData, cliqueSigner, { common })
}

const addNextBlockReorg = async (
  blockchain: Blockchain,
  blocks: Block[],
  forkBlock: Block,
  signer: Signer,
  beneficiary?: [Signer, boolean],
  checkpointSigners?: Signer[],
  common?: Common,
) => {
  const block = getBlock(blockchain, forkBlock, signer, beneficiary, checkpointSigners, common)
  await blockchain.putBlock(block)
  blocks.push(block)
  return block
}

const addNextBlock = async (
  blockchain: Blockchain,
  blocks: Block[],
  signer: Signer,
  beneficiary?: [Signer, boolean],
  checkpointSigners?: Signer[],
  common?: Common,
) => {
  const block = getBlock(
    blockchain,
    blocks[blocks.length - 1],
    signer,
    beneficiary,
    checkpointSigners,
    common,
  )
  await blockchain.putBlock(block)
  blocks.push(block)
  return block
}

const reload = async (blockchain: Blockchain) =>
  createBlockchain({
    common: blockchain.common,
    genesisBlock: blockchain.genesisBlock,
    db: blockchain.db,
    validateBlocks: true,
    validateConsensus: true,
    consensusDict: { [ConsensusAlgorithm.Clique]: new CliqueConsensus() },
  })

// Resume the first operation as soon as its competitor requests the chain lock.
function pauseUntilNextLockRequest(blockchain: Blockchain) {
  let signal!: () => void
  const paused = new Promise<void>((resolve) => {
    signal = resolve
  })
  const pause = () =>
    new Promise<void>((resume) => {
      const lock = blockchain['_lock']
      const acquire = lock.acquire.bind(lock)
      vi.spyOn(lock, 'acquire').mockImplementationOnce(() => {
        const acquired = acquire()
        resume()
        return acquired
      })
      signal()
    })
  return { paused, pause }
}

describe('Clique: Initialization', () => {
  it.each([false, true])(
    'queues public hardfork checks behind putBlock before starting setup, disableALS=%s',
    async (disableALS) => {
      setBlockchainAsyncLocalStorageForTesting(disableALS)
      try {
        const common = cliqueCommon()
        const { blockchain, blocks } = await initWithSigners([SIGNER_A], common)
        blockchain['_hardforkByHeadBlockNumber'] = true
        const block = getBlock(blockchain, blocks[0], SIGNER_A, undefined, undefined, common)
        const consensus = new CliqueConsensus()
        const setup = vi.spyOn(consensus, 'setup')
        const genesis = vi.spyOn(consensus, 'genesisInit')
        const setHardfork = vi.spyOn(common, 'setHardforkBy')
        const gate = pauseUntilNextLockRequest(blockchain)
        const getParentTD = blockchain.getParentTD.bind(blockchain)
        vi.spyOn(blockchain, 'getParentTD').mockImplementationOnce(async (header) => {
          const td = await getParentTD(header)
          await gate.pause()
          expect(setHardfork).not.toHaveBeenCalled()
          expect(setup).not.toHaveBeenCalled()
          return td
        })

        const write = blockchain.putBlock(block)
        await gate.paused
        // Model a transition to a new adapter after validation by the previous one.
        blockchain['_consensusDict'][ConsensusAlgorithm.Clique] = consensus
        const check = blockchain.checkAndTransitionHardForkByNumber(1n, block.header.timestamp)
        await Promise.all([write, check])

        expect(setup).toHaveBeenCalledTimes(1)
        expect(genesis).toHaveBeenCalledTimes(1)
        assert.deepEqual((await blockchain.getCanonicalHeadBlock()).hash(), block.hash())
      } finally {
        setBlockchainAsyncLocalStorageForTesting(false)
      }
    },
  )

  it('holds the public hardfork check lock through Clique genesis initialization', async () => {
    const common = cliqueCommon()
    const { blockchain, blocks } = await initWithSigners([SIGNER_A], common)
    const block = getBlock(blockchain, blocks[0], SIGNER_A, undefined, undefined, common)
    const consensus = new CliqueConsensus()
    blockchain['_consensusDict'][ConsensusAlgorithm.Clique] = consensus
    const setup = vi.spyOn(consensus, 'setup')
    const gate = pauseUntilNextLockRequest(blockchain)
    const genesisInit = consensus.genesisInit.bind(consensus)
    vi.spyOn(consensus, 'genesisInit').mockImplementationOnce(async (genesis) => {
      const owner = blockchain['_lockState'].owner
      await gate.pause()
      assert.isDefined(owner)
      assert.strictEqual(setup.mock.calls[0][0].lockContext, owner)
      assert.strictEqual(blockchain['_lockState'].owner, owner)
      await genesisInit(genesis)
    })

    const check = blockchain.checkAndTransitionHardForkByNumber(1n, block.header.timestamp)
    await gate.paused
    await Promise.all([check, blockchain.putBlock(block)])
    assert.deepEqual((await blockchain.getCanonicalHeadBlock()).hash(), block.hash())
  })

  it.each([false, true])(
    'allows public setup before heads are loaded, genesis loaded=%s',
    async (hasGenesis) => {
      const { blockchain: initialized } = await initWithSigners([SIGNER_A, SIGNER_B, SIGNER_C])
      const blockchain = new Blockchain({ common: cliqueCommon() })
      if (hasGenesis) blockchain['_genesisBlock'] = initialized.genesisBlock
      const consensus = new CliqueConsensus()
      blockchain['_getHeader'] = async () => {
        throw new Error('head lookup before heads are loaded')
      }
      let writes = 0
      blockchain.db.batch = async () => {
        writes++
        throw new Error('headless setup must not persist state')
      }
      await consensus.setup({ blockchain })
      assert.strictEqual(consensus.blockchain, blockchain)
      assert.deepEqual(consensus._cliqueLatestVotes, [])
      assert.strictEqual(consensus._cliqueSnapshots.size, hasGenesis ? 1 : 0)
      assert.strictEqual(writes, 0)
    },
  )

  it('propagates database read failures even when no head is loaded', async () => {
    const blockchain = new Blockchain()
    blockchain.db.get = async () => {
      throw new Error('consensus read failed')
    }
    const consensus = new CliqueConsensus()
    await expect(consensus.setup({ blockchain })).rejects.toThrow('consensus read failed')
    assert.isUndefined(consensus.blockchain)
    assert.strictEqual(consensus._cliqueSnapshots.size, 0)
  })

  it('keeps the preceding signer set when a distant vote changes the signers', async () => {
    const { blockchain } = await initWithSigners([SIGNER_A])
    const consensus = blockchain.consensus as CliqueConsensus
    consensus._cliqueLatestBlockSigners = [[250n, SIGNER_A.address]]
    await consensus['cliqueUpdateSignerStates']([251n, [SIGNER_A.address, SIGNER_B.address]])
    assert.deepEqual(consensus.cliqueActiveSigners(251n), [SIGNER_A.address])
    assert.deepEqual(consensus.cliqueActiveSigners(252n), [SIGNER_A.address, SIGNER_B.address])
  })

  it('restores genesis signers when reopening after the first consensus batch fails', async () => {
    const {
      blocks: [genesisBlock],
    } = await initWithSigners([SIGNER_A])
    const emptyChain = new Blockchain()
    const { db } = emptyChain
    const open = (consensus: CliqueConsensus) =>
      createBlockchain({
        db,
        common: genesisBlock.common,
        genesisBlock,
        consensusDict: { [ConsensusAlgorithm.Clique]: consensus },
      })
    const batch = db.batch.bind(db)
    db.batch = async (ops) => {
      if (ops.some((op) => op.key === 'CliqueSigners'))
        throw new Error('genesis consensus batch failed')
      return batch(ops)
    }
    await expect(open(new CliqueConsensus())).rejects.toThrow('genesis consensus batch failed')
    assert.deepEqual(await emptyChain.dbManager.numberToHash(0n), genesisBlock.hash())
    assert.isUndefined(await db.get('CliqueSigners'))

    db.batch = batch
    const consensus = new CliqueConsensus()
    const reopened = await open(consensus)
    assert.deepEqual((await reopened.getCanonicalHeadHeader()).hash(), genesisBlock.hash())
    assert.deepEqual(consensus.cliqueActiveSigners(1n), [SIGNER_A.address])
    assert.isDefined(await db.get(`CliqueSnapshot:${bytesToHex(genesisBlock.hash())}`))
  })

  it('commits startup replay and migration in one batch and rolls back a failed startup', async () => {
    const { blockchain, blocks } = await initWithSigners([SIGNER_A, SIGNER_B, SIGNER_C])
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_D, true])
    await addNextBlock(blockchain, blocks, SIGNER_C, [SIGNER_D, true])
    const db = blockchain.db
    for (const block of blocks.slice(1)) await db.del(`CliqueSnapshot:${bytesToHex(block.hash())}`)
    const before = new Map((db as any)._database)
    const batch = db.batch.bind(db)
    let attempts = 0
    let fail = true
    db.batch = async (ops) => {
      attempts++
      for (const key of ['CliqueSigners', 'CliqueVotes', 'CliqueBlockSignersSnapshot']) {
        assert.isTrue(ops.some((op) => op.type === 'put' && op.key === key))
      }
      assert.strictEqual(
        ops.filter((op) => op.type === 'put' && String(op.key).startsWith('CliqueSnapshot:'))
          .length,
        2,
      )
      if (fail) throw new Error('startup batch failed')
      return batch(ops)
    }
    const consensus = new CliqueConsensus()
    try {
      await expect(consensus.setup({ blockchain })).rejects.toThrow('startup batch failed')
      assert.strictEqual(attempts, 1)
      assert.deepEqual((db as any)._database, before)
      assert.deepEqual(consensus._cliqueLatestSignerStates, [])
      assert.deepEqual(consensus._cliqueLatestVotes, [])
      assert.strictEqual(consensus._cliqueSnapshots.size, 0)
      assert.strictEqual(consensus['_persistedSnapshots'].size, 0)
      assert.isUndefined(consensus['_pendingDBOps'])
      assert.isUndefined(consensus.blockchain)
      fail = false
      await consensus.setup({ blockchain })
      assert.strictEqual(attempts, 2)
      assert.isTrue(consensus.cliqueActiveSigners(3n).some((s) => s.equals(SIGNER_D.address)))
      assert.isDefined(await db.get(`CliqueSnapshot:${bytesToHex(blocks[2].hash())}`))
    } finally {
      db.batch = batch
    }
  })

  it('reads and writes consensus records using the same explicit database encodings', async () => {
    const { blockchain, blocks } = await initWithSigners([SIGNER_A, SIGNER_B, SIGNER_C])
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_D, true])
    const db = blockchain.db
    const get = db.get.bind(db)
    const batch = db.batch.bind(db)
    db.get = async (key, opts) => {
      if (typeof key === 'string' && key.startsWith('Clique')) {
        assert.strictEqual(opts?.keyEncoding, KeyEncoding.String)
        assert.strictEqual(opts?.valueEncoding, ValueEncoding.Bytes)
      }
      return get(key, opts)
    }
    db.batch = async (ops) => {
      for (const op of ops) {
        if (typeof op.key === 'string' && op.key.startsWith('Clique')) {
          assert.strictEqual(op.opts?.keyEncoding, KeyEncoding.String)
          assert.strictEqual(op.opts?.valueEncoding, ValueEncoding.Bytes)
        }
      }
      return batch(ops)
    }
    try {
      const cold = await reload(blockchain)
      const consensus = cold.consensus as CliqueConsensus
      assert.strictEqual(consensus._cliqueLatestVotes.length, 1)
      assert.strictEqual(
        consensus._cliqueSnapshots.get(bytesToHex(blocks[1].hash()))!.votes.length,
        1,
      )
      await addNextBlock(cold, blocks, SIGNER_C, [SIGNER_D, true])
      assert.isTrue(consensus.cliqueActiveSigners(3n).some((s) => s.equals(SIGNER_D.address)))
    } finally {
      db.get = get
      db.batch = batch
    }
  })

  it.each(['reset', 'delete'])(
    'restores votes, authorized signers and recent signers on canonical %s, including after restart',
    async (operation) => {
      const { blockchain, blocks } = await initWithSigners([SIGNER_A, SIGNER_B, SIGNER_C])
      await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_D, true])
      await addNextBlock(blockchain, blocks, SIGNER_C, [SIGNER_D, true])
      const consensus = blockchain.consensus as CliqueConsensus
      assert.isTrue(consensus.cliqueActiveSigners(3n).some((s) => s.equals(SIGNER_D.address)))
      const firstSnapshot = consensus._cliqueSnapshots.get(bytesToHex(blocks[1].hash()))!
      const db = blockchain.db
      const batch = db.batch.bind(db)
      let rewinds = 0
      db.batch = async (ops) => {
        if (ops.some((op) => op.key === 'CliqueVotes')) {
          assert.isTrue(ops.some((op) => op.key === 'LastHeader'))
          assert.isTrue(
            ops.some(
              (op) =>
                op.type === 'del' && op.key === `CliqueSnapshot:${bytesToHex(blocks[2].hash())}`,
            ),
          )
          rewinds++
        }
        return batch(ops)
      }
      try {
        if (operation === 'reset') await blockchain.resetCanonicalHead(1n)
        else await blockchain.delBlock(blocks[2].hash())
        assert.strictEqual(rewinds, 1)
      } finally {
        db.batch = batch
      }
      assert.deepEqual(consensus._cliqueLatestVotes, firstSnapshot.votes)
      assert.deepEqual(consensus._cliqueLatestBlockSigners, firstSnapshot.blockSigners)
      assert.deepEqual(consensus.cliqueActiveSigners(2n), firstSnapshot.signers)
      assert.isFalse(consensus._cliqueSnapshots.has(bytesToHex(blocks[2].hash())))
      assert.isUndefined(await db.get(`CliqueSnapshot:${bytesToHex(blocks[2].hash())}`))
      const cold = await reload(blockchain)
      assert.deepEqual((cold.consensus as CliqueConsensus)._cliqueLatestVotes, firstSnapshot.votes)
      const alternative = getBlock(cold, blocks[1], SIGNER_A, [SIGNER_D, true])
      await cold.putBlock(alternative)
      assert.isTrue(
        (cold.consensus as CliqueConsensus)
          .cliqueActiveSigners(3n)
          .some((s) => s.equals(SIGNER_D.address)),
      )
    },
  )

  it.each(['reset', 'delete'])(
    'rolls back consensus and heads when the canonical %s batch fails',
    async (operation) => {
      const { blockchain, blocks } = await initWithSigners([SIGNER_A, SIGNER_B, SIGNER_C])
      await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_D, true])
      await addNextBlock(blockchain, blocks, SIGNER_C, [SIGNER_D, true])
      const consensus = blockchain.consensus as CliqueConsensus
      const votes = consensus._cliqueLatestVotes.slice()
      const signers = consensus.cliqueActiveSigners(3n).slice()
      const snapshots = new Map(consensus._cliqueSnapshots)
      let deletedEvents = 0
      blockchain.events.on('deletedCanonicalBlocks', () => deletedEvents++)
      const db = blockchain.db
      const batch = db.batch.bind(db)
      db.batch = async () => {
        throw new Error('rewind batch failed')
      }
      const rewind = () =>
        operation === 'reset'
          ? blockchain.resetCanonicalHead(1n)
          : blockchain.delBlock(blocks[2].hash())
      try {
        await expect(rewind()).rejects.toThrow('rewind batch failed')
      } finally {
        db.batch = batch
      }
      assert.deepEqual((await blockchain.getCanonicalHeadHeader()).hash(), blocks[2].hash())
      assert.deepEqual(consensus._cliqueLatestVotes, votes)
      assert.deepEqual(consensus.cliqueActiveSigners(3n), signers)
      assert.deepEqual(consensus._cliqueSnapshots, snapshots)
      assert.strictEqual(deletedEvents, 0)
      assert.strictEqual(blockchain['_deletedBlocks'].length, 0)
      assert.deepEqual(
        (await (await reload(blockchain)).getCanonicalHeadHeader()).hash(),
        blocks[2].hash(),
      )
      await rewind()
      assert.strictEqual((await blockchain.getCanonicalHeadHeader()).number, 1n)
      assert.strictEqual(deletedEvents, 1)
    },
  )

  it.each([false, true])(
    'discards partial snapshot reconstruction and pending writes on failure, staged=%s',
    async (staged) => {
      const { blockchain, blocks } = await initWithSigners([SIGNER_A, SIGNER_B, SIGNER_C])
      await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_D, true])
      await addNextBlock(blockchain, blocks, SIGNER_C, [SIGNER_D, true])
      const consensus = blockchain.consensus as CliqueConsensus
      consensus._cliqueSnapshots.delete(bytesToHex(blocks[1].hash()))
      consensus._cliqueSnapshots.delete(bytesToHex(blocks[2].hash()))
      const snapshots = new Map(consensus._cliqueSnapshots)
      const persisted = new Map(consensus['_persistedSnapshots'])
      const votes = consensus._cliqueLatestVotes.slice()
      const signers = consensus._cliqueLatestSignerStates.slice()
      const recent = consensus._cliqueLatestBlockSigners.slice()
      const pending = staged ? new Map() : undefined
      consensus['_pendingDBOps'] = pending
      const db = blockchain.db
      const batch = db.batch.bind(db)
      let writes = 0
      db.batch = async (ops) => {
        writes++
        return batch(ops)
      }
      const update = consensus['cliqueUpdateLatestBlockSigners'].bind(consensus)
      consensus['cliqueUpdateLatestBlockSigners'] = async (header) => {
        if (header?.number === 2n) throw new Error('replay interrupted')
        return update(header)
      }
      try {
        assert.isUndefined(await consensus['_reconstructSnapshot'](blocks[2].header))
        assert.deepEqual(consensus._cliqueSnapshots, snapshots)
        assert.deepEqual(consensus['_persistedSnapshots'], persisted)
        assert.deepEqual(consensus._cliqueLatestVotes, votes)
        assert.deepEqual(consensus._cliqueLatestSignerStates, signers)
        assert.deepEqual(consensus._cliqueLatestBlockSigners, recent)
        assert.strictEqual(consensus['_pendingDBOps'], pending)
        assert.strictEqual(pending?.size ?? 0, 0)
        assert.strictEqual(writes, 0)
        consensus['cliqueUpdateLatestBlockSigners'] = update
        const reconstructed = await consensus['_reconstructSnapshot'](blocks[2].header)
        assert.isDefined(reconstructed)
        assert.isTrue(reconstructed!.signers.some((s) => s.equals(SIGNER_D.address)))
        assert.strictEqual(writes, staged ? 0 : 1)
        if (staged) assert.isAbove(pending!.size, 0)
      } finally {
        consensus['cliqueUpdateLatestBlockSigners'] = update
        consensus['_pendingDBOps'] = undefined
        db.batch = batch
      }
    },
  )

  it('does not reload or write consensus outside the block batch during head-based hardfork checks', async () => {
    const { blockchain, blocks } = await initWithSigners([SIGNER_A, SIGNER_B, SIGNER_C])
    blockchain['_hardforkByHeadBlockNumber'] = true
    const db = blockchain.db
    const get = db.get.bind(db)
    const batch = db.batch.bind(db)
    let snapshotReads = 0
    let blockBatches = 0
    db.get = async (key, ...args) => {
      if (typeof key === 'string' && key.startsWith('CliqueSnapshot')) snapshotReads++
      return get(key, ...args)
    }
    db.batch = async (ops) => {
      if (ops.some((op) => typeof op.key === 'string' && op.key.startsWith('Clique'))) {
        assert.isTrue(
          ops.some((op) => op.key === 'LastHeader'),
          'consensus must share the block batch',
        )
        blockBatches++
      }
      return batch(ops)
    }
    try {
      await addNextBlock(blockchain, blocks, SIGNER_B)
      await addNextBlock(blockchain, blocks, SIGNER_C)
      await addNextBlock(blockchain, blocks, SIGNER_A)
      assert.strictEqual(snapshotReads, 0)
      assert.strictEqual(blockBatches, 3)
    } finally {
      db.get = get
      db.batch = batch
    }
  })

  it.each([false, true])(
    'commits blocks and changed snapshots atomically, hardforkByHead=%s',
    async (hardforkByHead) => {
      const { blockchain, blocks } = await initWithSigners([SIGNER_A, SIGNER_B, SIGNER_C])
      blockchain['_hardforkByHeadBlockNumber'] = hardforkByHead
      const consensus = blockchain.consensus as CliqueConsensus
      const first = getBlock(blockchain, blocks[0], SIGNER_B, [SIGNER_D, true])
      const db = blockchain.db
      const batch = db.batch.bind(db)
      let fail = true
      let snapshotWrites = 0
      db.batch = async (ops) => {
        const snapshots = ops.filter(
          (op) =>
            op.type === 'put' && typeof op.key === 'string' && op.key.startsWith('CliqueSnapshot:'),
        )
        if (snapshots.length > 0) {
          assert.isTrue(ops.some((op) => op.key === 'LastHeader'))
          assert.isTrue(ops.some((op) => op.key === 'CliqueVotes'))
          assert.strictEqual(snapshots.length, 1)
          snapshotWrites++
          if (fail) throw new Error('atomic Clique batch failed')
        }
        return batch(ops)
      }
      await expect(blockchain.putBlock(first)).rejects.toThrow('atomic Clique batch failed')
      assert.strictEqual((await blockchain.getCanonicalHeadHeader()).number, 0n)
      assert.strictEqual(consensus._cliqueLatestVotes.length, 0)
      assert.isFalse(consensus._cliqueSnapshots.has(bytesToHex(first.hash())))
      assert.isUndefined(await db.get(`CliqueSnapshot:${bytesToHex(first.hash())}`))
      const beforeRetry = await reload(blockchain)
      assert.strictEqual((await beforeRetry.getCanonicalHeadHeader()).number, 0n)
      fail = false
      await blockchain.putBlock(first)
      assert.strictEqual(consensus._cliqueLatestVotes.length, 1)
      assert.strictEqual(snapshotWrites, 2)
      const cold = await reload(blockchain)
      assert.strictEqual((cold.consensus as CliqueConsensus)._cliqueLatestVotes.length, 1)
      const second = getBlock(cold, first, SIGNER_C, [SIGNER_D, true])
      await cold.putBlock(second)
      assert.isTrue(
        (cold.consensus as CliqueConsensus)
          .cliqueActiveSigners(3n)
          .some((s) => s.equals(SIGNER_D.address)),
      )
      assert.isUndefined(await db.get('CliqueSnapshots'))
      db.batch = batch
    },
  )

  it('replays a committed head when old consensus writes were lost, and migrates legacy snapshots', async () => {
    const { blockchain, blocks } = await initWithSigners([SIGNER_A, SIGNER_B, SIGNER_C])
    const genesisSnapshot = (blockchain.consensus as CliqueConsensus)._cliqueSnapshots.get(
      bytesToHex(blocks[0].hash()),
    )!
    const first = getBlock(blockchain, blocks[0], SIGNER_B, [SIGNER_D, true])
    await blockchain.putBlock(first)
    // Reproduce an old database where the block exists but consensus writes did not finish.
    await blockchain.db.del(`CliqueSnapshot:${bytesToHex(first.hash())}`)
    await blockchain.db.put('CliqueVotes', RLP.encode([]))
    await blockchain.db.put('CliqueBlockSignersSnapshot', RLP.encode([]))
    await blockchain.db.put(
      'CliqueSnapshots',
      RLP.encode([
        [
          bigIntToBytes(genesisSnapshot.blockNumber),
          genesisSnapshot.blockHash,
          genesisSnapshot.signers.map((s) => s.toBytes()),
          [],
          [],
        ],
      ]),
    )
    const cold = await reload(blockchain)
    const consensus = cold.consensus as CliqueConsensus
    assert.strictEqual(consensus._cliqueLatestVotes.length, 1)
    assert.strictEqual(consensus._cliqueSnapshots.get(bytesToHex(first.hash()))!.votes.length, 1)
    assert.isUndefined(await cold.db.get('CliqueSnapshots'))
    const second = getBlock(cold, first, SIGNER_C, [SIGNER_D, true])
    await cold.putBlock(second)
    assert.isTrue(consensus.cliqueActiveSigners(3n).some((s) => s.equals(SIGNER_D.address)))
  })

  it('should initialize a clique blockchain', async () => {
    const common = cliqueCommon()
    const consensusDict: ConsensusDict = {}
    consensusDict[ConsensusAlgorithm.Clique] = new CliqueConsensus()
    const genesisBlock = createBlock(
      {
        header: {
          gasLimit: GAS_LIMIT,
          extraData: concatBytes(
            new Uint8Array(32),
            SIGNER_A.address.toBytes(),
            new Uint8Array(65),
          ),
        },
      },
      { common },
    )
    const blockchain = await createBlockchain({ common, consensusDict, genesisBlock })

    const head = await blockchain.getIteratorHead()
    assert.deepEqual(head.hash(), blockchain.genesisBlock.hash(), 'correct genesis hash')

    assert.deepEqual(
      (blockchain.consensus as CliqueConsensus).cliqueActiveSigners(head.header.number + BigInt(1)),
      cliqueEpochTransitionSigners(head.header),
      'correct genesis signers',
    )
  })

  it('should throw if signer in epoch checkpoint is not active', async () => {
    const common = cliqueCommon(1)
    const { blockchain } = await initWithSigners([SIGNER_A], common)
    // @ts-expect-error -- Assign to read-only property
    blockchain['_validateBlocks'] = false
    // _validateConsensus needs to be true to trigger this test condition
    // @ts-expect-error -- Assign to read-only property
    blockchain['_validateConsensus'] = true
    const number = 1n
    const unauthorizedSigner = createAddressFromString('0x00a839de7922491683f547a67795204763ff8237')
    const extraData = concatBytes(
      new Uint8Array(32),
      unauthorizedSigner.toBytes(),
      new Uint8Array(65),
    )
    const block = createSealedCliqueBlock(
      { header: { number, extraData, parentHash: blockchain.genesisBlock.hash() } },
      SIGNER_A.privateKey,
      {
        common,
        freeze: false,
      },
    )
    try {
      await blockchain.putBlock(block)
      assert.fail('should fail')
    } catch (error: any) {
      assert.isTrue(
        error.message.includes('checkpoint signer not found in active signers list'),
        'correct error',
      )
    }
  })

  it('should require the checkpoint signer list to exactly match the active signers', async () => {
    const cases: Array<{
      name: string
      checkpointSigners: (activeSigners: Signer[]) => Signer[]
      error: RegExp
    }> = [
      {
        name: 'empty',
        checkpointSigners: () => [],
        error: /checkpoint signer count \(0\) does not match active signer count \(2\)/,
      },
      {
        name: 'truncated',
        checkpointSigners: (activeSigners) => activeSigners.slice(0, 1),
        error: /checkpoint signer count \(1\) does not match active signer count \(2\)/,
      },
      {
        name: 'extended',
        checkpointSigners: (activeSigners) => [...activeSigners, SIGNER_C],
        error: /checkpoint signer count \(3\) does not match active signer count \(2\)/,
      },
      {
        name: 'duplicated',
        checkpointSigners: (activeSigners) => [activeSigners[0], activeSigners[0]],
        error: /checkpoint signer not found in active signers list/,
      },
      {
        name: 'reordered',
        checkpointSigners: (activeSigners) => [...activeSigners].reverse(),
        error: /checkpoint signer not found in active signers list/,
      },
    ]

    for (const testCase of cases) {
      const common = cliqueCommon(1)
      const { blockchain } = await initWithSigners([SIGNER_A, SIGNER_B], common)
      // @ts-expect-error -- Assign to read-only property
      blockchain['_validateBlocks'] = false
      // @ts-expect-error -- Assign to read-only property
      blockchain['_validateConsensus'] = true
      const number = 1n
      const activeAddresses = (blockchain.consensus as CliqueConsensus).cliqueActiveSigners(number)
      const availableSigners = [SIGNER_A, SIGNER_B]
      const activeSigners = activeAddresses.map(
        (address) => availableSigners.find((signer) => signer.address.equals(address))!,
      )
      const checkpointSigners = testCase.checkpointSigners(activeSigners)
      const extraData = concatBytes(
        new Uint8Array(32),
        ...checkpointSigners.map((signer) => signer.address.toBytes()),
        new Uint8Array(65),
      )
      const block = createSealedCliqueBlock(
        { header: { number, extraData, parentHash: blockchain.genesisBlock.hash() } },
        activeSigners[0].privateKey,
        { common, freeze: false },
      )

      await expect(blockchain.putBlock(block), testCase.name).rejects.toThrow(testCase.error)
    }
  })

  it('should throw on invalid difficulty', async () => {
    const { blocks, blockchain } = await initWithSigners([SIGNER_A])
    await addNextBlock(blockchain, blocks, SIGNER_A)
    const parentHeader = await blockchain.getCanonicalHeadHeader()
    const number = BigInt(2)
    const extraData = new Uint8Array(97)
    let difficulty = BigInt(5)
    let block = createBlock(
      {
        header: {
          number,
          extraData,
          difficulty,
          parentHash: parentHeader.hash(),
          timestamp: parentHeader.timestamp + BigInt(10000),
        },
      },
      { common: COMMON },
    )

    try {
      await blockchain.putBlock(block)
      assert.fail('should fail')
    } catch (error: any) {
      assert.isTrue(
        error.message.includes('difficulty for clique block must be INTURN (2) or NOTURN (1)'),
        'correct error',
      )
    }

    difficulty = BigInt(1)
    const cliqueSigner = SIGNER_A.privateKey
    block = createSealedCliqueBlock(
      {
        header: {
          number,
          extraData,
          difficulty,
          parentHash: parentHeader.hash(),
          timestamp: parentHeader.timestamp + BigInt(10000),
        },
      },
      cliqueSigner,
      { common: COMMON },
    )

    try {
      await blockchain.putBlock(block)
      assert.fail('should fail')
    } catch (error: any) {
      assert.isTrue(error.message.includes('invalid clique difficulty'), 'correct error')
    }
  })

  it("should set the inturn signer's block as canonical block", async () => {
    const { blocks, blockchain } = await initWithSigners([SIGNER_A, SIGNER_B])
    // when the block number is 1, the inturn signer should be SIGNER_B
    const inturnBlock = await addNextBlock(blockchain, blocks, SIGNER_B)
    blocks.pop()
    // noturn block
    await addNextBlock(blockchain, blocks, SIGNER_A)
    const block = await blockchain.getBlock(1)
    assert.deepEqual(inturnBlock.hash(), block.hash(), 'correct canonical block')
  })

  // Test Cases: https://eips.ethereum.org/EIPS/eip-225
  it('Clique Voting: Single signer, no votes cast', async () => {
    const { blocks, blockchain } = await initWithSigners([SIGNER_A])
    const block = await addNextBlock(blockchain, blocks, SIGNER_A)
    assert.strictEqual(block.header.number, BigInt(1))
    assert.deepEqual(
      (blockchain.consensus as CliqueConsensus).cliqueActiveSigners(
        block.header.number + BigInt(1),
      ),
      [SIGNER_A.address],
    )
  })

  it('Clique Voting: Single signer, voting to add two others', async () => {
    const { blocks, blockchain } = await initWithSigners([SIGNER_A])
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_B, true])
    await addNextBlock(blockchain, blocks, SIGNER_B)
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_C, true])
    assert.deepEqual(
      (blockchain.consensus as CliqueConsensus).cliqueActiveSigners(
        blocks[blocks.length - 1].header.number + BigInt(1),
      ),
      [SIGNER_A.address, SIGNER_B.address],
      'only accept first, second needs 2 votes',
    )
  })

  it('Two signers, voting to add three others', async () => {
    const { blocks, blockchain } = await initWithSigners([SIGNER_A, SIGNER_B])
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_C, true])
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_C, true])
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_D, true])
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_D, true])
    await addNextBlock(blockchain, blocks, SIGNER_C)
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_E, true])
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_E, true])

    assert.deepEqual(
      (blockchain.consensus as CliqueConsensus).cliqueActiveSigners(
        blocks[blocks.length - 1].header.number + BigInt(1),
      ),
      [SIGNER_A.address, SIGNER_B.address, SIGNER_C.address, SIGNER_D.address],
      'only accept first two, third needs 3 votes already',
    )
  })

  it('Ensure old clique states are remembered', async () => {
    const { blocks, blockchain } = await initWithSigners([SIGNER_A, SIGNER_B])
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_C, true])
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_C, true])
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_D, true])
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_D, true])
    await addNextBlock(blockchain, blocks, SIGNER_C)
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_E, true])
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_E, true])
    await addNextBlock(blockchain, blocks, SIGNER_C)

    for (let i = 1; i < blocks.length; i++) {
      await blockchain.putBlock(blocks[i])
    }
  })

  it('Clique Voting: Single signer, dropping itself)', async () => {
    const { blocks, blockchain } = await initWithSigners([SIGNER_A])
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_A, false])

    assert.deepEqual(
      (blockchain.consensus as CliqueConsensus).cliqueActiveSigners(
        blocks[blocks.length - 1].header.number + BigInt(1),
      ),
      [],
      'weird, but one less cornercase by explicitly allowing this',
    )
  })

  it('Clique Voting: Two signers, actually needing mutual consent to drop either of them', async () => {
    const { blocks, blockchain } = await initWithSigners([SIGNER_A, SIGNER_B])
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_B, false])

    assert.deepEqual(
      (blockchain.consensus as CliqueConsensus).cliqueActiveSigners(
        blocks[blocks.length - 1].header.number + BigInt(1),
      ),
      [SIGNER_A.address, SIGNER_B.address],
      'not fulfilled',
    )
  })

  it('Clique Voting: Two signers, actually needing mutual consent to drop either of them', async () => {
    const { blocks, blockchain } = await initWithSigners([SIGNER_A, SIGNER_B])
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_B, false])
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_B, false])

    assert.deepEqual(
      (blockchain.consensus as CliqueConsensus).cliqueActiveSigners(
        blocks[blocks.length - 1].header.number + BigInt(1),
      ),
      [SIGNER_A.address],
      'fulfilled',
    )
  })

  it('Clique Voting: Three signers, two of them deciding to drop the third', async () => {
    const { blocks, blockchain } = await initWithSigners([SIGNER_A, SIGNER_B, SIGNER_C])
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_C, false])
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_C, false])

    assert.deepEqual(
      (blockchain.consensus as CliqueConsensus).cliqueActiveSigners(
        blocks[blocks.length - 1].header.number + BigInt(1),
      ),
      [SIGNER_A.address, SIGNER_B.address],
    )
  })

  it('Clique Voting: Four signers, consensus of two not being enough to drop anyone', async () => {
    const { blocks, blockchain } = await initWithSigners([SIGNER_A, SIGNER_B, SIGNER_C, SIGNER_D])
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_C, false])
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_C, false])

    assert.deepEqual(
      (blockchain.consensus as CliqueConsensus).cliqueActiveSigners(
        blocks[blocks.length - 1].header.number + BigInt(1),
      ),
      [SIGNER_A.address, SIGNER_B.address, SIGNER_C.address, SIGNER_D.address],
    )
  })

  it('Clique Voting: Four signers, consensus of three already being enough to drop someone', async () => {
    const { blocks, blockchain } = await initWithSigners([SIGNER_A, SIGNER_B, SIGNER_C, SIGNER_D])
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_D, false])
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_D, false])
    await addNextBlock(blockchain, blocks, SIGNER_C, [SIGNER_D, false])

    assert.deepEqual(
      (blockchain.consensus as CliqueConsensus).cliqueActiveSigners(
        blocks[blocks.length - 1].header.number + BigInt(1),
      ),
      [SIGNER_A.address, SIGNER_B.address, SIGNER_C.address],
    )
  })

  it('Clique Voting: Authorizations are counted once per signer per target', async () => {
    const { blocks, blockchain } = await initWithSigners([SIGNER_A, SIGNER_B])
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_C, true])
    await addNextBlock(blockchain, blocks, SIGNER_B)
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_C, true])
    await addNextBlock(blockchain, blocks, SIGNER_B)
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_C, true])

    assert.deepEqual(
      (blockchain.consensus as CliqueConsensus).cliqueActiveSigners(
        blocks[blocks.length - 1].header.number + BigInt(1),
      ),
      [SIGNER_A.address, SIGNER_B.address],
    )
  })

  it('Clique Voting: Authorizing multiple accounts concurrently is permitted', async () => {
    const { blocks, blockchain } = await initWithSigners([SIGNER_A, SIGNER_B])
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_C, true])
    await addNextBlock(blockchain, blocks, SIGNER_B)
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_D, true])
    await addNextBlock(blockchain, blocks, SIGNER_B)
    await addNextBlock(blockchain, blocks, SIGNER_A)
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_D, true])
    await addNextBlock(blockchain, blocks, SIGNER_A)
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_C, true])

    assert.deepEqual(
      (blockchain.consensus as CliqueConsensus).cliqueActiveSigners(
        blocks[blocks.length - 1].header.number + BigInt(1),
      ),
      [SIGNER_A.address, SIGNER_B.address, SIGNER_C.address, SIGNER_D.address],
    )
  })

  it('Clique Voting: Deauthorizations are counted once per signer per target', async () => {
    const { blocks, blockchain } = await initWithSigners([SIGNER_A, SIGNER_B])
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_B, false])
    await addNextBlock(blockchain, blocks, SIGNER_B)
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_B, false])
    await addNextBlock(blockchain, blocks, SIGNER_B)
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_B, false])

    assert.deepEqual(
      (blockchain.consensus as CliqueConsensus).cliqueActiveSigners(
        blocks[blocks.length - 1].header.number + BigInt(1),
      ),
      [SIGNER_A.address, SIGNER_B.address],
    )
  })

  it('Clique Voting: Deauthorizing multiple accounts concurrently is permitted', async () => {
    const { blocks, blockchain } = await initWithSigners([SIGNER_A, SIGNER_B, SIGNER_C, SIGNER_D])
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_C, false])
    await addNextBlock(blockchain, blocks, SIGNER_B)
    await addNextBlock(blockchain, blocks, SIGNER_C)
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_D, false])
    await addNextBlock(blockchain, blocks, SIGNER_B)
    await addNextBlock(blockchain, blocks, SIGNER_C)
    await addNextBlock(blockchain, blocks, SIGNER_A)
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_D, false])
    await addNextBlock(blockchain, blocks, SIGNER_C, [SIGNER_D, false])
    await addNextBlock(blockchain, blocks, SIGNER_A)
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_C, false])

    assert.deepEqual(
      (blockchain.consensus as CliqueConsensus).cliqueActiveSigners(
        blocks[blocks.length - 1].header.number + BigInt(1),
      ),
      [SIGNER_A.address, SIGNER_B.address],
    )
  })

  it('Clique Voting: Votes from deauthorized signers are discarded immediately', async () => {
    const { blocks, blockchain } = await initWithSigners([SIGNER_A, SIGNER_B, SIGNER_C])
    await addNextBlock(blockchain, blocks, SIGNER_C, [SIGNER_B, false])
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_C, false])
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_C, false])
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_B, false])

    assert.deepEqual(
      (blockchain.consensus as CliqueConsensus).cliqueActiveSigners(
        blocks[blocks.length - 1].header.number + BigInt(1),
      ),
      [SIGNER_A.address, SIGNER_B.address],
      'deauthorized votes',
    )
  })

  it('Clique Voting: Votes from deauthorized signers are discarded immediately', async () => {
    const { blocks, blockchain } = await initWithSigners([SIGNER_A, SIGNER_B, SIGNER_C])
    await addNextBlock(blockchain, blocks, SIGNER_C, [SIGNER_D, true])
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_C, false])
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_C, false])
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_D, true])

    assert.deepEqual(
      (blockchain.consensus as CliqueConsensus).cliqueActiveSigners(
        blocks[blocks.length - 1].header.number + BigInt(1),
      ),
      [SIGNER_A.address, SIGNER_B.address],
      'auth votes',
    )
  })

  it('Clique Voting: Changes reaching consensus out of bounds (via a deauthorization) execute on touch', async () => {
    const { blocks, blockchain } = await initWithSigners([SIGNER_A, SIGNER_B, SIGNER_C, SIGNER_D])
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_C, false])
    await addNextBlock(blockchain, blocks, SIGNER_B)
    await addNextBlock(blockchain, blocks, SIGNER_C)
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_D, false])
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_C, false])
    await addNextBlock(blockchain, blocks, SIGNER_C)
    await addNextBlock(blockchain, blocks, SIGNER_A)
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_D, false])
    await addNextBlock(blockchain, blocks, SIGNER_C, [SIGNER_D, false])
    await addNextBlock(blockchain, blocks, SIGNER_A)
    await addNextBlock(blockchain, blocks, SIGNER_C, [SIGNER_C, true])

    assert.deepEqual(
      (blockchain.consensus as CliqueConsensus).cliqueActiveSigners(
        blocks[blocks.length - 1].header.number + BigInt(1),
      ),
      [SIGNER_A.address, SIGNER_B.address],
    )
  })

  it('Clique Voting: Changes reaching consensus out of bounds (via a deauthorization) may go out of consensus on first touch', async () => {
    const { blocks, blockchain } = await initWithSigners([SIGNER_A, SIGNER_B, SIGNER_C, SIGNER_D])
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_C, false])
    await addNextBlock(blockchain, blocks, SIGNER_B)
    await addNextBlock(blockchain, blocks, SIGNER_C)
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_D, false])
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_C, false])
    await addNextBlock(blockchain, blocks, SIGNER_C)
    await addNextBlock(blockchain, blocks, SIGNER_A)
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_D, false])
    await addNextBlock(blockchain, blocks, SIGNER_C, [SIGNER_D, false])
    await addNextBlock(blockchain, blocks, SIGNER_A)
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_C, true])

    assert.deepEqual(
      (blockchain.consensus as CliqueConsensus).cliqueActiveSigners(
        blocks[blocks.length - 1].header.number + BigInt(1),
      ),
      [SIGNER_A.address, SIGNER_B.address, SIGNER_C.address],
    )
  })

  it("Clique Voting: Ensure that pending votes don't survive authorization status changes", async () => {
    // This corner case can only appear if a signer is quickly added, removed
    // and then re-added (or the inverse), while one of the original voters
    // dropped. If a past vote is left cached in the system somewhere, this
    // will interfere with the final signer outcome.
    const { blocks, blockchain } = await initWithSigners([
      SIGNER_A,
      SIGNER_B,
      SIGNER_C,
      SIGNER_D,
      SIGNER_E,
    ])
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_F, true]) // Authorize SIGNER_F, 3 votes needed
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_F, true])
    await addNextBlock(blockchain, blocks, SIGNER_C, [SIGNER_F, true])
    await addNextBlock(blockchain, blocks, SIGNER_D, [SIGNER_F, false]) // Deauthorize SIGNER_F, 4 votes needed (leave SIGNER_A's previous vote "unchanged")
    await addNextBlock(blockchain, blocks, SIGNER_E, [SIGNER_F, false])
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_F, false])
    await addNextBlock(blockchain, blocks, SIGNER_C, [SIGNER_F, false])
    await addNextBlock(blockchain, blocks, SIGNER_D, [SIGNER_F, true]) // Almost authorize SIGNER_F, 2/3 votes needed
    await addNextBlock(blockchain, blocks, SIGNER_E, [SIGNER_F, true])
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_A, false]) // Deauthorize SIGNER_A, 3 votes needed
    await addNextBlock(blockchain, blocks, SIGNER_C, [SIGNER_A, false])
    await addNextBlock(blockchain, blocks, SIGNER_D, [SIGNER_A, false])
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_F, true]) // Finish authorizing SIGNER_F, 3/3 votes needed

    assert.deepEqual(
      (blockchain.consensus as CliqueConsensus).cliqueActiveSigners(
        blocks[blocks.length - 1].header.number + BigInt(1),
      ),
      [SIGNER_B.address, SIGNER_C.address, SIGNER_D.address, SIGNER_E.address, SIGNER_F.address],
    )
  })

  it('Clique Voting: Epoch transitions reset all votes to allow chain checkpointing', async () => {
    const common = cliqueCommon(3)
    const { blocks, blockchain } = await initWithSigners([SIGNER_A, SIGNER_B], common)
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_C, true], undefined, common)
    await addNextBlock(blockchain, blocks, SIGNER_B, undefined, undefined, common)
    await addNextBlock(blockchain, blocks, SIGNER_A, undefined, [SIGNER_A, SIGNER_B], common)
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_C, true], undefined, common)

    assert.deepEqual(
      (blockchain.consensus as CliqueConsensus).cliqueActiveSigners(
        blocks[blocks.length - 1].header.number + BigInt(1),
      ),
      [SIGNER_A.address, SIGNER_B.address],
    )
  })

  it('Clique Voting: An unauthorized signer should not be able to sign blocks', async () => {
    const { blocks, blockchain } = await initWithSigners([SIGNER_A])
    await addNextBlock(blockchain, blocks, SIGNER_A)
    try {
      await addNextBlock(blockchain, blocks, SIGNER_B)
      assert.fail('should throw error')
    } catch (error: any) {
      assert.isTrue(
        error.message.includes('invalid PoA block signature (clique)'),
        'correct error thrown',
      )
    }
  })

  it('Clique Voting: An authorized signer that signed recently should not be able to sign again', async () => {
    const { blocks, blockchain } = await initWithSigners([SIGNER_A, SIGNER_B])
    await addNextBlock(blockchain, blocks, SIGNER_A)
    try {
      await addNextBlock(blockchain, blocks, SIGNER_A)
      assert.fail('should throw error')
    } catch (error: any) {
      assert.isTrue(error.message.includes('recently signed'), 'correct error thrown')
    }
  })

  it('Clique Voting: Recent signatures should not reset on checkpoint blocks imported in a batch', async () => {
    const common = cliqueCommon(3)
    const { blocks, blockchain } = await initWithSigners([SIGNER_A, SIGNER_B, SIGNER_C], common)
    await addNextBlock(blockchain, blocks, SIGNER_A, undefined, undefined, common)
    await addNextBlock(blockchain, blocks, SIGNER_B, undefined, undefined, common)
    await addNextBlock(
      blockchain,
      blocks,
      SIGNER_A,
      undefined,
      [SIGNER_A, SIGNER_B, SIGNER_C],
      common,
    )
    try {
      await addNextBlock(blockchain, blocks, SIGNER_A, undefined, undefined, common)
      assert.fail('should throw error')
    } catch (error: any) {
      assert.isTrue(error.message.includes('recently signed'), 'correct error thrown')
    }
  })

  it('cliqueSignerInTurn() -> should work as expected', async () => {
    const { blocks, blockchain } = await initWithSigners([SIGNER_A, SIGNER_B, SIGNER_C])
    // block 1: SIGNER_B, next signer: SIGNER_C
    await addNextBlock(blockchain, blocks, SIGNER_B)
    assert.isFalse(
      await (blockchain.consensus as CliqueConsensus).cliqueSignerInTurn(
        SIGNER_A.address,
        blocks[blocks.length - 1].header.number,
      ),
    )
    assert.isFalse(
      await (blockchain.consensus as CliqueConsensus).cliqueSignerInTurn(
        SIGNER_B.address,
        blocks[blocks.length - 1].header.number,
      ),
    )
    assert.isTrue(
      await (blockchain.consensus as CliqueConsensus).cliqueSignerInTurn(
        SIGNER_C.address,
        blocks[blocks.length - 1].header.number,
      ),
    )
    // block 2: SIGNER_C, next signer: SIGNER_A
    await addNextBlock(blockchain, blocks, SIGNER_C)
    assert.isTrue(
      await (blockchain.consensus as CliqueConsensus).cliqueSignerInTurn(
        SIGNER_A.address,
        blocks[blocks.length - 1].header.number,
      ),
    )
    assert.isFalse(
      await (blockchain.consensus as CliqueConsensus).cliqueSignerInTurn(
        SIGNER_B.address,
        blocks[blocks.length - 1].header.number,
      ),
    )
    assert.isFalse(
      await (blockchain.consensus as CliqueConsensus).cliqueSignerInTurn(
        SIGNER_C.address,
        blocks[blocks.length - 1].header.number,
      ),
    )
    // block 3: SIGNER_A, next signer: SIGNER_B
    await addNextBlock(blockchain, blocks, SIGNER_A)
    assert.isFalse(
      await (blockchain.consensus as CliqueConsensus).cliqueSignerInTurn(
        SIGNER_A.address,
        blocks[blocks.length - 1].header.number,
      ),
    )
    assert.isTrue(
      await (blockchain.consensus as CliqueConsensus).cliqueSignerInTurn(
        SIGNER_B.address,
        blocks[blocks.length - 1].header.number,
      ),
    )
    assert.isFalse(
      await (blockchain.consensus as CliqueConsensus).cliqueSignerInTurn(
        SIGNER_C.address,
        blocks[blocks.length - 1].header.number,
      ),
    )
    // block 4: SIGNER_B, next signer: SIGNER_C
    await addNextBlock(blockchain, blocks, SIGNER_B)
    assert.isFalse(
      await (blockchain.consensus as CliqueConsensus).cliqueSignerInTurn(
        SIGNER_A.address,
        blocks[blocks.length - 1].header.number,
      ),
    )
    assert.isFalse(
      await (blockchain.consensus as CliqueConsensus).cliqueSignerInTurn(
        SIGNER_B.address,
        blocks[blocks.length - 1].header.number,
      ),
    )
    assert.isTrue(
      await (blockchain.consensus as CliqueConsensus).cliqueSignerInTurn(
        SIGNER_C.address,
        blocks[blocks.length - 1].header.number,
      ),
    )
  })
})

describe('Clique: Redundant votes', () => {
  describe.each([false, true])('reload after voting: %s', (reopen) => {
    const cases: {
      name: string
      vote?: [Signer, boolean]
      expected: Signer[]
      nextSigner: Signer
    }[] = [
      { name: 'no vote', expected: [SIGNER_A], nextSigner: SIGNER_A },
      {
        name: 'redundant authorization',
        vote: [SIGNER_A, true],
        expected: [SIGNER_A],
        nextSigner: SIGNER_A,
      },
      {
        name: 'redundant removal',
        vote: [SIGNER_B, false],
        expected: [SIGNER_A],
        nextSigner: SIGNER_A,
      },
      {
        name: 'valid authorization',
        vote: [SIGNER_B, true],
        expected: [SIGNER_A, SIGNER_B],
        nextSigner: SIGNER_B,
      },
    ]

    it.each(cases)(
      'continues producing blocks after $name',
      async ({ vote, expected, nextSigner }) => {
        const initial = await initWithSigners([SIGNER_A])
        const { blocks } = initial
        let { blockchain } = initial
        await addNextBlock(blockchain, blocks, SIGNER_A, vote)
        if (reopen) blockchain = await reload(blockchain)

        const expectedAddresses = expected.map((signer) => signer.address)
        assert.deepEqual(
          (blockchain.consensus as CliqueConsensus).cliqueActiveSigners(2n),
          expectedAddresses,
        )
        const second = await addNextBlock(blockchain, blocks, nextSigner)
        assert.strictEqual(second.header.number, 2n)
        assert.deepEqual((await blockchain.getCanonicalHeadBlock()).hash(), second.hash())
        assert.deepEqual(
          (blockchain.consensus as CliqueConsensus).cliqueActiveSigners(3n),
          expectedAddresses,
        )
      },
    )

    it.each([
      { name: 'A', beneficiary: SIGNER_A },
      { name: 'B', beneficiary: SIGNER_B },
    ])('ignores a majority authorizing existing signer $name', async ({ beneficiary }) => {
      const initial = await initWithSigners([SIGNER_A, SIGNER_B])
      const { blocks } = initial
      let { blockchain } = initial
      await addNextBlock(blockchain, blocks, SIGNER_A, [beneficiary, true])
      await addNextBlock(blockchain, blocks, SIGNER_B, [beneficiary, true])
      if (reopen) blockchain = await reload(blockchain)

      assert.deepEqual((blockchain.consensus as CliqueConsensus).cliqueActiveSigners(3n), [
        SIGNER_A.address,
        SIGNER_B.address,
      ])
      await addNextBlock(blockchain, blocks, SIGNER_A)

      // A real membership change must still work after the redundant votes.
      await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_C, true])
      await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_C, true])
      assert.deepEqual((blockchain.consensus as CliqueConsensus).cliqueActiveSigners(6n), [
        SIGNER_A.address,
        SIGNER_B.address,
        SIGNER_C.address,
      ])
    })
  })

  it('preserves the signer list across an epoch after repeated redundant authorizations', async () => {
    const common = cliqueCommon(3)
    const { blocks, blockchain } = await initWithSigners([SIGNER_A], common)
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_A, true], undefined, common)
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_A, true], undefined, common)
    await addNextBlock(blockchain, blocks, SIGNER_A, undefined, [SIGNER_A], common)
    const fourth = await addNextBlock(blockchain, blocks, SIGNER_A, undefined, undefined, common)

    assert.strictEqual(fourth.header.number, 4n)
    assert.deepEqual((blockchain.consensus as CliqueConsensus).cliqueActiveSigners(5n), [
      SIGNER_A.address,
    ])
  })
})

describe('clique: reorgs', () => {
  it('rebuilds only the retained window of snapshots during head recovery', async () => {
    const { blockchain, blocks } = await initWithSigners([SIGNER_A])
    for (let n = 0; n < 6; n++) await addNextBlock(blockchain, blocks, SIGNER_A)
    const consensus = blockchain.consensus as CliqueConsensus
    consensus['CLIQUE_SIGNER_HISTORY_BLOCK_LIMIT'] = 2
    for (const block of blocks.slice(1)) consensus._cliqueSnapshots.delete(bytesToHex(block.hash()))
    assert.isDefined(await consensus['_reconstructSnapshot'](blocks[6].header))
    assert.deepEqual(
      Array.from(consensus._cliqueSnapshots.values(), (snapshot) => snapshot.blockNumber),
      [0n, 5n, 6n],
    )
  })

  it('validates a signer authorized only on the side branch', async () => {
    const { blockchain, blocks } = await initWithSigners([SIGNER_A])
    const side = await initWithSigners([SIGNER_A])
    for (let n = 0; n < 5; n++) await addNextBlock(blockchain, blocks, SIGNER_A)
    await addNextBlock(side.blockchain, side.blocks, SIGNER_A, [SIGNER_B, true])
    await addNextBlock(side.blockchain, side.blocks, SIGNER_B)
    for (const block of side.blocks.slice(1)) await blockchain.putBlock(block)
    assert.deepEqual((await blockchain.getCanonicalHeadHeader()).hash(), blocks[5].hash())
    assert.deepEqual((blockchain.consensus as CliqueConsensus).cliqueActiveSigners(6n), [
      SIGNER_A.address,
    ])
  })

  it('Two signers, voting to add one other signer, then reorg and revoke this addition', async () => {
    const { blocks, blockchain } = await initWithSigners([SIGNER_A, SIGNER_B])
    const genesis = blocks[0]
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_C, true])
    const headBlockNotForked = await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_C, true])
    assert.deepEqual(
      (blockchain.consensus as CliqueConsensus).cliqueActiveSigners(
        blocks[blocks.length - 1].header.number + BigInt(1),
      ),
      [SIGNER_A.address, SIGNER_B.address, SIGNER_C.address],
      'address SIGNER_C added to signers',
    )
    assert.deepEqual((await blockchain.getCanonicalHeadBlock()).hash(), headBlockNotForked.hash())
    await addNextBlockReorg(blockchain, blocks, genesis, SIGNER_B)
    const headBlock = await addNextBlock(blockchain, blocks, SIGNER_A)
    assert.deepEqual((await blockchain.getCanonicalHeadBlock()).hash(), headBlock.hash())
    await addNextBlock(blockchain, blocks, SIGNER_B)
    await addNextBlock(blockchain, blocks, SIGNER_A)

    assert.deepEqual(
      (blockchain.consensus as CliqueConsensus).cliqueActiveSigners(
        blocks[blocks.length - 1].header.number + BigInt(1),
      ),
      [SIGNER_A.address, SIGNER_B.address],
      'address SIGNER_C not added to signers',
    )
  })

  it('Clique reorg: discarded votes from old branch at commonAncestor + 1 must not count towards consensus', async () => {
    // 3 initial signers: A, B, C. Limit = 2.
    const { blocks, blockchain } = await initWithSigners([SIGNER_A, SIGNER_B, SIGNER_C])
    const genesis = blocks[0]

    // Old branch: block 1 by A votes to AUTH D (difficulty = 1 because not in turn)
    const old1 = getBlock(blockchain, genesis, SIGNER_A, [SIGNER_D, true])
    await blockchain.putBlock(old1)
    assert.strictEqual(old1.header.difficulty, 1n)

    // New branch: block 1 by B (difficulty = 2 because in turn), no vote -> triggers reorg
    const new1 = getBlock(blockchain, genesis, SIGNER_B)
    await blockchain.putBlock(new1)
    assert.strictEqual(new1.header.difficulty, 2n)
    assert.deepEqual((await blockchain.getCanonicalHeadBlock()).hash(), new1.hash())

    // Votes must be cleared on reorg
    const consensus = blockchain.consensus as CliqueConsensus
    assert.strictEqual(consensus._cliqueLatestVotes.length, 0, 'old branch votes must be cleared')

    // Block 2 on new branch by C votes to AUTH D. Since old vote was cleared, D only has 1 vote, limit is 2.
    const new2 = getBlock(blockchain, new1, SIGNER_C, [SIGNER_D, true])
    await blockchain.putBlock(new2)
    assert.isFalse(
      consensus.cliqueActiveSigners(3n).some((s) => s.equals(SIGNER_D.address)),
      'D must not be authorized with only 1 vote on the canonical branch',
    )
  })
})

describe('Clique: Side branch recent signatures', () => {
  it('Clique: rejects recently signed blocks on side branch', async () => {
    // 3 signers: A, B, C. Limit = 2. No signer can sign twice consecutively.
    const { blocks, blockchain } = await initWithSigners([SIGNER_A, SIGNER_B, SIGNER_C])

    // Canonical chain: block 1 (B), block 2 (C), block 3 (A), block 4 (B)
    const b1 = await addNextBlock(blockchain, blocks, SIGNER_B)
    await addNextBlock(blockchain, blocks, SIGNER_C)
    await addNextBlock(blockchain, blocks, SIGNER_A)
    await addNextBlock(blockchain, blocks, SIGNER_B)
    assert.strictEqual((await blockchain.getCanonicalHeadHeader()).number, 4n)

    // Side branch from block 1: block 2' signed by SIGNER_C
    const side2 = getBlock(blockchain, b1, SIGNER_C)
    await blockchain.putBlock(side2)

    // Consecutive block 3' on side branch signed AGAIN by SIGNER_C -> must be rejected as 'recently signed'
    const side3 = getBlock(blockchain, side2, SIGNER_C)
    await expect(blockchain.putBlock(side3)).rejects.toThrow(/recently signed/)
  })
})

describe('Clique: Vote withdrawal', () => {
  it('Clique Voting: An authorized vote withdrawn via a DROP vote must not count towards consensus', async () => {
    const { blocks, blockchain } = await initWithSigners([SIGNER_A, SIGNER_B, SIGNER_C, SIGNER_E])
    const consensus = blockchain.consensus as CliqueConsensus

    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_D, true]) // A: AUTH D
    await addNextBlock(blockchain, blocks, SIGNER_B)
    await addNextBlock(blockchain, blocks, SIGNER_C)
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_D, false]) // A: DROP D (withdraws)
    await addNextBlock(blockchain, blocks, SIGNER_E)
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_D, true]) // B: AUTH D (1 vote)
    await addNextBlock(blockchain, blocks, SIGNER_C, [SIGNER_D, true]) // C: AUTH D (2 votes, limit is 3)

    const active = consensus.cliqueActiveSigners(blocks[blocks.length - 1].header.number + 1n)
    assert.isFalse(
      active.some((s) => s.equals(SIGNER_D.address)),
      'D must not be authorized',
    )
  })

  it('Clique Voting: A drop vote withdrawn via an AUTH vote must not count towards consensus', async () => {
    const { blocks, blockchain } = await initWithSigners([SIGNER_A, SIGNER_B, SIGNER_C, SIGNER_D])
    const consensus = blockchain.consensus as CliqueConsensus

    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_D, false]) // A: DROP D
    await addNextBlock(blockchain, blocks, SIGNER_B)
    await addNextBlock(blockchain, blocks, SIGNER_C)
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_D, true]) // A: AUTH D (withdraws)
    await addNextBlock(blockchain, blocks, SIGNER_D)
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_D, false]) // B: DROP D (1 vote)
    await addNextBlock(blockchain, blocks, SIGNER_C, [SIGNER_D, false]) // C: DROP D (2 votes, limit is 3)

    const active = consensus.cliqueActiveSigners(blocks[blocks.length - 1].header.number + 1n)
    assert.isTrue(
      active.some((s) => s.equals(SIGNER_D.address)),
      'D must remain an active signer',
    )
  })

  it('Clique Voting: Subsequent votes reaching true majority after a withdrawal must succeed', async () => {
    const { blocks, blockchain } = await initWithSigners([SIGNER_A, SIGNER_B, SIGNER_C, SIGNER_E])
    const consensus = blockchain.consensus as CliqueConsensus

    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_D, true])
    await addNextBlock(blockchain, blocks, SIGNER_B)
    await addNextBlock(blockchain, blocks, SIGNER_C)
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_D, false]) // withdraw
    await addNextBlock(blockchain, blocks, SIGNER_E)
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_D, true]) // 1
    await addNextBlock(blockchain, blocks, SIGNER_C, [SIGNER_D, true]) // 2
    await addNextBlock(blockchain, blocks, SIGNER_E, [SIGNER_D, true]) // 3 (reaches limit 3)

    const active = consensus.cliqueActiveSigners(blocks[blocks.length - 1].header.number + 1n)
    assert.isTrue(
      active.some((s) => s.equals(SIGNER_D.address)),
      'D must be authorized with true majority',
    )
  })

  it('Clique Voting: Vote uncast followed by reorg restores prior valid vote', async () => {
    // 3 initial signers: A, B, C. Limit = 2.
    const { blocks, blockchain } = await initWithSigners([SIGNER_A, SIGNER_B, SIGNER_C])
    const genesis = blocks[0]

    // Block 1 (B): votes AUTH D
    const b1 = getBlock(blockchain, genesis, SIGNER_B, [SIGNER_D, true])
    await blockchain.putBlock(b1)
    blocks.push(b1)

    // Block 2 (C): normal block
    const b2 = getBlock(blockchain, b1, SIGNER_C)
    await blockchain.putBlock(b2)
    blocks.push(b2)

    // Block 3 (B on old branch): votes DROP D (withdraws/uncasts AUTH D)
    const old3 = getBlock(blockchain, b2, SIGNER_B, [SIGNER_D, false])
    await blockchain.putBlock(old3)

    const consensus = blockchain.consensus as CliqueConsensus
    // At old3, B's AUTH vote on D was uncast
    assert.isFalse(
      consensus._cliqueLatestVotes.some(
        (v) => v[1][0].equals(SIGNER_B.address) && v[1][1].equals(SIGNER_D.address),
      ),
      'B vote on D was withdrawn at block 3',
    )

    // New branch from b2: Block 3 (A): in-turn block (diff=2) with no vote -> reorgs out old3
    const new3 = getBlock(blockchain, b2, SIGNER_A)
    await blockchain.putBlock(new3)
    assert.strictEqual(new3.header.difficulty, 2n)
    assert.deepEqual((await blockchain.getCanonicalHeadBlock()).hash(), new3.hash())

    // B's AUTH D vote from block 1 must be restored upon reorg to common ancestor b2!
    const restoredVoteFromB = consensus._cliqueLatestVotes.some(
      (v) => v[1][0].equals(SIGNER_B.address) && v[1][1].equals(SIGNER_D.address),
    )
    assert.isTrue(restoredVoteFromB, 'B vote AUTH D from block 1 must be restored after reorg')

    // Block 4 on new branch (C): votes AUTH D
    const new4 = getBlock(blockchain, new3, SIGNER_C, [SIGNER_D, true])
    await blockchain.putBlock(new4)

    // Since B's vote was restored (1) and C voted AUTH D (1), D reaches limit 2 and is authorized!
    const activeSigners = consensus.cliqueActiveSigners(5n)
    assert.isTrue(
      activeSigners.some((s) => s.equals(SIGNER_D.address)),
      'D must be authorized because prior vote by B was restored upon reorg',
    )
  })

  it('Clique Voting: Vote uncast followed by restart and reorg restores prior valid vote', async () => {
    // 3 signers: A, B, C. Limit is 2.
    const { blocks, blockchain: initialBlockchain } = await initWithSigners([
      SIGNER_A,
      SIGNER_B,
      SIGNER_C,
    ])
    let blockchain = initialBlockchain
    const genesis = blocks[0]

    // Block 1 (B): votes AUTH D
    const b1 = getBlock(blockchain, genesis, SIGNER_B, [SIGNER_D, true])
    await blockchain.putBlock(b1)
    blocks.push(b1)

    // Block 2 (C): normal block
    const b2 = getBlock(blockchain, b1, SIGNER_C)
    await blockchain.putBlock(b2)
    blocks.push(b2)

    // Block 3 (B on old branch): votes DROP D (withdraws/uncasts AUTH D)
    const old3 = getBlock(blockchain, b2, SIGNER_B, [SIGNER_D, false])
    await blockchain.putBlock(old3)

    let consensus = blockchain.consensus as CliqueConsensus
    assert.isFalse(
      consensus._cliqueLatestVotes.some(
        (v) => v[1][0].equals(SIGNER_B.address) && v[1][1].equals(SIGNER_D.address),
      ),
      'B vote on D was withdrawn at block 3',
    )

    // Simulate restart/reload of blockchain from DB
    blockchain = await reload(blockchain)
    consensus = blockchain.consensus as CliqueConsensus

    // New branch from b2: Block 3 (A): in-turn block (diff=2) with no vote -> reorgs out old3
    const new3 = getBlock(blockchain, b2, SIGNER_A)
    await blockchain.putBlock(new3)
    assert.strictEqual(new3.header.difficulty, 2n)
    assert.deepEqual((await blockchain.getCanonicalHeadBlock()).hash(), new3.hash())

    // B's AUTH D vote from block 1 must be restored upon reorg to common ancestor b2 even after restart!
    const restoredVoteFromB = consensus._cliqueLatestVotes.some(
      (v) => v[1][0].equals(SIGNER_B.address) && v[1][1].equals(SIGNER_D.address),
    )
    assert.isTrue(
      restoredVoteFromB,
      'B vote AUTH D from block 1 must be restored after restart and reorg',
    )

    // Block 4 on new branch (C): votes AUTH D
    const new4 = getBlock(blockchain, new3, SIGNER_C, [SIGNER_D, true])
    await blockchain.putBlock(new4)

    // Since B's vote was restored (1) and C voted AUTH D (1), D reaches limit 2 and is authorized!
    const activeSigners = consensus.cliqueActiveSigners(5n)
    assert.isTrue(
      activeSigners.some((s) => s.equals(SIGNER_D.address)),
      'D must be authorized because prior vote by B was restored upon reorg after restart',
    )
  })
})

describe('Clique: DB votes persistence across reload', () => {
  it('Clique Voting: Removed signer votes must not resurrect after reloading blockchain from DB', async () => {
    const { blocks, blockchain: initialBlockchain } = await initWithSigners([
      SIGNER_A,
      SIGNER_B,
      SIGNER_C,
      SIGNER_D,
      SIGNER_E,
    ])
    let blockchain = initialBlockchain
    let consensus = blockchain.consensus as CliqueConsensus

    // A proposes to AUTH F
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_F, true])
    // B, C, D vote to DROP A (3 votes >= limit 3, A is dropped)
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_A, false])
    await addNextBlock(blockchain, blocks, SIGNER_C, [SIGNER_A, false])
    await addNextBlock(blockchain, blocks, SIGNER_D, [SIGNER_A, false])

    // Reload blockchain from DB
    blockchain = await reload(blockchain)
    consensus = blockchain.consensus as CliqueConsensus

    const restoredVotes = (consensus as any)._cliqueLatestVotes
    const hasVoteFromA = restoredVotes.some((v: any) => v[1][0].equals(SIGNER_A.address))
    assert.isFalse(hasVoteFromA, 'Votes from removed signer A must not resurrect!')

    // B and C vote to AUTH F (only 2 votes, limit is now 3 for 4 signers)
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_F, true])
    await addNextBlock(blockchain, blocks, SIGNER_C, [SIGNER_F, true])

    const activeSigners = consensus.cliqueActiveSigners(
      blocks[blocks.length - 1].header.number + 1n,
    )
    assert.isFalse(
      activeSigners.some((s) => s.equals(SIGNER_F.address)),
      'F must not be authorized',
    )
  })

  it('Clique Voting: Discarded votes for authorized candidate must not resurrect after reload', async () => {
    const { blocks, blockchain: initialBlockchain } = await initWithSigners([
      SIGNER_A,
      SIGNER_B,
      SIGNER_C,
    ])
    let blockchain = initialBlockchain
    let consensus = blockchain.consensus as CliqueConsensus

    // A and B vote to AUTH D (2/3 majority, D is authorized)
    await addNextBlock(blockchain, blocks, SIGNER_A, [SIGNER_D, true])
    await addNextBlock(blockchain, blocks, SIGNER_B, [SIGNER_D, true])

    blockchain = await reload(blockchain)
    consensus = blockchain.consensus as CliqueConsensus

    const restoredVotes = (consensus as any)._cliqueLatestVotes
    const hasVoteForD = restoredVotes.some((v: any) => v[1][1].equals(SIGNER_D.address))
    assert.isFalse(hasVoteForD, 'Pending votes for authorized signer D must be discarded from DB!')
  })

  it('propagates ancestor lookup errors instead of failing open in cliqueCheckRecentlySigned', async () => {
    const { blocks, blockchain } = await initWithSigners([SIGNER_A, SIGNER_B, SIGNER_C])
    await addNextBlock(blockchain, blocks, SIGNER_A)

    const consensus = blockchain.consensus as CliqueConsensus
    const block2 = getBlock(blockchain, blocks[1], SIGNER_A)
    const getHeaderSpy = vi
      .spyOn(blockchain.dbManager, 'getHeader')
      .mockRejectedValueOnce(new Error('db read failure'))

    try {
      await consensus.validateConsensus(block2)
      assert.fail('expected validateConsensus to propagate ancestor lookup failure')
    } catch (error) {
      assert.include((error as Error).message, 'db read failure')
    } finally {
      getHeaderSpy.mockRestore()
    }
  })

  it('serializes concurrent _prepareConsensusUpdate calls without clobbering pending DB ops', async () => {
    const { blockchain } = await initWithSigners([SIGNER_A, SIGNER_B, SIGNER_C])
    const consensus = blockchain.consensus as CliqueConsensus

    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const events: string[] = []

    const firstPromise = (consensus as any)._prepareConsensusUpdate(async () => {
      events.push('first:start')
      ;(consensus as any)._pendingDBOps.set('k1', { type: 'put', key: 'k1', value: 'v1' })
      await firstGate
      ;(consensus as any)._pendingDBOps.set('k1b', { type: 'put', key: 'k1b', value: 'v1b' })
      events.push('first:end')
    })

    const secondPromise = (consensus as any)._prepareConsensusUpdate(async () => {
      events.push('second:start')
      ;(consensus as any)._pendingDBOps.set('k2', { type: 'put', key: 'k2', value: 'v2' })
      events.push('second:end')
    })

    await Promise.resolve()
    releaseFirst()

    const [first, second] = await Promise.all([firstPromise, secondPromise])
    assert.deepEqual(events, ['first:start', 'first:end', 'second:start', 'second:end'])
    assert.deepEqual(
      first.dbOps.map((op: { key: string }) => op.key),
      ['k1', 'k1b'],
    )
    assert.deepEqual(
      second.dbOps.map((op: { key: string }) => op.key),
      ['k2'],
    )
  })

  it('does not deadlock when public setup() and putBlock() run concurrently', async () => {
    const { blocks, blockchain } = await initWithSigners([SIGNER_A])
    const consensus = blockchain.consensus as CliqueConsensus
    const block1 = getBlock(blockchain, blocks[0], SIGNER_A)

    let setupEntered!: () => void
    let resumeSetup!: () => void
    const enteredPromise = new Promise<void>((resolve) => {
      setupEntered = resolve
    })
    const resumePromise = new Promise<void>((resolve) => {
      resumeSetup = resolve
    })

    const origSnapshots = (consensus as any).getCliqueSnapshots.bind(consensus)
    const snapshotsSpy = vi
      .spyOn(consensus as any, 'getCliqueSnapshots')
      .mockImplementationOnce(async () => {
        const snapshots = await origSnapshots()
        setupEntered()
        await resumePromise
        return snapshots
      })

    try {
      const setupPromise = consensus.setup({ blockchain })
      await enteredPromise
      const putPromise = blockchain.putBlock(block1)
      await Promise.resolve()
      resumeSetup()

      await Promise.all([setupPromise, putPromise])
      assert.deepEqual((await blockchain.getCanonicalHeadBlock()).hash(), block1.hash())
    } finally {
      snapshotsSpy.mockRestore()
    }
  })
})
