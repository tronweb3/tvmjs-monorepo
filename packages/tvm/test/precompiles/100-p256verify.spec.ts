import { p256 } from '@noble/curves/nist.js'
import { Common, TronMainnet, TronNile, TronShasta } from '@tvmjs/common'
import { assert, beforeAll, describe, it } from 'vitest'

import { createTVM, getActivePrecompiles } from '../../src/index.ts'
import { precompile100 } from '../../src/precompiles/100-p256verify.ts'

import { Address, bigIntToBytes, bytesToBigInt, hexToBytes, setLengthLeft } from '@tvmjs/util'
import type { TVM } from '../../src/index.ts'
import type { PrecompileInput } from '../../src/precompiles/types.ts'

const testCases = [
  {
    name: 'valid signature verification',
    input: (() => {
      // Generate a test key pair and signature
      const privateKey = p256.utils.randomSecretKey()
      const publicKey = p256.getPublicKey(privateKey, false) // Get uncompressed public key
      const message = new Uint8Array(32)
      message[31] = 1 // Simple test message

      const signatureBytes = p256.sign(message, privateKey, { lowS: false, prehash: false })

      // Format input: msgHash (32) + r (32) + s (32) + qx (32) + qy (32)
      const input = new Uint8Array(160)
      input.set(message, 0) // msgHash
      input.set(signatureBytes.slice(0, 32), 32) // r
      input.set(signatureBytes.slice(32, 64), 64) // s
      input.set(publicKey.slice(1, 33), 96) // qx (uncompressed public key)
      input.set(publicKey.slice(33, 65), 128) // qy

      return input
    })(),
    expectedReturn: new Uint8Array(32).fill(0).map((_, i) => (i === 31 ? 1 : 0)), // Success
    expectedGasUsed: BigInt(6900),
  },
  {
    name: 'invalid input length',
    input: new Uint8Array(159), // Wrong length
    expectedReturn: new Uint8Array(0), // Failure
    expectedGasUsed: BigInt(6900),
  },
  {
    name: 'invalid signature - r out of bounds',
    input: (() => {
      const input = new Uint8Array(160)
      // Set r to curve order (invalid)
      const r = hexToBytes('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551')
      input.set(r, 32)
      return input
    })(),
    expectedReturn: new Uint8Array(0), // Failure
    expectedGasUsed: BigInt(6900),
  },
  {
    name: 'invalid signature - s out of bounds',
    input: (() => {
      const input = new Uint8Array(160)
      // Set s to curve order (invalid)
      const s = hexToBytes('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551')
      input.set(s, 64)
      return input
    })(),
    expectedReturn: new Uint8Array(0), // Failure
    expectedGasUsed: BigInt(6900),
  },
  {
    name: 'invalid public key - point not on curve',
    input: (() => {
      const input = new Uint8Array(160)
      // Set invalid public key coordinates
      input.set(new Uint8Array(32).fill(1), 96) // qx
      input.set(new Uint8Array(32).fill(2), 128) // qy
      return input
    })(),
    expectedReturn: new Uint8Array(0), // Failure
    expectedGasUsed: BigInt(6900),
  },
  {
    name: 'invalid public key - point at infinity',
    input: (() => {
      const input = new Uint8Array(160)
      // Set point at infinity (0, 0)
      input.set(new Uint8Array(32), 96) // qx = 0
      input.set(new Uint8Array(32), 128) // qy = 0
      return input
    })(),
    expectedReturn: new Uint8Array(0), // Failure
    expectedGasUsed: BigInt(6900),
  },
  {
    name: 'invalid signature verification',
    input: (() => {
      // Generate a valid key pair but wrong signature
      const privateKey = p256.utils.randomSecretKey()
      const publicKey = p256.getPublicKey(privateKey, false) // Get uncompressed public key
      const message = new Uint8Array(32)
      message[31] = 1

      // Use wrong message for signature
      const wrongMessage = new Uint8Array(32)
      wrongMessage[31] = 2
      const signature = p256.sign(wrongMessage, privateKey, { lowS: false, prehash: false })

      const input = new Uint8Array(160)
      input.set(message, 0) // msgHash (different from signed message)
      input.set(signature.slice(0, 32), 32) // r
      input.set(signature.slice(32, 64), 64) // s
      input.set(publicKey.slice(1, 33), 96) // qx
      input.set(publicKey.slice(33, 65), 128) // qy

      return input
    })(),
    expectedReturn: new Uint8Array(0), // Failure
    expectedGasUsed: BigInt(6900),
  },
]

describe('P256VERIFY precompile', () => {
  let common: Common
  let tvm: TVM

  beforeAll(async () => {
    // Exercise the retained helper directly, without activating EIP-7951.
    common = new Common({ chain: TronMainnet })
    tvm = await createTVM({ common })
  })

  describe('precompile100', () => {
    it('returns independent success bytes on each call', () => {
      const opts = { data: testCases[0].input, gasLimit: 10000n, common, _TVM: tvm }
      precompile100(opts).returnValue.fill(0)
      assert.deepEqual(precompile100(opts).returnValue, testCases[0].expectedReturn)
    })

    for (const testCase of testCases) {
      it(`should handle ${testCase.name}`, () => {
        const opts: PrecompileInput = {
          data: testCase.input,
          gasLimit: BigInt(10000),
          common,
          _TVM: tvm,
        }

        const result = precompile100(opts)

        assert.equal(result.executionGasUsed, testCase.expectedGasUsed)
        assert.deepEqual(result.returnValue, testCase.expectedReturn)
      })
    }
  })

  describe('integration with TVM', () => {
    it('accepts high-s signatures and rejects invalid coordinates and signature scalars', async () => {
      const tvm = await createTVM({
        common: new Common({ chain: TronMainnet, activatedProposals: [96] }),
      })
      const to = new Address(hexToBytes(`0x${'100'.padStart(40, '0')}`))
      const order = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551')
      const field = BigInt('0xffffffff00000001000000000000000000000000ffffffffffffffffffffffff')
      const highS = testCases[0].input.slice()
      const originalS = bytesToBigInt(highS.subarray(64, 96))
      const s = originalS > order / 2n ? originalS : order - originalS
      highS.set(setLengthLeft(bigIntToBytes(s), 32), 64)
      const valid = await tvm.runCall({ to, data: highS, gasLimit: 6900n })
      assert.isUndefined(valid.execResult.exceptionError)
      assert.deepEqual(valid.execResult.returnValue, testCases[0].expectedReturn)

      for (const [offset, value] of [
        [32, 0n],
        [32, order],
        [64, 0n],
        [64, order],
        [96, field],
        [128, field],
      ] as const) {
        const data = testCases[0].input.slice()
        data.set(setLengthLeft(bigIntToBytes(value), 32), offset)
        const result = await tvm.runCall({ to, data, gasLimit: 6900n })
        assert.isUndefined(result.execResult.exceptionError)
        assert.isEmpty(result.execResult.returnValue)
      }
      const offCurve = testCases[0].input.slice()
      offCurve.set(new Uint8Array(64), 96)
      const result = await tvm.runCall({ to, data: offCurve, gasLimit: 6900n })
      assert.isUndefined(result.execResult.exceptionError)
      assert.isEmpty(result.execResult.returnValue)
    })
    it.each([TronMainnet, TronNile, TronShasta])(
      '$name rejects activation and leaves P256 out of the active precompile table',
      async (chain) => {
        const common = new Common({ chain })
        const tvm = await createTVM({ common })
        const address = '0000000000000000000000000000000000000100'
        assert.isFalse(common.isActivatedEIP(7951))
        assert.throws(() => common.setEIPs([7951]), /not supported by the TRON execution profile/)
        assert.isFalse(getActivePrecompiles(common).has(address))
        assert.isFalse(tvm.precompiles.has(address))
      },
    )

    it.each([TronMainnet, TronNile, TronShasta])(
      '$name activates P256 through Proposal 96 and respects the Energy boundary',
      async (chain) => {
        const common = new Common({ chain, activatedProposals: [96] })
        const tvm = await createTVM({ common })
        const address = new Address(hexToBytes(`0x${'100'.padStart(40, '0')}`))
        assert.strictEqual(tvm.getPrecompile(address), precompile100)
        for (const gasLimit of [6899n, 6900n]) {
          const result = await tvm.runCall({ to: address, data: testCases[0].input, gasLimit })
          assert.strictEqual(result.execResult.executionGasUsed, gasLimit)
          if (gasLimit === 6899n) {
            assert.strictEqual(result.execResult.exceptionError?.error, 'out of gas')
          } else {
            assert.isUndefined(result.execResult.exceptionError)
            assert.deepEqual(result.execResult.returnValue, testCases[0].expectedReturn)
          }
        }
        for (const vector of testCases.slice(1)) {
          const result = await tvm.runCall({ to: address, data: vector.input, gasLimit: 6900n })
          assert.isUndefined(result.execResult.exceptionError, vector.name)
          assert.isEmpty(result.execResult.returnValue, vector.name)
        }
      },
    )
  })
})
