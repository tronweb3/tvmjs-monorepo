import { assert, describe, it, vi } from 'vitest'

import { createTVM } from '../src/index.ts'
import { Stack } from '../src/stack.ts'

import type { StepSummary } from '../src/index.ts'

describe('TVM stepSummary event', () => {
  it('reports an unaffordable CALL before the common opcode charge rejects it', async () => {
    const tvm = await createTVM()
    const steps: string[] = []
    const summaries: string[] = []
    tvm.events.on('step', (step) => steps.push(step.opcode.name))
    tvm.events.on('stepSummary', (step) => summaries.push(step.opcode.name))
    const result = await tvm.runCode({
      code: Uint8Array.of(0x5f, 0x5f, 0x5f, 0x5f, 0x5f, 0x5f, 0x5f, 0xf1),
      gasLimit: 30n,
    })
    assert.strictEqual(result.exceptionError?.error, 'out of gas')
    assert.include(result.exceptionError?.detail, "'CALL'")
    assert.strictEqual(steps.at(-1), 'CALL')
    assert.strictEqual(summaries.at(-1), 'CALL')
  })
  it('emits stepSummary without copying the operand stack when step has no listeners', async () => {
    const tvm = await createTVM()
    const spy = vi.spyOn(Stack.prototype, 'getStack')
    const summaries: StepSummary[] = []

    const onSummary = (summary: StepSummary) => {
      summaries.push(summary)
    }
    tvm.events.on('stepSummary', onSummary)
    try {
      const result = await tvm.runCode({
        // PUSH1 0x01, PUSH1 0x02, ADD, STOP
        code: new Uint8Array([0x60, 0x01, 0x60, 0x02, 0x01, 0x00]),
      })
      assert.isUndefined(result.exceptionError)
      assert.strictEqual(spy.mock.calls.length, 0)
      assert.deepEqual(
        summaries.map((item) => item.opcode.name),
        ['PUSH1', 'PUSH1', 'ADD', 'STOP'],
      )
    } finally {
      tvm.events.removeListener('stepSummary', onSummary)
      spy.mockRestore()
    }
  })

  it('reports the operand count for legacy opcodes missing from the EOF table', async () => {
    const tvm = await createTVM()
    const inputs: (number | undefined)[] = []
    tvm.events.on('stepSummary', (step) => inputs.push(step.stackInputs))
    // KECCAK256(0, 0), EXTCODESIZE(hash), STOP
    await tvm.runCode({ code: Uint8Array.of(0x60, 0, 0x60, 0, 0x20, 0x3b, 0) })
    assert.deepEqual(inputs, [0, 0, 2, 1, 0])
  })

  it('still populates stack on the legacy step event when subscribed', async () => {
    const tvm = await createTVM()
    const spy = vi.spyOn(Stack.prototype, 'getStack')
    const steps: number[] = []
    const onStep = (step: { stack: bigint[] }) => {
      steps.push(step.stack.length)
    }
    tvm.events.on('step', onStep)
    try {
      await tvm.runCode({ code: new Uint8Array([0x60, 0x01, 0x60, 0x02, 0x01, 0x00]) })
      assert.strictEqual(spy.mock.calls.length, 4)
      assert.deepEqual(steps, [0, 1, 2, 1])
    } finally {
      tvm.events.removeListener('step', onStep)
      spy.mockRestore()
    }
  })
})
