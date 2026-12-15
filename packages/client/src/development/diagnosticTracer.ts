import { createHash } from 'node:crypto'

import { TronPrecompileDecodeError } from '@tvmjs/tvm'
import { bytesToHex } from '@tvmjs/util'

import { toTronHex } from '../dialect/tron/address.ts'
import {
  DIAGNOSTIC_SCHEMA_VERSION,
  classifyTVMError,
  decodeRevertData,
  extractEnergyDeficit,
} from './diagnosticErrors.ts'
import { TraceBudget } from './traceBudget.ts'
import { TraceTimeoutError } from './traceErrors.ts'

import type { ExecResult, Message, StepSummary, TVMResult } from '@tvmjs/tvm'
import type { VM } from '@tvmjs/vm'
import type { TronTxRecord } from '../core/blockStore.ts'
import type { DecodedRevert, DiagnosticFailureCategory } from './diagnosticErrors.ts'

export interface DiagnosticTracerConfig {
  /** Include aggregated call frames in `calls`. Defaults to true. */
  includeCalls?: boolean
  /** Maximum call frames stored in `calls`. Accepts 1 to 4096, defaults to 256. */
  maxCallFrames?: number
  /** Maximum bytes captured from revert/return payloads. Accepts 0 to 1048576, defaults to 4096. */
  maxReturnDataBytes?: number
}

export interface DiagnosticLocation {
  /** Contract address in 41-prefixed TRON hex (42 chars, no 0x). */
  contract?: string
  /** Code address in 41-prefixed TRON hex (differs on DELEGATECALL/CALLCODE). */
  codeAddress?: string
  /** Program counter where execution stopped or failed. */
  pc?: number
  /** Opcode mnemonic at `pc`. */
  opcode?: string
  /** 1-based call depth where the event occurred. */
  depth: number
  /** Index into `calls`, when the frame was recorded. */
  callIndex?: number
}

export interface DiagnosticFailure {
  code: string
  category: DiagnosticFailureCategory
  scope:
    | 'transaction'
    | 'propagated_internal_call'
    | 'whole_transaction_abort'
    | 'caught_internal_call'
  message: string
  detail?: string
  location: DiagnosticLocation
  revert?: DecodedRevert
  energyDeficit?: string
}

export type DiagnosticCallType =
  | 'CALL'
  | 'CALLCODE'
  | 'DELEGATECALL'
  | 'STATICCALL'
  | 'CALLTOKEN'
  | 'CREATE'
  | 'CREATE2'

export interface DiagnosticCallFrame {
  index: number
  parentIndex: number | null
  depth: number
  type: DiagnosticCallType
  precompile: boolean
  from: string
  to?: string
  codeAddress?: string
  createdAddress?: string
  selector?: string
  valueSun: string
  tokenId?: string
  tokenValue?: string
  energyLimit: string
  energyUsed: string
  steps: number
  status: 'SUCCESS' | 'FAILED'
  revertedByAncestor: boolean
  errorCode?: string
  errorMessage?: string
  decodedRevert?: DecodedRevert
  failingLocation?: DiagnosticLocation
}

export interface DiagnosticEnergySummary {
  limit: string
  used: string
  remaining: string
  execution: string
  memory: string
  precompile: string
  refund: string
  deficit?: string
  billing?: {
    callerStakeUsed: string
    originStakeUsed: string
    burnedFeeSun: string
    totalFeeSun: string
  }
}

export interface DiagnosticExecutionMetrics {
  steps: number
  maxDepth: number
  peakMemoryBytes: number
  storageReads: number
  storageWrites: number
  transientReads: number
  transientWrites: number
  internalCalls: number
  contractCreations: number
  selfdestructs: number
  logOpcodes: number
  committedLogs: number
  failedInternalCalls: number
}

export interface TransactionDiagnosticTrace {
  schemaVersion: typeof DIAGNOSTIC_SCHEMA_VERSION
  tracer: 'diagnostic'
  txid: string
  blockNumber: number
  status: 'SUCCESS' | 'FAILED'
  failed: boolean
  code: string
  hasInternalFailure: boolean
  returnValue: string
  energy: DiagnosticEnergySummary
  metrics: DiagnosticExecutionMetrics
  failure: DiagnosticFailure | null
  internalFailures: DiagnosticFailure[]
  calls: DiagnosticCallFrame[]
  callsTruncated: boolean
}

interface StepSnapshot {
  pc: number
  opcode: string
  opcodeCode: number
  gasLeft: bigint
  opcodeCost: bigint
  memOffset?: bigint
  memLength?: bigint
}

interface ReturnDataFingerprint {
  length: number
  digest: Uint8Array
}

interface MemoryRange {
  start: bigint
  end: bigint
}

interface ChildOutcome {
  failed: boolean
  rootCause?: RecordedFailure
  pendingSeed: boolean
  taintedSlots: Set<number>
  copiedRanges: MemoryRange[]
  revertedWithCopiedReturnData: boolean
  branchedOnResult: boolean
  pendingBranch?: {
    fallthroughPc: number
    takenPc?: number
  }
  oppositePc?: number
  oppositeIsJump: boolean
  oppositeEntry?: Pick<StepSummary, 'stackLength' | 'gasLeft' | 'memoryWordCount'>
  visitedTailAfterLastJumpi: Set<number>
  /** Reuse the same budgeted slots when a later JUMPI clears the current tail. */
  reservedTailSlots: number
  tailTrackingExhausted: boolean
  mutatedAfterExit: boolean
}

interface ActiveFrame {
  message: Message
  callIndex?: number
  parentCallIndex: number | null
  depth: number
  type: DiagnosticCallType
  from: string
  to?: string
  codeAddress?: string
  steps: number
  expandedMemoryWords: bigint
  lastStep?: StepSnapshot
  lastDirectChild?: ChildOutcome
  fatalChild?: RecordedFailure
}

interface RecordedFailure {
  abortsCaller?: boolean
  callIndex?: number
  depth: number
  code: string
  category: DiagnosticFailureCategory
  message: string
  detail?: string
  location: DiagnosticLocation
  revert?: DecodedRevert
  returnFingerprint: ReturnDataFingerprint
  propagatedRoot?: RecordedFailure
  energyDeficit?: string
}

const DEFAULT_MAX_CALL_FRAMES = 256
const messageOpcodes = new Set([
  'CALL',
  'CALLCODE',
  'DELEGATECALL',
  'STATICCALL',
  'CALLTOKEN',
  'CREATE',
  'CREATE2',
  'EXTCALL',
  'EXTDELEGATECALL',
  'EXTSTATICCALL',
  'EOFCREATE',
])
const DEFAULT_MAX_RETURN_DATA_BYTES = 4096
const MAX_INTERNAL_FAILURES = 64

function callTypeOf(message: Message, parent?: ActiveFrame): DiagnosticCallType {
  if (message.to === undefined) {
    return message.salt !== undefined ? 'CREATE2' : 'CREATE'
  }
  const parentOpcode = parent?.lastStep?.opcode
  switch (parentOpcode) {
    case 'CALL':
    case 'CALLCODE':
    case 'DELEGATECALL':
    case 'STATICCALL':
    case 'CALLTOKEN':
      return parentOpcode
    default:
      if (message.delegatecall) return 'DELEGATECALL'
      if (message.callcode) return 'CALLCODE'
      if (message.isStatic) return 'STATICCALL'
      return 'CALL'
  }
}

function memoryCostOfWords(words: bigint, vm: VM): bigint {
  if (words <= 0n) return 0n
  const fee = vm.common.param('memoryGas')
  const quad = vm.common.param('quadCoefficientDivGas')
  return words * fee + (words * words) / quad
}

function traceOpcodes(vm: VM) {
  return (vm.tvm as { opcodes?: ReadonlyMap<number, { fullName: string; feeBigInt: bigint }> })
    .opcodes
}

function opcodeNameOf(vm: VM, code: number): string | undefined {
  return traceOpcodes(vm)?.get(code)?.fullName ?? (code === 0xfe ? 'INVALID' : undefined)
}

function cappedReturnHex(bytes: Uint8Array, maxBytes: number): string {
  if (maxBytes <= 0 || bytes.length === 0) return ''
  const slice = bytes.length > maxBytes ? bytes.subarray(0, maxBytes) : bytes
  return bytesToHex(slice).slice(2)
}

function extractBilling(info: unknown): DiagnosticEnergySummary['billing'] | undefined {
  if (info === null || typeof info !== 'object') return undefined
  const record = info as Record<string, unknown>
  const receipt = record.receipt
  if (receipt === null || typeof receipt !== 'object') return undefined
  const r = receipt as Record<string, unknown>
  if (
    r.energy_usage_total === undefined &&
    r.energy_fee === undefined &&
    r.energy_usage === undefined &&
    r.origin_energy_usage === undefined
  ) {
    return undefined
  }
  const asString = (value: unknown): string => {
    if (typeof value === 'bigint' || typeof value === 'number') return value.toString()
    if (typeof value === 'string' && value !== '') return value
    return '0'
  }
  return {
    callerStakeUsed: asString(r.energy_usage),
    originStakeUsed: asString(r.origin_energy_usage),
    burnedFeeSun: asString(r.energy_fee),
    totalFeeSun: asString(record.fee),
  }
}

function fingerprintReturnData(
  bytes: Uint8Array,
  maxReturnDataBytes: number,
): ReturnDataFingerprint {
  if (bytes.length === 0) {
    return { length: 0, digest: new Uint8Array(0) }
  }
  if (bytes.length <= maxReturnDataBytes) {
    // Copy only the bounded slice so large underlying ArrayBuffers can be garbage collected.
    return { length: bytes.length, digest: bytes.slice(0, maxReturnDataBytes) }
  }
  return {
    length: bytes.length,
    digest: Uint8Array.from(createHash('sha256').update(bytes).digest()),
  }
}

function sameFingerprint(a: ReturnDataFingerprint, b: ReturnDataFingerprint): boolean {
  if (a.length !== b.length || a.digest.length !== b.digest.length) return false
  for (let i = 0; i < a.digest.length; i++) {
    if (a.digest[i] !== b.digest[i]) return false
  }
  return true
}

const MAX_COPIED_RANGES = 32
const MAX_OPPOSITE_CFG_STEPS = 256
const MAX_TAIL_PC_ENTRIES = 256
const TAIL_PC_ENTRY_BYTES = 32
const TAIL_BUDGET_HEADROOM_BYTES = 2048

function addCopiedRange(ranges: MemoryRange[], start: bigint, length: bigint): void {
  if (length <= 0n || start < 0n) return
  const end = start + length
  ranges.push({ start, end })
  ranges.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0))
  let write = 0
  for (let i = 0; i < ranges.length; i++) {
    const current = ranges[i]
    if (write === 0 || current.start > ranges[write - 1].end) {
      ranges[write++] = current
    } else if (current.end > ranges[write - 1].end) {
      ranges[write - 1] = { start: ranges[write - 1].start, end: current.end }
    }
  }
  ranges.length = Math.min(write, MAX_COPIED_RANGES)
}

function clearMemoryRange(ranges: MemoryRange[], start: bigint, length: bigint): void {
  if (length <= 0n || start < 0n || ranges.length === 0) return
  const end = start + length
  const next: MemoryRange[] = []
  for (const range of ranges) {
    if (end <= range.start || start >= range.end) {
      next.push(range)
      continue
    }
    if (start > range.start) {
      next.push({ start: range.start, end: start })
    }
    if (end < range.end) {
      next.push({ start: end, end: range.end })
    }
  }
  ranges.splice(0, ranges.length, ...next.slice(0, MAX_COPIED_RANGES))
}

function isRangeCovered(ranges: MemoryRange[], start: bigint, length: bigint): boolean {
  if (length <= 0n || start < 0n) return false
  const end = start + length
  for (const range of ranges) {
    if (range.start <= start && range.end >= end) {
      return true
    }
  }
  return false
}

type OppositeBranchOutcome = 'reverts' | 'succeeds' | 'unknown'

function classifyOppositeBranch(
  runState: ExecResult['runState'],
  child: ChildOutcome,
  vm: VM,
): OppositeBranchOutcome {
  const { oppositePc, oppositeEntry } = child
  if (runState === undefined || oppositeEntry === undefined || oppositePc === undefined) {
    return 'unknown'
  }
  const { code, validJumps } = runState
  if (child.oppositeIsJump && validJumps[oppositePc] !== 1) {
    return 'reverts'
  }
  if (oppositePc >= code.length) {
    return 'succeeds'
  }
  const seen = new Set<number>()
  // Only model simple stack and control operations. Unobserved stack values
  // have a known height but cannot prove a return range or a jump target.
  const constStack: bigint[] = []
  let height = oppositeEntry.stackLength
  let gasLeft = oppositeEntry.gasLeft
  const opcodes = traceOpcodes(vm)
  let pc = oppositePc
  for (let steps = 0; steps < MAX_OPPOSITE_CFG_STEPS; steps++) {
    if (pc < 0 || pc >= code.length) {
      return 'succeeds'
    }
    if (child.visitedTailAfterLastJumpi.has(pc)) {
      return 'reverts'
    }
    if (seen.has(pc)) {
      return 'unknown'
    }
    seen.add(pc)
    const op = code[pc]
    const fee = opcodes?.get(op)?.feeBigInt
    if (fee === undefined || gasLeft < fee) return 'unknown'
    gasLeft -= fee
    if (op === 0xfd || op === 0xfe) {
      return 'reverts'
    }
    if (op === 0x00) {
      return 'succeeds'
    }
    if (op === 0xf3) {
      if (height < 2) return 'reverts'
      const offset = constStack.pop()
      const length = constStack.pop()
      if (length === 0n) return 'succeeds'
      if (
        offset !== undefined &&
        length !== undefined &&
        offset + length <= oppositeEntry.memoryWordCount * 32n
      )
        return 'succeeds'
      return 'unknown'
    }
    if (op === 0x56) {
      if (height === 0) return 'reverts'
      const target = constStack.pop()
      if (target === undefined) return 'unknown'
      if (target >= BigInt(code.length) || validJumps[Number(target)] !== 1) {
        return 'reverts'
      }
      height--
      pc = Number(target)
      continue
    }
    if (op >= 0x5f && op <= 0x7f) {
      if (height === 1024) return 'reverts'
      const n = op - 0x5f
      let value = 0n
      for (let i = 1; i <= n; i++) {
        value = (value << 8n) + BigInt(code[pc + i] ?? 0)
      }
      constStack.push(value)
      height++
      pc += 1 + n
      continue
    }
    if (op === 0x50) {
      if (height === 0) return 'reverts'
      constStack.pop()
      height--
    } else if (op !== 0x5b) {
      return 'unknown'
    }
    pc += 1
  }
  return 'unknown'
}

function updateChildTaint(
  child: ChildOutcome,
  step: StepSummary,
  reserveTailPc: () => boolean,
): void {
  const len = step.stackLength
  if (child.pendingSeed) {
    child.pendingSeed = false
    if (len > 0) {
      child.taintedSlots.add(len - 1)
    }
  }
  if (child.pendingBranch !== undefined) {
    const oppositeIsJump = step.pc === child.pendingBranch.fallthroughPc
    const oppositePc = oppositeIsJump
      ? child.pendingBranch.takenPc
      : child.pendingBranch.fallthroughPc
    child.pendingBranch = undefined
    if (!child.branchedOnResult) {
      child.branchedOnResult = true
      child.oppositePc = oppositePc
      child.oppositeIsJump = oppositeIsJump
      child.oppositeEntry = {
        stackLength: step.stackLength,
        gasLeft: step.gasLeft,
        memoryWordCount: step.memoryWordCount,
      }
      child.visitedTailAfterLastJumpi.clear()
      child.tailTrackingExhausted = false
    }
  }
  if (
    child.branchedOnResult &&
    !child.tailTrackingExhausted &&
    !child.visitedTailAfterLastJumpi.has(step.pc)
  ) {
    const size = child.visitedTailAfterLastJumpi.size
    if (size < MAX_TAIL_PC_ENTRIES && (size < child.reservedTailSlots || reserveTailPc())) {
      child.reservedTailSlots = Math.max(child.reservedTailSlots, size + 1)
      child.visitedTailAfterLastJumpi.add(step.pc)
    } else {
      child.tailTrackingExhausted = true
      child.visitedTailAfterLastJumpi.clear()
    }
  }

  const code = step.opcode.code
  // Track return-data provenance in memory for forwarded non-empty REVERT payloads.
  if (code === 0x3e && step.memOffset !== undefined && step.memLength !== undefined) {
    addCopiedRange(child.copiedRanges, step.memOffset, step.memLength)
  } else if (
    (code === 0x52 ||
      code === 0x53 ||
      code === 0x37 ||
      code === 0x39 ||
      code === 0x3c ||
      code === 0x5e) &&
    step.memOffset !== undefined &&
    step.memLength !== undefined
  ) {
    clearMemoryRange(child.copiedRanges, step.memOffset, step.memLength)
  } else if (code === 0xfd && step.memOffset !== undefined && step.memLength !== undefined) {
    child.revertedWithCopiedReturnData = isRangeCovered(
      child.copiedRanges,
      step.memOffset,
      step.memLength,
    )
  }

  // Track propagation of the child call's return flag across stack manipulation and JUMPI.
  if (code === 0x50) {
    child.taintedSlots.delete(len - 1)
    return
  }
  if (code === 0x15 || code === 0x19) {
    // ISZERO / NOT transform top of stack in place.
    return
  }
  if ((code >= 0x10 && code <= 0x14) || (code >= 0x16 && code <= 0x18)) {
    if (len >= 2) {
      const tainted = child.taintedSlots.has(len - 1) || child.taintedSlots.has(len - 2)
      child.taintedSlots.delete(len - 1)
      if (tainted) {
        child.taintedSlots.add(len - 2)
      } else {
        child.taintedSlots.delete(len - 2)
      }
    }
    return
  }
  if (code >= 0x80 && code <= 0x8f) {
    const k = code - 0x7f
    if (len >= k && child.taintedSlots.has(len - k)) {
      child.taintedSlots.add(len)
    } else {
      child.taintedSlots.delete(len)
    }
    return
  }
  if (code >= 0x90 && code <= 0x9f) {
    const k = code - 0x8f
    if (len > k) {
      const a = child.taintedSlots.has(len - 1)
      const b = child.taintedSlots.has(len - 1 - k)
      if (b) child.taintedSlots.add(len - 1)
      else child.taintedSlots.delete(len - 1)
      if (a) child.taintedSlots.add(len - 1 - k)
      else child.taintedSlots.delete(len - 1 - k)
    }
    return
  }
  if (code >= 0x5f && code <= 0x7f) {
    child.taintedSlots.delete(len)
    return
  }
  if (code === 0x5b) {
    return
  }
  if (code === 0x56) {
    child.taintedSlots.delete(len - 1)
    return
  }
  if (code === 0x57) {
    if (child.branchedOnResult) {
      // A subsequent conditional branch means earlier steps are no longer an unconditional tail.
      child.visitedTailAfterLastJumpi.clear()
    }
    if (len >= 2 && child.taintedSlots.has(len - 2)) {
      child.pendingBranch = {
        fallthroughPc: step.pc + 1,
        takenPc:
          step.jumpTarget !== undefined && step.jumpTarget <= BigInt(Number.MAX_SAFE_INTEGER)
            ? Number(step.jumpTarget)
            : undefined,
      }
    }
    child.taintedSlots.delete(len - 1)
    child.taintedSlots.delete(len - 2)
    return
  }
  if (code === 0x55 || code === 0x5d || code === 0xff || (code >= 0xa0 && code <= 0xa4)) {
    child.mutatedAfterExit = true
    child.taintedSlots.clear()
    return
  }
  // Only the operations modeled above propagate the child's flag to their outputs.
  for (const idx of child.taintedSlots) {
    if (idx >= len - (step.stackInputs ?? 4)) {
      child.taintedSlots.delete(idx)
    }
  }
}

function isPropagatedFailure(
  frameCode: string,
  frameReturn: ReturnDataFingerprint,
  runState: ExecResult['runState'],
  lastDirectChild: ChildOutcome | undefined,
  vm: VM,
): boolean {
  if (
    frameCode !== 'REVERT' ||
    lastDirectChild === undefined ||
    !lastDirectChild.failed ||
    lastDirectChild.rootCause === undefined
  ) {
    return false
  }
  if (frameReturn.length > 0) {
    return (
      lastDirectChild.revertedWithCopiedReturnData &&
      lastDirectChild.rootCause.code === 'REVERT' &&
      sameFingerprint(frameReturn, lastDirectChild.rootCause.returnFingerprint)
    )
  }
  if (
    !lastDirectChild.branchedOnResult ||
    lastDirectChild.mutatedAfterExit ||
    lastDirectChild.tailTrackingExhausted
  ) {
    return false
  }
  return classifyOppositeBranch(runState, lastDirectChild, vm) === 'succeeds'
}

/**
 * Hardhat-style lightweight transaction tracer that aggregates metrics, Energy
 * breakdown, call frames and failure root causes without retaining step snapshots.
 */
export class DiagnosticTracer {
  private readonly vm: VM
  private readonly budget: TraceBudget
  private readonly deadline: number
  private readonly includeCalls: boolean
  private readonly maxCallFrames: number
  private readonly maxReturnDataBytes: number

  private readonly activeStack: ActiveFrame[] = []
  private readonly calls: DiagnosticCallFrame[] = []
  private readonly failures: RecordedFailure[] = []

  private callsTruncated = false
  private maxDepth = 0
  private steps = 0
  private peakMemoryBytes = 0n
  private storageReads = 0
  private storageWrites = 0
  private transientReads = 0
  private transientWrites = 0
  private internalCalls = 0
  private contractCreations = 0
  private selfdestructs = 0
  private logOpcodes = 0
  private failedInternalCalls = 0
  private memoryEnergy = 0n
  private precompileEnergy = 0n
  private topLevelFailure?: RecordedFailure
  private lastAbortedFrame?: ActiveFrame
  private tailBudgetRemaining: number

  constructor(
    vm: VM,
    maxTraceBytes: number,
    deadline: number,
    config: DiagnosticTracerConfig = {},
  ) {
    this.vm = vm
    this.budget = new TraceBudget(maxTraceBytes)
    this.tailBudgetRemaining = Math.floor(maxTraceBytes / 4)
    this.deadline = deadline
    this.includeCalls = config.includeCalls ?? true
    this.maxCallFrames = config.maxCallFrames ?? DEFAULT_MAX_CALL_FRAMES
    this.maxReturnDataBytes = config.maxReturnDataBytes ?? DEFAULT_MAX_RETURN_DATA_BYTES
  }

  readonly onBeforeMessage = (message: Message): void => {
    this.checkDeadline()
    const parent = this.activeStack[this.activeStack.length - 1]
    const depth = message.depth + 1
    if (depth > this.maxDepth) this.maxDepth = depth
    const type = callTypeOf(message, parent)
    if (message.depth > 0) {
      if (type === 'CREATE' || type === 'CREATE2') {
        this.contractCreations++
      } else {
        this.internalCalls++
      }
    }

    const from = toTronHex(message.caller)
    const to = message.to === undefined ? undefined : toTronHex(message.to)
    const codeAddress =
      message._codeAddress === undefined ? undefined : toTronHex(message._codeAddress)

    let callIndex: number | undefined
    if (this.includeCalls) {
      if (this.calls.length < this.maxCallFrames) {
        this.budget.reserve(512)
        callIndex = this.calls.length
        const selector =
          message.to !== undefined && message.data.length >= 4
            ? bytesToHex(message.data.subarray(0, 4))
            : undefined
        this.calls.push({
          index: callIndex,
          parentIndex: parent?.callIndex ?? null,
          depth,
          type,
          precompile: message.isCompiled,
          from,
          ...(to === undefined ? {} : { to }),
          ...(codeAddress === undefined ? {} : { codeAddress }),
          ...(selector === undefined ? {} : { selector }),
          valueSun: (message.delegatecall ? 0n : message.value).toString(),
          ...(message.tokenId > 0n
            ? { tokenId: message.tokenId.toString(), tokenValue: message.tokenValue.toString() }
            : {}),
          energyLimit: message.gasLimit.toString(),
          energyUsed: '0',
          steps: 0,
          status: 'SUCCESS',
          revertedByAncestor: false,
        })
      } else {
        this.callsTruncated = true
      }
    }

    const frame: ActiveFrame = {
      message,
      callIndex,
      parentCallIndex: parent?.callIndex ?? null,
      depth,
      type,
      from,
      to,
      codeAddress,
      steps: 0,
      expandedMemoryWords: 0n,
    }
    this.activeStack.push(frame)
  }

  private checkDeadline(): void {
    if (Date.now() > this.deadline) {
      throw new TraceTimeoutError()
    }
  }

  readonly onStep = (step: StepSummary): void => {
    this.checkDeadline()
    this.steps++
    const memBytes = step.memoryWordCount * 32n
    if (memBytes > this.peakMemoryBytes) {
      this.peakMemoryBytes = memBytes
    }
    const frame = this.activeStack[this.activeStack.length - 1]
    if (frame !== undefined) {
      frame.steps++
      const opcodeCost = step.opcode.dynamicFee ?? BigInt(step.opcode.fee)
      frame.expandedMemoryWords =
        step.expandedMemoryWordCount !== undefined && step.gasLeft >= opcodeCost
          ? step.expandedMemoryWordCount
          : step.memoryWordCount
      frame.lastStep = {
        pc: step.pc,
        opcode: step.opcode.name,
        opcodeCode: step.opcode.code,
        gasLeft: step.gasLeft,
        opcodeCost,
        ...(step.memOffset === undefined ? {} : { memOffset: step.memOffset }),
        ...(step.memLength === undefined ? {} : { memLength: step.memLength }),
      }
      // A short-circuited call has no child events to replace the previous outcome.
      if (messageOpcodes.has(step.opcode.name)) {
        frame.lastDirectChild = undefined
      } else if (frame.lastDirectChild !== undefined) {
        updateChildTaint(frame.lastDirectChild, step, this.reserveTailPc)
      }
    }
    switch (step.opcode.code) {
      case 0x54:
        this.storageReads++
        break
      case 0x55:
        this.storageWrites++
        break
      case 0x5c:
        this.transientReads++
        break
      case 0x5d:
        this.transientWrites++
        break
      case 0xff:
        this.selfdestructs++
        break
      default:
        if (step.opcode.code >= 0xa0 && step.opcode.code <= 0xa4) {
          this.logOpcodes++
        }
        break
    }
  }

  readonly onAfterMessage = (result: TVMResult): void => {
    this.checkDeadline()
    const frame = this.activeStack.pop()
    if (frame === undefined) return
    const parent = this.activeStack[this.activeStack.length - 1]
    const { execResult } = result
    const err = execResult.exceptionError
    const timedOut = err?.error === 'CPU timeout'
    // TVM sets message.isCompiled during _loadCode() after beforeMessage, so read it here.
    const isPrecompile = frame.message.isCompiled

    const callEntry = frame.callIndex === undefined ? undefined : this.calls[frame.callIndex]
    if (callEntry !== undefined) {
      callEntry.precompile = isPrecompile
      callEntry.energyUsed = execResult.executionGasUsed.toString()
      callEntry.steps = frame.steps
      const createdAddress =
        result.createdAddress ?? (timedOut && frame.to === undefined ? frame.message.to : undefined)
      if (createdAddress !== undefined) {
        callEntry.createdAddress = toTronHex(createdAddress)
      }
    }

    if (isPrecompile) {
      this.precompileEnergy += execResult.executionGasUsed
    } else {
      const runState = execResult.runState
      // Timeouts unwind after the opcode started, without returning an interpreter state.
      const words = timedOut
        ? frame.expandedMemoryWords
        : (runState?.exceptionMemoryWordCount ?? runState?.memoryWordCount)
      if (words !== undefined) {
        this.memoryEnergy += memoryCostOfWords(words, this.vm)
        const memBytes = words * 32n
        if (memBytes > this.peakMemoryBytes) this.peakMemoryBytes = memBytes
      }
    }

    if (timedOut) {
      // afterMessage unwinds from the deepest frame to the transaction root.
      this.lastAbortedFrame ??= frame
      if (parent !== undefined) this.failedInternalCalls++
      if (callEntry !== undefined) {
        callEntry.status = 'FAILED'
        callEntry.errorCode = 'OUT_OF_TIME'
        callEntry.errorMessage = err.error
      }
      return
    }
    if (err !== undefined) {
      const classified = classifyTVMError(err)
      const location = this.resolveFailingLocation(frame, result)
      const wantsRevertDecode = classified.code === 'REVERT'
      if (wantsRevertDecode) {
        const capturedBytes = Math.min(execResult.returnValue.length, this.maxReturnDataBytes)
        // Reserve budget before allocating hex strings, decoded text and copied fingerprint.
        this.budget.reserve(256 + capturedBytes * 8)
      } else {
        // Non-REVERT CREATE failures can retain large return data too. REVERT's
        // reservation above already covers its fingerprint as well as decoded text.
        this.budget.reserve(
          64 +
            (execResult.returnValue.length <= this.maxReturnDataBytes
              ? execResult.returnValue.length
              : 32),
        )
      }
      const decodedRevert = wantsRevertDecode
        ? decodeRevertData(execResult.returnValue, this.maxReturnDataBytes)
        : undefined
      const energyDeficit =
        classified.code === 'OUT_OF_ENERGY'
          ? extractEnergyDeficit(err.detail, frame.lastStep)
          : undefined

      const returnFingerprint = fingerprintReturnData(
        execResult.returnValue,
        this.maxReturnDataBytes,
      )
      const propagatedRoot =
        frame.fatalChild ??
        (isPropagatedFailure(
          classified.code,
          returnFingerprint,
          execResult.runState,
          frame.lastDirectChild,
          this.vm,
        )
          ? frame.lastDirectChild!.rootCause
          : undefined)

      const recorded: RecordedFailure = {
        abortsCaller: err instanceof TronPrecompileDecodeError,
        callIndex: frame.callIndex,
        depth: frame.depth,
        code: classified.code,
        category: classified.category,
        message: classified.message,
        ...(err.detail === undefined ? {} : { detail: err.detail }),
        location,
        ...(decodedRevert === undefined ? {} : { revert: decodedRevert }),
        returnFingerprint,
        ...(propagatedRoot === undefined ? {} : { propagatedRoot }),
        ...(energyDeficit === undefined ? {} : { energyDeficit }),
      }

      if (callEntry !== undefined) {
        callEntry.status = 'FAILED'
        callEntry.errorCode = classified.code
        callEntry.errorMessage = classified.message
        if (decodedRevert !== undefined) callEntry.decodedRevert = decodedRevert
        callEntry.failingLocation = location
      }

      if (parent !== undefined) {
        if (recorded.abortsCaller) parent.fatalChild = recorded
        const copiedRanges: MemoryRange[] = []
        if (
          classified.code === 'REVERT' &&
          parent.lastStep !== undefined &&
          parent.lastStep.memOffset !== undefined &&
          parent.lastStep.memLength !== undefined &&
          parent.lastStep.memLength > 0n &&
          (parent.lastStep.opcodeCode === 0xf1 ||
            parent.lastStep.opcodeCode === 0xf2 ||
            parent.lastStep.opcodeCode === 0xf4 ||
            parent.lastStep.opcodeCode === 0xfa ||
            parent.lastStep.opcodeCode === 0xd0)
        ) {
          const retLen = BigInt(execResult.returnValue.length)
          const written = parent.lastStep.memLength < retLen ? parent.lastStep.memLength : retLen
          addCopiedRange(copiedRanges, parent.lastStep.memOffset, written)
        }
        parent.lastDirectChild = {
          failed: true,
          rootCause: propagatedRoot ?? recorded,
          pendingSeed: true,
          taintedSlots: new Set<number>(),
          copiedRanges,
          revertedWithCopiedReturnData: false,
          branchedOnResult: false,
          oppositeIsJump: false,
          visitedTailAfterLastJumpi: new Set<number>(),
          reservedTailSlots: 0,
          tailTrackingExhausted: false,
          mutatedAfterExit: false,
        }
      }

      if (frame.depth === 1) {
        this.topLevelFailure = recorded
      } else {
        this.failedInternalCalls++
        if (this.failures.length < MAX_INTERNAL_FAILURES) {
          this.failures.push(recorded)
        }
      }
    } else if (parent !== undefined) {
      parent.lastDirectChild = {
        failed: false,
        pendingSeed: false,
        taintedSlots: new Set<number>(),
        copiedRanges: [],
        revertedWithCopiedReturnData: false,
        branchedOnResult: false,
        oppositeIsJump: false,
        visitedTailAfterLastJumpi: new Set<number>(),
        reservedTailSlots: 0,
        tailTrackingExhausted: false,
        mutatedAfterExit: false,
      }
    }
  }

  private readonly reserveTailPc = (): boolean => {
    if (
      this.tailBudgetRemaining < TAIL_PC_ENTRY_BYTES ||
      !this.budget.tryReserve(TAIL_PC_ENTRY_BYTES, TAIL_BUDGET_HEADROOM_BYTES)
    ) {
      return false
    }
    this.tailBudgetRemaining -= TAIL_PC_ENTRY_BYTES
    return true
  }

  private resolveFailingLocation(frame: ActiveFrame, result: TVMResult): DiagnosticLocation {
    const runState = result.execResult.runState
    const address = result.createdAddress ?? frame.message.to
    const contract = frame.to ?? (address === undefined ? undefined : toTronHex(address))
    const codeAddress = frame.codeAddress ?? contract
    let pc = frame.lastStep?.pc
    let opcode = frame.lastStep?.opcode

    if (runState?.exceptionPC !== undefined) {
      pc = runState.exceptionPC
      opcode = opcodeNameOf(this.vm, runState.opCode) ?? 'INVALID'
    } else if (runState !== undefined && frame.lastStep === undefined && runState.code.length > 0) {
      if (runState.programCounter < runState.code.length) {
        pc = runState.programCounter
        opcode = opcodeNameOf(this.vm, runState.opCode)
      }
    }

    return {
      ...(contract === undefined ? {} : { contract }),
      ...(codeAddress === undefined ? {} : { codeAddress }),
      ...(pc === undefined ? {} : { pc }),
      ...(opcode === undefined ? {} : { opcode }),
      depth: frame.depth,
      ...(frame.callIndex === undefined ? {} : { callIndex: frame.callIndex }),
    }
  }

  attach(): void {
    const events = this.vm.tvm.events
    events?.on('beforeMessage', this.onBeforeMessage)
    events?.on('stepSummary', this.onStep)
    events?.on('afterMessage', this.onAfterMessage)
  }

  detach(): void {
    const events = this.vm.tvm.events
    events?.removeListener('beforeMessage', this.onBeforeMessage)
    events?.removeListener('stepSummary', this.onStep)
    events?.removeListener('afterMessage', this.onAfterMessage)
  }

  finalize(record: TronTxRecord, execResult: ExecResult): TransactionDiagnosticTrace {
    this.checkDeadline()
    const execution = record.execution!
    const totalUsed = execResult.executionGasUsed
    const energyLimit = execution.gasLimit
    const remaining = energyLimit > totalUsed ? energyLimit - totalUsed : 0n
    const precompile = this.precompileEnergy > totalUsed ? totalUsed : this.precompileEnergy
    const maxMemoryCap = totalUsed - precompile
    const memory = this.memoryEnergy > maxMemoryCap ? maxMemoryCap : this.memoryEnergy
    const executionEnergy = totalUsed - precompile - memory
    const refund = execResult.gasRefund ?? 0n

    const finalReturnBytes = Math.min(execResult.returnValue.length, this.maxReturnDataBytes)
    const needsFinalizeDecode =
      execResult.exceptionError?.error === 'revert' && this.topLevelFailure === undefined
    // Reserve return-data budget before decoding or formatting the final return payload.
    this.budget.reserve(
      finalReturnBytes * (needsFinalizeDecode ? 8 : 4) + (needsFinalizeDecode ? 256 : 0),
    )

    const abortedByOutOfTime = execResult.exceptionError?.error === 'CPU timeout'

    if (this.calls.length > 0) {
      for (const call of this.calls) {
        if (call.parentIndex !== null) {
          const parent = this.calls[call.parentIndex]
          if (parent !== undefined && (parent.status === 'FAILED' || parent.revertedByAncestor)) {
            call.revertedByAncestor = true
          }
        }
      }
    }

    const failed = execResult.exceptionError !== undefined
    const txError = execResult.exceptionError
    let failure: DiagnosticFailure | null = null
    const internalFailures: DiagnosticFailure[] = []
    let propagatedSource: RecordedFailure | undefined

    if (failed && txError !== undefined) {
      if (abortedByOutOfTime) {
        const abortedFrame = this.lastAbortedFrame
        const location: DiagnosticLocation =
          abortedFrame !== undefined
            ? this.resolveFailingLocation(abortedFrame, { execResult })
            : { depth: 1 }
        if (abortedFrame !== undefined && abortedFrame.callIndex !== undefined) {
          const callEntry = this.calls[abortedFrame.callIndex]
          if (callEntry !== undefined) {
            callEntry.failingLocation = location
          }
        }
        failure = {
          code: 'OUT_OF_TIME',
          category: 'OUT_OF_TIME',
          scope: 'whole_transaction_abort',
          message: txError.error,
          ...(txError.detail === undefined ? {} : { detail: txError.detail }),
          location,
        }
        if (abortedFrame !== undefined && abortedFrame.depth > 1) {
          internalFailures.push({ ...failure })
        }
      } else {
        const top = this.topLevelFailure
        const propagatedRoot = top?.propagatedRoot

        if (top !== undefined && propagatedRoot !== undefined) {
          propagatedSource = propagatedRoot
          const revert =
            top.revert !== undefined && top.revert.kind !== 'Empty'
              ? top.revert
              : (propagatedRoot.revert ?? top.revert)
          const detail = top.detail ?? propagatedRoot.detail
          const energyDeficit = top.energyDeficit ?? propagatedRoot.energyDeficit
          failure = {
            code: top.code,
            category: top.category,
            scope: 'propagated_internal_call',
            message: top.message,
            ...(detail === undefined ? {} : { detail }),
            location: propagatedRoot.location,
            ...(revert === undefined ? {} : { revert }),
            ...(energyDeficit === undefined ? {} : { energyDeficit }),
          }
        } else if (top !== undefined) {
          failure = {
            code: top.code,
            category: top.category,
            scope: 'transaction',
            message: top.message,
            ...(top.detail === undefined ? {} : { detail: top.detail }),
            location: top.location,
            ...(top.revert === undefined ? {} : { revert: top.revert }),
            ...(top.energyDeficit === undefined ? {} : { energyDeficit: top.energyDeficit }),
          }
        } else {
          const classified = classifyTVMError(txError)
          failure = {
            code: classified.code,
            category: classified.category,
            scope: 'transaction',
            message: classified.message,
            ...(txError.detail === undefined ? {} : { detail: txError.detail }),
            location: { depth: 1 },
            ...(classified.code === 'REVERT'
              ? { revert: decodeRevertData(execResult.returnValue, this.maxReturnDataBytes) }
              : {}),
          }
        }
      }
    }

    for (const item of this.failures) {
      const isPropagated =
        propagatedSource !== undefined &&
        (item === propagatedSource || item.propagatedRoot === propagatedSource)
      const scope: DiagnosticFailure['scope'] = isPropagated
        ? 'propagated_internal_call'
        : 'caught_internal_call'
      internalFailures.push({
        code: item.code,
        category: item.category,
        scope,
        message: item.message,
        ...(item.detail === undefined ? {} : { detail: item.detail }),
        location: item.location,
        ...(item.revert === undefined ? {} : { revert: item.revert }),
        ...(item.energyDeficit === undefined ? {} : { energyDeficit: item.energyDeficit }),
      })
    }

    const billing = extractBilling(record.info)
    const peakBytes =
      this.peakMemoryBytes > BigInt(Number.MAX_SAFE_INTEGER)
        ? Number.MAX_SAFE_INTEGER
        : Number(this.peakMemoryBytes)

    return {
      schemaVersion: DIAGNOSTIC_SCHEMA_VERSION,
      tracer: 'diagnostic',
      txid: record.txid,
      blockNumber: Number(record.blockNumber ?? 0n),
      status: failed ? 'FAILED' : 'SUCCESS',
      failed,
      code: failure?.code ?? 'SUCCESS',
      hasInternalFailure: this.failedInternalCalls > 0,
      returnValue: cappedReturnHex(execResult.returnValue, this.maxReturnDataBytes),
      energy: {
        limit: energyLimit.toString(),
        used: totalUsed.toString(),
        remaining: remaining.toString(),
        execution: executionEnergy.toString(),
        memory: memory.toString(),
        precompile: precompile.toString(),
        refund: refund.toString(),
        ...(failure?.energyDeficit === undefined ? {} : { deficit: failure.energyDeficit }),
        ...(billing === undefined ? {} : { billing }),
      },
      metrics: {
        steps: this.steps,
        maxDepth: this.maxDepth,
        peakMemoryBytes: peakBytes,
        storageReads: this.storageReads,
        storageWrites: this.storageWrites,
        transientReads: this.transientReads,
        transientWrites: this.transientWrites,
        internalCalls: this.internalCalls,
        contractCreations: this.contractCreations,
        selfdestructs: this.selfdestructs,
        logOpcodes: this.logOpcodes,
        committedLogs: execResult.logs?.length ?? 0,
        failedInternalCalls: this.failedInternalCalls,
      },
      failure,
      internalFailures,
      calls: this.calls,
      callsTruncated: this.callsTruncated,
    }
  }
}
