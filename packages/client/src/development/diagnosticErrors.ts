import { isUtf8 } from 'node:buffer'
import { bytesToBigInt, bytesToHex } from '@tvmjs/util'

import type { TVMError } from '@tvmjs/tvm'

export const DIAGNOSTIC_SCHEMA_VERSION = '1.0.0' as const

export type DiagnosticFailureCategory =
  | 'REVERT'
  | 'OUT_OF_ENERGY'
  | 'OUT_OF_TIME'
  | 'VM_EXCEPTION'
  | 'TRANSFER_FAILED'

export interface DecodedRevert {
  kind: 'Error' | 'Panic' | 'CustomError' | 'Empty' | 'Raw'
  selector?: string
  signature?: string
  /** Human-readable decoded reason or summary. */
  message: string
  /** Hex panic code (e.g. '0x11') when kind === 'Panic'. */
  panicCode?: string
  /** Descriptive panic explanation when kind === 'Panic'. */
  panicReason?: string
  /** ABI-encoded argument bytes (0x-prefixed) when kind === 'CustomError'. */
  argumentsData?: string
  /** Raw return/revert bytes (0x-prefixed), capped by maxReturnDataBytes. */
  rawData: string
  truncated: boolean
}

const ERROR_STRING_SELECTOR = [0x08, 0xc3, 0x79, 0xa0] as const
const PANIC_UINT256_SELECTOR = [0x4e, 0x48, 0x7b, 0x71] as const

const PANIC_REASONS: Readonly<Record<string, string>> = {
  '0x00': 'Generic compiler inserted panic',
  '0x01': 'Assertion failed',
  '0x11': 'Arithmetic underflow or overflow',
  '0x12': 'Division or modulo by zero',
  '0x21': 'Invalid enum conversion',
  '0x22': 'Incorrectly encoded storage byte array accessed',
  '0x31': '.pop() on an empty array',
  '0x32': 'Array index out of bounds',
  '0x41': 'Out of memory allocation',
  '0x51': 'Called a zero-initialized internal function',
}

function hasSelector(
  data: Uint8Array,
  selector: readonly [number, number, number, number],
): boolean {
  return (
    data.length >= 4 &&
    data[0] === selector[0] &&
    data[1] === selector[1] &&
    data[2] === selector[2] &&
    data[3] === selector[3]
  )
}

function cappedHex(data: Uint8Array, maxBytes: number): { hex: string; truncated: boolean } {
  if (maxBytes <= 0) {
    return { hex: '0x', truncated: data.length > 0 }
  }
  const truncated = data.length > maxBytes
  const slice = truncated ? data.subarray(0, maxBytes) : data
  return { hex: bytesToHex(slice), truncated }
}

function utf8SequenceLength(leadByte: number): number {
  if ((leadByte & 0x80) === 0) return 1
  if ((leadByte & 0xe0) === 0xc0) return 2
  if ((leadByte & 0xf0) === 0xe0) return 3
  if ((leadByte & 0xf8) === 0xf0) return 4
  return 1
}

function utf8TrimmedSlice(bytes: Uint8Array, maxBytes: number): Uint8Array {
  if (maxBytes <= 0) return new Uint8Array(0)
  if (bytes.length <= maxBytes) return bytes
  const scanStart = Math.max(0, maxBytes - 4)
  for (let i = maxBytes - 1; i >= scanStart; i--) {
    const byte = bytes[i]
    if ((byte & 0xc0) !== 0x80) {
      const seqLen = utf8SequenceLength(byte)
      return i + seqLen > maxBytes ? bytes.subarray(0, i) : bytes.subarray(0, maxBytes)
    }
  }
  return bytes.subarray(0, maxBytes)
}

function tryDecodeErrorString(
  data: Uint8Array,
  maxReturnDataBytes: number,
): { text: string; textTruncated: boolean } | undefined {
  if (!hasSelector(data, ERROR_STRING_SELECTOR) || data.length < 68) {
    return undefined
  }
  const payload = data.subarray(4)
  const offset = bytesToBigInt(payload.subarray(0, 32))
  if (offset < 32n || offset + 32n > BigInt(payload.length)) {
    return undefined
  }
  const offsetNumber = Number(offset)
  const length = bytesToBigInt(payload.subarray(offsetNumber, offsetNumber + 32))
  const start = offsetNumber + 32
  if (length > BigInt(payload.length - start)) {
    return undefined
  }
  const lengthNumber = Number(length)
  const fullBytes = payload.subarray(start, start + lengthNumber)
  if (!isUtf8(fullBytes)) return undefined
  if (maxReturnDataBytes <= 0) return { text: '', textTruncated: lengthNumber > 0 }
  const textTruncated = lengthNumber > maxReturnDataBytes
  const slice = textTruncated ? utf8TrimmedSlice(fullBytes, maxReturnDataBytes) : fullBytes
  return {
    text: new TextDecoder().decode(slice),
    textTruncated,
  }
}

function formatPanicCode(code: bigint): string {
  const hex = code.toString(16)
  return `0x${hex.length <= 2 ? hex.padStart(2, '0') : hex}`
}

/**
 * Decode standard Solidity `Error(string)`, `Panic(uint256)`, custom errors,
 * or raw/empty revert payloads without throwing on malformed data.
 */
export function decodeRevertData(data: Uint8Array, maxReturnDataBytes = 4096): DecodedRevert {
  if (data.length === 0) {
    return {
      kind: 'Empty',
      message: 'Execution reverted without reason data',
      rawData: '0x',
      truncated: false,
    }
  }

  const { hex: rawData, truncated: rawTruncated } = cappedHex(data, maxReturnDataBytes)

  if (data.length < 4) {
    return {
      kind: 'Raw',
      message: `Execution reverted with raw data (${data.length} bytes)`,
      rawData,
      truncated: rawTruncated,
    }
  }

  const errorDecoded = tryDecodeErrorString(data, maxReturnDataBytes)
  if (errorDecoded !== undefined) {
    return {
      kind: 'Error',
      selector: '0x08c379a0',
      signature: 'Error(string)',
      message: errorDecoded.text,
      rawData,
      truncated: rawTruncated || errorDecoded.textTruncated,
    }
  }

  if (hasSelector(data, PANIC_UINT256_SELECTOR) && data.length >= 36) {
    const panicCode = formatPanicCode(bytesToBigInt(data.subarray(4, 36)))
    const panicReason = PANIC_REASONS[panicCode]
    return {
      kind: 'Panic',
      selector: '0x4e487b71',
      signature: 'Panic(uint256)',
      panicCode,
      ...(panicReason === undefined ? {} : { panicReason }),
      message:
        panicReason === undefined ? `Panic(${panicCode})` : `Panic(${panicCode}): ${panicReason}`,
      rawData,
      truncated: rawTruncated,
    }
  }

  const selector = bytesToHex(data.subarray(0, 4))
  const argLimit = Math.max(0, maxReturnDataBytes - 4)
  const argumentsData = cappedHex(data.subarray(4), argLimit).hex
  return {
    kind: 'CustomError',
    selector,
    argumentsData,
    message: `Custom error ${selector}`,
    rawData,
    truncated: rawTruncated,
  }
}

/** Map a TVM exception into standardized TRON/TVM diagnostic code and category. */
export function classifyTVMError(exceptionError: TVMError): {
  code: string
  category: DiagnosticFailureCategory
  message: string
} {
  const rawMessage = String(exceptionError.error ?? '')
  const lower = rawMessage.toLowerCase()

  if (lower.includes('revert')) {
    return { code: 'REVERT', category: 'REVERT', message: rawMessage || 'revert' }
  }
  if (lower.includes('out of gas')) {
    return { code: 'OUT_OF_ENERGY', category: 'OUT_OF_ENERGY', message: rawMessage || 'out of gas' }
  }
  if (lower.includes('cpu timeout')) {
    return { code: 'OUT_OF_TIME', category: 'OUT_OF_TIME', message: rawMessage || 'CPU timeout' }
  }
  if (lower.includes('invalid jump')) {
    return {
      code: 'BAD_JUMP_DESTINATION',
      category: 'VM_EXCEPTION',
      message: rawMessage || 'invalid JUMP',
    }
  }
  if (lower.includes('static state change')) {
    return {
      code: 'STATIC_STATE_CHANGE',
      category: 'VM_EXCEPTION',
      message: rawMessage || 'static state change',
    }
  }
  if (lower.includes('out of range') || lower.includes('memory')) {
    return {
      code: 'OUT_OF_MEMORY',
      category: 'VM_EXCEPTION',
      message: rawMessage || 'value out of range',
    }
  }
  if (lower.includes('stack underflow')) {
    return {
      code: 'STACK_TOO_SMALL',
      category: 'VM_EXCEPTION',
      message: rawMessage || 'stack underflow',
    }
  }
  if (lower.includes('stack overflow')) {
    return {
      code: 'STACK_TOO_LARGE',
      category: 'VM_EXCEPTION',
      message: rawMessage || 'stack overflow',
    }
  }
  if (lower.includes('invalid bytecode')) {
    return {
      code: 'INVALID_CODE',
      category: 'VM_EXCEPTION',
      message: rawMessage || 'invalid bytecode deployed',
    }
  }
  if (lower.includes('invalid opcode') || lower.includes('undefined opcode')) {
    return {
      code: 'ILLEGAL_OPERATION',
      category: 'VM_EXCEPTION',
      message: rawMessage || 'invalid opcode',
    }
  }
  if (lower.includes('create collision')) {
    return {
      code: 'CREATE_COLLISION',
      category: 'VM_EXCEPTION',
      message: rawMessage || 'create collision',
    }
  }
  if (
    lower.includes('transfer trx failed') ||
    lower.includes('transfer trc10 failed') ||
    lower.includes('insufficient balance') ||
    lower.includes('insufficient token balance') ||
    lower.includes('invalid token id')
  ) {
    return { code: 'TRANSFER_FAILED', category: 'TRANSFER_FAILED', message: rawMessage }
  }
  return { code: 'UNKNOWN', category: 'VM_EXCEPTION', message: rawMessage || 'unknown' }
}

const ENERGY_DETAIL_RE =
  /curInvokeEnergyLimit\[(\d+)\],\s*curOpEnergy\[(\d+)\],\s*usedEnergy\[(\d+)\]/

/** Compute the missing Energy needed for the failing step when OUT_OF_ENERGY occurs. */
export function extractEnergyDeficit(
  detail: string | undefined,
  lastStep?: { gasLeft: bigint; opcodeCost: bigint },
): string | undefined {
  if (detail !== undefined) {
    const match = ENERGY_DETAIL_RE.exec(detail)
    if (match !== null) {
      const limit = BigInt(match[1])
      const opCost = BigInt(match[2])
      const used = BigInt(match[3])
      const remaining = limit > used ? limit - used : 0n
      const deficit = opCost > remaining ? opCost - remaining : 0n
      return deficit.toString()
    }
  }
  if (lastStep !== undefined && lastStep.opcodeCost > lastStep.gasLeft) {
    return (lastStep.opcodeCost - lastStep.gasLeft).toString()
  }
  return undefined
}
