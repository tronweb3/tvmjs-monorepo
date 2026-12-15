import { rejects } from 'node:assert/strict'

import {
  bigIntToBytes,
  bytesToHex,
  createAccount,
  createAddressFromString,
  hexToBytes,
  setLengthLeft,
} from '@tvmjs/util'
import { TronWeb, utils } from 'tronweb'
import { assert, describe, it, vi } from 'vitest'

import {
  HISTORY_DEPLOYER_ADDRESS,
  HISTORY_STORAGE_ADDRESS,
  HISTORY_STORAGE_CODE,
} from '../../src/core/historyBlockHash.ts'
import { TransactionRejectedError } from '../../src/core/mining.ts'
import { nodeCore } from '../../src/core/nodeAccess.ts'
import { TronNode } from '../../src/node.ts'
import { TronProvider } from '../../src/provider.ts'
import { probeState } from '../stateProbe.ts'

const HISTORY = `41${HISTORY_STORAGE_ADDRESS.toString().slice(2)}`
const word = (height: bigint) => setLengthLeft(bigIntToBytes(height), 32)
const data = (height: bigint) => bytesToHex(word(height)).slice(2)

async function fixture(proposals = [65, 95, 96]) {
  const node = await TronNode.create({ runtime: { common: { activatedProposals: proposals } } })
  const provider = new TronProvider(node)
  const core = nodeCore(node)
  const keys = (await node.admin.accounts()).privateKeys
  const [owner, forwarder] = keys.map((key) =>
    TronWeb.address.toHex(TronWeb.address.fromPrivateKey(key) as string),
  )
  const read = (height: bigint) =>
    provider.request({
      method: 'wallet/triggerconstantcontract',
      params: { owner_address: owner, contract_address: HISTORY, data: data(height) },
    })
  return { node, provider, core, keys, owner, forwarder, read }
}

// Fixed java-tron HistoryBlockHashUtil/ProposalService/Manager regressions.
// javaTronHistory.spec.ts compares captured utility/store results and runtime
// branches; maintenance governance and complete Java blocks are not replayed.
describe('Proposal 95 BlockHashHistory', () => {
  it('installs the exact runtime and metadata, with no deploy transaction or Energy charge', async () => {
    const f = await fixture()
    assert.strictEqual(HISTORY_STORAGE_CODE.length, 83)
    assert.deepEqual(await f.core.getCode(HISTORY_STORAGE_ADDRESS), HISTORY_STORAGE_CODE)
    const metadata = f.core.getContractMeta(HISTORY_STORAGE_ADDRESS)!
    assert.deepInclude(metadata, {
      name: 'BlockHashHistory',
      originAddress: HISTORY_DEPLOYER_ADDRESS,
      consumeUserResourcePercent: 100,
      originEnergyLimit: 0,
      version: 0,
    })
    assert.notProperty(metadata, 'trxHash')
    const account = (await f.core.getAccount(HISTORY_STORAGE_ADDRESS))!
    assert.deepEqual(account.activePermissions, [])
    assert.strictEqual(account.balance, 0n)
    const genesis = f.core.blocks.getByNumber(0n)!
    assert.deepEqual(
      setLengthLeft(await f.core.stateManager.getStorage(HISTORY_STORAGE_ADDRESS, word(0n)), 32),
      hexToBytes(`0x${genesis.blockID}`),
    )
    assert.deepEqual((await f.read(0n)).constant_result, [genesis.blockID])
    assert.strictEqual(f.core.txs.size, 0)
    assert.isEmpty(f.core.head().txs)
    assert.strictEqual(f.core.burnedSun, 0n)
    assert.isFalse(f.core.common.isActivatedEIP(2935))
    assert.isFalse(f.core.common.isActivatedEIP(7709))
    const params = await f.provider.request({ method: 'wallet/getchainparameters' })
    assert.strictEqual(
      params.chainParameter.find((entry) => entry.key === 'getAllowTvmPrague')?.value,
      1,
    )
    await f.node.tre.mine()
    assert.deepEqual((await f.read(1n)).constant_result, [f.core.blocks.getByNumber(1n)!.blockID])
  })

  it('does not install without P95 and rejects activation before the required fork', async () => {
    const f = await fixture([65, 96])
    await f.node.tre.mine()
    assert.isUndefined(await f.core.getAccount(HISTORY_STORAGE_ADDRESS))
    assert.isUndefined(f.core.getContractMeta(HISTORY_STORAGE_ADDRESS))
    assert.deepEqual(f.core['blockHashHistory'], { attempted: false, installed: false })
    const params = await f.provider.request({ method: 'wallet/getchainparameters' })
    assert.strictEqual(
      params.chainParameter.find((entry) => entry.key === 'getAllowTvmPrague')?.value,
      0,
    )
    await rejects(
      TronNode.create({
        runtime: { common: { activatedProposals: [95], forkVersion: '4.8.1.1' } },
      }),
      /Proposal 95 requires java-tron forkVersion 4.8.2 or later/,
    )
    const atFork = await TronNode.create({
      runtime: { common: { activatedProposals: [95], forkVersion: '4.8.2' } },
    })
    assert.deepEqual(await nodeCore(atFork).getCode(HISTORY_STORAGE_ADDRESS), HISTORY_STORAGE_CODE)
  })

  it.each([0, 30])(
    'writes before the tx loop and replays its historical state, interval=%s',
    async (interval) => {
      const f = await fixture()
      // Pass calldata to the fixed address, then return its exact return data.
      await f.node.tre.setAccountCode(
        f.forwarder,
        `3660006000376020600036600073${HISTORY.slice(2)}5afa503d600060003e3d6000f3`,
      )
      await f.node.tre.blockTime(interval)
      try {
        const parent = f.core.head()
        const built = await f.provider.request({
          method: 'wallet/triggersmartcontract',
          params: {
            owner_address: f.owner,
            contract_address: f.forwarder,
            data: data(parent.number),
            fee_limit: 100_000_000,
          },
        })
        const sent = await f.provider.request({
          method: 'wallet/broadcasttransaction',
          params: utils.crypto.signTransaction(f.keys[0], built.transaction!),
        })
        assert.isTrue(sent.result)
        if (interval > 0) {
          const slot = await f.core.stateManager.getStorage(
            HISTORY_STORAGE_ADDRESS,
            word(parent.number),
          )
          assert.isEmpty(slot, 'Admission must not run the next block preamble')
          await f.node.tre.mine()
        }
        const info = await f.provider.request({
          method: 'wallet/gettransactioninfobyid',
          params: { value: built.transaction!.txID },
        })
        assert.strictEqual(info.receipt?.result, 'SUCCESS')
        assert.deepEqual(info.contractResult, [parent.blockID])
        await f.node.tre.mine(2)
        const before = await probeState(f.node)
        const trace = await f.node.debug.traceTransaction(built.transaction!.txID)
        assert.isFalse(trace.failed)
        assert.strictEqual(trace.returnValue, parent.blockID)
        assert.strictEqual(BigInt(trace.gas), info.receipt!.energy_usage_total)
        assert.deepEqual(await probeState(f.node), before)
      } finally {
        await f.node.tre.blockTime(0)
      }
    },
  )

  it('rolls back the per-block hash write when sealing fails and retries it', async () => {
    const f = await fixture()
    const parent = f.core.head()
    const before = await probeState(f.node)
    const spy = vi.spyOn(f.core, 'sealBlock').mockRejectedValueOnce(new Error('P95 seal fault'))
    try {
      await rejects(f.node.tre.mine(), /P95 seal fault/)
    } finally {
      spy.mockRestore()
    }
    assert.deepEqual(await probeState(f.node), before)
    assert.isEmpty(
      await f.core.stateManager.getStorage(HISTORY_STORAGE_ADDRESS, word(parent.number)),
    )
    await f.node.tre.mine()
    assert.deepEqual((await f.read(parent.number)).constant_result, [parent.blockID])
  })

  it('retains the contract window while BLOCKHASH remains limited to 256 blocks', async () => {
    const f = await fixture()
    const parent = f.core.head()
    await f.node.tre.mine(100)
    await f.node.tre.mine(100)
    await f.node.tre.mine(60)
    assert.deepEqual((await f.read(parent.number)).constant_result, [parent.blockID])
    const result = await f.core.vm.tvm.runCode({
      code: hexToBytes(`0x600140`),
      block: f.core.head().block,
    })
    assert.isUndefined(result.exceptionError)
    assert.strictEqual(result.runState!.stack.peek(1)[0], 0n)
    const current = await f.read(f.core.head().number)
    assert.deepEqual(current.constant_result, [''])
    assert.strictEqual(current.result?.message, TronWeb.fromUtf8('REVERT opcode executed').slice(2))
    assert.deepEqual(current.transaction!.ret, [{ ret: 'FAILED' }])
    const badLength = await f.provider.request({
      method: 'wallet/triggerconstantcontract',
      params: {
        owner_address: f.owner,
        contract_address: HISTORY,
        data: '00',
      },
    })
    assert.deepEqual(badLength.constant_result, [''])
    assert.strictEqual(
      badLength.result?.message,
      TronWeb.fromUtf8('REVERT opcode executed').slice(2),
    )
  })

  it('wraps at 8191 and enforces the bytecode read window', async () => {
    const f = await fixture()
    const fakeParent = { ...f.core.head(), number: 8190n, blockID: 'aa'.repeat(32) }
    await f.core.transact(() => f.core['prepareBlockHashHistory'](fakeParent))
    assert.deepEqual(
      await f.core.stateManager.getStorage(HISTORY_STORAGE_ADDRESS, word(8190n)),
      hexToBytes(`0x${'aa'.repeat(32)}`),
    )
    await f.core.transact(() =>
      f.core['prepareBlockHashHistory']({ ...fakeParent, number: 8191n, blockID: 'bb'.repeat(32) }),
    )
    assert.deepEqual(
      await f.core.stateManager.getStorage(HISTORY_STORAGE_ADDRESS, word(0n)),
      hexToBytes(`0x${'bb'.repeat(32)}`),
    )
    // Run the real runtime at block 8192: oldest accepted height is 1.
    const { createBlock } = await import('@tvmjs/block')
    const block = createBlock(
      { header: { number: 8192n, gasLimit: 1_000_000n } },
      { common: f.core.common },
    )
    for (const [height, success] of [
      [0n, false],
      [1n, true],
      [8191n, true],
      [8192n, false],
    ] as const) {
      const result = await f.core.vm.tvm.runCall({
        to: HISTORY_STORAGE_ADDRESS,
        block,
        data: word(height),
        gasLimit: 100_000n,
      })
      assert.strictEqual(result.execResult.exceptionError === undefined, success)
    }
  })

  for (const conflict of ['code', 'metadata', 'account', 'fault'] as const) {
    it(`handles ${conflict} at first installation atomically`, async () => {
      const f = await fixture()
      // Recreate a pre-activation state at the fixed address to exercise the
      // same one-shot install path used by the first block at startup.
      await f.core.stateManager.deleteAccount(HISTORY_STORAGE_ADDRESS)
      f.core.contracts.delete(HISTORY_STORAGE_ADDRESS.toString().slice(2))
      f.core.storageSlots.delete(HISTORY_STORAGE_ADDRESS.toString().slice(2))
      f.core['blockHashHistory'] = { attempted: false, installed: false }
      const original = createAccount({ balance: 123n, asset: { '1000001': 7n } })
      const ownerAccount = (await f.core.getAccount(
        createAddressFromString(`0x${f.owner.slice(2)}`),
      ))!
      original.activePermissions = ownerAccount.activePermissions
      await f.core.stateManager.putAccount(HISTORY_STORAGE_ADDRESS, original)
      const record = f.core['recordFor'](HISTORY_STORAGE_ADDRESS)
      record.acquired = { bandwidth: 11n, energy: 12n }
      record.acquiredLegacy = { bandwidth: 13n, energy: 14n }
      record.delegatedOut = { bandwidth: 15n, energy: 16n }
      record.delegatedLegacyOut = { bandwidth: 17n, energy: 18n }
      if (conflict === 'code')
        await f.core.stateManager.putCode(HISTORY_STORAGE_ADDRESS, hexToBytes('0x600160005500'))
      if (conflict === 'metadata')
        f.core.registerContract(HISTORY_STORAGE_ADDRESS, {
          name: 'foreign',
          bytecode: '',
          consumeUserResourcePercent: 0,
          originEnergyLimit: 0,
        })
      const before = await probeState(f.node)
      const spy =
        conflict === 'fault'
          ? vi
              .spyOn(f.core.stateManager, 'putCode')
              .mockRejectedValueOnce(new Error('P95 install fault'))
          : undefined
      if (spy !== undefined) {
        try {
          await rejects(f.node.tre.mine(), /P95 install fault/)
        } finally {
          spy.mockRestore()
        }
        assert.deepEqual(await probeState(f.node), before)
        assert.deepEqual(f.core['blockHashHistory'], { attempted: false, installed: false })
      }
      await f.node.tre.mine()
      const installed = conflict === 'account' || conflict === 'fault'
      assert.deepEqual(f.core['blockHashHistory'], { attempted: true, installed })
      const account = (await f.core.getAccount(HISTORY_STORAGE_ADDRESS))!
      assert.strictEqual(account.balance, 123n)
      assert.strictEqual(account.asset['1000001'], 7n)
      assert.deepEqual(account.activePermissions, original.activePermissions)
      const after = f.core['recordFor'](HISTORY_STORAGE_ADDRESS)
      assert.deepEqual(after.acquired, installed ? { bandwidth: 0n, energy: 0n } : record.acquired)
      assert.deepEqual(
        after.acquiredLegacy,
        installed ? { bandwidth: 0n, energy: 0n } : record.acquiredLegacy,
      )
      assert.deepEqual(after.delegatedOut, { bandwidth: 15n, energy: 16n })
      assert.deepEqual(after.delegatedLegacyOut, { bandwidth: 17n, energy: 18n })
      if (!installed) {
        assert.isEmpty(
          await f.core.stateManager.getStorage(
            HISTORY_STORAGE_ADDRESS,
            word(f.core.head().number - 1n),
          ),
        )
        // Removing a collision later must not cause installation to retry.
        await f.core.stateManager.putCode(HISTORY_STORAGE_ADDRESS, new Uint8Array())
        f.core.contracts.delete(HISTORY_STORAGE_ADDRESS.toString().slice(2))
        await f.node.tre.mine()
        assert.isFalse(f.core['blockHashHistory'].installed)
      } else {
        assert.deepEqual(await f.core.getCode(HISTORY_STORAGE_ADDRESS), HISTORY_STORAGE_CODE)
        assert.strictEqual(f.core.accountTypeOf(HISTORY_STORAGE_ADDRESS), 'Contract')
      }
    })
  }

  it('rolls back the first installation if sealing fails after all install writes', async () => {
    const f = await fixture()
    await f.core.stateManager.deleteAccount(HISTORY_STORAGE_ADDRESS)
    f.core.contracts.delete(HISTORY_STORAGE_ADDRESS.toString().slice(2))
    f.core.storageSlots.delete(HISTORY_STORAGE_ADDRESS.toString().slice(2))
    f.core['blockHashHistory'] = { attempted: false, installed: false }
    const before = await probeState(f.node)
    const spy = vi
      .spyOn(f.core, 'sealBlock')
      .mockRejectedValueOnce(new Error('First P95 block fault'))
    try {
      await rejects(f.node.tre.mine(), /First P95 block fault/)
    } finally {
      spy.mockRestore()
    }
    assert.deepEqual(await probeState(f.node), before)
    assert.isFalse(f.core.storageSlots.has(HISTORY_STORAGE_ADDRESS.toString().slice(2)))
    await f.node.tre.mine()
    assert.deepEqual(f.core['blockHashHistory'], { attempted: true, installed: true })
    assert.deepEqual((await f.read(f.core.head().number - 1n)).constant_result, [
      f.core.blocks.getByNumber(f.core.head().number - 1n)!.blockID,
    ])
  })

  it('rolls back the preamble when every candidate is rejected and no block is produced', async () => {
    const f = await fixture()
    const before = await probeState(f.node)
    const slots = structuredClone(f.core.storageSlots)
    await f.core['produceBlock'](
      [
        {
          txid: '00'.repeat(32),
          execute: async () => {
            throw new TransactionRejectedError('Expired transaction')
          },
        },
      ],
      { allowEmpty: false },
    )
    assert.deepEqual(await probeState(f.node), before)
    assert.deepEqual(f.core.storageSlots, slots)
  })
})
