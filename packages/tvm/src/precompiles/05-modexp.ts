import {
  BIGINT_0,
  BIGINT_1,
  bigIntToBytes,
  bytesToBigInt,
  bytesToHex,
  setLengthLeft,
  setLengthRight,
} from '@tvmjs/util'

import { checkOutOfTime } from '../errors.ts'
import { OOGResult } from '../tvm.ts'
import { getPrecompileName } from './index.ts'
import { gasLimitCheck } from './util.ts'

import type { ExecResult } from '../types.ts'
import type { PrecompileInput } from './types.ts'

const MAX_LENGTH = 2147483647
const MAX_ENERGY = (1n << 63n) - 1n

// java-tron's DataWord.intValueSafe() saturates ABI lengths at Integer.MAX_VALUE.
function parseLength(data: Uint8Array, offset: number): number {
  const value = bytesToBigInt(data.subarray(offset, offset + 32))
  return Number(value > BigInt(MAX_LENGTH) ? BigInt(MAX_LENGTH) : value)
}

function parseArg(data: Uint8Array, offset: number, length: number): bigint {
  // ByteUtil.parseBytes returns empty when the offset is outside the input.
  if (offset >= data.length || length === 0) return 0n
  return bytesToBigInt(setLengthRight(data.subarray(offset, offset + length), length))
}

function multiplicationComplexity(x: bigint): bigint {
  if (x <= 64n) return x * x
  if (x <= 1024n) return (x * x) / 4n + 96n * x - 3072n
  return (x * x) / 16n + 480n * x - 199680n
}

function getAdjustedExponentLength(
  data: Uint8Array,
  baseLen: number,
  expLen: number,
  osaka: boolean,
): bigint {
  const expStart = Math.min(96 + baseLen, MAX_LENGTH)
  const headLength = Math.min(expLen, 32)
  const head = setLengthRight(data.subarray(expStart, expStart + headLength), headLength)
  let value = bytesToBigInt(head)
  let highestBit = -1n
  while (value > 0n) {
    highestBit++
    value >>= 1n
  }
  const adjusted =
    BigInt(Math.max(expLen - 32, 0)) * (osaka ? 16n : 8n) + (highestBit > 0n ? highestBit : 0n)
  return adjusted > 0n ? adjusted : 1n
}

/** Scan exponent bytes without repeatedly copying a shrinking BigInt. */
function expModBytes(
  a: bigint,
  power: Uint8Array,
  modulo: bigint,
  paddedLength = power.length,
): bigint {
  if (modulo === BIGINT_1) return BIGINT_0
  let first = 0
  while (first < power.length && power[first] === 0) first++
  if (first === power.length) return BIGINT_1 % modulo

  a %= modulo
  if (a === BIGINT_0 || a === BIGINT_1) return a
  let res = BIGINT_1
  for (let i = first; i < paddedLength; i++) {
    // Missing ABI bytes are virtual right padding, not an allocated buffer.
    const byte = power[i] ?? 0
    for (let mask = 0x80; mask !== 0; mask >>>= 1) {
      res = (res * res) % modulo
      if ((byte & mask) !== 0) res = (res * a) % modulo
    }
  }
  return res
}

export function expMod(a: bigint, power: bigint, modulo: bigint): bigint {
  return expModBytes(a, bigIntToBytes(power), modulo)
}

export function precompile05(opts: PrecompileInput): ExecResult {
  const pName = getPrecompileName('05')
  const data = opts.data.length < 96 ? setLengthRight(opts.data, 96) : opts.data
  const osaka = opts.common.isActivatedProposal(96)
  const bLen = parseLength(data, 0)
  const eLen = parseLength(data, 32)
  const mLen = parseLength(data, 64)
  const maxLen = BigInt(Math.max(bLen, mLen))
  const adjustedELen = getAdjustedExponentLength(data, bLen, eLen, osaka)

  let gasUsed: bigint
  if (osaka) {
    const words = (maxLen + 7n) / 8n
    gasUsed = adjustedELen * (maxLen > 32n ? 2n * words * words : 16n)
    if (gasUsed < 500n) gasUsed = 500n
  } else {
    gasUsed =
      (adjustedELen * multiplicationComplexity(maxLen)) / opts.common.param('modexpGquaddivisorGas')
  }
  // PrecompiledContracts.ModExp clamps the calculated charge to Long.MAX_VALUE.
  if (gasUsed > MAX_ENERGY) gasUsed = MAX_ENERGY
  if (!gasLimitCheck(opts, gasUsed, pName)) return OOGResult(opts.gasLimit)

  if (opts._debug !== undefined) {
    opts._debug(`${pName} lengths bLen=${bLen} eLen=${eLen} mLen=${mLen} osaka=${osaka}`)
  }

  // Osaka rejects excessive lengths as a frame failure before the older guard.
  if (osaka && (bLen > 1024 || eLen > 1024 || mLen > 1024)) {
    return OOGResult(opts.gasLimit)
  }
  // Without Osaka this rejects the whole transaction, including from a child call.
  if (!osaka && bLen === 0 && mLen === 0) {
    if (eLen > 1024) {
      checkOutOfTime(opts.common, '4.8.1.1', 'CPU timeout for modExp executing')
    }
    return { executionGasUsed: gasUsed, returnValue: new Uint8Array() }
  }

  // Match java-tron's saturated addSafely() offsets and virtual right padding.
  const bStart = 96
  const eStart = Math.min(bStart + bLen, MAX_LENGTH)
  const mStart = Math.min(eStart + eLen, MAX_LENGTH)
  const M = parseArg(data, mStart, mLen)
  if (M === BIGINT_0) {
    return {
      executionGasUsed: gasUsed,
      returnValue: osaka ? new Uint8Array(mLen) : new Uint8Array(),
    }
  }
  const B = parseArg(data, bStart, bLen)
  const E = data.subarray(eStart, eStart + eLen)
  const R = expModBytes(B, E, M, eLen)
  const res = setLengthLeft(R === BIGINT_0 ? new Uint8Array() : bigIntToBytes(R), mLen)
  if (opts._debug !== undefined) opts._debug(`${pName} return value=${bytesToHex(res)}`)
  return { executionGasUsed: gasUsed, returnValue: res }
}
