import { assert, describe, it } from 'vitest'
import { adaptiveEnergyAverage } from '../../src/core/adaptiveEnergy.ts'

import {
  increaseFixedResource,
  increaseResource,
  mergeResourceUsage,
  recoverResource,
  resourceDoubleToLong,
  resourceGlobalLimit,
  resourceWindowSlots,
  subtractResource,
} from '../../src/core/resourceMath.ts'
import { INT64_MAX, INT64_MIN } from '../../src/intBounds.ts'

// Source-derived expectations from ResourceProcessor and
// ResourceProcessorHardenTest at java-tron 5c449a18. Not captured Java results.
describe('P97 resource arithmetic', () => {
  const now = 3_000_000_000

  it('charges in the last known slot when the resource clock moves backwards', () => {
    const state = { usage: 28_800, lastMs: now }
    assert.strictEqual(recoverResource(state, now - 3000), 28_800n)
    for (const delayed of [false, true]) {
      assert.deepEqual(
        increaseResource(state, 7, now - 3000, delayed, true),
        increaseResource(state, 7, now, delayed, true),
      )
    }
    assert.strictEqual(adaptiveEnergyAverage(100n, 2n, 1n, 0n, true), 102n)
  })

  it('applies the P97 switch to both fixed-window conversions without unfreeze delay', () => {
    for (const [usage, added] of [
      [0n, INT64_MAX],
      [INT64_MAX, 0n],
    ]) {
      const state = { usage, lastMs: now }
      assert.strictEqual(increaseResource(state, added, now, false, false, false).usage, 0)
      assert.throws(() => increaseResource(state, added, now, false, false, true), /exceeds int64/)
    }
  })

  it('retains normal fixed-window results and decays by slots', () => {
    const state = { usage: 279, lastMs: now }
    assert.strictEqual(increaseFixedResource({ ...state, usage: 0 }, 279, now), 279)
    assert.strictEqual(recoverResource(state, now + 2_999), 279n)
    assert.strictEqual(recoverResource(state, now + 180_000), 278n)
    assert.strictEqual(increaseFixedResource(state, 279, now + 180_000), 557)
    assert.strictEqual(recoverResource(state, now + 86_400_000), 0n)
  })

  it('allows products outside int64 when the converted averages and result fit', () => {
    assert.strictEqual(
      increaseFixedResource({ usage: 300_000_000_000, lastMs: now }, 100, now + 15_000),
      299_947_916_766,
    )
    // The decay stays double, including its rounding, even with P97 on.
    assert.strictEqual(
      increaseFixedResource({ usage: 92_233_720_368_547_758n, lastMs: now }, 100, now + 15_000),
      92_217_707_569_872_761n,
    )
  })

  it('checks average conversion before recovery, even after the old usage expires', () => {
    for (const time of [now + 15_000, now + 86_400_000]) {
      assert.throws(
        () => increaseFixedResource({ usage: INT64_MAX / 10n, lastMs: now }, 1, time),
        /exceeds int64/,
      )
    }
    assert.throws(
      () => increaseFixedResource({ usage: 0, lastMs: now }, INT64_MAX, now),
      /exceeds int64/,
    )
    assert.throws(
      () => recoverResource({ usage: Number.MAX_SAFE_INTEGER + 1, lastMs: now }, now),
      /exact integer/,
    )
  })

  it('keeps long wrap in the sum of two individually representable averages', () => {
    // Each average is 6.944e18 and fits. Java's unchecked += then wraps.
    assert.strictEqual(
      increaseFixedResource(
        { usage: 200_000_000_000_000_000n, lastMs: now },
        200_000_000_000_000_000n,
        now,
      ),
      -131_266_229_322_835_086n,
    )
  })

  it('distinguishes integer V1 weights from fractional V2 weights', () => {
    assert.strictEqual(resourceGlobalLimit(500_000n, 1_000, 1n, false), 0n)
    assert.strictEqual(resourceGlobalLimit(500_000n, 1_000, 1n, true), 500n)
    assert.strictEqual(resourceGlobalLimit(1_999_999n, 1_000, 3n, false), 333n)
    assert.strictEqual(resourceGlobalLimit(1_999_999n, 1_000, 3n, true), 666n)
    assert.strictEqual(
      resourceGlobalLimit(1_000_001n, Number.MAX_SAFE_INTEGER, 1n, true),
      9_007_208_261_940_245n,
    )
    assert.strictEqual(resourceGlobalLimit(1_000_000n, 100, 0n, true), 0n)
    assert.throws(
      () => resourceGlobalLimit(INT64_MAX, Number.MAX_SAFE_INTEGER, 1n, true),
      /exceeds int64/,
    )
  })

  it.each([false, true])('resizes and merges account windows, optimized=%s', (optimized) => {
    const recovered = increaseResource(
      { usage: 1_000, lastMs: now },
      0,
      now + 43_200_000,
      true,
      optimized,
    )
    assert.strictEqual(recovered.usage, 500)
    assert.strictEqual(recovered.windowSize, optimized ? 14_400_000 : 14_400)
    const charged = increaseResource(recovered, 100, recovered.lastMs, true, optimized)
    assert.strictEqual(charged.usage, 600)
    assert.strictEqual(charged.windowSize, optimized ? 16_800_000 : 16_800)
    assert.strictEqual(recoverResource(charged, charged.lastMs + 50_400_000), 0n)
    const merged = mergeResourceUsage(
      {
        usage: 100,
        lastMs: now,
        windowSize: optimized ? 10_000_000 : 10_000,
        windowOptimized: optimized,
      },
      {
        usage: 2_000,
        lastMs: now,
        windowSize: optimized ? 20_000_000 : 20_000,
        windowOptimized: optimized,
      },
      200,
      now,
      optimized,
    )
    assert.strictEqual(merged.usage, 300)
    assert.strictEqual(merged.windowSize, optimized ? 16_666_667 : 16_666)
  })

  it('uses Java double-to-long narrowing at retained floating-point boundaries', () => {
    assert.strictEqual(resourceDoubleToLong(Number.POSITIVE_INFINITY), INT64_MAX)
    assert.strictEqual(resourceDoubleToLong(Number.NaN), 0n)
    assert.strictEqual(resourceDoubleToLong(123.9), 123n)
    assert.strictEqual(resourceDoubleToLong(-123.9), -123n)
  })

  it('wraps long subtraction before P97 and checks the result with P97', () => {
    assert.strictEqual(subtractResource(INT64_MIN, 1n, false), INT64_MAX)
    assert.throws(() => subtractResource(INT64_MIN, 1n, true), /exceeds int64/)
  })

  it('converts recovered usage back to long before charging without unfreeze delay', () => {
    const old = { usage: 1, lastMs: now }
    // After 1000 slots the fractional average rounds down to zero usage.
    // A combined conversion would incorrectly retain it as a 101st unit.
    assert.strictEqual(increaseResource(old, 100, now + 3_000_000, false, false).usage, 100)
    assert.strictEqual(increaseFixedResource(old, 100, now + 3_000_000), 101)
  })

  it('avoids division by zero in increaseResource when newUsage cancels to zero', () => {
    // Pre-P97 int64 wrap cancelling oldAverage * oldWindow + newAverage * RESOURCE_WINDOW to 0
    for (const optimized of [false, true]) {
      const wrapped = increaseResource(
        { usage: 9_223_372_036_854n, lastMs: now },
        9_223_372_036_855n,
        now,
        true,
        optimized,
        false,
      )
      assert.strictEqual(wrapped.usage, 0)
      assert.strictEqual(wrapped.windowSize, optimized ? 28_800_000 : 28_800)

      // Negative prior usage cancelling against small positive addition
      const cancelled = increaseResource({ usage: -2, lastMs: now }, 1, now, true, optimized, true)
      assert.strictEqual(cancelled.usage, 0)
      assert.strictEqual(cancelled.windowSize, optimized ? 28_800_000 : 28_800)
    }
  })

  it('rounds ceilLong accurately even when denominator is negative', () => {
    // mergeResourceUsage with negative resulting usage exercises ceilLong with negative denominator.
    const merged = mergeResourceUsage(
      { usage: -5, lastMs: now, windowSize: 10_000_000, windowOptimized: true },
      { usage: 0, lastMs: now, windowSize: 10_000_000, windowOptimized: true },
      0,
      now,
      true,
      true,
    )
    // (-5 * 10_000_000) / -5 = 10_000_000; test non-exact division: (-5 * 10_000_000 + 2 * 20_000_000) / -3 = -10_000_000 / -3 = ceil(3_333_333.33) = 3_333_334
    assert.strictEqual(merged.windowSize, 10_000_000)
    const nonExact = mergeResourceUsage(
      { usage: -5, lastMs: now, windowSize: 10_000_000, windowOptimized: true },
      { usage: 2, lastMs: now, windowSize: 20_000_000, windowOptimized: true },
      2,
      now,
      true,
      true,
    )
    assert.strictEqual(nonExact.usage, -3)
    assert.strictEqual(nonExact.windowSize, 3_333_334)
  })

  it('normalizes non-positive windows and retains exact large window values', () => {
    assert.strictEqual(resourceWindowSlots({ windowSize: -1 }), 28_800n)
    assert.strictEqual(resourceWindowSlots({ windowSize: -1n, windowOptimized: true }), 28_800n)

    const normalized = increaseResource(
      { usage: 1, lastMs: now, windowSize: -1n, windowOptimized: true },
      1,
      now,
      true,
      true,
      true,
    )
    const defaultWindow = increaseResource(
      { usage: 1, lastMs: now, windowSize: 0n, windowOptimized: true },
      1,
      now,
      true,
      true,
      true,
    )
    assert.deepEqual(normalized, defaultWindow)

    const exact = mergeResourceUsage(
      { usage: INT64_MAX, lastMs: now, windowSize: 1n },
      { usage: INT64_MAX, lastMs: now, windowSize: 9_007_199_254_740_991n },
      2n,
      now,
      false,
      false,
    )
    assert.strictEqual(exact.windowSize, 18_014_398_509_481_981n)
  })

  it('wraps INT64_MIN / -1 division when P97 is disabled and throws when P97 is enabled', () => {
    // Non-optimized: 1 * 2 + (-2) * (2^62 + 1) = INT64_MIN, divided by usage = -1.
    const ownerNonOpt = { usage: 1, lastMs: now, windowSize: 2n }
    const receiverNonOpt = { usage: 0, lastMs: now, windowSize: (1n << 62n) + 1n }
    const wrappedNonOpt = mergeResourceUsage(ownerNonOpt, receiverNonOpt, -2n, now, false, false)
    assert.strictEqual(wrappedNonOpt.usage, -1)
    assert.strictEqual(wrappedNonOpt.windowSize, INT64_MIN)
    assert.throws(
      () => mergeResourceUsage(ownerNonOpt, receiverNonOpt, -2n, now, false, true),
      /exceeds int64/,
    )

    // Optimized: 1 * 1000 + (-2) * (2^62 + 500) = INT64_MIN, divided by usage = -1 via ceilLong.
    const ownerOpt = { usage: 1, lastMs: now, windowSize: 1_000n, windowOptimized: true }
    const receiverOpt = {
      usage: 0,
      lastMs: now,
      windowSize: (1n << 62n) + 500n,
      windowOptimized: true,
    }
    const wrappedOpt = mergeResourceUsage(ownerOpt, receiverOpt, -2n, now, true, false)
    assert.strictEqual(wrappedOpt.usage, -1)
    assert.strictEqual(wrappedOpt.windowSize, INT64_MIN)
    assert.throws(
      () => mergeResourceUsage(ownerOpt, receiverOpt, -2n, now, true, true),
      /exceeds int64/,
    )
  })
})
