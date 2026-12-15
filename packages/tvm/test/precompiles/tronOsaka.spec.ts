import { Common, TronMainnet } from '@tvmjs/common'
import {
  Address,
  bigIntToBytes,
  bytesToBigInt,
  concatBytes,
  hexToBytes,
  setLengthLeft,
} from '@tvmjs/util'
import { assert, describe, it } from 'vitest'

import { TVMError, createTVM } from '../../src/index.ts'
import { precompile05 } from '../../src/precompiles/05-modexp.ts'

const word = (value: bigint | number) => setLengthLeft(bigIntToBytes(BigInt(value)), 32)
const input = (b: number, e: number, m: number, exponent = 2n, modulus = 3n) =>
  concatBytes(
    word(b),
    word(e),
    word(m),
    b === 0 ? new Uint8Array() : setLengthLeft(Uint8Array.of(1), b),
    e === 0 ? new Uint8Array() : setLengthLeft(bigIntToBytes(exponent), e),
    m === 0 ? new Uint8Array() : setLengthLeft(bigIntToBytes(modulus), m),
  )

async function setup(osaka: boolean) {
  const common = new Common({ chain: TronMainnet, activatedProposals: osaka ? [96] : [] })
  const tvm = await createTVM({ common })
  return {
    tvm,
    run: (data: Uint8Array, gasLimit = 1_000_000n) =>
      precompile05({ common, _TVM: tvm, data, gasLimit }),
  }
}

// Expected charges are derived from PrecompiledContracts.ModExp at java-tron
// 5c449a18a2bb995d3b688d1587e664d909b473c7; these are not captured Java results.
describe('TRON MODEXP before and after Proposal 96', () => {
  it.each([
    { bytes: 1, oldEnergy: 0n, osakaEnergy: 500n },
    { bytes: 64, oldEnergy: 204n, osakaEnergy: 500n },
    { bytes: 65, oldEnergy: 211n, osakaEnergy: 500n },
    { bytes: 1024, oldEnergy: 17868n, osakaEnergy: 32768n },
  ])(
    'charges each formula for $bytes-byte base and modulus',
    async ({ bytes, oldEnergy, osakaEnergy }) => {
      for (const osaka of [false, true]) {
        const { run } = await setup(osaka)
        const result = run(input(bytes, 1, bytes))
        assert.isUndefined(result.exceptionError)
        assert.strictEqual(result.executionGasUsed, osaka ? osakaEnergy : oldEnergy)
        assert.strictEqual(result.returnValue.length, bytes)
        assert.strictEqual(bytesToBigInt(result.returnValue), 1n)
      }
    },
  )

  it.each([
    { exponent: 1n, oldEnergy: 1638n, osakaEnergy: 2048n },
    { exponent: 1n << 263n, oldEnergy: 53862n, osakaEnergy: 34688n },
  ])(
    'prices 33-byte exponents including their leading word: $exponent',
    async ({ exponent, oldEnergy, osakaEnergy }) => {
      for (const osaka of [false, true]) {
        const { run } = await setup(osaka)
        const result = run(input(64, 33, 64, exponent))
        assert.strictEqual(result.executionGasUsed, osaka ? osakaEnergy : oldEnergy)
        assert.strictEqual(bytesToBigInt(result.returnValue), 1n)
      }
    },
  )

  it.each([false, true])('checks the exact Energy boundary (Osaka: %s)', async (osaka) => {
    const { run } = await setup(osaka)
    const energy = osaka ? 500n : 204n
    const data = input(64, 1, 64)
    const failed = run(data, energy - 1n)
    assert.strictEqual(failed.exceptionError?.error, TVMError.errorMessages.OUT_OF_GAS)
    assert.strictEqual(failed.executionGasUsed, energy - 1n)
    assert.isUndefined(run(data, energy).exceptionError)
  })

  it.each([false, true])(
    'uses the matching zero-modulus return length (Osaka: %s)',
    async (osaka) => {
      const { run } = await setup(osaka)
      for (const modLen of [0, 1, 4, 32]) {
        const result = run(input(1, 1, modLen, 2n, 0n))
        assert.isUndefined(result.exceptionError)
        assert.deepEqual(result.returnValue, new Uint8Array(osaka ? modLen : 0))
      }
    },
  )

  it.each([false, true])(
    'pads truncated input and handles empty input (Osaka: %s)',
    async (osaka) => {
      const { run } = await setup(osaka)
      const empty = run(new Uint8Array())
      assert.isUndefined(empty.exceptionError)
      assert.strictEqual(empty.executionGasUsed, osaka ? 500n : 0n)
      assert.isEmpty(empty.returnValue)
      // No exponent/modulus bytes at all is interpreted as zero, not a host error.
      const truncated = run(concatBytes(word(1), word(32), word(1), Uint8Array.of(2)))
      assert.deepEqual(truncated.returnValue, new Uint8Array(osaka ? 1 : 0))
      // One supplied byte is right-padded to the 32-byte exponent head (highest bit 255).
      const partialHead = run(concatBytes(word(1), word(32), word(1), Uint8Array.of(1, 0x80)))
      assert.strictEqual(partialHead.executionGasUsed, osaka ? 4080n : 12n)
    },
  )

  it.each(['base', 'exponent', 'modulus'])(
    'rejects a 1025-byte $s only with Osaka',
    async (arg) => {
      const b = arg === 'base' ? 1025 : 1
      const e = arg === 'exponent' ? 1025 : 1
      const m = arg === 'modulus' ? 1025 : 1
      const data = input(b, e, m)
      const legacy = await setup(false)
      assert.isUndefined(legacy.run(data).exceptionError)
      const osaka = await setup(true)
      const result = osaka.run(data)
      assert.strictEqual(result.exceptionError?.error, TVMError.errorMessages.OUT_OF_GAS)
      assert.strictEqual(result.executionGasUsed, 1_000_000n)
      assert.isEmpty(result.returnValue)
    },
  )

  it('rejects huge declared lengths before allocating their arguments', async () => {
    const huge = (1n << 256n) - 1n
    for (const osaka of [false, true]) {
      const { run } = await setup(osaka)
      const result = run(concatBytes(word(huge), word(huge), word(huge)))
      assert.strictEqual(result.exceptionError?.error, TVMError.errorMessages.OUT_OF_GAS)
    }
    const { run } = await setup(false)
    // Saturated lengths clamp the charge to Long.MAX_VALUE, still above this budget.
    const limit = (1n << 63n) - 2n
    const result = run(concatBytes(word(huge), word(huge), word(huge)), limit)
    assert.strictEqual(result.executionGasUsed, limit)
    assert.strictEqual(result.exceptionError?.error, TVMError.errorMessages.OUT_OF_GAS)
  })

  it.each([false, true])(
    'reverts storage after a successful MODEXP child call (Osaka: %s)',
    async (osaka) => {
      const { tvm } = await setup(osaka)
      const outer = new Address(hexToBytes(`0x${'02'.repeat(20)}`))
      await tvm.stateManager.putCode(
        outer,
        hexToBytes('0x6001600055366000600037600060003660006005612710fa5060006000fd'),
      )
      const result = await tvm.runCall({ to: outer, data: input(64, 1, 64), gasLimit: 100_000n })
      assert.strictEqual(result.execResult.exceptionError?.error, TVMError.errorMessages.REVERT)
      assert.isEmpty(await tvm.stateManager.getStorage(outer, word(0)))
      assert.deepEqual(result.execResult.logs, [])
    },
  )

  it('keeps the Osaka length rejection within its child frame', async () => {
    const { tvm } = await setup(true)
    const outer = new Address(hexToBytes(`0x${'01'.repeat(20)}`))
    // Copy calldata, STATICCALL MODEXP with 10,000 Energy, then write its failure flag.
    await tvm.stateManager.putCode(
      outer,
      hexToBytes('0x366000600037600060003660006005612710fa600055600160015500'),
    )
    const result = await tvm.runCall({
      to: outer,
      data: concatBytes(word(0), word(1025), word(0)),
      gasLimit: 100_000n,
    })
    assert.isUndefined(result.execResult.exceptionError)
    assert.isTrue(result.execResult.executionGasUsed < 100_000n)
    assert.isEmpty(await tvm.stateManager.getStorage(outer, word(0)))
    assert.deepEqual(await tvm.stateManager.getStorage(outer, word(1)), Uint8Array.of(1))
  })
})

describe('Proposal 96 CLZ selection', () => {
  it.each([false, true])('selects CLZ without explicit EIPs (Osaka: %s)', async (osaka) => {
    const { tvm } = await setup(osaka)
    assert.isFalse(tvm.common.isActivatedEIP(7939))
    const result = await tvm.runCode({ code: hexToBytes('0x60081e'), gasLimit: 100n })
    if (osaka) {
      assert.isUndefined(result.exceptionError)
      assert.strictEqual(result.runState!.stack.peek(1)[0], 252n)
      assert.strictEqual(result.executionGasUsed, 8n)
    } else {
      assert.strictEqual(result.exceptionError?.error, TVMError.errorMessages.INVALID_OPCODE)
    }
  })
})
