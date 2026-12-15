import { TronWeb, utils } from 'tronweb'
import { describe, expect, it, vi } from 'vitest'

import { nodeCore } from '../../src/core/nodeAccess.ts'
import { TraceBudgetError, TraceTimeoutError } from '../../src/development/traceErrors.ts'
import { parseTraceTimeout } from '../../src/development/traceTimeout.ts'
import { TronNode } from '../../src/node.ts'
import { InvalidParamsError, TronProvider } from '../../src/provider.ts'

describe('trace timeout parsing', () => {
  it.each([
    [undefined, 5000],
    [5, 5],
    [0.5, 0.5],
    ['0.1ms', 0.1],
    ['5', 5],
    ['5ms', 5],
    ['5s', 5000],
    ['1.5s', 1500],
    ['2m', 120000],
    ['2h', 7200000],
    [' 24 H ', 86400000],
  ])('parses %s into %s milliseconds', (input, expected) => {
    expect(parseTraceTimeout(input)).toBe(expected)
  })

  it.each([
    'invalid',
    '-1s',
    '1d',
    '1e3s',
    '1s extra',
    '',
    '0s',
    '9'.repeat(309) + 's',
    '9'.repeat(308) + 'h',
    '25h',
    Infinity,
    NaN,
    -1,
    0,
    86400001,
    null,
    true,
    false,
    [],
    {},
    '   ',
  ])('rejects invalid or unbounded duration %s', (input) => {
    expect(() => parseTraceTimeout(input)).toThrow(InvalidParamsError)
  })

  it('does not echo oversized invalid inputs in errors', () => {
    try {
      parseTraceTimeout('x'.repeat(100000))
      expect.fail('invalid timeout must throw')
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidParamsError)
      expect((error as Error).message.length).toBeLessThan(100)
    }
  })

  it('times out queued trace requests while waiting behind an active replay and frees the slot', async () => {
    const node = await TronNode.create()
    const provider = new TronProvider(node)
    const [key] = (await node.admin.accounts()).privateKeys
    const owner = TronWeb.address.toHex(TronWeb.address.fromPrivateKey(key) as string)
    const target = '41' + '33'.repeat(20)
    await node.tre.setAccountCode(target, '600160005500')
    const built = await provider.request({
      method: 'wallet/triggersmartcontract',
      params: { owner_address: owner, contract_address: target, fee_limit: 100_000_000 },
    })
    const signed = utils.crypto.signTransaction(key, built.transaction!)
    const sent = await provider.request({ method: 'wallet/broadcasttransaction', params: signed })
    expect(sent.result).toBe(true)

    let releaseFirst!: () => void
    const firstEntered = new Promise<void>((resolve) => {
      const vm = nodeCore(node).vm
      const realShallowCopy = vm.shallowCopy.bind(vm)
      vi.spyOn(vm, 'shallowCopy').mockImplementationOnce(async () => {
        resolve()
        await new Promise<void>((done) => {
          releaseFirst = done
        })
        return realShallowCopy()
      })
    })

    const first = node.debug.traceTransaction(built.transaction!.txID, { timeout: '10s' })
    await firstEntered
    const queued = node.debug.traceTransaction(built.transaction!.txID, { timeout: '25ms' })
    await expect(queued).rejects.toBeInstanceOf(TraceTimeoutError)

    releaseFirst()
    const traced = await first
    expect(traced.failed).toBe(false)
  })

  it('detaches step listeners once structLogger reaches limit', async () => {
    const node = await TronNode.create()
    const provider = new TronProvider(node)
    const [key] = (await node.admin.accounts()).privateKeys
    const owner = TronWeb.address.toHex(TronWeb.address.fromPrivateKey(key) as string)
    const target = '41' + '44'.repeat(20)
    // 10 PUSH1+POP pairs followed by STOP (> 20 opcodes)
    await node.tre.setAccountCode(target, '600150'.repeat(10) + '00')
    const built = await provider.request({
      method: 'wallet/triggersmartcontract',
      params: { owner_address: owner, contract_address: target, fee_limit: 100_000_000 },
    })
    const signed = utils.crypto.signTransaction(key, built.transaction!)
    const sent = await provider.request({ method: 'wallet/broadcasttransaction', params: signed })
    expect(sent.result).toBe(true)

    let stepEmits = 0
    let maxStepListenersDuringSummary = -1
    const vm = nodeCore(node).vm
    const realShallowCopy = vm.shallowCopy.bind(vm)
    vi.spyOn(vm, 'shallowCopy').mockImplementationOnce(async () => {
      const copy = await realShallowCopy()
      const tvmEmitter = copy.tvm as unknown as {
        _emit(topic: string, data: unknown): Promise<void>
      }
      const origEmit = tvmEmitter._emit.bind(copy.tvm)
      vi.spyOn(tvmEmitter, '_emit').mockImplementation(async (topic: string, data: unknown) => {
        if (topic === 'step') stepEmits++
        if (topic === 'stepSummary') {
          maxStepListenersDuringSummary = Math.max(
            maxStepListenersDuringSummary,
            copy.tvm.events!.listenerCount('step'),
          )
        }
        return origEmit(topic, data)
      })
      return copy
    })

    const trace = await node.debug.traceTransaction(built.transaction!.txID, { limit: 1 })
    expect(trace.failed).toBe(false)
    expect(trace.structLogs).toHaveLength(1)
    // Only the first opcode emits 'step'; subsequent opcodes have zero 'step' listeners and only run 'stepSummary'.
    expect(stepEmits).toBe(1)
    expect(maxStepListenersDuringSummary).toBe(0)
  })

  it('skips memory snapshot copies when disableMemory is true or budget is exceeded', async () => {
    const node = await TronNode.create({ runtime: { maxTraceBytes: 65536 } })
    const provider = new TronProvider(node)
    const [key] = (await node.admin.accounts()).privateKeys
    const owner = TronWeb.address.toHex(TronWeb.address.fromPrivateKey(key) as string)
    const target = '41' + '55'.repeat(20)
    // Expand memory to 64 KiB via MSTORE8 at 0x010000, then run 5 PUSH1+POP pairs and STOP.
    await node.tre.setAccountCode(target, `60016201000053${'600150'.repeat(5)}00`)
    const built = await provider.request({
      method: 'wallet/triggersmartcontract',
      params: { owner_address: owner, contract_address: target, fee_limit: 100_000_000 },
    })
    const signed = utils.crypto.signTransaction(key, built.transaction!)
    const sent = await provider.request({ method: 'wallet/broadcasttransaction', params: signed })
    expect(sent.result).toBe(true)

    let memoryGetterCalls = 0
    let maxMemoryReadBytes = 0
    const vm = nodeCore(node).vm
    const realShallowCopy = vm.shallowCopy.bind(vm)
    const copySpy = vi.spyOn(vm, 'shallowCopy').mockImplementation(async () => {
      const copy = await realShallowCopy()
      const tvmEmitter = copy.tvm as unknown as {
        _emit(topic: string, data: unknown): Promise<void>
      }
      const origEmit = tvmEmitter._emit.bind(copy.tvm)
      vi.spyOn(tvmEmitter, '_emit').mockImplementation(async (topic: string, data: unknown) => {
        if (topic === 'step' && data !== null && typeof data === 'object') {
          const desc = Object.getOwnPropertyDescriptor(data, 'memory')
          if (desc?.get !== undefined) {
            const origGet = desc.get
            Object.defineProperty(data, 'memory', {
              enumerable: true,
              configurable: true,
              get() {
                memoryGetterCalls++
                const mem = origGet.call(data) as Uint8Array
                maxMemoryReadBytes = Math.max(maxMemoryReadBytes, mem.length)
                return mem
              },
            })
          }
        }
        return origEmit(topic, data)
      })
      return copy
    })

    try {
      const noMem = await node.debug.traceTransaction(built.transaction!.txID, {
        disableMemory: true,
      })
      expect(noMem.failed).toBe(false)
      expect(noMem.structLogs.length).toBeGreaterThan(10)
      expect(memoryGetterCalls).toBe(0)

      // Even with memory capture enabled, exceeding maxTraceBytes must abort before copying 64 KiB.
      await expect(
        node.debug.traceTransaction(built.transaction!.txID, { disableMemory: false }),
      ).rejects.toBeInstanceOf(TraceBudgetError)
      expect(maxMemoryReadBytes).toBeLessThan(65536)
    } finally {
      copySpy.mockRestore()
    }
  })

  it('times out while waiting for the node write lock without waiting for lock release', async () => {
    const node = await TronNode.create()
    const provider = new TronProvider(node)
    const [key] = (await node.admin.accounts()).privateKeys
    const owner = TronWeb.address.toHex(TronWeb.address.fromPrivateKey(key) as string)
    const target = '41' + '66'.repeat(20)
    await node.tre.setAccountCode(target, '600160005500')
    const built = await provider.request({
      method: 'wallet/triggersmartcontract',
      params: { owner_address: owner, contract_address: target, fee_limit: 100_000_000 },
    })
    const signed = utils.crypto.signTransaction(key, built.transaction!)
    const sent = await provider.request({ method: 'wallet/broadcasttransaction', params: signed })
    expect(sent.result).toBe(true)

    let releaseLock!: () => void
    let lockEntered!: () => void
    const entered = new Promise<void>((resolve) => {
      lockEntered = resolve
    })
    const lockHeld = nodeCore(node).withWriteLock(async () => {
      lockEntered()
      await new Promise<void>((resolve) => {
        releaseLock = resolve
      })
    })
    await entered

    const shallowCopySpy = vi.spyOn(nodeCore(node).vm, 'shallowCopy')
    let lockStillHeldAtReject = false
    let resolvedLock = false
    void lockHeld.then(() => {
      resolvedLock = true
    })

    const started = Date.now()
    try {
      await expect(
        node.debug.traceTransaction(built.transaction!.txID, { timeout: '25ms' }),
      ).rejects.toBeInstanceOf(TraceTimeoutError)
      lockStillHeldAtReject = !resolvedLock
      expect(Date.now() - started).toBeLessThan(150)
      expect(lockStillHeldAtReject).toBe(true)
    } finally {
      releaseLock()
      await lockHeld
    }

    // Drain any queued no-op callback on the write queue and verify shallowCopy was skipped.
    await nodeCore(node).withWriteLock(async () => {})
    expect(shallowCopySpy).not.toHaveBeenCalled()
    shallowCopySpy.mockRestore()

    // Subsequent trace succeeds once the write lock is free.
    const ok = await node.debug.traceTransaction(built.transaction!.txID, { timeout: '5s' })
    expect(ok.failed).toBe(false)
  })

  it('disables step memory CoW during normal internal-call capture when no external step listener is attached', async () => {
    const node = await TronNode.create()
    const provider = new TronProvider(node)
    const [key] = (await node.admin.accounts()).privateKeys
    const owner = TronWeb.address.toHex(TronWeb.address.fromPrivateKey(key) as string)
    const target = '41' + '88'.repeat(20)
    await node.tre.setAccountCode(target, '6001600053602260005300')

    const core = nodeCore(node)
    const observedFlags: (boolean | undefined)[] = []
    const origEmit = (
      core.vm.tvm as unknown as { _emit(topic: string, data: unknown): Promise<void> }
    )._emit.bind(core.vm.tvm)
    const emitSpy = vi
      .spyOn(
        core.vm.tvm as unknown as { _emit(topic: string, data: unknown): Promise<void> },
        '_emit',
      )
      .mockImplementation(async (topic: string, data: unknown) => {
        if (topic === 'step') observedFlags.push(core.vm.tvm.captureStepMemory)
        return origEmit(topic, data)
      })
    try {
      const built = await provider.request({
        method: 'wallet/triggersmartcontract',
        params: { owner_address: owner, contract_address: target, fee_limit: 100_000_000 },
      })
      const signed = utils.crypto.signTransaction(key, built.transaction!)
      const sent = await provider.request({ method: 'wallet/broadcasttransaction', params: signed })
      expect(sent.result).toBe(true)
      expect(observedFlags.length).toBeGreaterThan(0)
      expect(observedFlags.every((flag) => flag === false)).toBe(true)
      expect(core.vm.tvm.captureStepMemory).toBe(true)
    } finally {
      emitSpy.mockRestore()
    }
  })

  it('does not accumulate write-lock waiters across repeated trace timeouts', async () => {
    const node = await TronNode.create()
    const core = nodeCore(node)

    let lockEntered!: () => void
    let releaseLock!: () => void
    const entered = new Promise<void>((resolve) => {
      lockEntered = resolve
    })
    const held = core.withWriteLock(async () => {
      lockEntered()
      await new Promise<void>((resolve) => {
        releaseLock = resolve
      })
    })
    await entered

    try {
      // 1) Native cancellable write lock removes each timed-out waiter immediately.
      for (let i = 0; i < 40; i++) {
        await expect(
          node.debug.traceTransaction('00'.repeat(32), { timeout: 5 }),
        ).rejects.toBeInstanceOf(TraceTimeoutError)
      }
      const waiters = (core as unknown as { writeWaiters: unknown[] }).writeWaiters
      expect(waiters).toHaveLength(0)

      // 2) Even if withWriteLock is wrapped without forwarding deadline options,
      //    traceSlot stays reserved until the single orphaned lock promise settles.
      const origWithLock = core.withWriteLock.bind(core)
      let pending = 0
      let maxPending = 0
      core.withWriteLock = ((task: () => Promise<unknown>) => {
        pending++
        maxPending = Math.max(maxPending, pending)
        return origWithLock(task).finally(() => {
          pending--
        })
      }) as typeof core.withWriteLock
      try {
        for (let i = 0; i < 40; i++) {
          await expect(
            node.debug.traceTransaction('00'.repeat(32), { timeout: 5 }),
          ).rejects.toBeInstanceOf(TraceTimeoutError)
        }
        expect(maxPending).toBe(1)
        expect(pending).toBe(1)
      } finally {
        releaseLock()
        await held
        await origWithLock(async () => {})
        core.withWriteLock = origWithLock
      }
      expect(pending).toBe(0)
    } finally {
      releaseLock()
      await held
    }
  })
})
