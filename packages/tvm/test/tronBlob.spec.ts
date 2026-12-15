import { Common, TronMainnet, TronNile, TronShasta } from '@tvmjs/common'
import { Address, hexToBytes } from '@tvmjs/util'
import { assert, describe, it } from 'vitest'

import { TVMError, createTVM } from '../src/index.ts'

// Fixed java-tron v4.8.2.3 instruction expectations. javaTronHistory.spec.ts
// independently replays the real Java P89/P96 and failure-boundary captures.
describe.each([TronMainnet, TronNile, TronShasta])('Proposal 89 on $name', (chain) => {
  it.each([[], [96], [89], [89, 96]].map((ids) => ({ ids })))(
    'gates both instructions with proposals $ids',
    async ({ ids }) => {
      const common = new Common({ chain, activatedProposals: ids })
      const tvm = await createTVM({ common })
      const enabled = ids.includes(89)
      for (const [byte, name, code, energy] of [
        [0x49, 'BLOBHASH', '600049', 6n],
        [0x4a, 'BLOBBASEFEE', '4a', 2n],
      ] as const) {
        assert.strictEqual(tvm.getActiveOpcodes().get(byte)?.name, enabled ? name : undefined)
        const result = await tvm.runCode({ code: hexToBytes(`0x${code}`), gasLimit: 100n })
        if (enabled) {
          assert.isUndefined(result.exceptionError)
          assert.strictEqual(result.executionGasUsed, energy)
          assert.deepEqual(result.runState!.stack.getStack(), [0n])
        } else {
          assert.strictEqual(result.exceptionError?.error, TVMError.errorMessages.INVALID_OPCODE)
        }
      }
      for (const id of [4844, 7516]) {
        assert.isFalse(common.isActivatedEIP(id))
        assert.throws(() => common.setEIPs([id]), /not supported by the TRON execution profile/)
      }
    },
  )
})

describe('Proposal 89 instruction boundaries', () => {
  async function setup() {
    return createTVM({ common: new Common({ chain: TronMainnet, activatedProposals: [89] }) })
  }

  it.each(['00', '01', 'ff'.repeat(32)])('returns zero for BLOBHASH index 0x%s', async (index) => {
    const tvm = await setup()
    // A lower sentinel must survive; only the top index is consumed.
    const push = (0x5f + index.length / 2).toString(16)
    const result = await tvm.runCode({ code: hexToBytes(`0x602a${push}${index}49`) })
    assert.isUndefined(result.exceptionError)
    assert.deepEqual(result.runState!.stack.getStack(), [42n, 0n])
    assert.strictEqual(result.executionGasUsed, 9n)
  })

  it.each([
    { code: '600049', energy: 6n },
    { code: '4a', energy: 2n },
  ])('enforces the exact Energy boundary for $code', async ({ code, energy }) => {
    const tvm = await setup()
    const success = await tvm.runCode({ code: hexToBytes(`0x${code}`), gasLimit: energy })
    assert.isUndefined(success.exceptionError)
    assert.strictEqual(success.executionGasUsed, energy)
    const failure = await tvm.runCode({ code: hexToBytes(`0x${code}`), gasLimit: energy - 1n })
    assert.strictEqual(failure.exceptionError?.error, TVMError.errorMessages.OUT_OF_GAS)
  })

  it('rejects an empty BLOBHASH stack and a full BLOBBASEFEE stack', async () => {
    const tvm = await setup()
    const empty = await tvm.runCode({ code: hexToBytes('0x49') })
    assert.strictEqual(empty.exceptionError?.error, TVMError.errorMessages.STACK_UNDERFLOW)
    const full = '6000'.repeat(1024)
    const hash = await tvm.runCode({ code: hexToBytes(`0x${full}49`) })
    assert.isUndefined(hash.exceptionError)
    assert.strictEqual(hash.runState!.stack.length, 1024)
    const fee = await tvm.runCode({ code: hexToBytes(`0x${full}4a`) })
    assert.strictEqual(fee.exceptionError?.error, TVMError.errorMessages.STACK_OVERFLOW)
  })

  it('rolls back writes and logs after a call using both instructions reverts', async () => {
    const tvm = await setup()
    const to = new Address(hexToBytes(`0x${'12'.repeat(20)}`))
    await tvm.stateManager.putCode(to, hexToBytes('0x6000494a0160010160005560006000a060006000fd'))
    const result = await tvm.runCall({ to, gasLimit: 100_000n })
    assert.strictEqual(result.execResult.exceptionError?.error, TVMError.errorMessages.REVERT)
    assert.isEmpty(result.execResult.logs ?? [])
    assert.isEmpty(await tvm.stateManager.getStorage(to, new Uint8Array(32)))
  })
})
