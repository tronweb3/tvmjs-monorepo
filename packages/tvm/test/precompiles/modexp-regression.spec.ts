import { Common, TronMainnet, TronNile, TronShasta } from '@tvmjs/common'
import { Address, bigIntToBytes, concatBytes, setLengthLeft } from '@tvmjs/util'
import { assert, describe, it } from 'vitest'

import { TVMError, createTVM } from '../../src/index.ts'
import { expMod, precompile05 } from '../../src/precompiles/05-modexp.ts'

const word = (value: number) => setLengthLeft(bigIntToBytes(BigInt(value)), 32)
const packet = (base: Uint8Array, exponent: Uint8Array, modulus: Uint8Array) =>
  concatBytes(
    word(base.length),
    word(exponent.length),
    word(modulus.length),
    base,
    exponent,
    modulus,
  )
const modexpAddress = new Address(setLengthLeft(Uint8Array.of(5), 20))

describe('MODEXP exponent scanning regressions', () => {
  it.each([false, true])(
    'matches exact powers including short circuits (Osaka: %s)',
    async (osaka) => {
      const common = new Common({ chain: TronMainnet, activatedProposals: osaka ? [65, 96] : [65] })
      const tvm = await createTVM({ common })
      const moduli = [1n, 2n, 3n, 4n, 17n, 256n, 257n, 65537n, (1n << 127n) - 1n, 1n << 128n]
      for (let i = 0; i < 512; i++) {
        const base = BigInt(i % 65)
        const exponent = BigInt((i * 73) % 512)
        const modulus = moduli[i % moduli.length]
        const expected = base ** exponent % modulus
        assert.strictEqual(expMod(base, exponent, modulus), expected)
        const data = packet(
          bigIntToBytes(base),
          setLengthLeft(bigIntToBytes(exponent), 2 + (i % 5)),
          bigIntToBytes(modulus),
        )
        const original = data.slice()
        const result = precompile05({ common, _TVM: tvm, data, gasLimit: 1_000_000n })
        assert.isUndefined(result.exceptionError)
        assert.deepEqual(
          result.returnValue,
          setLengthLeft(bigIntToBytes(expected), bigIntToBytes(modulus).length),
        )
        assert.deepEqual(data, original)
      }
    },
  )

  it.each([TronMainnet, TronNile, TronShasta])(
    'handles a 200,000-byte exponent at the exact Energy boundary on $name',
    async (chain) => {
      const common = new Common({ chain })
      const tvm = await createTVM({ common })
      assert.isFalse(common.isActivatedProposal(96))
      // 2^(256^n - 1) mod 3 = 2: this exercises the general loop, not a zero/one shortcut.
      const data = packet(Uint8Array.of(2), new Uint8Array(200_000).fill(255), Uint8Array.of(3))
      const energy = 79_999n
      const rejected = precompile05({ common, _TVM: tvm, data, gasLimit: energy - 1n })
      assert.strictEqual(rejected.exceptionError?.error, TVMError.errorMessages.OUT_OF_GAS)
      assert.strictEqual(rejected.executionGasUsed, energy - 1n)
      const started = performance.now()
      const result = precompile05({ common, _TVM: tvm, data, gasLimit: energy })
      assert.isUndefined(result.exceptionError)
      assert.strictEqual(result.executionGasUsed, energy)
      assert.deepEqual(result.returnValue, Uint8Array.of(2))
      // Broad allowance for slow runners; the old BigInt shifts take tens of seconds.
      assert.isBelow(performance.now() - started, 5_000)
    },
  )

  it('accepts the reported empty-base input through the default TVM', async () => {
    const tvm = await createTVM()
    const data = packet(new Uint8Array(), new Uint8Array(50_000).fill(255), Uint8Array.of(3))
    const result = await tvm.runCall({ to: modexpAddress, data, gasLimit: 19_999n })
    assert.isUndefined(result.execResult.exceptionError)
    assert.strictEqual(result.execResult.executionGasUsed, 19_999n)
    assert.deepEqual(result.execResult.returnValue, Uint8Array.of(0))
    assert.strictEqual(tvm.journal.checkpointDepth, 0)
    assert.strictEqual(tvm.stateManager.checkpointDepth, 0)
  })

  it('distinguishes long zero exponents from positive ones before reducing the base', async () => {
    const tvm = await createTVM()
    const exponent = new Uint8Array(50_000)
    for (const positive of [false, true]) {
      exponent[exponent.length - 1] = positive ? 1 : 0
      for (const base of [0, 6, 7]) {
        for (const modulus of [1, 3]) {
          const result = precompile05({
            common: tvm.common,
            _TVM: tvm,
            data: packet(Uint8Array.of(base), exponent, Uint8Array.of(modulus)),
            gasLimit: 19_987n,
          })
          assert.isUndefined(result.exceptionError)
          assert.strictEqual(result.executionGasUsed, 19_987n)
          assert.deepEqual(result.returnValue, Uint8Array.of((positive ? base : 1) % modulus))
        }
      }
    }
  })

  it('retains the Osaka length cap even when the result could short circuit', async () => {
    const common = new Common({ chain: TronMainnet, activatedProposals: [65, 96] })
    const tvm = await createTVM({ common })
    const result = precompile05({
      common,
      _TVM: tvm,
      data: packet(new Uint8Array(), new Uint8Array(50_000).fill(255), Uint8Array.of(1)),
      gasLimit: 100_000_000n,
    })
    assert.strictEqual(result.exceptionError?.error, TVMError.errorMessages.OUT_OF_GAS)
    assert.strictEqual(result.executionGasUsed, 100_000_000n)
  })
})
