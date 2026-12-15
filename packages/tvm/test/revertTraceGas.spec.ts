import { hexToBytes } from '@tvmjs/util'
import { assert, describe, it } from 'vitest'

import { createTVM } from '../src/index.ts'
import { Memory } from '../src/memory.ts'

describe('REVERT trace gas and memory expansion safety', () => {
  it('should NOT expand memory or call extend() on REVERT with insufficient gas', async () => {
    let extendCalls = 0
    let readCalls = 0

    const origExtend = Memory.prototype.extend
    Memory.prototype.extend = function (offset: number, size: number) {
      extendCalls++
      return origExtend.call(this, offset, size)
    }

    const origRead = Memory.prototype.read
    Memory.prototype.read = function (offset: number, size: number, avoidCopy?: boolean) {
      readCalls++
      return origRead.call(this, offset, size, avoidCopy)
    }

    try {
      const tvm = await createTVM()
      // PUSH4 0x04000000 (64MB)
      // PUSH1 0x00
      // REVERT
      const code = new Uint8Array([0x63, 0x04, 0x00, 0x00, 0x00, 0x60, 0x00, 0xfd])
      let stepHookExecuted = false

      tvm.events.on('step', (step) => {
        if (step.opcode.name === 'REVERT') {
          stepHookExecuted = true
          assert.isUndefined(step.error, 'error should be undefined when gas is insufficient')
        }
      })

      const res = await tvm.runCode({
        code,
        gasLimit: 30000n,
      })

      assert.isTrue(stepHookExecuted, 'step hook should have run for REVERT opcode')
      assert.strictEqual(res.exceptionError?.error, 'out of gas')
      assert.strictEqual(readCalls, 0, 'Memory.read should not be called')
      assert.strictEqual(extendCalls, 0, 'Memory.extend should not be called')
    } finally {
      Memory.prototype.extend = origExtend
      Memory.prototype.read = origRead
    }
  })

  it('should provide error data in step hook when gas is sufficient', async () => {
    const tvm = await createTVM()
    // PUSH1 0x20 PUSH1 0x00 MSTORE PUSH1 0x04 PUSH1 0x00 REVERT
    const code = hexToBytes('0x602060005260046000fd')
    let traceError: Uint8Array | undefined

    tvm.events.on('step', (step) => {
      if (step.opcode.name === 'REVERT') {
        traceError = step.error
      }
    })

    const res = await tvm.runCode({
      code,
      gasLimit: 100000n,
    })

    assert.isDefined(traceError, 'trace error should be defined')
    assert.strictEqual(traceError?.length, 4, 'trace error length should be 4')
    assert.strictEqual(res.returnValue?.length, 4, 'returnValue length should be 4')
  })

  it('Memory.prototype.peek should safely read without extending _store', () => {
    const memory = new Memory()
    const initialStoreLength = memory._store.length

    // Write 4 bytes at offset 0
    memory.write(0, 4, new Uint8Array([1, 2, 3, 4]))

    // Peek within allocated memory
    const peek1 = memory.peek(0, 4)
    assert.deepEqual(peek1, new Uint8Array([1, 2, 3, 4]))
    assert.strictEqual(memory._store.length, initialStoreLength)

    // Peek partially beyond store length
    const peekBeyond = memory.peek(0, initialStoreLength + 100)
    assert.strictEqual(peekBeyond.length, initialStoreLength + 100)
    assert.strictEqual(peekBeyond[0], 1)
    assert.strictEqual(peekBeyond[10], 0)
    assert.strictEqual(memory._store.length, initialStoreLength, '_store should not be mutated')

    // Peek completely beyond store length
    const peekFar = memory.peek(initialStoreLength + 1000, 50)
    assert.strictEqual(peekFar.length, 50)
    assert.isTrue(peekFar.every((b) => b === 0))
    assert.strictEqual(memory._store.length, initialStoreLength, '_store should not be mutated')
  })

  it('step event memory is an isolated zero-padded snapshot', async () => {
    const tvm = await createTVM()
    // 1) Write 0x11 at offset 0, then overwrite offset 0 with 0x22.
    //    The earlier step snapshot must retain 0x11 and not be mutated by later writes.
    // PUSH1 0x11 PUSH1 0x00 MSTORE8 PUSH1 0x22 PUSH1 0x00 MSTORE8 STOP
    const overwriteCode = hexToBytes('0x6011600053602260005300')
    const snapshots: { op: string; mem: Uint8Array }[] = []
    const onStep = (step: { opcode: { name: string }; memory: Uint8Array }) => {
      snapshots.push({ op: step.opcode.name, mem: step.memory })
    }
    tvm.events.on('step', onStep)
    await tvm.runCode({ code: overwriteCode, gasLimit: 100000n })
    tvm.events.removeListener('step', onStep)

    const secondPush = snapshots[3]
    const stopStep = snapshots[snapshots.length - 1]
    assert.strictEqual(secondPush.mem[0], 0x11, 'earlier snapshot must not be overwritten')
    assert.strictEqual(stopStep.mem[0], 0x22, 'later snapshot must see updated byte')

    // 2) CALL to empty account with retLength = 0x2800 (10240 > 8192 initial _store.length).
    //    Empty return leaves _store unexpanded, yet subsequent step.memory must be 10240 bytes.
    // PUSH2 0x2800 PUSH1 0x00 PUSH1 0x00 PUSH1 0x00 PUSH1 0x00 PUSH1 0x01 GAS CALL STOP
    const callCode = hexToBytes('0x612800600060006000600060015af100')
    let stopMemoryLength = -1
    let stopWordCount = -1n
    const onCallStep = (step: {
      opcode: { name: string }
      memory: Uint8Array
      memoryWordCount: bigint
    }) => {
      if (step.opcode.name === 'STOP') {
        stopMemoryLength = step.memory.length
        stopWordCount = step.memoryWordCount
      }
    }
    tvm.events.on('step', onCallStep)
    await tvm.runCode({ code: callCode, gasLimit: 500000n })
    tvm.events.removeListener('step', onCallStep)

    assert.strictEqual(stopWordCount, 320n)
    assert.strictEqual(stopMemoryLength, 10240)
  })

  it('preserves deferred step.memory reads after execution via copy-on-write', async () => {
    const tvm = await createTVM()
    // PUSH1 0x11 PUSH1 0x00 MSTORE8 PUSH1 0x22 PUSH1 0x00 MSTORE8 STOP
    const overwriteCode = hexToBytes('0x6011600053602260005300')
    const savedSteps: { opcode: { name: string }; memory: Uint8Array }[] = []
    const saveStepOnly = (step: { opcode: { name: string }; memory: Uint8Array }) => {
      // Save the step object without reading `step.memory` during the callback.
      savedSteps.push(step)
    }
    tvm.events.on('step', saveStepOnly)
    await tvm.runCode({ code: overwriteCode, gasLimit: 100000n })
    tvm.events.removeListener('step', saveStepOnly)

    // Deferred reads after execution must still observe 0x11 before the second MSTORE8.
    assert.strictEqual(savedSteps[3].memory[0], 0x11)
    assert.strictEqual(savedSteps[4].memory[0], 0x11)
    assert.strictEqual(savedSteps[savedSteps.length - 1].memory[0], 0x22)
    // Repeated reads on the same step return the cached snapshot; mutating it isolates sibling steps.
    assert.strictEqual(savedSteps[3].memory, savedSteps[3].memory)
    savedSteps[3].memory[0] = 0x99
    assert.strictEqual(savedSteps[4].memory[0], 0x11)
  })

  it('skips Memory.snapshot and copy-on-write clones when captureStepMemory is false', async () => {
    const tvm = await createTVM()
    // Expand memory to 64 KiB, then perform 10 MSTORE8 writes and STOP.
    const code = hexToBytes(`0x60016201000053${'6022600053'.repeat(10)}00`)
    let snapshotCalls = 0
    const origSnapshot = Memory.prototype.snapshot
    Memory.prototype.snapshot = function (size: number) {
      snapshotCalls++
      return origSnapshot.call(this, size)
    }
    try {
      let stepCount = 0
      const ignoreMemory = () => {
        stepCount++
      }
      tvm.captureStepMemory = false
      tvm.events.on('step', ignoreMemory)
      await tvm.runCode({ code, gasLimit: 500000n })
      tvm.events.removeListener('step', ignoreMemory)
      assert.isAbove(stepCount, 30)
      assert.strictEqual(snapshotCalls, 0, 'snapshot must not run when captureStepMemory is false')
    } finally {
      tvm.captureStepMemory = true
      Memory.prototype.snapshot = origSnapshot
    }
  })
})
