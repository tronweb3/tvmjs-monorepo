import { INT64_MAX, INT64_MIN } from '../intBounds.ts'

/** Safe values retain the existing program API's number shape. */
export type ResourceAmount = number | bigint
export const RESOURCE_WINDOW = 28_800n
const PRECISION = 1_000_000n
const WINDOW_PRECISION = 1_000n
const SLOT_MS = 3_000

export interface ResourceWindow {
  windowSize?: number | bigint
  windowOptimized?: boolean
}

export interface ResourceState extends ResourceWindow {
  usage: ResourceAmount
  lastMs: number
}

/** Raised when hardened P97 resource arithmetic cannot fit signed 64-bit integer bounds. */
export class ResourceCalculationError extends RangeError {
  constructor(message: string) {
    super(message)
    this.name = 'ResourceCalculationError'
  }
}

/** BigInteger.longValueExact at the same boundaries as ResourceProcessor. */
export function resourceLong(value: bigint): bigint {
  if (value < INT64_MIN || value > INT64_MAX) {
    throw new ResourceCalculationError('P97 resource calculation exceeds int64')
  }
  return value
}

export function resourceValue(value: ResourceAmount): bigint {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) {
    throw new ResourceCalculationError('P97 resource input must be an exact integer')
  }
  return resourceLong(BigInt(value))
}

export function compactResource(value: bigint): ResourceAmount {
  return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(value)
    : value
}

/** Resource subtraction follows Java long wrap unless hardened P97 is active. */
export function subtractResource(
  left: ResourceAmount,
  right: ResourceAmount,
  harden = true,
): ResourceAmount {
  const difference = resourceValue(left) - resourceValue(right)
  return compactResource(harden ? resourceLong(difference) : BigInt.asIntN(64, difference))
}

/** Java narrowing double-to-long also saturates infinity and maps NaN to 0. */
export function resourceDoubleToLong(value: number): bigint {
  if (Number.isNaN(value)) return 0n
  if (value >= Number(INT64_MAX)) return INT64_MAX
  if (value <= Number(INT64_MIN)) return INT64_MIN
  return BigInt(Math.trunc(value))
}

function wrapOrCheckLong(value: bigint, harden: boolean): bigint {
  return harden ? resourceLong(value) : BigInt.asIntN(64, value)
}

function ceilLong(numerator: bigint, denominator: bigint, harden = true): bigint {
  const quotient = wrapOrCheckLong(numerator / denominator, harden)
  const remainder = numerator % denominator
  const roundUp =
    remainder !== 0n &&
    ((numerator > 0n && denominator > 0n) || (numerator < 0n && denominator < 0n))
  return roundUp ? wrapOrCheckLong(quotient + 1n, harden) : quotient
}

export function resourceWindowSlots(state: ResourceWindow): bigint {
  const stored = BigInt(state.windowSize ?? 0)
  if (stored <= 0n || (state.windowOptimized && stored < WINDOW_PRECISION)) {
    return RESOURCE_WINDOW
  }
  return state.windowOptimized ? stored / WINDOW_PRECISION : stored
}

function windowV2(state: ResourceWindow): bigint {
  const stored = BigInt(state.windowSize ?? 0)
  if (stored <= 0n || (state.windowOptimized && stored < WINDOW_PRECISION)) {
    return RESOURCE_WINDOW * WINDOW_PRECISION
  }
  return state.windowOptimized ? stored : stored * WINDOW_PRECISION
}

function elapsed(lastMs: number, nowMs: number): bigint {
  return BigInt(Math.max(0, Math.floor(nowMs / SLOT_MS) - Math.floor(lastMs / SLOT_MS)))
}

function decayedAverage(
  state: ResourceState,
  nowMs: number,
  window: bigint,
  harden = true,
): bigint {
  const product = resourceValue(state.usage) * PRECISION
  let average = ceilLong(harden ? product : BigInt.asIntN(64, product), window, harden)
  const delta = elapsed(state.lastMs, nowMs)
  if (delta !== 0n) {
    // P97 deliberately retains Java's double decay and Math.round(long).
    average =
      delta < window
        ? resourceDoubleToLong(
            Math.round(Number(average) * (Number(window - delta) / Number(window))),
          )
        : 0n
  }
  return average
}

/** ResourceProcessor.recovery / fixed-window increase(lastUsage, 0, ...). */
export function recoverResource(state: ResourceState, nowMs: number, harden = true): bigint {
  const window = resourceWindowSlots(state)
  const product = decayedAverage(state, nowMs, window, harden) * window
  return wrapOrCheckLong((harden ? product : BigInt.asIntN(64, product)) / PRECISION, harden)
}

/** Free/asset bandwidth uses the fixed window, without resizing an account. */
export function increaseFixedResource(
  state: ResourceState,
  usage: ResourceAmount,
  nowMs: number,
  harden = true,
): ResourceAmount {
  const old = decayedAverage(state, nowMs, RESOURCE_WINDOW, harden)
  const product = resourceValue(usage) * PRECISION
  const added = ceilLong(harden ? product : BigInt.asIntN(64, product), RESOURCE_WINDOW, harden)
  // Java still adds these two long averages without addExact under P97.
  const average = BigInt.asIntN(64, old + added)
  const total = average * RESOURCE_WINDOW
  return compactResource(
    wrapOrCheckLong((harden ? total : BigInt.asIntN(64, total)) / PRECISION, harden),
  )
}

/** Account increase/increaseV2, preserving Java long wrap when P97 is disabled. */
export function increaseResource(
  state: ResourceState,
  usage: ResourceAmount,
  nowMs: number,
  unfreezeDelay: boolean,
  optimized: boolean,
  harden = true,
): ResourceState {
  nowMs = Math.max(state.lastMs, nowMs)
  if (!unfreezeDelay) {
    // BandwidthProcessor/useEnergy first recover to a long, then add usage
    // through a second fixed-point conversion at the current slot.
    const recovered = {
      usage: compactResource(recoverResource(state, nowMs, harden)),
      lastMs: nowMs,
    }
    return {
      ...state,
      usage: increaseFixedResource(recovered, usage, nowMs, harden),
      lastMs: nowMs,
    }
  }
  const oldWindow = resourceWindowSlots(state)
  const arithmetic = (value: bigint) => (harden ? value : BigInt.asIntN(64, value))
  const oldAverage = decayedAverage(state, nowMs, oldWindow, harden)
  const added = resourceValue(usage)
  const newAverage = ceilLong(arithmetic(added * PRECISION), RESOURCE_WINDOW, harden)
  const newUsage = wrapOrCheckLong(
    arithmetic(oldAverage * oldWindow + newAverage * RESOURCE_WINDOW) / PRECISION,
    harden,
  )
  const remaining = wrapOrCheckLong(arithmetic(oldAverage * oldWindow) / PRECISION, harden)
  let newWindow: bigint
  if (remaining === 0n || newUsage === 0n) {
    newWindow = RESOURCE_WINDOW * (optimized ? WINDOW_PRECISION : 1n)
  } else if (optimized) {
    const remainWindow = windowV2(state) - elapsed(state.lastMs, nowMs) * WINDOW_PRECISION
    newWindow = ceilLong(
      arithmetic(remaining * remainWindow + added * RESOURCE_WINDOW * WINDOW_PRECISION),
      newUsage,
      harden,
    )
    if (newWindow > RESOURCE_WINDOW * WINDOW_PRECISION)
      newWindow = RESOURCE_WINDOW * WINDOW_PRECISION
  } else {
    const remainWindow = oldWindow - elapsed(state.lastMs, nowMs)
    newWindow = wrapOrCheckLong(
      arithmetic(remaining * remainWindow + added * RESOURCE_WINDOW) / newUsage,
      harden,
    )
  }
  return {
    usage: compactResource(newUsage),
    lastMs: nowMs,
    windowSize: compactResource(newWindow),
    windowOptimized: optimized,
  }
}

/** The receiver has already been updated by updateUsageForDelegated. */
export function mergeResourceUsage(
  owner: ResourceState,
  receiver: ResourceState,
  transfer: ResourceAmount,
  nowMs: number,
  optimized: boolean,
  harden = true,
): ResourceState {
  const updated = increaseResource(owner, 0, nowMs, true, optimized, harden)
  const oldUsage = resourceValue(updated.usage)
  const added = resourceValue(transfer)
  const usage = BigInt.asIntN(64, oldUsage + added)
  const scale = optimized ? WINDOW_PRECISION : 1n
  let window = RESOURCE_WINDOW * scale
  if (usage !== 0n) {
    const ownerWindow = optimized ? windowV2(updated) : resourceWindowSlots(updated)
    const receiverWindow = optimized ? windowV2(receiver) : resourceWindowSlots(receiver)
    const numerator =
      oldUsage * (ownerWindow > 0n ? ownerWindow : 0n) +
      added * (receiverWindow > 0n ? receiverWindow : 0n)
    const bounded = harden ? numerator : BigInt.asIntN(64, numerator)
    window = optimized ? ceilLong(bounded, usage, harden) : wrapOrCheckLong(bounded / usage, harden)
    if (optimized && window > RESOURCE_WINDOW * scale) window = RESOURCE_WINDOW * scale
  }
  return {
    usage: compactResource(usage),
    lastMs: Math.max(updated.lastMs, receiver.lastMs),
    windowSize: compactResource(window),
    windowOptimized: optimized,
  }
}

export function resourceGlobalLimit(
  balance: bigint,
  totalLimit: ResourceAmount,
  totalWeight: bigint,
  v2: boolean,
): bigint {
  if (totalWeight <= 0n) return 0n
  const frozen = resourceLong(balance)
  const limit = resourceValue(totalLimit)
  resourceLong(totalWeight)
  return resourceLong(
    v2
      ? (frozen * limit) / (PRECISION * totalWeight)
      : ((frozen / PRECISION) * limit) / totalWeight,
  )
}
