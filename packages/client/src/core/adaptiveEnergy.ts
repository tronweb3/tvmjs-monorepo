import { resourceDoubleToLong, resourceLong } from './resourceMath.ts'

/** DynamicPropertiesStore fields, copied and rolled back alongside the chain. */
export interface AdaptiveEnergyState {
  currentLimit: bigint
  averageUsage: bigint
  averageSlot: bigint
  blockUsage: bigint
}

const AVERAGE_WINDOW = 20n // EnergyProcessor: 60 seconds / 3-second slots
const PRECISION = 1_000_000n

/** ResourceProcessor.increase(..., averageWindowSize), including legacy long wrap. */
export function adaptiveEnergyAverage(
  previous: bigint,
  blockUsage: bigint,
  lastSlot: bigint,
  nowSlot: bigint,
  hardened: boolean,
): bigint {
  const long = (value: bigint) => (hardened ? resourceLong(value) : BigInt.asIntN(64, value))
  const average = (usage: bigint) => {
    const numerator = hardened ? usage * PRECISION : long(usage * PRECISION)
    const quotient = long(numerator / AVERAGE_WINDOW)
    return numerator % AVERAGE_WINDOW > 0n ? long(quotient + 1n) : quotient
  }
  // Java converts both inputs before applying decay, even when previous expires.
  let oldAverage = average(previous)
  const newAverage = average(blockUsage)
  if (nowSlot > lastSlot) {
    const end = BigInt.asIntN(64, lastSlot + AVERAGE_WINDOW)
    oldAverage =
      end > nowSlot
        ? resourceDoubleToLong(
            Math.round(
              Number(oldAverage) *
                (Number(AVERAGE_WINDOW - (nowSlot - lastSlot)) / Number(AVERAGE_WINDOW)),
            ),
          )
        : 0n
  }
  const combined = BigInt.asIntN(64, oldAverage + newAverage)
  const numerator = hardened ? combined * AVERAGE_WINDOW : long(combined * AVERAGE_WINDOW)
  return long(numerator / PRECISION)
}

/** EnergyProcessor.updateAdaptiveTotalEnergyLimit: scale, then clamp. */
export function adaptiveEnergyLimit(
  current: bigint,
  base: bigint,
  averageUsage: bigint,
  target: bigint,
  multiplier: bigint,
  hardened: boolean,
): bigint {
  const high = averageUsage > target
  const product = current * (high ? 99n : 1000n)
  const scaled = (hardened ? product : BigInt.asIntN(64, product)) / (high ? 100n : 999n)
  const result = hardened ? resourceLong(scaled) : scaled
  // Check the upper bound even if the scaled value would hit the lower clamp.
  const upper = hardened ? resourceLong(base * multiplier) : BigInt.asIntN(64, base * multiplier)
  const lower = result > base ? result : base
  return lower < upper ? lower : upper
}
