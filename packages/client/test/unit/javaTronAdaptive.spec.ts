import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@tvmjs/util'
import { assert, describe, it } from 'vitest'

import { adaptiveEnergyAverage, adaptiveEnergyLimit } from '../../src/core/adaptiveEnergy.ts'
import captured from '../testdata/javaTronAdaptive.json' with { type: 'json' }
import inputs from '../testdata/javaTronAdaptiveInputs.json' with { type: 'json' }

it('binds adaptive results to the fixed Java inputs, source and environment', () => {
  assert.strictEqual(
    bytesToHex(sha256(utf8ToBytes(JSON.stringify(inputs)))).slice(2),
    captured.provenance.inputSha256,
  )
  assert.deepEqual(captured.reference, inputs.reference)
  assert.deepEqual(captured.configuration, inputs.configuration)
  assert.deepEqual(
    captured.cases.map((entry) => entry.name),
    inputs.cases.map((entry) => entry.name),
  )
  assert.strictEqual(captured.provenance.javaVersion, '17.0.21+9')
  assert.strictEqual(captured.provenance.gradleVersion, '7.6.4')
})

describe('captured java-tron v4.8.2.3 adaptive Energy updates', () => {
  for (const [index, vector] of inputs.cases.entries()) {
    it(vector.name, () => {
      const run = () => {
        const average =
          vector.operation === 'limit'
            ? BigInt(vector.averageUsage)
            : adaptiveEnergyAverage(
                BigInt(vector.averageUsage),
                BigInt(vector.blockUsage),
                BigInt(vector.lastSlot),
                BigInt(vector.nowSlot),
                vector.hardened,
              )
        const limit =
          vector.operation === 'average'
            ? BigInt(vector.currentLimit)
            : adaptiveEnergyLimit(
                BigInt(vector.currentLimit),
                BigInt(vector.base),
                average,
                BigInt(vector.target),
                BigInt(vector.multiplier),
                vector.hardened,
              )
        return {
          averageUsage: average.toString(),
          averageSlot: vector.operation === 'limit' ? vector.lastSlot : vector.nowSlot,
          currentLimit: limit.toString(),
          error: null,
        }
      }
      const { name, ...expected } = captured.cases[index]
      assert.strictEqual(name, vector.name)
      if (expected.error === 'ArithmeticException')
        assert.throws(run, /P97 resource calculation exceeds int64/)
      else assert.deepEqual<unknown>(run(), expected)
    })
  }
})
