import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@tvmjs/util'
import { assert, describe, it } from 'vitest'

import {
  increaseFixedResource,
  increaseResource,
  mergeResourceUsage,
  recoverResource,
  resourceGlobalLimit,
} from '../../src/core/resourceMath.ts'
import inputs from '../testdata/javaTronResourceInputs.json' with { type: 'json' }
import measured from '../testdata/javaTronResources.json' with { type: 'json' }

import type { ResourceState } from '../../src/core/resourceMath.ts'

it('binds captured P97 results to the fixed inputs, Java source and configuration', () => {
  assert.strictEqual(
    bytesToHex(sha256(utf8ToBytes(JSON.stringify(inputs)))).slice(2),
    measured.provenance.inputSha256,
  )
  assert.deepEqual(measured.reference, inputs.reference)
  assert.deepEqual(measured.configuration, inputs.configuration)
  assert.deepEqual(
    measured.cases.map((entry) => entry.name),
    inputs.cases.map((entry) => entry.name),
  )
  assert.strictEqual(measured.provenance.javaVersion, '17.0.21+9')
  assert.strictEqual(measured.provenance.gradleVersion, '7.6.4')
})

describe('captured java-tron v4.8.2.3 ResourceProcessor results', () => {
  for (const [index, vector] of inputs.cases.entries()) {
    it(vector.name, () => {
      const fields: Record<string, string | boolean | undefined> = vector
      const integer = (key: string, fallback = 0n) =>
        fields[key] === undefined ? fallback : BigInt(String(fields[key]))
      const state = (prefix = ''): ResourceState => ({
        usage: integer(`${prefix}usage`),
        lastMs: Number(integer(`${prefix}lastSlot`)) * 3_000,
        windowSize: Number(integer(`${prefix}window`)),
        windowOptimized: fields[`${prefix}optimized`] === true,
      })
      const nowMs = Number(integer('nowSlot')) * 3_000
      const v2 = fields.v2 === true
      const run = () => {
        if (vector.operation === 'global')
          return {
            usage: resourceGlobalLimit(
              integer('balance'),
              Number(integer('limit')),
              integer('weight'),
              v2,
            ).toString(),
            error: null,
          }
        if (vector.operation === 'fixed')
          return {
            usage: increaseFixedResource(state(), integer('added'), nowMs).toString(),
            error: null,
          }
        if (vector.operation === 'recovery')
          return {
            usage: recoverResource(state(), nowMs).toString(),
            error: null,
          }
        const result =
          vector.operation === 'merge'
            ? mergeResourceUsage(state(), state('receiver'), integer('added'), nowMs, v2)
            : increaseResource(state(), integer('added'), nowMs, true, v2)
        return {
          usage: result.usage.toString(),
          window: String(result.windowSize),
          optimized: result.windowOptimized,
          error: null,
        }
      }
      const { name, ...expected } = measured.cases[index]
      assert.strictEqual(name, vector.name)
      if (expected.error === 'ArithmeticException')
        assert.throws(run, /P97 resource calculation exceeds int64/)
      else assert.deepEqual<unknown>(run(), expected)
    })
  }
})
