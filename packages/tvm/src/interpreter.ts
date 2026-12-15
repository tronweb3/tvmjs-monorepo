import { ConsensusAlgorithm } from '@tvmjs/common'
import {
  Account,
  BIGINT_0,
  BIGINT_1,
  BIGINT_2,
  EthereumJSErrorWithoutCode,
  MAX_UINT64,
  bigIntToBytes,
  bigIntToHex,
  bytesToBigInt,
  bytesToHex,
  createDefaultTronPermissions,
  equalsBytes,
  setLengthLeft,
  setLengthRight,
} from '@tvmjs/util'
import debugDefault from 'debug'

import {
  EIP7708_SELFDESTRUCT_TOPIC,
  EIP7708_SYSTEM_ADDRESS,
  EIP7708_TRANSFER_TOPIC,
} from './eip7708.ts'
import { FORMAT, MAGIC, VERSION } from './eof/constants.ts'
import { EOFContainerMode, validateEOF } from './eof/container.ts'
import { setupEOF } from './eof/setup.ts'
import { ContainerSectionType } from './eof/verify.ts'
import {
  TVMError,
  TVMErrorTypeString,
  TronPrecompileDecodeError,
  checkOutOfTime,
} from './errors.ts'
import { type TVMPerformanceLogger, type Timer } from './logger.ts'
import { Memory } from './memory.ts'
import { Message } from './message.ts'
import { trap } from './opcodes/index.ts'
import { isEIP8024PairImmediateValid, isEIP8024SingleImmediateValid } from './opcodes/util.ts'
import { Stack } from './stack.ts'

import type { BinaryTreeAccessWitnessInterface, Common, StateManagerInterface } from '@tvmjs/common'
import type { Address, PrefixedHexString } from '@tvmjs/util'
import { stackDelta } from './eof/stackDelta.ts'
import type { Journal } from './journal.ts'
import type { TronTransactionContext } from './message.ts'
import type { AsyncOpHandler, Opcode, OpcodeMapEntry } from './opcodes/index.ts'
import type { TVM } from './tvm.ts'
import type {
  Block,
  EOFEnv,
  Log,
  TVMMockBlockchainInterface,
  TVMProfilerOpts,
  TVMResult,
} from './types.ts'

const debugGas = debugDefault('tvm:gas')
// Legacy and TRON opcodes whose names or stack effects differ from the EOF table.
const legacyStackInputs: Readonly<Record<string, number>> = {
  CLZ: 1,
  KECCAK256: 2,
  CODESIZE: 0,
  CODECOPY: 3,
  EXTCODESIZE: 1,
  EXTCODECOPY: 4,
  EXTCODEHASH: 1,
  DIFFICULTY: 0,
  JUMP: 1,
  JUMPI: 2,
  JUMPDEST: 0,
  PC: 0,
  GAS: 0,
  BLOBHASH: 1,
  BLOBBASEFEE: 0,
  CALLTOKEN: 8,
  CALLTOKENVALUE: 0,
  CALLTOKENID: 0,
  TOKENBALANCE: 2,
  ISCONTRACT: 1,
  CREATE: 3,
  CREATE2: 4,
  CALL: 7,
  CALLCODE: 7,
  DELEGATECALL: 6,
  STATICCALL: 6,
  SELFDESTRUCT: 1,
}
const TRON_ADDRESS_PREFIX_WORD = 0x41n << 160n

export interface InterpreterOpts {
  pc?: number
  /** Logs to prepend to the result (e.g. EIP-7708 ETH transfer log from message-level value transfer) */
  initialLogs?: Log[]
}

/**
 * Immediate (unprocessed) result of running an TVM bytecode.
 */
export interface RunResult {
  logs: Log[]
  returnValue?: Uint8Array
  /**
   * Selfdestructed accounts mapped to their beneficiary
   */
  selfdestruct: Map<PrefixedHexString, PrefixedHexString>

  /**
   * A map which tracks which addresses were created (used in EIP 6780)
   */
  createdAddresses?: Set<PrefixedHexString>
}

export interface Env {
  address: Address
  caller: Address
  callData: Uint8Array
  callValue: bigint
  callTokenId: bigint
  callTokenValue: bigint
  code: Uint8Array
  isStatic: boolean
  isCreate: boolean
  depth: number
  gasPrice: bigint
  origin: Address
  block: Block
  contract: Account
  codeAddress: Address /* Different than address for DELEGATECALL and CALLCODE */
  gasRefund: bigint /* Current value (at begin of the frame) of the gas refund */
  eof?: EOFEnv /* Optional EOF environment in case of EOF execution */
  createdAddresses?: Set<PrefixedHexString>
  accessWitness?: BinaryTreeAccessWitnessInterface
  chargeCodeAccesses?: boolean
  /** Logs to prepend (e.g. EIP-7708 ETH transfer log from message-level value transfer) */
  initialLogs?: Log[]
  tronTransactionContext?: TronTransactionContext
}

export interface RunState {
  programCounter: number
  /** Start of the instruction which raised the execution error, including during gas calculation. */
  exceptionPC?: number
  /** Paid memory size at an out-of-gas exception, excluding speculative gas-handler expansion. */
  exceptionMemoryWordCount?: bigint
  opCode: number
  memory: Memory
  memoryWordCount: bigint
  highestMemCost: bigint
  stack: Stack
  code: Uint8Array
  shouldDoJumpAnalysis: boolean
  validJumps: Uint8Array // array of values where validJumps[index] has value 0 (default), 1 (jumpdest), 2 (beginsub)
  cachedPushes: { [pc: number]: bigint }
  stateManager: StateManagerInterface
  blockchain: TVMMockBlockchainInterface
  env: Env
  messageGasLimit?: bigint // Cache value from `gas.ts` to save gas limit for a message call
  interpreter: Interpreter
  gasRefund: bigint // Tracks the current refund
  gasLeft: bigint // Current gas left
  returnBytes: Uint8Array /* Current bytes in the return Uint8Array. Cleared each time a CALL/CREATE is made in the current frame. */
}

export interface InterpreterResult {
  runState: RunState
  exceptionError?: TVMError
}

export interface InterpreterStep {
  gasLeft: bigint
  gasRefund: bigint
  stateManager: StateManagerInterface
  stack: bigint[]
  pc: number
  depth: number
  opcode: {
    name: string
    fee: number
    dynamicFee?: bigint
    isAsync: boolean
    code: number // The hexadecimal representation of the opcode (e.g. 0x60 for PUSH1)
  }
  account: Account
  address: Address
  memory: Uint8Array
  memoryWordCount: bigint
  codeAddress: Address
  eofSection?: number // Current EOF section being executed
  immediate?: Uint8Array // Immediate argument of the opcode
  eofFunctionDepth?: number // Depth of CALLF return stack
  error?: Uint8Array // Error bytes returned if revert occurs
  storage?: [PrefixedHexString, PrefixedHexString][]
}

/**
 * Parses and executes TVM bytecode.
 */
export class Interpreter {
  protected _vm: any
  protected _runState: RunState
  protected _stateManager: StateManagerInterface
  protected common: Common
  public _tvm: TVM
  public journal: Journal
  _env: Env

  // Keep track of this Interpreter run result
  // TODO move into Env?
  _result: RunResult

  // Opcode debuggers (e.g. { 'push': [debug Object], 'sstore': [debug Object], ...})
  private opDebuggers: { [key: string]: (debug: string) => void } = {}

  private profilerOpts?: TVMProfilerOpts
  private performanceLogger: TVMPerformanceLogger
  private readonly _runCall: (message: Message) => Promise<TVMResult>
  private readonly _initialGasLimit: bigint
  private _cachedOpcodes?: OpcodeMapEntry[]

  // TODO remove gasLeft as constructor argument
  constructor(
    tvm: TVM,
    runCall: (message: Message) => Promise<TVMResult>,
    stateManager: StateManagerInterface,
    blockchain: TVMMockBlockchainInterface,
    env: Env,
    gasLeft: bigint,
    journal: Journal,
    performanceLogs: TVMPerformanceLogger,
    profilerOpts?: TVMProfilerOpts,
  ) {
    this._tvm = tvm
    this._initialGasLimit = gasLeft
    this._runCall = runCall
    this._stateManager = stateManager
    this.common = this._tvm.common

    if (
      this.common.hasConsensus() &&
      this.common.consensusType() === 'poa' &&
      this._tvm['_optsCached'].cliqueSigner === undefined
    )
      throw EthereumJSErrorWithoutCode(
        'Must include cliqueSigner function if clique/poa is being used for consensus type',
      )

    this._runState = {
      programCounter: 0,
      opCode: 0xfe, // INVALID opcode
      memory: new Memory(),
      memoryWordCount: BIGINT_0,
      highestMemCost: BIGINT_0,
      stack: new Stack(),
      code: new Uint8Array(0),
      validJumps: Uint8Array.from([]),
      cachedPushes: {},
      stateManager: this._stateManager,
      blockchain,
      env,
      shouldDoJumpAnalysis: true,
      interpreter: this,
      gasRefund: env.gasRefund,
      gasLeft,
      returnBytes: new Uint8Array(0),
    }
    this.journal = journal
    this._env = env
    this._result = {
      logs: env.initialLogs ? [...env.initialLogs] : [],
      returnValue: undefined,
      selfdestruct: new Map(),
    }
    this.profilerOpts = profilerOpts
    this.performanceLogger = performanceLogs
  }

  private _resetJumpAnalysis(): void {
    this._cachedOpcodes = undefined
    this._runState.shouldDoJumpAnalysis = true
  }

  async run(code: Uint8Array, opts: InterpreterOpts = {}): Promise<InterpreterResult> {
    if (!this.common.isActivatedEIP(3540) || code[0] !== FORMAT) {
      // EIP-3540 isn't active and first byte is not 0xEF - treat as legacy bytecode
      this._runState.code = code
    } else if (this.common.isActivatedEIP(3540)) {
      if (code[1] !== MAGIC) {
        // Bytecode contains invalid EOF magic byte
        return {
          runState: this._runState,
          exceptionError: new TVMError(TVMError.errorMessages.INVALID_BYTECODE_RESULT),
        }
      }
      if (code[2] !== VERSION) {
        // Bytecode contains invalid EOF version number
        return {
          runState: this._runState,
          exceptionError: new TVMError(TVMError.errorMessages.INVALID_EOF_FORMAT),
        }
      }
      this._runState.code = code

      const isTxCreate = this._env.isCreate && this._env.depth === 0
      const eofMode = isTxCreate ? EOFContainerMode.TxInitmode : EOFContainerMode.Default

      try {
        setupEOF(this._runState, eofMode)
      } catch {
        return {
          runState: this._runState,
          exceptionError: new TVMError(TVMError.errorMessages.INVALID_EOF_FORMAT), // TODO: verify if all gas should be consumed
        }
      }

      if (isTxCreate) {
        // Tx tries to deploy container
        try {
          validateEOF(
            this._runState.code,
            this._tvm,
            ContainerSectionType.InitCode,
            EOFContainerMode.TxInitmode,
          )
        } catch {
          // Trying to deploy an invalid EOF container
          return {
            runState: this._runState,
            exceptionError: new TVMError(TVMError.errorMessages.INVALID_EOF_FORMAT), // TODO: verify if all gas should be consumed
          }
        }
      }
    }
    this._runState.programCounter = opts.pc ?? this._runState.programCounter
    // Check that the programCounter is in range
    const pc = this._runState.programCounter
    if (pc !== 0 && (pc < 0 || pc >= this._runState.code.length)) {
      throw EthereumJSErrorWithoutCode('Internal error: program counter not in range')
    }

    let err
    this._resetJumpAnalysis()

    let timer: Timer | undefined
    let overheadTimer: Timer | undefined
    if (this.profilerOpts?.enabled === true && this.performanceLogger.hasTimer()) {
      timer = this.performanceLogger.pauseTimer()
      overheadTimer = this.performanceLogger.startTimer('Overhead')
    }

    // Iterate through the given ops until something breaks or we hit STOP
    try {
      while (this._runState.programCounter < this._runState.code.length) {
        const programCounter = this._runState.programCounter
        let opCode: number
        let opCodeObj: OpcodeMapEntry | undefined
        if (this._cachedOpcodes === undefined) {
          opCode = this._runState.code[programCounter]
        } else {
          opCodeObj = this._cachedOpcodes[programCounter]
          opCode = opCodeObj.opcodeInfo.code
        }

        // if its an invalid opcode with binary activated, then check if its because of a missing code
        // chunk in the witness, and throw appropriate error to distinguish from an actual invalid opcode
        if (
          opCode === 0xfe &&
          this.common.isActivatedEIP(7864) &&
          // is this a code loaded from state using witnesses
          this._runState.env.chargeCodeAccesses === true
        ) {
          const contract = this._runState.interpreter.getAddress()

          if (
            !(await this._runState.stateManager.checkChunkWitnessPresent!(contract, programCounter))
          ) {
            throw Error(`Invalid witness with missing codeChunk for pc=${programCounter}`)
          }
        }

        this._runState.opCode = opCode

        try {
          if (overheadTimer !== undefined) {
            this.performanceLogger.pauseTimer()
          }
          await this.runStep(opCodeObj)
          if (overheadTimer !== undefined) {
            this.performanceLogger.unpauseTimer(overheadTimer)
          }
        } catch (e: any) {
          // Revert access witness changes if we revert - per EIP-4762
          this._runState.env.accessWitness?.revert()
          if (overheadTimer !== undefined) {
            this.performanceLogger.unpauseTimer(overheadTimer)
          }
          // re-throw on non-VM errors
          if (!('errorType' in e && e.errorType === TVMErrorTypeString)) {
            throw e
          }
          // STOP is not an exception
          if (e.error !== TVMError.errorMessages.STOP) {
            this._runState.exceptionPC = programCounter
            err =
              e instanceof TronPrecompileDecodeError
                ? new TVMError(TVMError.errorMessages.UNKNOWN)
                : e
          }
          break
        }
      }
    } finally {
      if (timer !== undefined) {
        this.performanceLogger.stopTimer(overheadTimer!, 0)
        this.performanceLogger.unpauseTimer(timer)
      }
    }

    return {
      runState: this._runState,
      exceptionError: err,
    }
  }

  /**
   * Executes the opcode to which the program counter is pointing,
   * reducing its base gas cost, and increments the program counter.
   */
  async runStep(opcodeObj?: OpcodeMapEntry): Promise<void> {
    const opEntry = opcodeObj ?? this.lookupOpInfo(this._runState.opCode)
    const opInfo = opEntry.opcodeInfo

    let timer: Timer

    if (this.profilerOpts?.enabled === true) {
      timer = this.performanceLogger.startTimer(opInfo.name)
    }

    let gas = opInfo.feeBigInt

    // Cache pre-gas memory size if doing tracing (EIP-7756)
    let paidMemoryWords = this._runState.memoryWordCount

    try {
      if (opInfo.dynamicGas) {
        // This function updates the gas in-place.
        // It needs the base fee, for correct gas limit calculation for the CALL opcodes
        gas = await opEntry.gasHandler(this._runState, gas, this.common)
      }

      if (this._tvm.events.listenerCount('step') > 0 || this._tvm.DEBUG) {
        // Only run this stepHook function if there is an event listener (e.g. test runner)
        // or if the vm is running in debug mode (to display opcode debug logs)
        await this._runStepHook(gas, this.getGasLeft(), paidMemoryWords)
      }
      if (this._tvm.events.listenerCount('stepSummary') > 0) {
        await this._runStepSummaryHook(gas, this.getGasLeft(), paidMemoryWords)
      }

      if (
        (this.common.isActivatedEIP(6800) || this.common.isActivatedEIP(7864)) &&
        this._env.chargeCodeAccesses === true
      ) {
        const contract = this._runState.interpreter.getAddress()
        const statelessGas = this._runState.env.accessWitness!.readAccountCodeChunks(
          contract,
          this._runState.programCounter,
          this._runState.programCounter,
        )
        gas += statelessGas
        debugGas(`codechunk accessed statelessGas=${statelessGas} (-> ${gas})`)
      }

      // Check for invalid opcode
      if (opInfo.isInvalid) {
        throw new TVMError(TVMError.errorMessages.INVALID_OPCODE)
      }

      // Charge the opcode's full gas cost before jump analysis or execution.
      this.useGas(gas, opInfo)
      paidMemoryWords = this._runState.memoryWordCount

      // Analyze only when executing the first JUMP or JUMPI that can pay its gas cost.
      if (this._runState.shouldDoJumpAnalysis && (opInfo.code === 0x56 || opInfo.code === 0x57)) {
        const { jumps, pushes, opcodesCached } = this._getValidJumpDestinations(this._runState.code)
        this._runState.validJumps = jumps
        this._runState.cachedPushes = pushes
        this._cachedOpcodes = opcodesCached
        this._runState.shouldDoJumpAnalysis = false
      }

      // Advance program counter
      this._runState.programCounter++

      // Execute opcode handler
      const opFn = opEntry.opHandler

      if (opInfo.isAsync) {
        await (opFn as AsyncOpHandler).apply(null, [this._runState, this.common])
      } else {
        opFn.apply(null, [this._runState, this.common])
      }
      this._runState.env.accessWitness?.commit()
    } catch (error) {
      if (error instanceof TVMError && error.error === TVMError.errorMessages.OUT_OF_GAS) {
        this._runState.exceptionMemoryWordCount = paidMemoryWords
      }
      throw error
    } finally {
      if (this.profilerOpts?.enabled === true) {
        this.performanceLogger.stopTimer(
          timer!,
          Number(gas),
          'opcodes',
          opInfo.fee,
          Number(gas) - opInfo.fee,
        )
      }
    }
  }

  /**
   * Get info for an opcode from TVM's list of opcodes.
   */
  lookupOpInfo(op: number): OpcodeMapEntry {
    return this._tvm['_opcodeMap'][op]
  }

  async _runStepHook(dynamicFee: bigint, gasLeft: bigint, memorySize: bigint): Promise<void> {
    const opcodeInfo = this.lookupOpInfo(this._runState.opCode).opcodeInfo
    const section = this._env.eof?.container.header.getSectionFromProgramCounter(
      this._runState.programCounter,
    )
    let error = undefined
    let immediate = undefined
    if (opcodeInfo.code === 0xfd && this._runState.stack.length >= 2) {
      // Only read error data for trace if the operation has sufficient gas to pay for execution & memory expansion.
      // Charging happens after _runStepHook; reading prematurely on insufficient gas leads to unmetered memory expansion & OOM.
      if (gasLeft >= dynamicFee) {
        const [offsetBigInt, lengthBigInt] = this._runState.stack.peek(2)
        if (lengthBigInt === BIGINT_0) {
          error = new Uint8Array(0)
        } else if (
          offsetBigInt <= BigInt(Number.MAX_SAFE_INTEGER) &&
          lengthBigInt <= BigInt(Number.MAX_SAFE_INTEGER)
        ) {
          const offset = Number(offsetBigInt)
          const length = Number(lengthBigInt)
          // Protect against unreasonable memory allocations in trace hook
          if (length <= 32 * 1024 * 1024) {
            try {
              error = this._runState.memory.peek(offset, length)
            } catch {
              error = new Uint8Array(0)
            }
          }
        }
      }
    }

    // Add immediate if present (i.e. bytecode parameter for a preceding opcode like (RJUMP 01 - jumps to PC 1))
    if (
      stackDelta[opcodeInfo.code] !== undefined &&
      stackDelta[opcodeInfo.code].intermediates > 0
    ) {
      immediate = this._runState.code.slice(
        this._runState.programCounter + 1, // immediates start "immediately" following current opcode
        this._runState.programCounter + 1 + stackDelta[opcodeInfo.code].intermediates,
      )
    }

    // Capture a copy-on-write snapshot accessor only when step memory capture is enabled.
    // Subsequent writes detach Memory._store, so even deferred reads of `step.memory` after
    // execution finishes observe the exact memory at this step without eager per-step copies.
    const getMemory =
      this._tvm.captureStepMemory && this._tvm.events.listenerCount('step') > 0
        ? this._runState.memory.snapshot(Number(memorySize) * 32)
        : () => new Uint8Array(0)

    // Create event object for step
    const eventObj: InterpreterStep = {
      pc: this._runState.programCounter,
      gasLeft,
      gasRefund: this._runState.gasRefund,
      opcode: {
        name: opcodeInfo.fullName,
        fee: opcodeInfo.fee,
        dynamicFee,
        isAsync: opcodeInfo.isAsync,
        code: opcodeInfo.code,
      },
      stack: this._runState.stack.getStack(),
      depth: this._env.depth,
      address: this._env.address,
      account: this._env.contract,
      get memory(): Uint8Array {
        return getMemory()
      },
      memoryWordCount: memorySize,
      codeAddress: this._env.codeAddress,
      stateManager: this._runState.stateManager,
      eofSection: section,
      immediate,
      error,
      eofFunctionDepth:
        this._env.eof !== undefined ? this._env.eof?.eofRunState.returnStack.length + 1 : undefined,
    }

    if (this._tvm.DEBUG) {
      // Create opTrace for debug functionality
      let hexStack = []
      hexStack = eventObj.stack.map((item: any) => {
        return bigIntToHex(BigInt(item))
      })

      const name = eventObj.opcode.name

      const opTrace = {
        pc: eventObj.pc,
        op: name,
        gas: bigIntToHex(eventObj.gasLeft),
        gasCost: bigIntToHex(dynamicFee),
        stack: hexStack,
        depth: eventObj.depth,
      }

      if (!(name in this.opDebuggers)) {
        this.opDebuggers[name] = debugDefault(`tvm:ops:${name}`)
      }
      this.opDebuggers[name](JSON.stringify(opTrace))
    }

    /**
     * The `step` event for trace output
     *
     * @event Event: step
     * @type {Object}
     * @property {Number} pc representing the program counter
     * @property {Object} opcode the next opcode to be ran
     * @property {string}     opcode.name
     * @property {fee}        opcode.number Base fee of the opcode
     * @property {dynamicFee} opcode.dynamicFee Dynamic opcode fee
     * @property {boolean}    opcode.isAsync opcode is async
     * @property {number}     opcode.code opcode code
     * @property {BigInt} gasLeft amount of gasLeft
     * @property {BigInt} gasRefund gas refund
     * @property {StateManager} stateManager a {@link StateManager} instance
     * @property {Array} stack an `Array` of `Uint8Arrays` containing the stack
     * @property {Array} returnStack the return stack
     * @property {Account} account the Account which owns the code running
     * @property {Address} address the address of the `account`
     * @property {Number} depth the current number of calls deep the contract is
     * @property {Uint8Array} memory the memory of the TVM as a `Uint8Array`
     * @property {BigInt} memoryWordCount current size of memory in words
     * @property {Address} codeAddress the address of the code which is currently being ran (this differs from `address` in a `DELEGATECALL` and `CALLCODE` call)
     * @property {number} eofSection the current EOF code section referenced by the PC
     * @property {Uint8Array} immediate the immediate argument of the opcode
     * @property {Uint8Array} error the error data of the opcode (only present for REVERT)
     * @property {number} eofFunctionDepth the depth of the function call (only present for EOF)
     * @property {Array} storage an array of tuples, where each tuple contains a storage key and value
     */
    await this._tvm['_emit']('step', eventObj)
  }

  /**
   * Emit a lightweight step summary without cloning the operand stack or memory.
   */
  async _runStepSummaryHook(
    dynamicFee: bigint,
    gasLeft: bigint,
    memorySize: bigint,
  ): Promise<void> {
    const opcodeInfo = this.lookupOpInfo(this._runState.opCode).opcodeInfo
    const stack = this._runState.stack
    const code = opcodeInfo.code
    let jumpTarget: bigint | undefined
    let memOffset: bigint | undefined
    let memLength: bigint | undefined

    switch (code) {
      case 0x57: // JUMPI: [dest, cond]
        jumpTarget = stack.peekAt(0)
        break
      case 0xfd: // REVERT: [offset, length]
        memOffset = stack.peekAt(0)
        memLength = stack.peekAt(1)
        break
      case 0x3e: // RETURNDATACOPY: [destOffset, offset, length]
      case 0x37: // CALLDATACOPY
      case 0x39: // CODECOPY
      case 0x5e: // MCOPY
        memOffset = stack.peekAt(0)
        memLength = stack.peekAt(2)
        break
      case 0x3c: // EXTCODECOPY: [addr, destOffset, offset, length]
        memOffset = stack.peekAt(1)
        memLength = stack.peekAt(3)
        break
      case 0x52: // MSTORE: [offset, value]
        memOffset = stack.peekAt(0)
        memLength = 32n
        break
      case 0x53: // MSTORE8: [offset, value]
        memOffset = stack.peekAt(0)
        memLength = 1n
        break
      case 0xf1: // CALL: [gas, addr, val, inOff, inLen, outOff, outLen]
      case 0xf2: // CALLCODE
        memOffset = stack.peekAt(5)
        memLength = stack.peekAt(6)
        break
      case 0xf4: // DELEGATECALL: [gas, addr, inOff, inLen, outOff, outLen]
      case 0xfa: // STATICCALL
        memOffset = stack.peekAt(4)
        memLength = stack.peekAt(5)
        break
      case 0xd0: // CALLTOKEN: [gas, addr, val, tokenId, inOff, inLen, outOff, outLen]
        memOffset = stack.peekAt(6)
        memLength = stack.peekAt(7)
        break
    }

    await this._tvm['_emit']('stepSummary', {
      pc: this._runState.programCounter,
      gasLeft,
      gasRefund: this._runState.gasRefund,
      opcode: {
        name: opcodeInfo.fullName,
        fee: opcodeInfo.fee,
        dynamicFee,
        isAsync: opcodeInfo.isAsync,
        code,
      },
      depth: this._env.depth,
      address: this._env.address,
      codeAddress: this._env.codeAddress,
      memoryWordCount: memorySize,
      stackLength: stack.length,
      expandedMemoryWordCount: this._runState.memoryWordCount,
      stackInputs:
        stackDelta[code]?.name === opcodeInfo.fullName
          ? stackDelta[code].inputs
          : legacyStackInputs[opcodeInfo.fullName],
      ...(jumpTarget === undefined ? {} : { jumpTarget }),
      ...(memOffset === undefined ? {} : { memOffset }),
      ...(memLength === undefined ? {} : { memLength }),
    })
  }

  // Returns all valid jump and jumpsub destinations.
  _getValidJumpDestinations(code: Uint8Array) {
    const jumps = new Uint8Array(code.length)
    const pushes: { [pc: number]: bigint } = {}

    const opcodesCached = Array(code.length)

    for (let i = 0; i < code.length; i++) {
      const opcode = code[i]
      opcodesCached[i] = this.lookupOpInfo(opcode)
      // skip over PUSH0-32 since no jump destinations in the middle of a push block
      if (opcode <= 0x7f) {
        if (opcode >= 0x60) {
          const bytesToPush = opcode - 0x5f
          let pushBytes = code.subarray(i + 1, i + opcode - 0x5e)
          if (pushBytes.length < bytesToPush) {
            pushBytes = setLengthRight(pushBytes, bytesToPush)
          }
          const push = bytesToBigInt(pushBytes)
          pushes[i + 1] = push
          i += bytesToPush
        } else if (opcode === 0x5b) {
          // Define a JUMPDEST as a 1 in the valid jumps array
          jumps[i] = 1
        }
      } else if (
        this.common.isActivatedEIP(8024) &&
        (opcode === 0xe6 || opcode === 0xe7 || opcode === 0xe8)
      ) {
        const immediate = code[i + 1]
        if (immediate === undefined) {
          continue
        }
        const skipImmediate =
          opcode === 0xe8
            ? isEIP8024PairImmediateValid(immediate)
            : isEIP8024SingleImmediateValid(immediate)
        if (skipImmediate === true) {
          i++
        }
      }
    }
    return { jumps, pushes, opcodesCached }
  }

  /**
   * Subtracts an amount from the gas counter.
   * @param amount - Amount of gas to consume
   * @param context - Usage context for debugging
   * @throws if out of gas
   */
  useGas(amount: bigint, context?: string | Opcode): void {
    const gasLeftBefore = this._runState.gasLeft
    this._runState.gasLeft -= amount
    if (this._tvm.DEBUG) {
      let tempString = ''
      if (typeof context === 'string') {
        tempString = context + ': '
      } else if (context !== undefined) {
        tempString = `${context.name} fee: `
      }
      debugGas(`${tempString}used ${amount} gas (-> ${this._runState.gasLeft})`)
    }
    if (this._runState.gasLeft < BIGINT_0) {
      this._runState.gasLeft = BIGINT_0
      if (context !== undefined && typeof context !== 'string') {
        throw new TVMError(
          TVMError.errorMessages.OUT_OF_GAS,
          `Not enough energy for '${context.fullName}' operation executing: curInvokeEnergyLimit[${this._initialGasLimit}], curOpEnergy[${amount}], usedEnergy[${this._initialGasLimit - gasLeftBefore}]`,
        )
      }
      trap(TVMError.errorMessages.OUT_OF_GAS)
    }
  }

  /**
   * Adds a positive amount to the gas counter.
   * @param amount - Amount of gas refunded
   * @param context - Usage context for debugging
   */
  refundGas(amount: bigint, context?: string): void {
    if (this._tvm.DEBUG) {
      debugGas(
        `${typeof context === 'string' ? context + ': ' : ''}refund ${amount} gas (-> ${
          this._runState.gasRefund
        })`,
      )
    }
    this._runState.gasRefund += amount
  }

  /**
   * Reduces amount of gas to be refunded by a positive value.
   * @param amount - Amount to subtract from gas refunds
   * @param context - Usage context for debugging
   */
  subRefund(amount: bigint, context?: string): void {
    if (this._tvm.DEBUG) {
      debugGas(
        `${typeof context === 'string' ? context + ': ' : ''}sub gas refund ${amount} (-> ${
          this._runState.gasRefund
        })`,
      )
    }
    this._runState.gasRefund -= amount
    if (this._runState.gasRefund < BIGINT_0) {
      this._runState.gasRefund = BIGINT_0
      trap(TVMError.errorMessages.REFUND_EXHAUSTED)
    }
  }

  /**
   * Increments the internal gasLeft counter. Used for adding callStipend.
   * @param amount - Amount to add
   */
  addStipend(amount: bigint): void {
    if (this._tvm.DEBUG) {
      debugGas(`add stipend ${amount} (-> ${this._runState.gasLeft})`)
    }
    this._runState.gasLeft += amount
  }

  /**
   * Returns balance of the given account.
   * @param address - Address of account
   */
  async getExternalBalance(address: Address): Promise<bigint> {
    // Track address access for EIP-7928 BAL
    if (this._tvm.common.isActivatedEIP(7928)) {
      this._tvm.blockLevelAccessList?.addAddress(address.toString())
    }
    // shortcut if current account
    if (address.equals(this._env.address)) {
      return this._env.contract.balance
    }

    let account = await this._stateManager.getAccount(address)
    if (!account) {
      account = new Account()
    }
    return account.balance
  }

  async getExternalTokenBalance(address: Address, tokenId: bigint) {
    // shortcut if current account
    if (address.equals(this._env.address)) {
      return this._env.contract.getTokenBalance(tokenId)
    }

    let account = await this._stateManager.getAccount(address)
    if (!account) {
      account = new Account()
    }
    return account.getTokenBalance(tokenId)
  }

  /**
   * Store 256-bit a value in memory to persistent storage.
   */
  async storageStore(key: Uint8Array, value: Uint8Array): Promise<void> {
    // EIP-7928: Get the original (pre-transaction) value BEFORE storing
    // This is needed to detect no-op writes (where new value equals original value)
    let originalValue: Uint8Array | undefined
    if (this._tvm.common.isActivatedEIP(7928)) {
      originalValue = await this._stateManager.originalStorageCache.get(this._env.address, key)
    }

    await this._stateManager.putStorage(this._env.address, key, value)
    this.journal.recordStorageWrite(this._env.address, key)

    if (this._tvm.common.isActivatedEIP(7928)) {
      this._tvm.blockLevelAccessList?.addStorageWrite(
        this._env.address.toString(),
        key,
        value,
        this._tvm.blockLevelAccessList!.blockAccessIndex,
        originalValue,
      )
    }
    const account = await this._stateManager.getAccount(this._env.address)
    if (!account) {
      throw EthereumJSErrorWithoutCode('could not read account while persisting memory')
    }
    this._env.contract = account
  }

  /**
   * Loads a 256-bit value to memory from persistent storage.
   * @param key - Storage key
   * @param original - If true, return the original storage value (default: false)
   * @param trackBAL - If true, track in BAL storageReads (default: true). Set to false for
   *                   implicit reads (e.g., SSTORE gas calculation) that should not appear in BAL.
   */
  async storageLoad(key: Uint8Array, original = false, trackBAL = true): Promise<Uint8Array> {
    if (this._tvm.common.isActivatedEIP(7928) && trackBAL) {
      this._tvm.blockLevelAccessList?.addStorageRead(this._env.address.toString(), key)
    }
    if (original) {
      return this._stateManager.originalStorageCache.get(this._env.address, key)
    } else {
      return this._stateManager.getStorage(this._env.address, key)
    }
  }

  /**
   * Store 256-bit a value in memory to transient storage.
   * @param address Address to use
   * @param key Storage key
   * @param value Storage value
   */
  transientStorageStore(key: Uint8Array, value: Uint8Array): void {
    return this._tvm.transientStorage.put(this._env.address, key, value)
  }

  /**
   * Loads a 256-bit value to memory from transient storage.
   * @param address Address to use
   * @param key Storage key
   */
  transientStorageLoad(key: Uint8Array): Uint8Array {
    return this._tvm.transientStorage.get(this._env.address, key)
  }

  /**
   * Set the returning output data for the execution.
   * @param returnData - Output data to return
   */
  finish(returnData: Uint8Array): void {
    this._result.returnValue = returnData
    trap(TVMError.errorMessages.STOP)
  }

  /**
   * Set the returning output data for the execution. This will halt the
   * execution immediately and set the execution result to "reverted".
   * @param returnData - Output data to return
   */
  revert(returnData: Uint8Array): void {
    this._result.returnValue = returnData
    trap(TVMError.errorMessages.REVERT)
  }

  /**
   * Returns address of currently executing account.
   */
  getAddress(): Address {
    return this._env.address
  }

  /**
   * Returns balance of self.
   */
  getSelfBalance(): bigint {
    return this._env.contract.balance
  }

  /**
   * Returns the deposited value by the instruction/transaction
   * responsible for this execution.
   */
  getCallValue(): bigint {
    return this._env.callValue
  }

  getCallTokenId(): bigint {
    return this._env.callTokenId
  }

  getCallTokenValue(): bigint {
    return this._env.callTokenValue
  }

  /**
   * Returns input data in current environment. This pertains to the input
   * data passed with the message call instruction or transaction.
   */
  getCallData(): Uint8Array {
    return this._env.callData
  }

  /**
   * Returns size of input data in current environment. This pertains to the
   * input data passed with the message call instruction or transaction.
   */
  getCallDataSize(): bigint {
    return BigInt(this._env.callData.length)
  }

  /**
   * Returns caller address. This is the address of the account
   * that is directly responsible for this execution.
   */
  getCaller(): bigint {
    return bytesToBigInt(this._env.caller.bytes)
  }

  /**
   * Returns the size of code running in current environment.
   */
  getCodeSize(): bigint {
    return BigInt(this._env.code.length)
  }

  getExternalCodeSize(address: Address): Promise<number> {
    return this._stateManager.getCodeSize(address)
  }

  /**
   * Returns the code running in current environment.
   */
  getCode(): Uint8Array {
    return this._env.code
  }

  /**
   * Returns the current gasCounter.
   */
  getGasLeft(): bigint {
    return this._runState.gasLeft
  }

  /**
   * Returns size of current return data buffer. This contains the return data
   * from the last executed call, callCode, callDelegate, callStatic or create.
   * Note: create only fills the return data buffer in case of a failure.
   */
  getReturnDataSize(): bigint {
    return BigInt(this._runState.returnBytes.length)
  }

  /**
   * Returns the current return data buffer. This contains the return data
   * from last executed call, callCode, callDelegate, callStatic or create.
   * Note: create only fills the return data buffer in case of a failure.
   */
  getReturnData(): Uint8Array {
    return this._runState.returnBytes
  }

  /**
   * Returns true if the current call must be executed statically.
   */
  isStatic(): boolean {
    return this._env.isStatic
  }

  /**
   * Returns price of gas in current environment.
   */
  getTxGasPrice(): bigint {
    return this._env.gasPrice
  }

  /**
   * Returns the execution's origination address. This is the
   * sender of original transaction; it is never an account with
   * non-empty associated code.
   */
  getTxOrigin(): bigint {
    return bytesToBigInt(this._env.origin.bytes)
  }

  /**
   * Returns the block's number.
   */
  getBlockNumber(): bigint {
    return this._env.block.header.number
  }

  /**
   * Returns the block's beneficiary address.
   */
  getBlockCoinbase(): bigint {
    let coinbase: Address
    if (
      this.common.hasConsensus() &&
      this.common.consensusAlgorithm() === ConsensusAlgorithm.Clique
    ) {
      coinbase = this._tvm['_optsCached'].cliqueSigner!(this._env.block.header)
    } else {
      coinbase = this._env.block.header.coinbase
    }
    return bytesToBigInt(coinbase.toBytes())
  }

  /**
   * Returns the block's timestamp.
   */
  getBlockTimestamp(): bigint {
    return this._env.block.header.timestamp
  }

  /**
   * Returns the block's difficulty.
   */
  getBlockDifficulty(): bigint {
    // return this._env.block.header.difficulty
    // for TRON
    return 0n
  }

  /**
   * Returns the block's prevRandao field.
   */
  getBlockPrevRandao(): bigint {
    return bytesToBigInt(this._env.block.header.prevRandao)
  }

  /**
   * Returns the block's gas limit.
   */
  getBlockGasLimit(): bigint {
    return this._env.block.header.gasLimit
  }

  /**
   * Returns the block's slot number (EIP-7843).
   */
  getBlockSlotNumber(): bigint {
    if (this._env.block.header.slotNumber === undefined) {
      throw EthereumJSErrorWithoutCode('slotNumber is not available on this block')
    }
    return this._env.block.header.slotNumber
  }

  /**
   * Returns the Base Fee of the block as proposed in [EIP-3198](https://eips.ethereum.org/EIPS/eip-3198)
   */
  getBlockBaseFee(): bigint {
    const baseFee = this._env.block.header.baseFeePerGas
    if (baseFee === undefined) {
      // Sanity check
      throw EthereumJSErrorWithoutCode('Block has no Base Fee')
    }
    return baseFee
  }

  /**
   * Returns the chain ID for current chain. Introduced for the
   * CHAINID opcode proposed in [EIP-1344](https://eips.ethereum.org/EIPS/eip-1344).
   */
  getChainId(): bigint {
    return this.common.chainId()
  }

  /**
   * Sends a message with arbitrary data to a given address path.
   */
  async call(gasLimit: bigint, address: Address, value: bigint, data: Uint8Array): Promise<bigint> {
    const msg = new Message({
      caller: this._env.address,
      gasLimit,
      to: address,
      value,
      data,
      isStatic: this._env.isStatic,
      depth: this._env.depth + 1,
      accessWitness: this._env.accessWitness,
    })

    return this._baseCall(msg)
  }

  /**
   * Message-call into this account with an alternative account's code.
   */
  async callCode(
    gasLimit: bigint,
    address: Address,
    value: bigint,
    data: Uint8Array,
  ): Promise<bigint> {
    const msg = new Message({
      caller: this._env.address,
      gasLimit,
      to: this._env.address,
      codeAddress: address,
      value,
      data,
      isStatic: this._env.isStatic,
      callcode: true,
      depth: this._env.depth + 1,
      accessWitness: this._env.accessWitness,
    })

    return this._baseCall(msg)
  }

  /**
   * Sends a message with arbitrary data to a given address path, but disallow
   * state modifications. This includes log, create, selfdestruct and call with
   * a non-zero value.
   */
  async callStatic(
    gasLimit: bigint,
    address: Address,
    value: bigint,
    data: Uint8Array,
  ): Promise<bigint> {
    const msg = new Message({
      caller: this._env.address,
      gasLimit,
      to: address,
      value,
      data,
      isStatic: true,
      depth: this._env.depth + 1,
      accessWitness: this._env.accessWitness,
    })

    return this._baseCall(msg)
  }

  /**
   * Message-call into this account with an alternative account's code, but
   * persisting the current values for sender and value.
   */
  async callDelegate(
    gasLimit: bigint,
    address: Address,
    value: bigint,
    data: Uint8Array,
  ): Promise<bigint> {
    const msg = new Message({
      caller: this._env.caller,
      gasLimit,
      to: this._env.address,
      codeAddress: address,
      value,
      data,
      isStatic: this._env.isStatic,
      delegatecall: true,
      depth: this._env.depth + 1,
      accessWitness: this._env.accessWitness,
    })

    return this._baseCall(msg)
  }

  async _baseCall(msg: Message): Promise<bigint> {
    const selfdestruct = new Map(this._result.selfdestruct)
    msg.selfdestruct = selfdestruct
    msg.gasRefund = this._runState.gasRefund
    msg.tronTransactionContext = this._env.tronTransactionContext

    if (!msg.delegatecall && !msg.callcode && msg.to !== undefined && msg.caller.equals(msg.to)) {
      if (msg.value > BIGINT_0) {
        trap(TVMError.errorMessages.CAN_NOT_TRANSFER_TRX_YOURSELF)
      }
      if (msg.tokenValue > BIGINT_0) {
        trap(TVMError.errorMessages.CAN_NOT_TRANSFER_ASSET_YOURSELF)
      }
    }

    // empty the return data Uint8Array
    this._runState.returnBytes = new Uint8Array(0)
    let createdAddresses: Set<PrefixedHexString>
    if (this.common.isActivatedEIP(6780)) {
      createdAddresses = new Set(this._result.createdAddresses)
      msg.createdAddresses = createdAddresses
    }

    // empty the return data Uint8Array
    this._runState.returnBytes = new Uint8Array(0)

    // Check if account has enough ether and max depth not exceeded
    if (
      this._env.depth >= Number(this.common.param('stackLimit')) ||
      (msg.delegatecall !== true && this._env.contract.balance < msg.value) ||
      (msg.tokenValue > BIGINT_0 &&
        this._env.contract.getTokenBalance(msg.tokenId) < msg.tokenValue)
    ) {
      return BIGINT_0
    }

    if (this._env.tronTransactionContext !== undefined) {
      this._env.tronTransactionContext.nonce += BIGINT_1
    }

    const results = await this._runCall(msg)

    // Java executes 0x0a's decoder inside the calling frame. A decoder throw
    // aborts that frame; an outer CALL may still catch the frame's failure.
    if (results.execResult.exceptionError instanceof TronPrecompileDecodeError) {
      throw results.execResult.exceptionError
    }

    if (results.execResult.logs) {
      this._result.logs = this._result.logs.concat(results.execResult.logs)
    }

    // this should always be safe
    this.useGas(
      results.execResult.executionGasUsed,
      'CALL, STATICCALL, DELEGATECALL, CALLCODE, CALLTOKEN',
    )

    // Set return value
    if (
      results.execResult.returnValue !== undefined &&
      (!results.execResult.exceptionError ||
        results.execResult.exceptionError.error === TVMError.errorMessages.REVERT)
    ) {
      this._runState.returnBytes = results.execResult.returnValue
    }

    if (!results.execResult.exceptionError) {
      for (const [addressToSelfdestructHex, beneficiaryHex] of selfdestruct) {
        this._result.selfdestruct.set(addressToSelfdestructHex, beneficiaryHex)
      }
      if (this.common.isActivatedEIP(6780)) {
        // copy over the items to result via iterator
        for (const item of createdAddresses!) {
          this._result.createdAddresses!.add(item)
        }
      }
      // update stateRoot on current contract
      const account = await this._stateManager.getAccount(this._env.address)
      if (!account) {
        throw EthereumJSErrorWithoutCode('could not read contract account')
      }
      this._env.contract = account
      this._runState.gasRefund = results.execResult.gasRefund ?? BIGINT_0
    }

    return this._getReturnCode(results)
  }

  /**
   * Creates a new contract with a given value.
   */
  async create(
    gasLimit: bigint,
    value: bigint,
    codeToRun: Uint8Array,
    salt?: Uint8Array,
    eofCallData?: Uint8Array,
  ): Promise<bigint> {
    const selfdestruct = new Map(this._result.selfdestruct)
    const caller = this._env.address
    const depth = this._env.depth + 1

    // empty the return data buffer
    this._runState.returnBytes = new Uint8Array(0)

    // Check if account has enough ether and max depth not exceeded
    if (
      this._env.depth >= Number(this.common.param('stackLimit')) ||
      this._env.contract.balance < value
    ) {
      return BIGINT_0
    }

    // EIP-2681 check
    if (this._env.contract.nonce >= MAX_UINT64) {
      return BIGINT_0
    }

    this._env.contract.nonce += BIGINT_1
    await this.journal.putAccount(this._env.address, this._env.contract)
    if (this.common.isActivatedEIP(7928)) {
      this._tvm.blockLevelAccessList!.addNonceChange(
        this._env.address.toString(),
        this._env.contract.nonce,
        this._tvm.blockLevelAccessList!.blockAccessIndex,
      )
    }

    const message = new Message({
      caller,
      gasLimit,
      value,
      data: codeToRun,
      eofCallData,
      salt,
      depth,
      selfdestruct,
      gasRefund: this._runState.gasRefund,
      accessWitness: this._env.accessWitness,
      tronTransactionContext: this._env.tronTransactionContext,
    })

    let createdAddresses: Set<PrefixedHexString>
    if (this.common.isActivatedEIP(6780)) {
      createdAddresses = new Set(this._result.createdAddresses)
      message.createdAddresses = createdAddresses
    }

    const results = await this._runCall(message)

    if (results.execResult.logs) {
      this._result.logs = this._result.logs.concat(results.execResult.logs)
    }

    // this should always be safe
    this.useGas(results.execResult.executionGasUsed, 'CREATE')

    // Set return buffer in case revert happened
    if (
      results.execResult.exceptionError &&
      results.execResult.exceptionError.error === TVMError.errorMessages.REVERT
    ) {
      this._runState.returnBytes = results.execResult.returnValue
    }

    if (!results.execResult.exceptionError) {
      for (const [addressToSelfdestructHex, beneficiaryHex] of selfdestruct) {
        this._result.selfdestruct.set(addressToSelfdestructHex, beneficiaryHex)
      }
      if (this.common.isActivatedEIP(6780)) {
        // copy over the items to result via iterator
        for (const item of createdAddresses!) {
          this._result.createdAddresses!.add(item)
        }
      }
      // update stateRoot on current contract
      const account = await this._stateManager.getAccount(this._env.address)
      if (!account) {
        throw EthereumJSErrorWithoutCode('could not read contract account')
      }
      this._env.contract = account
      this._runState.gasRefund = results.execResult.gasRefund ?? BIGINT_0
      if (results.createdAddress) {
        const createdAddress = bytesToBigInt(results.createdAddress.bytes)
        // java-tron right-aligns its 21-byte TRON address in the 32-byte stack word.
        return TRON_ADDRESS_PREFIX_WORD | createdAddress
      }
    }

    return this._getReturnCode(results, true)
  }

  /**
   * Creates a new contract with a given value. Generates
   * a deterministic address via CREATE2 rules.
   */
  async create2(
    gasLimit: bigint,
    value: bigint,
    data: Uint8Array,
    salt: Uint8Array,
  ): Promise<bigint> {
    return this.create(gasLimit, value, data, salt)
  }

  /**
   * Creates a new contract with a given value. Generates
   * a deterministic address via EOFCREATE rules.
   */
  async eofcreate(
    gasLimit: bigint,
    value: bigint,
    containerData: Uint8Array,
    salt: Uint8Array,
    callData: Uint8Array,
  ): Promise<bigint> {
    return this.create(gasLimit, value, containerData, salt, callData)
  }

  /**
   * Mark account for later deletion and give the remaining balance to the
   * specified beneficiary address. This will cause a trap and the
   * execution will be aborted immediately.
   * @param toAddress - Beneficiary address
   */
  async selfDestruct(toAddress: Address): Promise<void> {
    return this._selfDestruct(toAddress)
  }

  async _selfDestruct(toAddress: Address): Promise<void> {
    const selfdestructAddressHex = bytesToHex(this._env.address.bytes)

    // The map holds every self-destruct this frame can see: ancestors and
    // completed child calls, as java-tron's per-transaction self-destruct marks do.
    if (this._result.selfdestruct.has(bytesToHex(toAddress.bytes))) {
      checkOutOfTime(
        this.common,
        '4.8.2.2',
        'CPU timeout for SELFDESTRUCT with selfdestructed beneficiary',
      )
    }

    // TRON: advance internal nonce for SELFDESTRUCT (java-tron increaseNonce behavior)
    // This happens on EVERY suicide() call, not just the first one
    if (this._env.tronTransactionContext !== undefined) {
      this._env.tronTransactionContext.nonce += BIGINT_1
    }

    this._result.selfdestruct.set(selfdestructAddressHex, toAddress.toString())

    const toSelf = equalsBytes(toAddress.bytes, this._env.address.bytes)
    const contractBalance = this._env.contract.balance

    // EIP-7708: Emit ETH transfer log for SELFDESTRUCT with value to a different account
    if (this.common.isActivatedEIP(7708) && contractBalance > BIGINT_0 && !toSelf) {
      // Transfer log: from contract to beneficiary
      const fromTopic = setLengthLeft(this._env.address.bytes, 32)
      const toTopic = setLengthLeft(toAddress.bytes, 32)
      const data = setLengthLeft(bigIntToBytes(contractBalance), 32)
      const transferLog: Log = [
        EIP7708_SYSTEM_ADDRESS,
        [EIP7708_TRANSFER_TOPIC, fromTopic, toTopic],
        data,
      ]
      this._result.logs.push(transferLog)
    }

    // Add to beneficiary balance
    if (!toSelf) {
      let toAccount = await this._stateManager.getAccount(toAddress)
      if (!toAccount) {
        toAccount = new Account()
        toAccount.activePermissions = createDefaultTronPermissions(toAddress.bytes)
      }
      const originalBalance = toAccount.balance
      toAccount.balance += contractBalance
      const fromAccount = (await this._stateManager.getAccount(this._env.address)) ?? new Account()
      // Asset keys are canonical token ID strings; copy each balance by its exact ID.
      for (const [tokenId, tokenBalance] of Object.entries(fromAccount.asset)) {
        if (tokenBalance <= BIGINT_0) continue
        toAccount.asset[tokenId] = (toAccount.asset[tokenId] ?? BIGINT_0) + tokenBalance
      }
      await this.journal.putAccount(toAddress, toAccount)
      if (this.common.isActivatedEIP(7928)) {
        this._tvm.blockLevelAccessList!.addBalanceChange(
          toAddress.toString(),
          toAccount.balance,
          this._tvm.blockLevelAccessList!.blockAccessIndex,
          originalBalance,
        )
      }
    }

    // Modify the account (set balance to 0) flag
    let doModify = !this.common.isActivatedEIP(6780) // Always do this if 6780 is not active

    if (!doModify) {
      // If 6780 is active, check if current address is being created. If so
      // old behavior of SELFDESTRUCT exists and balance should be set to 0 of this account
      // (i.e. burn the ETH in current account)
      doModify = this._env.createdAddresses?.has(this._env.address.toString()) ?? false
      // If contract is not being created in this tx...
      if (!doModify) {
        // Check if ETH being sent to another account (thus set balance to 0)
        doModify = !toSelf
      }
    }

    // EIP-7708: Emit a Selfdestruct log for SELFDESTRUCT to self only when the balance
    // is actually zeroed (doModify=true, i.e. same-tx contract creation). Pre-existing
    // contracts where EIP-6780 prevents the burn should not emit a log.
    if (this.common.isActivatedEIP(7708) && contractBalance > BIGINT_0 && toSelf && doModify) {
      const contractTopic = setLengthLeft(this._env.address.bytes, 32)
      const data = setLengthLeft(bigIntToBytes(contractBalance), 32)
      const selfdestructLog: Log = [
        EIP7708_SYSTEM_ADDRESS,
        [EIP7708_SELFDESTRUCT_TOPIC, contractTopic],
        data,
      ]
      this._result.logs.push(selfdestructLog)
    }

    // Set contract balance to 0
    if (doModify) {
      const originalBalance = this._env.contract.balance
      await this._stateManager.modifyAccountFields(this._env.address, {
        balance: BIGINT_0,
        asset: {},
      })
      if (this.common.isActivatedEIP(7928)) {
        this._tvm.blockLevelAccessList!.addBalanceChange(
          this._env.address.toString(),
          BIGINT_0,
          this._tvm.blockLevelAccessList!.blockAccessIndex,
          originalBalance,
        )
      }
    }

    trap(TVMError.errorMessages.STOP)
  }

  /**
   * Sends a message with arbitrary data to a given address path.
   */
  async callToken(
    gasLimit: bigint,
    address: Address,
    value: bigint,
    tokenId: bigint,
    tokenValue: bigint,
    data: Uint8Array,
  ): Promise<bigint> {
    const msg = new Message({
      caller: this._env.address,
      gasLimit,
      to: address,
      value,
      tokenId,
      tokenValue,
      data,
      isStatic: this._env.isStatic,
      depth: this._env.depth + 1,
    })

    return this._baseCall(msg)
  }

  /**
   * Creates a new log in the current environment.
   */
  log(data: Uint8Array, numberOfTopics: number, topics: Uint8Array[]): void {
    if (numberOfTopics < 0 || numberOfTopics > 4) {
      trap(TVMError.errorMessages.OUT_OF_RANGE)
    }

    if (topics.length !== numberOfTopics) {
      trap(TVMError.errorMessages.INTERNAL_ERROR)
    }

    const log: Log = [this._env.address.bytes, topics, data]
    this._result.logs.push(log)
  }

  private _getReturnCode(results: TVMResult, isEOFCreate = false) {
    if (this._runState.env.eof === undefined || isEOFCreate) {
      if (results.execResult.exceptionError) {
        return BIGINT_0
      } else {
        return BIGINT_1
      }
    } else {
      // EOF mode, call was either EXTCALL / EXTDELEGATECALL / EXTSTATICCALL
      if (results.execResult.exceptionError !== undefined) {
        if (results.execResult.exceptionError.error === TVMError.errorMessages.REVERT) {
          // Revert
          return BIGINT_1
        } else {
          // Failure
          return BIGINT_2
        }
      }
      return BIGINT_0
    }
  }
}
