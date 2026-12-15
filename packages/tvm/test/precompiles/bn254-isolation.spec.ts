import { bn254 } from '@noble/curves/bn254.js'
import { Account, Address, bigIntToBytes, concatBytes, setLengthLeft } from '@tvmjs/util'
import { assert, describe, expect, it, vi } from 'vitest'

import { TVMError, createTVM } from '../../src/index.ts'
import { NobleBN254 } from '../../src/precompiles/bn254/noble.ts'

const word = (value: bigint) => setLengthLeft(bigIntToBytes(value), 32)
const g2 = bn254.G2.Point.BASE.toAffine()
const unpaired = concatBytes(
  word(1n),
  word(2n),
  word(g2.x.c1),
  word(g2.x.c0),
  word(g2.y.c1),
  word(g2.y.c0),
)

describe('BN254 result and error isolation', () => {
  it('returns independent infinity and pairing buffers across instances', () => {
    const backend = new NobleBN254()
    const infinity = backend.mul(new Uint8Array(96))
    const one = backend.pairing(new Uint8Array())
    const zero = backend.pairing(unpaired)
    assert.deepEqual(one, word(1n))
    assert.deepEqual(zero, word(0n))
    infinity.fill(255)
    one.fill(255)
    zero.fill(255)
    const other = new NobleBN254()
    assert.deepEqual(other.mul(new Uint8Array(96)), new Uint8Array(64))
    assert.deepEqual(other.add(new Uint8Array(128)), new Uint8Array(64))
    assert.deepEqual(other.pairing(new Uint8Array()), word(1n))
    assert.deepEqual(other.pairing(unpaired), word(0n))
  })

  it.each([6, 7, 8])(
    'returns a typed execution error for invalid input to precompile %s',
    async (id) => {
      const tvm = await createTVM()
      const caller = new Address(new Uint8Array(20).fill(1))
      await tvm.stateManager.putAccount(caller, new Account(0n, 10n))
      const data = new Uint8Array(id === 8 ? 192 : 128)
      data[31] = 1
      data[63] = 1
      const result = await tvm.runCall({
        caller,
        to: new Address(setLengthLeft(Uint8Array.of(id), 20)),
        data,
        gasLimit: 100000n,
      })
      assert.instanceOf(result.execResult.exceptionError, TVMError)
      assert.strictEqual(
        result.execResult.exceptionError?.error,
        TVMError.errorMessages.BN254_POINT_NOT_ON_CURVE,
      )
      assert.strictEqual(result.execResult.executionGasUsed, 100000n)
      assert.strictEqual((await tvm.stateManager.getAccount(caller))?.nonce, 1n)
    },
  )

  it.each([
    [6, 'add'],
    [7, 'mul'],
    [8, 'pairing'],
  ] as const)('fully rolls back host errors from precompile %s', async (id, method) => {
    const backend = new NobleBN254()
    const tvm = await createTVM({ bn254: backend })
    const caller = new Address(new Uint8Array(20).fill(1))
    await tvm.stateManager.putAccount(caller, new Account(0n, 10n))
    const failure = new Error('BN254 backend unavailable')
    const spy = vi.spyOn(backend, method).mockImplementationOnce(() => {
      throw failure
    })
    try {
      await expect(
        tvm.runCall({
          caller,
          to: new Address(setLengthLeft(Uint8Array.of(id), 20)),
          gasLimit: 100000n,
        }),
      ).rejects.toBe(failure)
    } finally {
      spy.mockRestore()
    }
    assert.strictEqual((await tvm.stateManager.getAccount(caller))?.nonce, 0n)
    assert.strictEqual(tvm.journal.checkpointDepth, 0)
    assert.strictEqual(tvm.stateManager.checkpointDepth, 0)
  })
})
