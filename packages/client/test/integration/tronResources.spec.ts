import { rejects } from 'node:assert/strict'

import { createAddressFromString } from '@tvmjs/util'
import { TronWeb, utils } from 'tronweb'
import { assert, describe, expectTypeOf, it, vi } from 'vitest'

import { Clock } from '../../src/core/clock.ts'
import { nodeCore } from '../../src/core/nodeAccess.ts'
import { INT64_MAX } from '../../src/intBounds.ts'
import { TronNode } from '../../src/node.ts'
import { TronProvider } from '../../src/provider.ts'
import { startHttpServer } from '../../src/transport/httpServer.ts'
import { createNode } from '../createNode.ts'
import { probeState } from '../stateProbe.ts'

import type { ChainParameters } from '../../src/config.ts'

const NOW = 1_800_000_000_000

async function fixture(enabled = true, chainParameters: Partial<ChainParameters> = {}) {
  const clock = new Clock(() => NOW)
  const node = await createNode(
    {
      chainParameters,
      runtime: { common: { activatedProposals: enabled ? [65, 96, 97] : [65, 96] } },
    },
    clock,
  )
  const provider = new TronProvider(node)
  const core = nodeCore(node)
  const keys = (await node.admin.accounts()).privateKeys
  const [owner, receiver] = keys.map((key) =>
    createAddressFromString(
      `0x${TronWeb.address.toHex(TronWeb.address.fromPrivateKey(key) as string).slice(2)}`,
    ),
  )
  return { node, provider, core, clock, keys, owner, receiver }
}

// Fixed ResourceProcessor/actuator source at 5c449a18; Java capture pending.
describe('Proposal 97 resource execution', () => {
  it('rejects negative staked bandwidth without changing the usage ledger', async () => {
    const f = await fixture()
    const before = f.core.stakedNetUsedOf(f.owner)
    const accepted = await f.core.transact(async () => f.core.consumeStakedNet(f.owner, -1))
    assert.isFalse(accepted)
    assert.strictEqual(f.core.stakedNetUsedOf(f.owner), before)
  })

  it('is opt-in, reports its gate and rejects activation before 4.8.2', async () => {
    for (const enabled of [false, true]) {
      const f = await fixture(enabled)
      const params = await f.provider.request({ method: 'wallet/getchainparameters' })
      assert.strictEqual(
        params.chainParameter.find((entry) => entry.key === 'getAllowHardenResourceCalculation')
          ?.value,
        enabled ? 1 : 0,
      )
    }
    await rejects(
      TronNode.create({
        runtime: { common: { activatedProposals: [97], forkVersion: '4.8.1.1' } },
      }),
      /Proposal 97 requires java-tron forkVersion 4.8.2 or later/,
    )
    const atFork = await TronNode.create({
      runtime: { common: { activatedProposals: [97], forkVersion: '4.8.2' } },
    })
    assert.isTrue(nodeCore(atFork).common.isActivatedProposal(97))
  })

  it.each([false, true])(
    'preserves fractional V2 shares with exact final truncation, P97=%s',
    async (enabled) => {
      const f = await fixture(enabled, { totalNetLimit: 2_000_000 })
      await f.core.transact(() => f.core.freezeV2(f.owner, 1_000_001n, 'BANDWIDTH'))
      const expected = enabled ? 2_000_002n : 2_000_001n
      assert.strictEqual(f.core.stakedNetLimitOf(f.owner), expected)
      const reply = await f.provider.request({
        method: 'wallet/getaccountresource',
        params: { address: `41${f.owner.toString().slice(2)}` },
      })
      assert.strictEqual(reply.NetLimit, expected)
    },
  )

  it('uses whole-TRX weights for Stake 1.0 and fractional weights for Stake 2.0', async () => {
    for (const delay of [0, 14]) {
      const f = await fixture(true, { unfreezeDelayDays: delay, totalNetLimit: 1_000 })
      await f.core.transact(async () => {
        if (delay === 0) {
          await f.core.freezeLegacy(f.owner, 1_999_999n, 'BANDWIDTH', 3)
          await f.core.freezeLegacy(f.receiver, 2_000_000n, 'BANDWIDTH', 3)
        } else {
          await f.core.freezeV2(f.owner, 1_999_999n, 'BANDWIDTH')
          await f.core.freezeV2(f.receiver, 2_000_000n, 'BANDWIDTH')
        }
      })
      assert.strictEqual(f.core.stakedNetLimitOf(f.owner), delay === 0 ? 333n : 666n)
    }
  })

  for (const resource of ['BANDWIDTH', 'ENERGY'] as const) {
    it(`keeps ${resource} locked through the exact expiry timestamp`, async () => {
      const { core, owner, receiver } = await fixture()
      await core.transact(async () => {
        await core.freezeV2(owner, 3_000_000n, resource)
        await core.delegateResource(owner, receiver, 1_000_000n, resource, true, 1)
      })
      const head = core.head()
      const currentHead = vi.spyOn(core, 'head')
      for (const elapsed of [3000, 3001]) {
        currentHead.mockReturnValue({ ...head, timestampMs: head.timestampMs + elapsed })
        await core.transact(() =>
          core.delegateResource(owner, receiver, 1_000_000n, resource, false, 0),
        )
        const entries = core.delegationEntriesOf(
          owner.toString().slice(2),
          receiver.toString().slice(2),
        )
        assert.strictEqual(
          entries.some((entry) => entry.locked),
          elapsed === 3000,
        )
      }
    })

    it.each([
      [false, 0],
      [false, 1],
      [true, 0],
      [true, 1],
    ] as const)(
      `transfers ${resource} usage with its remaining window, P97=%s, optimized=%s`,
      async (hardened, optimized) => {
        const f = await fixture(hardened, {
          allowCancelAllUnfreezeV2: optimized,
          totalNetLimit: 10_000,
          totalEnergyCurrentLimit: 10_000,
        })
        await f.core.transact(async () => {
          await f.core.freezeV2(f.owner, 3_000_000n, resource)
          await f.core.delegateResource(f.owner, f.receiver, 2_000_000n, resource, false, 0)
          if (resource === 'BANDWIDTH') {
            assert.isTrue(f.core.consumeStakedNet(f.owner, 1_000))
            assert.isTrue(f.core.consumeStakedNet(f.receiver, 2_000))
          } else {
            f.core.chargeStakedEnergy(f.owner, 1_000n)
            f.core.chargeStakedEnergy(f.receiver, 2_000n)
          }
        })
        f.clock.advanceMs(43_200_000)
        await f.core.transact(() =>
          f.core.undelegateResource(f.owner, f.receiver, 1_000_000n, resource),
        )
        const ownerUsed =
          resource === 'BANDWIDTH'
            ? f.core.stakedNetUsedOf(f.owner)
            : f.core.stakedEnergyUsedOf(f.owner)
        const receiverUsed =
          resource === 'BANDWIDTH'
            ? f.core.stakedNetUsedOf(f.receiver)
            : f.core.stakedEnergyUsedOf(f.receiver)
        assert.strictEqual(ownerUsed, 1_000)
        assert.strictEqual(receiverUsed, 500)
        assert.strictEqual(
          f.core.resourceWindowOf(f.owner, resource).windowSize,
          optimized === 1 ? 14_400_000 : 14_400,
        )
        const before = await probeState(f.node)
        const account = await f.provider.request({
          method: 'wallet/getaccount',
          params: { address: `41${f.owner.toString().slice(2)}` },
        })
        assert.strictEqual(
          resource === 'BANDWIDTH'
            ? account.net_window_size
            : account.account_resource?.energy_window_size,
          optimized === 1 ? 14_400_000 : 14_400,
        )
        assert.deepEqual(await probeState(f.node), before)
        f.clock.advanceMs(43_200_000)
        assert.strictEqual(
          resource === 'BANDWIDTH'
            ? f.core.stakedNetUsedOf(f.owner)
            : f.core.stakedEnergyUsedOf(f.owner),
          0,
        )
      },
    )
  }

  it('retains valid usage beyond the safe integer range through copy and queries', async () => {
    const f = await fixture()
    await f.core.transact(async () => {
      f.core.chargeStakedEnergy(f.owner, 92_233_720_368_547_758n)
    })
    assert.strictEqual(f.core.stakedEnergyUsedOf(f.owner), 92_233_720_368_547_758n)
    const reply = await f.provider.request({
      method: 'wallet/getaccountresource',
      params: { address: `41${f.owner.toString().slice(2)}` },
    })
    assert.strictEqual(reply.EnergyUsed, 92_233_720_368_547_758n)
    const server = await startHttpServer(f.provider, { port: 0 })
    try {
      const response = await fetch(`${server.url}/wallet/getaccountresource`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ address: `41${f.owner.toString().slice(2)}` }),
      })
      assert.strictEqual(response.status, 200)
      assert.include(await response.text(), '"EnergyUsed":92233720368547758')
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.server.close((error) => (error ? reject(error) : resolve())),
      )
    }
    const pending = await f.core['getPendingState']()
    assert.strictEqual(pending.stakedEnergyUsedOf(f.owner), reply.EnergyUsed)
    pending.chargeStakedEnergy(f.owner, 100n)
    assert.strictEqual(f.core.stakedEnergyUsedOf(f.owner), reply.EnergyUsed)
  })

  it('rolls back earlier writes when an average cannot fit int64', async () => {
    const f = await fixture()
    const before = await probeState(f.node)
    await rejects(
      f.core.transact(async () => {
        await f.core.freezeV2(f.owner, 1_000_000n, 'ENERGY')
        await f.core.stateManager.modifyAccountFields(f.receiver, { balance: 1n })
        f.core.chargeStakedEnergy(f.owner, INT64_MAX / 10n)
      }),
      /P97 resource calculation exceeds int64/,
    )
    assert.deepEqual(await probeState(f.node), before)
  })

  it.each([false, true])(
    'recovers free bandwidth before adding new usage, P97=%s',
    async (enabled) => {
      const f = await fixture(enabled)
      await f.core.transact(() => f.core.consumeBandwidth(f.owner, 1))
      f.clock.advanceMs(3_000_000)
      await f.core.transact(() => f.core.consumeBandwidth(f.owner, 100))
      assert.strictEqual(f.core.getFreeBandwidthUsed(f.owner), 100)
    },
  )

  it('recovers the holder and public asset bandwidth pools before adding a charge', async () => {
    const f = await fixture()
    await f.core.transact(() => f.core.freezeV2(f.owner, 1_000_000n, 'BANDWIDTH'))
    const meta = await f.core.transact(() =>
      f.core.issueAsset(f.owner, {
        name: 'Resource',
        abbr: 'R',
        totalSupply: 1n,
        trxNum: 1,
        num: 1,
        precision: 0,
        startTime: 0n,
        endTime: 0n,
        order: 0n,
        voteScore: 0,
        description: '',
        url: '',
        freeAssetNetLimit: 1_000,
        publicFreeAssetNetLimit: 1_000,
        publicFreeAssetNetUsage: 0,
        publicLatestFreeNetTime: 0,
      }),
    )
    if (typeof meta === 'string') throw new Error(meta)
    assert.isTrue(f.core.consumeAssetNet(f.receiver, meta, 1))
    f.clock.advanceMs(3_000_000)
    assert.isTrue(f.core.consumeAssetNet(f.receiver, meta, 100))
    assert.strictEqual(f.core.assetNetUsedOf(f.receiver, meta.id), 100)
    assert.strictEqual(f.core.assetPublicNetUsedOf(meta), 100)
  })

  it.each([0, 30])(
    'keeps block failure, pending retry and trace isolated, interval=%s',
    async (interval) => {
      const f = await fixture()
      await f.node.tre.setAccountCode(`41${f.receiver.toString().slice(2)}`, '600160005500')
      await f.core.transact(() => f.core.freezeV2(f.owner, 3_000_000n, 'ENERGY'))
      await f.node.tre.blockTime(interval)
      try {
        const built = await f.provider.request({
          method: 'wallet/triggersmartcontract',
          params: {
            owner_address: `41${f.owner.toString().slice(2)}`,
            contract_address: `41${f.receiver.toString().slice(2)}`,
            fee_limit: 100_000_000,
          },
        })
        const signed = utils.crypto.signTransaction(f.keys[0], built.transaction!)
        const before = await probeState(f.node)
        const spy = vi.spyOn(f.core, 'sealBlock').mockRejectedValueOnce(new Error('P97 seal fault'))
        try {
          if (interval > 0) {
            assert.isTrue(
              (await f.provider.request({ method: 'wallet/broadcasttransaction', params: signed }))
                .result,
            )
            assert.deepEqual(await probeState(f.node), before)
            await rejects(f.node.tre.mine(), /P97 seal fault/)
          } else {
            await rejects(
              f.provider.request({ method: 'wallet/broadcasttransaction', params: signed }),
              /P97 seal fault/,
            )
          }
        } finally {
          spy.mockRestore()
        }
        assert.deepEqual(await probeState(f.node), before)
        if (interval > 0) await f.node.tre.mine()
        else
          assert.isTrue(
            (await f.provider.request({ method: 'wallet/broadcasttransaction', params: signed }))
              .result,
          )
        const info = await f.provider.request({
          method: 'wallet/gettransactioninfobyid',
          params: { value: built.transaction!.txID },
        })
        assert.strictEqual(info.receipt?.result, 'SUCCESS')
        const after = await probeState(f.node)
        const trace = await f.node.debug.traceTransaction(built.transaction!.txID)
        assert.isFalse(trace.failed)
        assert.strictEqual(BigInt(trace.gas), info.receipt!.energy_usage_total)
        assert.deepEqual(await probeState(f.node), after)
      } finally {
        await f.node.tre.blockTime(0)
      }
    },
  )

  it('uses whole-TRX Stake 1.0 weights and two-step staked recovery even with P97 disabled', async () => {
    const f = await fixture(false, {
      unfreezeDelayDays: 0,
      totalNetLimit: 1_000,
      totalEnergyLimit: 1_000,
    })
    await f.core.transact(async () => {
      await f.core.freezeLegacy(f.owner, 1_999_999n, 'BANDWIDTH', 3)
      await f.core.freezeLegacy(f.receiver, 2_000_000n, 'BANDWIDTH', 3)
      await f.core.freezeLegacy(f.owner, 1_999_999n, 'ENERGY', 3)
    })
    assert.strictEqual(f.core.stakedNetLimitOf(f.owner), 333n)
    assert.strictEqual(f.core.stakedEnergyLimitOf(f.owner), 1_000n)

    // Two-step recovery prevents 101-vs-100 quota overrun when unfreezeDelayDays === 0 and P97 is off.
    const f2 = await fixture(false, { unfreezeDelayDays: 0, totalNetLimit: 100 })
    await f2.core.transact(() => f2.core.freezeLegacy(f2.owner, 1_000_000n, 'BANDWIDTH', 3))
    await f2.core.transact(async () => assert.isTrue(f2.core.consumeStakedNet(f2.owner, 1)))
    f2.clock.advanceMs(3_000_000)
    await f2.core.transact(async () => assert.isTrue(f2.core.consumeStakedNet(f2.owner, 100)))
    assert.strictEqual(f2.core.stakedNetUsedOf(f2.owner), 100)
  })

  it('clamps undelegateResource transferUsage so double rounding above 2^53 cannot produce negative usage', async () => {
    const f = await fixture(true, {
      allowAdaptiveEnergy: 1,
      totalEnergyLimit: 9_000_000_000_000_000,
      adaptiveResourceLimitMultiplier: 1_000,
    })
    await f.core.transact(async () => {
      await f.core.freezeV2(f.owner, 1_000_000n, 'ENERGY')
      await f.core.delegateResource(f.owner, f.receiver, 1_000_000n, 'ENERGY', false, 0)
    })
    f.core['adaptiveEnergy'] = {
      ...f.core['adaptiveEnergy'],
      currentLimit: 20_000_000_000_000_000n,
    }
    // 2^54 + 6 = 18_014_398_509_481_990n rounds UP in IEEE-754 double to 18_014_398_509_481_992.
    const highUsage = 18_014_398_509_481_990n
    f.core['putResourceState'](f.receiver, 'ENERGY', {
      usage: highUsage,
      lastMs: NOW,
      windowSize: 28_800,
      windowOptimized: false,
    })
    await f.core.transact(() =>
      f.core.undelegateResource(f.owner, f.receiver, 1_000_000n, 'ENERGY'),
    )
    assert.strictEqual(f.core.stakedEnergyUsedOf(f.receiver), 0)
    // Subsequent staked energy consumption must succeed cleanly without division-by-zero.
    await f.core.transact(async () => f.core.chargeStakedEnergy(f.receiver, 1n))
    assert.strictEqual(f.core.stakedEnergyUsedOf(f.receiver), 1)
  })

  it('undelegates adaptive Energy above 2^53 with P97 disabled', async () => {
    const f = await fixture(false, {
      allowAdaptiveEnergy: 1,
      adaptiveResourceLimitMultiplier: 1_000,
    })
    const amountSun = 3_000_000n
    await f.core.transact(async () => {
      await f.core.freezeV2(f.owner, amountSun, 'ENERGY')
      await f.core.delegateResource(f.owner, f.receiver, amountSun, 'ENERGY', false, 0)
      await f.core.freezeV2(f.receiver, 1_000_000n, 'ENERGY')
    })
    const currentLimit = 20_000_000_000_000_000n
    f.core['adaptiveEnergy'] = { ...f.core['adaptiveEnergy'], currentLimit }
    const highUsage = 18_014_398_509_481_990n
    f.core['putResourceState'](f.receiver, 'ENERGY', {
      usage: highUsage,
      lastMs: NOW,
      windowSize: 28_800,
      windowOptimized: false,
    })
    const increasedResource = f.core['increasedResource'].bind(f.core)
    f.core['increasedResource'] = (...args) => {
      const [address, resource, usage] = args
      const state = increasedResource(address, resource, usage)
      // Isolate undelegation's double-to-long conversion from the prior account
      // window update, which has separate pre-P97 overflow semantics.
      return address.equals(f.receiver) && resource === 'ENERGY' && BigInt(usage) === 0n
        ? { ...state, usage: highUsage }
        : state
    }
    const maximum =
      (Number(amountSun) / 1e6) * (Number(currentLimit) / Number(f.core.totalEnergyWeightTrx))
    const proportional = Number(highUsage) * (Number(amountSun) / Number(4_000_000n))
    const transferUsage = BigInt(Math.trunc(Math.min(maximum, proportional)))
    assert.isTrue(transferUsage > BigInt(Number.MAX_SAFE_INTEGER))

    await f.core.transact(() => f.core.undelegateResource(f.owner, f.receiver, amountSun, 'ENERGY'))

    assert.strictEqual(
      BigInt(f.core['resourceState'](f.receiver, 'ENERGY').usage),
      highUsage - transferUsage,
    )
  })

  it('drops only a P97-overflowing transaction during interval mining instead of wedging the block', async () => {
    const f = await fixture(true)
    await f.node.tre.blockTime(30)
    try {
      const tx1 = await f.provider.request({
        method: 'wallet/createtransaction',
        params: {
          owner_address: `41${f.owner.toString().slice(2)}`,
          to_address: `41${f.receiver.toString().slice(2)}`,
          amount: 10,
        },
      })
      if ('Error' in tx1) throw new Error(tx1.Error)
      const signed1 = utils.crypto.signTransaction(f.keys[0], tx1)
      const r1 = await f.provider.request({
        method: 'wallet/broadcasttransaction',
        params: signed1,
      })
      assert.isTrue(r1.result, JSON.stringify(r1))

      // Queue a second transaction whose execution triggers a P97 ResourceCalculationError at block time.
      const overflowTxId = 'ff'.repeat(32)
      f.core['pendingTransactions'].set(overflowTxId, {
        txid: overflowTxId,
        record: { txid: overflowTxId, transaction: {}, info: {} },
        execute: async (state) => {
          state.chargeStakedEnergy(f.owner, INT64_MAX / 10n)
          throw new Error('unreachable')
        },
      })

      await f.node.tre.mine()
      assert.isFalse(f.core.pendingIds().includes(overflowTxId))
      assert.strictEqual(f.core.pendingSize(), 0)
      const info = await f.provider.request({
        method: 'wallet/gettransactioninfobyid',
        params: { value: tx1.txID },
      })
      assert.isDefined(info.blockNumber)
    } finally {
      await f.node.tre.blockTime(0)
    }
  })

  it('does not create a phantom AccountRecord for non-existent P95 HISTORY_DEPLOYER_ADDRESS', async () => {
    const node = await TronNode.create({
      runtime: { common: { activatedProposals: [65, 95, 96] } },
    })
    const provider = new TronProvider(node)
    const core = nodeCore(node)
    const [key] = (await node.admin.accounts()).privateKeys
    const owner = TronWeb.address.toHex(TronWeb.address.fromPrivateKey(key) as string)
    await node.tre.mine()
    const deployerKey = '3462413af4609098e1e27a490f554f260213d685'
    assert.isUndefined(core['accounts'].get(deployerKey))

    const built = await provider.request({
      method: 'wallet/triggersmartcontract',
      params: {
        owner_address: owner,
        contract_address: '410000f90827f1c53a10cb7a02335b175320002935',
        parameter: '0'.repeat(64),
        fee_limit: 100_000_000,
      },
    })
    const signed = utils.crypto.signTransaction(key, built.transaction!)
    const reply = await provider.request({ method: 'wallet/broadcasttransaction', params: signed })
    assert.isTrue(reply.result, JSON.stringify(reply))
    assert.isUndefined(core['accounts'].get(deployerKey))
  })

  it('saturates usageAsSun to int64 without crashing when P97 is disabled', async () => {
    const f = await fixture(false, { totalEnergyCurrentLimit: 1, totalEnergyLimit: 1 })
    await f.core.transact(async () => {
      await f.core.freezeV2(f.owner, 10_000_000n, 'ENERGY')
    })
    f.core['putResourceState'](f.owner, 'ENERGY', {
      usage: 5_000_000_000_000n,
      lastMs: NOW,
      windowSize: 28_800,
      windowOptimized: false,
    })
    // Even with extreme totalEnergyWeightTrx (producing a double > INT64_MAX or Infinity),
    // wallet/getcandelegatedmaxsize must saturate cleanly instead of throwing RangeError.
    Object.defineProperty(f.core, 'totalEnergyWeightTrx', {
      get: () => 10n ** 300n,
      configurable: true,
    })
    const reply = await f.provider.request({
      method: 'wallet/getcandelegatedmaxsize',
      params: { owner_address: `41${f.owner.toString().slice(2)}`, type: 1 },
    })
    assert.deepEqual(reply, {})
  })

  it('exposes large bigint resource window sizes via wallet/getaccount with matching public types', async () => {
    const f = await fixture(true, { allowCancelAllUnfreezeV2: 0 })
    const largeWindow = 18_014_398_509_481_981n
    f.core['putResourceState'](f.owner, 'BANDWIDTH', {
      usage: 1,
      lastMs: NOW,
      windowSize: largeWindow,
      windowOptimized: false,
    })
    f.core['putResourceState'](f.owner, 'ENERGY', {
      usage: 1,
      lastMs: NOW,
      windowSize: largeWindow,
      windowOptimized: false,
    })
    const account = await f.provider.request({
      method: 'wallet/getaccount',
      params: { address: `41${f.owner.toString().slice(2)}` },
    })
    expectTypeOf(account.net_window_size).toEqualTypeOf<number | bigint | undefined>()
    expectTypeOf(account.account_resource?.energy_window_size).toEqualTypeOf<
      number | bigint | undefined
    >()
    assert.strictEqual(account.net_window_size, largeWindow)
    assert.strictEqual(account.account_resource?.energy_window_size, largeWindow)
  })
})
