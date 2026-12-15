import type { MerkleStateManager } from '@tvmjs/statemanager'
import { bytesToBigInt } from '@tvmjs/util'
import { TronWeb } from 'tronweb'
import { assert, describe, expect, it, vi } from 'vitest'

import { nodeCore } from '../../src/core/nodeAccess.ts'
import { parseTronAddress } from '../../src/dialect/tron/address.ts'
import { TraceError } from '../../src/index.ts'
import { TronNode } from '../../src/node.ts'
import { TronProvider } from '../../src/provider.ts'

async function transaction(code: string, maxTraceBytes?: number) {
  const node = await TronNode.create({ runtime: { maxTraceBytes } })
  const core = nodeCore(node)
  const provider = new TronProvider(node)
  const { privateKeys } = await node.admin.accounts()
  const [owner, receiver] = privateKeys.map((key) => TronWeb.address.fromPrivateKey(key) as string)
  await node.tre.setAccountCode(receiver, code)
  await node.tre.unlockedAccounts([owner])
  const built = await provider.request({
    method: 'wallet/triggersmartcontract',
    params: {
      owner_address: owner,
      contract_address: receiver,
      data: '00',
      fee_limit: 100_000_000,
    },
  })
  const tx = built.transaction!
  assert.isTrue(
    (await provider.request({ method: 'wallet/broadcasttransaction', params: tx })).result,
  )
  return { node, core, provider, txid: tx.txID, owner, receiver }
}

describe('debug trace allocation budget', () => {
  it('admits one active trace and 32 waiters per node and frees their slots on failure', async () => {
    const { node, provider, txid } = await transaction('00')
    const missingId = '00'.repeat(32)
    const lookups = Array.from({ length: 33 }, () =>
      expect(node.debug.traceTransaction(missingId)).rejects.toThrow('not found'),
    )
    const overflow = provider.request({
      method: 'debug_traceTransaction',
      params: [txid, { tracer: 'diagnostic' }],
    })
    await Promise.all([
      ...lookups,
      expect(overflow).rejects.toBeInstanceOf(TraceError),
      expect(overflow).rejects.toMatchObject({ message: 'trace queue full', reason: 'QUEUE_FULL' }),
    ])

    const retries = await Promise.all(
      Array.from({ length: 33 }, () => node.debug.traceTransaction(txid)),
    )
    for (const trace of retries) assert.isFalse(trace.failed)
  })

  it('aborts the large-memory loop under the default budget before timeout and supports disabling memory', async () => {
    // Allocate 256 KiB, then execute many cheap steps against the same memory.
    const code = `6001630003ffff53${'600050'.repeat(100)}00`
    const { node, core, txid } = await transaction(code)
    const copy = await core.vm.shallowCopy()
    const originalRoot = await core.stateManager.getStateRoot()
    let steps = 0
    let rejectedMemoryCopies = 0
    copy.tvm.events!.on('step', (step) => {
      steps++
      if (step.memory.length > 0) {
        const subarray = step.memory.subarray.bind(step.memory)
        step.memory.subarray = (...args) => {
          rejectedMemoryCopies++
          return subarray(...args)
        }
      }
    })
    const stepListeners = copy.tvm.events!.listenerCount('step')
    const replay = vi.spyOn(core.vm, 'shallowCopy').mockResolvedValueOnce(copy)
    try {
      await expect(node.debug.traceTransaction(txid, { timeout: '1m', limit: 0 })).rejects.toThrow(
        'trace size limit exceeded',
      )
      assert.isBelow(steps, 50, 'large-memory capture stops long before the finite loop ends')
      assert.isAbove(rejectedMemoryCopies, 0)
      assert.isBelow(rejectedMemoryCopies, 256 * 1024, 'only a bounded number of words were copied')
      assert.strictEqual(copy.tvm.events!.listenerCount('step'), stepListeners)
      assert.strictEqual(copy.tvm.events!.listenerCount('beforeMessage'), 0)
      assert.strictEqual(copy.tvm.events!.listenerCount('afterMessage'), 0)
      assert.strictEqual((copy.stateManager as MerkleStateManager)['_checkpointCount'], 0)
      assert.deepEqual(
        await copy.stateManager.getStateRoot(),
        core.txs.get(txid)!.execution!.stateRoot,
      )
      assert.deepEqual(await core.stateManager.getStateRoot(), originalRoot)
    } finally {
      replay.mockRestore()
    }
    const trace = await node.debug.traceTransaction(txid, { disableMemory: true })
    assert.isFalse(trace.failed)
    assert.isAbove(trace.structLogs.length, 200)
    assert.isTrue(trace.structLogs.every((log) => log.memory.length === 0))
    const limited = await node.debug.traceTransaction(txid, { limit: 2 })
    assert.lengthOf(limited.structLogs, 2)
    assert.strictEqual(limited.gas, trace.gas)
  })

  it('rejects an oversized step before slicing memory or copying stack words', async () => {
    const { node, core, txid } = await transaction('6001630003ffff5300', 65536)
    const copy = await core.vm.shallowCopy()
    let sawLargeMemory = false
    copy.tvm.events!.on('step', (step) => {
      if (step.memory.length > 1024) {
        sawLargeMemory = true
        step.memory.subarray = () => {
          throw new Error('oversized memory must not be sliced')
        }
        step.stack.map = () => {
          throw new Error('oversized stack must not be copied')
        }
      }
    })
    const replay = vi.spyOn(core.vm, 'shallowCopy').mockResolvedValueOnce(copy)
    try {
      await expect(node.debug.traceTransaction(txid)).rejects.toThrow('trace size limit exceeded')
      assert.isTrue(sawLargeMemory)
      assert.strictEqual((copy.stateManager as MerkleStateManager)['_checkpointCount'], 0)
    } finally {
      replay.mockRestore()
    }
  })

  it.each(['steps', 'stack', 'storage', 'return'])(
    'enforces the node budget for %s even when memory capture is disabled',
    async (kind) => {
      const code =
        kind === 'steps'
          ? `${'600050'.repeat(120)}00`
          : kind === 'stack'
            ? `${'6001'.repeat(48)}00`
            : kind === 'storage'
              ? `6001600055${'60005450'.repeat(24)}00`
              : '6180006000f3'
      const { node, core, provider, txid, receiver } = await transaction(code, 65536)
      const root = await core.stateManager.getStateRoot()
      const options = {
        disableMemory: true,
        limit: 0,
        timeout: '1m',
      }
      await expect(node.debug.traceTransaction(txid, options)).rejects.toThrow(
        'trace size limit exceeded',
      )
      await expect(
        provider.request({ method: 'debug_traceTransaction', params: [txid, options] }),
      ).rejects.toThrow('trace size limit exceeded')
      assert.deepEqual(await core.stateManager.getStateRoot(), root)
      assert.strictEqual(
        bytesToBigInt(
          await core.stateManager.getStorage(parseTronAddress(receiver), new Uint8Array(32)),
        ),
        kind === 'storage' ? 1n : 0n,
      )
      if (kind === 'stack') {
        assert.isFalse(
          (await node.debug.traceTransaction(txid, { disableMemory: true, disableStack: true }))
            .failed,
        )
      }
      if (kind === 'storage') {
        assert.isFalse(
          (await node.debug.traceTransaction(txid, { disableMemory: true, disableStorage: true }))
            .failed,
        )
      }
    },
  )

  it('rolls back both parent and child writes when a nested replay exceeds the budget', async () => {
    const { node, core, provider, owner, receiver } = await transaction('00', 65536)
    const child = parseTronAddress(
      TronWeb.address.fromPrivateKey((await node.admin.accounts()).privateKeys[2]) as string,
    )
    await node.tre.setAccountCode(child.toString(), '60016000556001630003ffff5300')
    const parent = `60026000556000600060006000600073${child.toString().slice(2)}62fffffff1${'600050'.repeat(20)}00`
    await node.tre.setAccountCode(receiver, parent)
    const built = await provider.request({
      method: 'wallet/triggersmartcontract',
      params: {
        owner_address: owner,
        contract_address: receiver,
        data: '00',
        fee_limit: 100_000_000,
      },
    })
    const tx = built.transaction!
    assert.isTrue(
      (await provider.request({ method: 'wallet/broadcasttransaction', params: tx })).result,
    )
    const root = await core.stateManager.getStateRoot()
    const copy = await core.vm.shallowCopy()
    const replay = vi.spyOn(core.vm, 'shallowCopy').mockResolvedValueOnce(copy)
    try {
      await expect(node.debug.traceTransaction(tx.txID)).rejects.toThrow(
        'trace size limit exceeded',
      )
      assert.strictEqual((copy.stateManager as MerkleStateManager)['_checkpointCount'], 0)
      assert.deepEqual(
        await copy.stateManager.getStateRoot(),
        core.txs.get(tx.txID)!.execution!.stateRoot,
      )
      assert.deepEqual(await core.stateManager.getStateRoot(), root)
      assert.strictEqual(
        bytesToBigInt(await copy.stateManager.getStorage(child, new Uint8Array(32))),
        0n,
      )
      assert.strictEqual(
        bytesToBigInt(
          await copy.stateManager.getStorage(parseTronAddress(receiver), new Uint8Array(32)),
        ),
        0n,
      )
      assert.strictEqual(
        bytesToBigInt(await core.stateManager.getStorage(child, new Uint8Array(32))),
        1n,
      )
      assert.strictEqual(
        bytesToBigInt(
          await core.stateManager.getStorage(parseTronAddress(receiver), new Uint8Array(32)),
        ),
        2n,
      )
    } finally {
      replay.mockRestore()
    }
  })
})
