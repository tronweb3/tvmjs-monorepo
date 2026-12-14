import { rejects } from 'node:assert/strict'

import { createAddressFromString } from '@tvmjs/util'
import { TronWeb, utils } from 'tronweb'
import { assert, describe, it, vi } from 'vitest'

import { Clock } from '../../src/core/clock.ts'
import { TransactionRejectedError } from '../../src/core/mining.ts'
import { nodeCore } from '../../src/core/nodeAccess.ts'
import { INT64_MAX } from '../../src/intBounds.ts'
import { TronNode } from '../../src/node.ts'
import { TronProvider } from '../../src/provider.ts'
import { startHttpServer } from '../../src/transport/httpServer.ts'
import { createNode } from '../createNode.ts'
import { probeState } from '../stateProbe.ts'

import type { ChainParameters } from '../../src/config.ts'

const NOW = 1_800_000_000_000

async function fixture(
  hardened = true,
  params: Partial<ChainParameters> = {},
  forkVersion = '4.8.2.3',
) {
  const clock = new Clock(() => NOW)
  const node = await createNode(
    {
      chainParameters: {
        allowAdaptiveEnergy: 1,
        totalEnergyLimit: 1_440_000,
        totalEnergyCurrentLimit: 2_880_000,
        adaptiveResourceLimitTargetRatio: 10,
        adaptiveResourceLimitMultiplier: 10,
        ...params,
      },
      runtime: { common: { activatedProposals: hardened ? [65, 96, 97] : [65, 96], forkVersion } },
    },
    clock,
  )
  const core = nodeCore(node)
  const provider = new TronProvider(node)
  const keys = (await node.admin.accounts()).privateKeys
  const [owner, contract, origin] = keys.map((key) =>
    TronWeb.address.toHex(TronWeb.address.fromPrivateKey(key) as string),
  )
  const address = (hex: string) => createAddressFromString(`0x${hex.slice(2)}`)
  const state = () => ({ ...core['adaptiveEnergy'] })
  const parameters = async () =>
    Object.fromEntries(
      (await provider.request({ method: 'wallet/getchainparameters' })).chainParameter.map(
        (entry) => [entry.key, entry.value],
      ),
    )
  const build = async (data = '00') => {
    const result = await provider.request({
      method: 'wallet/triggersmartcontract',
      params: {
        owner_address: owner,
        contract_address: contract,
        data,
        fee_limit: 100_000_000,
      },
    })
    return result.transaction!
  }
  const send = async (data = '00') => {
    const tx = await build(data)
    assert.isTrue(
      (
        await provider.request({
          method: 'wallet/broadcasttransaction',
          params: utils.crypto.signTransaction(keys[0], tx),
        })
      ).result,
    )
    return tx.txID
  }
  return {
    node,
    core,
    provider,
    clock,
    keys,
    owner,
    contract,
    origin,
    address,
    state,
    parameters,
    build,
    send,
  }
}

describe('adaptive global Energy at block boundaries', () => {
  it('keeps adaptation off by default and preserves the existing configured quota', async () => {
    const node = await TronNode.create({ chainParameters: { totalEnergyCurrentLimit: 12_345 } })
    const core = nodeCore(node)
    assert.strictEqual(node.config.chainParameters.totalEnergyLimit, 12_345)
    const before = { ...core['adaptiveEnergy'] }
    await node.tre.mine(3)
    assert.deepEqual(core['adaptiveEnergy'], before)
    assert.strictEqual(core.totalEnergyCurrentLimit, 12_345)
    const baseOnly = await TronNode.create({ chainParameters: { totalEnergyLimit: 9_876 } })
    assert.strictEqual(nodeCore(baseOnly).totalEnergyCurrentLimit, 9_876)
  })

  it('uses the parent slot and updates empty blocks without changing the birth configuration', async () => {
    const f = await fixture()
    // The first produced block observes the genesis timestamp, not wall time.
    assert.strictEqual(f.state().averageSlot, 0n)
    assert.strictEqual(f.state().currentLimit, 2_882_882n)
    const birth = f.node.config
    await f.node.tre.mine()
    assert.strictEqual(f.state().averageSlot, BigInt(NOW / 3_000))
    assert.strictEqual(f.state().currentLimit, 2_885_767n)
    f.clock.advanceMs(30_000)
    await f.node.tre.mine()
    assert.strictEqual(f.state().averageSlot, BigInt(NOW / 3_000))
    assert.deepEqual(f.node.config, birth)
    const parameters = await f.parameters()
    assert.strictEqual(parameters.getTotalEnergyLimit, 1_440_000)
    assert.strictEqual(parameters.getTotalEnergyCurrentLimit, f.core.totalEnergyCurrentLimit)
    assert.strictEqual(parameters.getTotalEnergyTargetLimit, 100)
    assert.strictEqual(parameters.getAllowAdaptiveEnergy, 1)
    assert.strictEqual(parameters.getAdaptiveResourceLimitTargetRatio, 10)
    assert.strictEqual(parameters.getAdaptiveResourceLimitMultiplier, 10)
  })

  for (const hardened of [false, true]) {
    it.each([0, 30])(
      `counts paid and staked usage once, including origin subsidy, P97=${hardened}, interval=%s`,
      async (interval) => {
        const f = await fixture(hardened)
        await f.node.tre.setAccountCode(f.contract, '60003560005500')
        await f.core.transact(async () => {
          await f.core.freezeV2(f.address(f.owner), 1_000_000n, 'ENERGY')
          await f.core.freezeV2(f.address(f.origin), 1_000_000n, 'ENERGY')
          const meta = f.core.getContractMeta(f.address(f.contract))!
          f.core.registerContract(f.address(f.contract), {
            ...meta,
            originAddress: f.origin,
            consumeUserResourcePercent: 50,
            originEnergyLimit: 100_000,
          })
        })
        await f.node.tre.blockTime(interval)
        try {
          const probe = await probeState(f.node)
          const call = {
            owner_address: f.owner,
            contract_address: f.contract,
            data: '01'.padStart(64, '0'),
            fee_limit: 100_000_000,
          }
          assert.isTrue(
            (await f.provider.request({ method: 'wallet/triggerconstantcontract', params: call }))
              .result?.result,
          )
          assert.isTrue(
            (await f.provider.request({ method: 'wallet/estimateenergy', params: call })).result
              ?.result,
          )
          assert.deepEqual(await probeState(f.node), probe)
          const before = f.state()
          const id = await f.send('01'.padStart(64, '0'))
          if (interval > 0) {
            assert.deepEqual(
              f.state(),
              before,
              'Pending execution must not change canonical adaptation',
            )
            await f.node.tre.mine()
          }
          const info = await f.provider.request({
            method: 'wallet/gettransactioninfobyid',
            params: { value: id },
          })
          const receipt = info.receipt!
          assert.strictEqual(receipt.result, 'SUCCESS')
          assert.isTrue(receipt.energy_usage! > 0n)
          assert.isTrue(receipt.origin_energy_usage! > 0n)
          assert.strictEqual(f.state().blockUsage, receipt.energy_usage_total)
          assert.strictEqual(f.state().currentLimit, (before.currentLimit * 99n) / 100n)
          const resource = await f.provider.request({
            method: 'wallet/getaccountresource',
            params: { address: f.owner },
          })
          assert.strictEqual(resource.TotalEnergyLimit, f.core.totalEnergyCurrentLimit)
          assert.strictEqual(resource.EnergyLimit, f.state().currentLimit / 2n)
          const committed = await probeState(f.node)
          const trace = await f.node.debug.traceTransaction(id)
          assert.isFalse(trace.failed)
          assert.strictEqual(BigInt(trace.gas), receipt.energy_usage_total)
          assert.deepEqual(await probeState(f.node), committed)
          await f.node.tre.mine()
          assert.strictEqual(
            f.state().blockUsage,
            0n,
            'Empty next block must not charge previous usage again',
          )
        } finally {
          await f.node.tre.blockTime(0)
        }
      },
    )
  }

  it.each(['60006000fd', 'fe'])('includes fee-funded failed VM execution: %s', async (code) => {
    const f = await fixture()
    await f.node.tre.setAccountCode(f.contract, code)
    const id = await f.send()
    const info = await f.provider.request({
      method: 'wallet/gettransactioninfobyid',
      params: { value: id },
    })
    assert.notStrictEqual(info.receipt!.result, 'SUCCESS')
    assert.isTrue(info.receipt!.energy_fee! > 0n)
    assert.strictEqual(f.state().blockUsage, info.receipt!.energy_usage_total)
  })

  it.each(['3.6.4', '3.6.5'])('gates fee-funded statistics at fork %s', async (fork) => {
    const f = await fixture(false, {}, fork)
    await f.node.tre.setAccountCode(f.contract, '600160005500')
    const id = await f.send()
    const info = await f.provider.request({
      method: 'wallet/gettransactioninfobyid',
      params: { value: id },
    })
    assert.strictEqual(
      f.state().blockUsage,
      fork === '3.6.4' ? 0n : info.receipt!.energy_usage_total,
    )
  })

  it('aggregates a batch then contracts once, and keeps pending copies isolated', async () => {
    const f = await fixture()
    await f.node.tre.setAccountCode(f.contract, '60003560005500')
    await f.node.tre.blockTime(30)
    try {
      const before = f.state()
      const first = await f.send('01'.padStart(64, '0'))
      const second = await f.send('02'.padStart(64, '0'))
      const pending = await f.core['getPendingState']()
      assert.isTrue(pending['adaptiveEnergy'].blockUsage > before.blockUsage)
      assert.deepEqual(f.state(), before)
      await f.node.tre.mine()
      const infos = await Promise.all(
        [first, second].map((id) =>
          f.provider.request({ method: 'wallet/gettransactioninfobyid', params: { value: id } }),
        ),
      )
      assert.strictEqual(
        f.state().blockUsage,
        infos.reduce((total, info) => total + info.receipt!.energy_usage_total!, 0n),
      )
      assert.strictEqual(f.state().currentLimit, (before.currentLimit * 99n) / 100n)
    } finally {
      await f.node.tre.blockTime(0)
    }
  })

  it('rolls back quota, statistics, receipts and storage when sealing fails after adaptation', async () => {
    const f = await fixture()
    await f.node.tre.setAccountCode(f.contract, '600160005500')
    await f.node.tre.blockTime(30)
    try {
      const id = await f.send()
      const before = await probeState(f.node)
      const seal = f.core.sealBlock.bind(f.core)
      const spy = vi.spyOn(f.core, 'sealBlock').mockImplementationOnce(async (...args) => {
        await seal(...args)
        throw new Error('Adaptive seal failure')
      })
      try {
        await rejects(f.node.tre.mine(), /Adaptive seal failure/)
      } finally {
        spy.mockRestore()
      }
      assert.deepEqual(await probeState(f.node), before)
      assert.isTrue(f.core.pendingIds().includes(id))
      await f.node.tre.mine()
      assert.isTrue(f.state().blockUsage > 0n)
      assert.strictEqual(
        (
          await f.provider.request({
            method: 'wallet/gettransactioninfobyid',
            params: { value: id },
          })
        ).receipt!.result,
        'SUCCESS',
      )
    } finally {
      await f.node.tre.blockTime(0)
    }
  })

  it('rolls back a block on P97 average overflow and allows retry', async () => {
    const f = await fixture()
    await f.node.tre.setAccountCode(f.contract, '600160005500')
    await f.node.tre.blockTime(30)
    const id = await f.send()
    const good = f.state()
    f.core['adaptiveEnergy'] = { ...good, averageUsage: INT64_MAX / 10n }
    const before = await probeState(f.node)
    try {
      await rejects(f.node.tre.mine(), /P97 resource calculation exceeds int64/)
      assert.deepEqual(await probeState(f.node), before)
      assert.isTrue(f.core.pendingIds().includes(id))
      assert.deepEqual(
        await f.provider.request({
          method: 'wallet/gettransactioninfobyid',
          params: { value: id },
        }),
        {},
      )
      f.core['adaptiveEnergy'] = good
      await f.node.tre.mine()
      assert.strictEqual(
        (
          await f.provider.request({
            method: 'wallet/gettransactioninfobyid',
            params: { value: id },
          })
        ).receipt!.result,
        'SUCCESS',
      )
    } finally {
      await f.node.tre.blockTime(0)
    }
  })

  it('does not update or reset adaptive state when no block is produced', async () => {
    const f = await fixture()
    f.core['adaptiveEnergy'] = { ...f.state(), blockUsage: 123n }
    const before = await probeState(f.node)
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
  })

  it('preserves quotas beyond the JS safe range in provider and HTTP output', async () => {
    const f = await fixture(true, {
      totalEnergyLimit: Number.MAX_SAFE_INTEGER,
      totalEnergyCurrentLimit: Number.MAX_SAFE_INTEGER,
      adaptiveResourceLimitMultiplier: 2,
    })
    assert.strictEqual(f.core.totalEnergyCurrentLimit, 9_016_215_470_211_202n)
    const server = await startHttpServer(f.provider, { port: 0 })
    try {
      const response = await fetch(`${server.url}/wallet/getchainparameters`)
      assert.strictEqual(response.status, 200)
      assert.include(
        await response.text(),
        '"key":"getTotalEnergyCurrentLimit","value":9016215470211202',
      )
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.server.close((error) => (error ? reject(error) : resolve())),
      )
    }
  })

  it('validates adaptive controls and their fork boundary', async () => {
    for (const params of [
      { allowAdaptiveEnergy: 2 },
      { totalEnergyLimit: -1 },
      { adaptiveResourceLimitTargetRatio: 0 },
      { adaptiveResourceLimitTargetRatio: 1001 },
      { adaptiveResourceLimitMultiplier: 0 },
      { adaptiveResourceLimitMultiplier: 10_001 },
    ])
      await rejects(TronNode.create({ chainParameters: params }), /chainParameters\./)
    await rejects(
      fixture(false, {}, '3.4.9'),
      /Adaptive Energy requires java-tron forkVersion 3.5 or later/,
    )
    await fixture(false, {}, '3.5')
    await rejects(
      fixture(true, {
        totalEnergyLimit: Number.MAX_SAFE_INTEGER,
        adaptiveResourceLimitMultiplier: 10_000,
      }),
      /safe int64 expansion range/,
    )
  })
})
