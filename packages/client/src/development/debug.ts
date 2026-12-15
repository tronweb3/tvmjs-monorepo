import { bytesToHex, concatBytes, hexToBytes, setLengthLeft } from '@tvmjs/util'
import { utils } from 'tronweb'

import { executeTransaction } from '../core/execution.ts'
import { decodeAddress, scalarText } from '../dialect/tre/decode.ts'
import { toTronHex } from '../dialect/tron/address.ts'
import { parseBytes, parseInteger } from '../input.ts'
import { InvalidParamsError } from '../provider.ts'
import { DiagnosticTracer } from './diagnosticTracer.ts'
import { TraceBudget } from './traceBudget.ts'
import {
  TraceError,
  TraceQueueFullError,
  TraceReplayError,
  TraceTimeoutError,
} from './traceErrors.ts'
import { parseTraceTimeout } from './traceTimeout.ts'

import type { InterpreterStep, TVMResult } from '@tvmjs/tvm'
import type { Address } from '@tvmjs/util'
import type { VM } from '@tvmjs/vm'
import type { TronTxRecord } from '../core/blockStore.ts'
import type { NodeCore } from '../core/node.ts'
import type { DiagnosticTracerConfig, TransactionDiagnosticTrace } from './diagnosticTracer.ts'

export type { DiagnosticTracerConfig, TransactionDiagnosticTrace } from './diagnosticTracer.ts'

export type TraceTracerName = 'structLogger' | 'diagnostic'

interface TraceTiming {
  /** Positive replay duration in ms or a string with ms/s/m/h units, at most 24h. */
  timeout?: number | string
}

export interface StructLoggerTraceOptions extends TraceTiming {
  tracer?: 'structLogger'
  tracerConfig?: never
  disableStorage?: boolean
  disableMemory?: boolean
  disableStack?: boolean
  /** Maximum captured steps. Omitted or zero captures all steps. */
  limit?: number
}

export interface DiagnosticTraceOptions extends TraceTiming {
  tracer: 'diagnostic'
  tracerConfig?: DiagnosticTracerConfig
  limit?: never
  disableStorage?: never
  disableMemory?: never
  disableStack?: never
}

export type TraceOptions = StructLoggerTraceOptions | DiagnosticTraceOptions
type ParsedTraceOptions = TraceOptions & { timeout: number }

const MAX_CALL_FRAMES = 4096
const MAX_RETURN_DATA_BYTES = 1024 * 1024
const captureFlags = ['disableStorage', 'disableMemory', 'disableStack'] as const
const knownOptions = ['timeout', 'tracer', 'tracerConfig', 'limit', ...captureFlags]

function checkOptionKeys(input: object, allowed: readonly string[], scope: string) {
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) {
      const shownKey = key.length > 64 ? `${key.slice(0, 63)}…` : key
      throw new InvalidParamsError(`unknown ${scope} option: ${shownKey}`)
    }
  }
}

function parseDiagnosticTracerConfig(value: unknown): DiagnosticTracerConfig {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidParamsError('tracerConfig must be an object')
  }
  const input = value as Record<string, unknown>
  const config: DiagnosticTracerConfig = {}
  checkOptionKeys(input, ['includeCalls', 'maxCallFrames', 'maxReturnDataBytes'], 'tracerConfig')
  if (input.includeCalls !== undefined) {
    if (typeof input.includeCalls !== 'boolean') {
      throw new InvalidParamsError('tracerConfig.includeCalls must be a boolean')
    }
    config.includeCalls = input.includeCalls
  }
  if (input.maxCallFrames !== undefined) {
    if (
      typeof input.maxCallFrames !== 'number' ||
      !Number.isSafeInteger(input.maxCallFrames) ||
      input.maxCallFrames <= 0 ||
      input.maxCallFrames > MAX_CALL_FRAMES
    ) {
      throw new InvalidParamsError(
        `tracerConfig.maxCallFrames must be an integer from 1 to ${MAX_CALL_FRAMES}`,
      )
    }
    config.maxCallFrames = input.maxCallFrames
  }
  if (input.maxReturnDataBytes !== undefined) {
    if (
      typeof input.maxReturnDataBytes !== 'number' ||
      !Number.isSafeInteger(input.maxReturnDataBytes) ||
      input.maxReturnDataBytes < 0 ||
      input.maxReturnDataBytes > MAX_RETURN_DATA_BYTES
    ) {
      throw new InvalidParamsError(
        `tracerConfig.maxReturnDataBytes must be an integer from 0 to ${MAX_RETURN_DATA_BYTES}`,
      )
    }
    config.maxReturnDataBytes = input.maxReturnDataBytes
  }
  return config
}

/** Validate runtime options for both the RPC boundary and the direct API. */
export function parseTraceOptions(value: unknown): ParsedTraceOptions {
  if (value === undefined) value = {}
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidParamsError('trace options must be an object')
  }
  const input = value as Record<string, unknown>
  checkOptionKeys(input, knownOptions, 'trace')
  const timeout = parseTraceTimeout(input.timeout)
  if (input.tracer === 'diagnostic') {
    for (const key of ['limit', ...captureFlags]) {
      if (input[key] !== undefined) {
        throw new InvalidParamsError(`${key} is only supported when tracer is "structLogger"`)
      }
    }
    return {
      tracer: 'diagnostic',
      timeout,
      tracerConfig:
        input.tracerConfig === undefined
          ? undefined
          : parseDiagnosticTracerConfig(input.tracerConfig),
    }
  }
  if (input.tracer !== undefined && input.tracer !== 'structLogger') {
    throw new InvalidParamsError('tracer must be "structLogger" or "diagnostic"')
  }
  if (input.tracerConfig !== undefined) {
    throw new InvalidParamsError('tracerConfig is only supported when tracer is "diagnostic"')
  }
  const options: StructLoggerTraceOptions = {}
  for (const key of captureFlags) {
    if (input[key] !== undefined) {
      if (typeof input[key] !== 'boolean') {
        throw new InvalidParamsError(`${key} must be a boolean`)
      }
      options[key] = input[key]
    }
  }
  if (input.limit !== undefined) {
    if (typeof input.limit !== 'number' || !Number.isSafeInteger(input.limit) || input.limit < 0) {
      throw new InvalidParamsError('limit must be a non-negative safe integer')
    }
    options.limit = input.limit
  }
  if (input.tracer !== undefined) options.tracer = input.tracer
  return { ...options, timeout }
}

export interface TransactionTrace {
  failed: boolean
  gas: string
  structLogs: StructLog[]
  returnValue: string
}

export interface StorageRange {
  storage: Record<string, { key: string; value: string }>
  nextKey: string | null
}

/** Transaction replay and current-state storage inspection. */
export interface DebugApi {
  /** Trace a 32-byte transaction ID, returning structLogs or a diagnostic summary when tracer is 'diagnostic'. */
  traceTransaction(txid: string, options?: StructLoggerTraceOptions): Promise<TransactionTrace>
  traceTransaction(
    txid: string,
    options: DiagnosticTraceOptions,
  ): Promise<TransactionDiagnosticTrace>
  traceTransaction(
    txid: string,
    options?: TraceOptions,
  ): Promise<TransactionTrace | TransactionDiagnosticTrace>
  storageRangeAt(
    block: string | number | bigint | null,
    txIndex: number,
    address: string,
    startKey: string | null,
    limit: number,
  ): Promise<StorageRange>
}

function padHex64(value: bigint): string {
  return value.toString(16).padStart(64, '0')
}

function gasWord(value: bigint): string {
  return `0x${value.toString(16).padStart(16, '0')}`
}

function bareHex(bytes: Uint8Array): string {
  return bytesToHex(bytes).slice(2)
}

/**
 * Synthetic range cursor using Java's optimized full-slot key projection.
 * Actual TVMJS storage uses MPT keys; a legacy low-128 cursor would collapse
 * two independent slots and silently drop a row from the response.
 */
function storageRowKey(address: Address, slot: Uint8Array, trxHash?: string): Uint8Array {
  const addressBytes = hexToBytes(`0x${toTronHex(address)}`)
  const transaction =
    trxHash === undefined ? new Uint8Array() : hexToBytes(`0x${trxHash.replace(/^0x/, '')}`)
  const accountHash = hexToBytes(
    utils.ethersUtils.keccak256(
      transaction.some((byte) => byte !== 0)
        ? concatBytes(addressBytes, transaction)
        : addressBytes,
    ) as `0x${string}`,
  )
  const row = new Uint8Array(48)
  row.set(accountHash.subarray(0, 16), 0)
  row.set(
    hexToBytes(utils.ethersUtils.keccak256(concatBytes(accountHash, slot)) as `0x${string}`),
    16,
  )
  return row
}

/** byte order: unsigned, digit by digit, and a prefix sorts before what extends it */
function compareBytes(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i] - b[i]
  }
  return a.length - b.length
}

/**
 * Where a storage range begins: the row key to start from, in hex with the
 * `0x` optional. Absent reads as the beginning, and a value shorter than a
 * whole key still orders against one.
 */
function startKeyOf(value: unknown): Uint8Array | undefined {
  if (value === undefined || value === null) return undefined
  const text = scalarText(value)
  if (text === undefined) throw new InvalidParamsError('hex decode error')
  const body = text.startsWith('0x') ? text.slice(2) : text
  if (body === '') return undefined
  if (!/^[0-9a-fA-F]+$/.test(body)) throw new InvalidParamsError('hex decode error')
  return hexToBytes(`0x${body.length % 2 === 0 ? body : `0${body}`}`)
}

/**
 * Whether a block reference names the current state: nothing, `latest`, zero in
 * any spelling, the head's number (decimal, or hex with 0x) or the head's id.
 */
export function isCurrentRef(node: NodeCore, ref: unknown): boolean {
  if (ref === undefined || ref === null || ref === '') return true
  if (typeof ref === 'number' || typeof ref === 'bigint') {
    return (
      (typeof ref === 'bigint' || Number.isSafeInteger(ref)) &&
      (BigInt(ref) === 0n || BigInt(ref) === node.head().number)
    )
  }
  if (typeof ref !== 'string') return false
  if (ref.toLowerCase() === 'latest') return true
  const text = ref.trim()
  if (/^\d+$/.test(text)) return BigInt(text) === 0n || BigInt(text) === node.head().number
  const hex = text.replace(/^0x/i, '').toLowerCase()
  if (/^[0-9a-f]{64}$/.test(hex)) return hex === node.head().blockID
  if (/^0x[0-9a-f]+$/i.test(text)) return BigInt(text) === 0n || BigInt(text) === node.head().number
  return false
}

export function transactionHash(value: unknown): string {
  const bytes = parseBytes(value, 'txid')
  if (bytes.length !== 32) throw new RangeError('txid must hold 32 bytes')
  return bytesToHex(bytes)
}

export function blockReference(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'string') {
    if (value.toLowerCase() === 'latest' || /^(?:0x)?[0-9a-f]{64}$/i.test(value)) return value
  }
  return parseInteger(value, 'block').toString()
}

export interface StructLog {
  depth: number
  error: string
  gas: string
  gasCost: number
  memory: string[]
  op: string
  pc: number
  stack: string[]
  storage: Record<string, string>
}

/** TRON CALL steps reserve the forwarded budget; value stipends are added afterwards. */
function traceGasCost(step: InterpreterStep): number {
  const overhead = step.opcode.dynamicFee ?? BigInt(step.opcode.fee)
  switch (step.opcode.name) {
    case 'CALL':
    case 'CALLCODE':
    case 'DELEGATECALL':
    case 'STATICCALL':
    case 'CALLTOKEN': {
      const available = step.gasLeft > overhead ? step.gasLeft - overhead : 0n
      const requested = step.stack[step.stack.length - 1] ?? 0n
      return Number(overhead + (requested < available ? requested : available))
    }
    default:
      return Number(overhead)
  }
}

/**
 * Replay on this transaction's pre-execution state, including earlier writes
 * in the same block, collecting structLogs from interpreter step events.
 */
async function traceTransaction(
  vmCopy: VM,
  record: TronTxRecord,
  maxTraceBytes: number,
  options: ParsedTraceOptions,
  deadline: number,
): Promise<TransactionTrace> {
  const execution = record.execution!
  const budget = new TraceBudget(maxTraceBytes)

  await vmCopy.stateManager.setStateRoot(execution.stateRoot)

  const structLogs: StructLog[] = []
  const maxSteps = options.limit || Infinity
  const disableStorage = options.disableStorage ?? false
  const disableMemory = options.disableMemory ?? false
  const disableStack = options.disableStack ?? false
  const events = vmCopy.tvm.events

  let touched = new Map<string, Set<string>>()
  const checkpoints: (typeof touched)[] = []
  const currentStorageCache = new Map<string, Record<string, string>>()
  const clearStorageTracking = () => {
    touched.clear()
    checkpoints.length = 0
    currentStorageCache.clear()
  }

  const checkDeadline = () => {
    if (Date.now() > deadline) throw new TraceTimeoutError()
  }
  const beforeMessage = () => {
    checkDeadline()
    if (disableStorage || structLogs.length >= maxSteps) return
    let bytes = 128 + touched.size * 192
    for (const slots of touched.values()) bytes += slots.size * 192
    budget.reserve(bytes)
    checkpoints.push(new Map([...touched].map(([address, slots]) => [address, new Set(slots)])))
    currentStorageCache.clear()
  }
  const afterMessage = (result: TVMResult) => {
    checkDeadline()
    if (disableStorage || structLogs.length >= maxSteps) return
    const previous = checkpoints.pop()
    if (previous !== undefined && result.execResult.exceptionError !== undefined) touched = previous
    currentStorageCache.clear()
  }
  let captureError: unknown

  const guardDeadline = () => {
    if (captureError !== undefined) throw captureError
    checkDeadline()
  }

  // Synchronous timeout guard: single-argument listener causes TVM._emit to invoke it synchronously.
  // Throwing a standard Error immediately aborts the VM interpreter loop at the instruction boundary
  // and triggers clean checkpoint rollback in runCall().
  // Once structLogs reaches maxSteps, step listeners detach and guardDeadline stays on stepSummary.
  const guardStep = (step: InterpreterStep) => {
    if (captureError !== undefined) throw captureError
    checkDeadline()
    if (structLogs.length >= maxSteps) return
    budget.step(
      disableMemory ? 0 : Number(step.memoryWordCount) * 32,
      disableStack ? 0 : step.stack.length,
      disableStorage ? 0 : (touched.get(step.address.toString())?.size ?? 0),
    )
    if (
      !disableStorage &&
      structLogs.length + 1 < maxSteps &&
      (step.opcode.name === 'SLOAD' || step.opcode.name === 'SSTORE')
    ) {
      budget.reserve(256)
    }
  }

  const captureStep = async (step: InterpreterStep): Promise<void> => {
    if (structLogs.length >= maxSteps) return

    const address = step.address.toString()
    let storage: Record<string, string> = {}
    if (!disableStorage) {
      const slots = touched.get(address) ?? new Set<string>()
      touched.set(address, slots)
      let cachedStorage = currentStorageCache.get(address)
      if (cachedStorage === undefined) {
        cachedStorage = {}
        for (const slot of slots) {
          checkDeadline()
          const value = await step.stateManager.getStorage(step.address, hexToBytes(`0x${slot}`))
          cachedStorage[slot] = bareHex(setLengthLeft(value, 32))
        }
        currentStorageCache.set(address, cachedStorage)
      }
      storage = { ...cachedStorage }
    }

    const memory: string[] = []
    if (!disableMemory) {
      const stepMemory = step.memory
      for (let i = 0; i < stepMemory.length; i += 32) {
        memory.push(bytesToHex(stepMemory.subarray(i, i + 32)).slice(2))
      }
    }

    structLogs.push({
      depth: step.depth + 1,
      error: '',
      gas: gasWord(step.gasLeft),
      gasCost: traceGasCost(step),
      memory,
      op: step.opcode.name,
      pc: step.pc,
      stack: disableStack ? [] : step.stack.map(padHex64),
      storage,
    })
    if (structLogs.length === maxSteps) {
      clearStorageTracking()
      events?.removeListener('step', guardStep)
      events?.removeListener('step', captureListener)
      events?.on('stepSummary', guardDeadline)
      return
    }

    // The current opcode has not executed yet; its slot belongs to subsequent snapshots.
    if (!disableStorage && (step.opcode.name === 'SLOAD' || step.opcode.name === 'SSTORE')) {
      const slot = step.stack[step.stack.length - 1]
      if (slot !== undefined) {
        const key = padHex64(slot)
        // Reading an absent row does not populate the storage cache; explicit writes do.
        if (
          step.opcode.name === 'SSTORE' ||
          (await step.stateManager.getStorage(step.address, hexToBytes(`0x${key}`))).length > 0
        ) {
          const slots = touched.get(address)!
          if (!slots.has(key) || step.opcode.name === 'SSTORE') {
            slots.add(key)
            currentStorageCache.delete(address)
          }
        }
      }
    }
  }
  const captureListener = (step: InterpreterStep, resolve?: () => void) => {
    // The VM awaits callbacks, not returned promises. Always release the event on failure.
    void captureStep(step)
      .catch((error: unknown) => {
        captureError ??= error
      })
      .finally(resolve)
  }
  // Keep all replay writes speculative, including errors detected after the
  // final opcode (for example an oversized return value).
  await vmCopy.stateManager.checkpoint()
  const prevCaptureStepMemory = vmCopy.tvm.captureStepMemory
  if (disableMemory) vmCopy.tvm.captureStepMemory = false
  events?.on('beforeMessage', beforeMessage)
  events?.on('afterMessage', afterMessage)
  events?.on('step', guardStep)
  events?.on('step', captureListener)
  try {
    const { execResult } = await executeTransaction(vmCopy, execution)
    checkDeadline()
    if (captureError !== undefined) throw captureError
    budget.reserve(execResult.returnValue.length * 4)
    return {
      failed: execResult.exceptionError !== undefined,
      gas: gasWord(execResult.executionGasUsed),
      structLogs,
      returnValue: bytesToHex(execResult.returnValue).slice(2),
    }
  } catch (error) {
    structLogs.length = 0
    throw error
  } finally {
    vmCopy.tvm.captureStepMemory = prevCaptureStepMemory
    events?.removeListener('beforeMessage', beforeMessage)
    events?.removeListener('afterMessage', afterMessage)
    events?.removeListener('step', guardStep)
    events?.removeListener('step', captureListener)
    events?.removeListener('stepSummary', guardDeadline)
    clearStorageTracking()
    await vmCopy.stateManager.revert()
  }
}

async function traceDiagnostic(
  vmCopy: VM,
  record: TronTxRecord,
  maxTraceBytes: number,
  options: ParsedTraceOptions,
  deadline: number,
): Promise<TransactionDiagnosticTrace> {
  const execution = record.execution!
  await vmCopy.stateManager.setStateRoot(execution.stateRoot)
  const tracer = new DiagnosticTracer(vmCopy, maxTraceBytes, deadline, options.tracerConfig)
  await vmCopy.stateManager.checkpoint()
  tracer.attach()
  try {
    const { execResult } = await executeTransaction(vmCopy, execution)
    return tracer.finalize(record, execResult)
  } finally {
    tracer.detach()
    await vmCopy.stateManager.revert()
  }
}

const MAX_QUEUED_TRACES = 32

export function createDebugApi(node: NodeCore): DebugApi {
  // The API is shared per node. Concurrent replays would each allocate a VM and trace budget.
  let activeTrace = false
  interface QueuedTrace {
    resolve: () => void
    reject: (error: unknown) => void
    timer?: ReturnType<typeof setTimeout>
  }
  const traceQueue: QueuedTrace[] = []
  const releaseTraceSlot = () => {
    const next = traceQueue.shift()
    if (next !== undefined) {
      if (next.timer !== undefined) clearTimeout(next.timer)
      next.resolve()
    } else {
      activeTrace = false
    }
  }
  const acquireTraceSlot = (deadline: number): Promise<void> => {
    if (!activeTrace) {
      activeTrace = true
      return Promise.resolve()
    }
    if (traceQueue.length >= MAX_QUEUED_TRACES) {
      return Promise.reject(new TraceQueueFullError())
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      return Promise.reject(new TraceTimeoutError())
    }
    return new Promise<void>((resolve, reject) => {
      const entry: QueuedTrace = { resolve, reject }
      entry.timer = setTimeout(() => {
        const index = traceQueue.indexOf(entry)
        if (index !== -1) {
          traceQueue.splice(index, 1)
          reject(new TraceTimeoutError())
        }
      }, remaining)
      entry.timer.unref?.()
      traceQueue.push(entry)
    })
  }
  function traceTransactionApi(
    txid: string,
    options?: StructLoggerTraceOptions,
  ): Promise<TransactionTrace>
  function traceTransactionApi(
    txid: string,
    options: DiagnosticTraceOptions,
  ): Promise<TransactionDiagnosticTrace>
  function traceTransactionApi(
    txid: string,
    options?: TraceOptions,
  ): Promise<TransactionTrace | TransactionDiagnosticTrace>
  async function traceTransactionApi(
    txid: string,
    options?: TraceOptions,
  ): Promise<TransactionTrace | TransactionDiagnosticTrace> {
    const parsedOptions = parseTraceOptions(options)
    const id = transactionHash(txid).slice(2)
    const deadline = Date.now() + parsedOptions.timeout
    await acquireTraceSlot(deadline)
    let releaseDeferred = false
    try {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new TraceTimeoutError()
      let timedOut = false
      const lockPromise = node.withWriteLock(
        async () => {
          if (timedOut || Date.now() > deadline) throw new TraceTimeoutError()
          const record = node.txs.get(id)
          if (record === undefined)
            throw new TraceError(`transaction ${id} not found`, 'UNAVAILABLE')
          if (record.blockNumber === undefined)
            throw new TraceError('transaction has no block assigned', 'UNAVAILABLE')
          if (record.execution === undefined)
            throw new TraceError(
              'transaction did not execute in the VM, no trace available',
              'UNAVAILABLE',
            )
          const vmCopy = await node.vm.shallowCopy()
          return { record, vmCopy }
        },
        { deadline, onTimeout: () => new TraceTimeoutError() },
      )
      let lockSettled = false
      const onLockDone = lockPromise.then(
        () => {
          lockSettled = true
        },
        () => {
          lockSettled = true
        },
      )
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true
          reject(new TraceTimeoutError())
        }, remaining)
        timer.unref?.()
      })
      let record: TronTxRecord
      let vmCopy: VM
      try {
        ;({ record, vmCopy } = await Promise.race([lockPromise, timeoutPromise]))
      } catch (error) {
        if (!lockSettled) {
          // If withWriteLock is wrapped/overridden without deadline cancellation (or shallowCopy
          // is still finishing), keep the trace slot reserved until lockPromise settles so
          // subsequent requests queue in the bounded traceQueue instead of accumulating waiters.
          releaseDeferred = true
          void onLockDone.finally(releaseTraceSlot)
        }
        throw error
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
      if (Date.now() > deadline) throw new TraceTimeoutError()
      if (parsedOptions.tracer === 'diagnostic') {
        return await traceDiagnostic(
          vmCopy,
          record,
          node.runtime.maxTraceBytes,
          parsedOptions,
          deadline,
        )
      }
      return await traceTransaction(
        vmCopy,
        record,
        node.runtime.maxTraceBytes,
        parsedOptions,
        deadline,
      )
    } catch (error) {
      if (error instanceof TraceError || error instanceof InvalidParamsError) throw error
      throw new TraceReplayError({ cause: error })
    } finally {
      if (!releaseDeferred) releaseTraceSlot()
    }
  }

  return {
    traceTransaction: traceTransactionApi,
    storageRangeAt: (ref, txIndex, account, startKey, limit) =>
      node.withWriteLock(async () => {
        parseInteger(txIndex, 'txIndex', { max: 0n })
        if (!isCurrentRef(node, blockReference(ref))) {
          throw new InvalidParamsError('only the latest/current state is supported')
        }
        const address = decodeAddress(account)
        const count = Number(
          parseInteger(limit, 'limit', { min: 1n, max: BigInt(Number.MAX_SAFE_INTEGER) }),
        )
        const start = startKeyOf(startKey)
        const rows = (await node.storageEntries(address))
          .map((entry) => ({
            key: storageRowKey(address, entry.slot, node.getContractMeta(address)?.trxHash),
            value: setLengthLeft(entry.value, 32),
          }))
          .sort((a, b) => compareBytes(a.key, b.key))

        const storage: StorageRange['storage'] = {}
        let nextKey: string | null = null
        let taken = 0
        for (const row of rows) {
          if (start !== undefined && compareBytes(row.key, start) < 0) continue
          if (taken >= count) {
            nextKey = bareHex(row.key)
            break
          }
          const key = bareHex(row.key)
          storage[key] = { key, value: bareHex(row.value) }
          taken++
        }
        return { storage, nextKey }
      }),
  }
}
