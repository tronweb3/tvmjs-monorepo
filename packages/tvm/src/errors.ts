export type TVMErrorType = (typeof TVMErrorMessage)[keyof typeof TVMErrorMessage]

export const TVMErrorTypeString = 'TVMError'

const TVMErrorMessage = {
  OUT_OF_GAS: 'out of gas',
  STACK_UNDERFLOW: 'stack underflow',
  STACK_OVERFLOW: 'stack overflow',
  INVALID_JUMP: 'invalid JUMP',
  INVALID_OPCODE: 'invalid opcode',
  OUT_OF_RANGE: 'value out of range',
  REVERT: 'revert',
  STATIC_STATE_CHANGE: 'static state change',
  INTERNAL_ERROR: 'internal error',
  CREATE_COLLISION: 'create collision',
  STOP: 'stop',
  REFUND_EXHAUSTED: 'refund exhausted',
  VALUE_OVERFLOW: 'value overflow',
  INSUFFICIENT_BALANCE: 'insufficient balance',
  INSUFFICIENT_TOKEN_BALANCE: 'insufficient token balance',
  INVALID_BYTECODE_RESULT: 'invalid bytecode deployed',
  INVALID_INPUT_LENGTH: 'invalid input length',
  INVALID_EOF_FORMAT: 'invalid EOF format',
  BLS_12_381_INVALID_INPUT_LENGTH: 'invalid input length',
  BLS_12_381_POINT_NOT_ON_CURVE: 'point not on curve',
  BLS_12_381_INPUT_EMPTY: 'input is empty',
  BLS_12_381_FP_NOT_IN_FIELD: 'fp point not in field',
  BN254_FP_NOT_IN_FIELD: 'fp point not in field',
  BN254_POINT_NOT_ON_CURVE: 'point not on curve',
  CAN_NOT_TRANSFER_TRX_YOURSELF: 'transfer trx failed: Cannot transfer TRX to yourself.',
  CAN_NOT_TRANSFER_ASSET_YOURSELF: 'transfer trc10 failed: Cannot transfer asset to yourself.',
  INVALID_TOKENID: 'invalid token id',
  OUT_OF_TIME: 'CPU timeout',
  UNKNOWN: 'unknown',
} as const

export class TVMError {
  error: TVMErrorType
  errorType: string
  /** java-tron's exact runtime error text, where it is more specific than `error` */
  detail?: string
  static errorMessages: Record<keyof typeof TVMErrorMessage, TVMErrorType> = TVMErrorMessage

  constructor(error: TVMErrorType, detail?: string) {
    this.error = error
    this.errorType = TVMErrorTypeString
    if (detail !== undefined) this.detail = detail
  }
}

/** Java 0x0a decoder exceptions fail the frame executing the CALL opcode. */
export class TronPrecompileDecodeError extends TVMError {
  constructor() {
    super(TVMError.errorMessages.UNKNOWN)
  }
}

/**
 * java-tron's `OutOfTimeException`: a deterministic protocol rejection that
 * fails the whole transaction rather than the current frame. It deliberately is
 * not a {@link TVMError}, so every interpreter frame rethrows it and every call
 * frame reverts its checkpoints; `TVM.runCall` then reports it as an
 * {@link TVMError} `OUT_OF_TIME` result that consumes the whole gas limit.
 */
export class TronOutOfTimeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TronOutOfTimeError'
  }
}

/**
 * Throws {@link TronOutOfTimeError} when the configured java-tron fork version
 * has reached `forkVersion`, mirroring java-tron's `MUtil.checkCPUTime*` guards.
 */
export function checkOutOfTime(
  common: { isForkVersionPassed(version: string): boolean },
  forkVersion: string,
  message: string,
): void {
  if (common.isForkVersionPassed(forkVersion)) throw new TronOutOfTimeError(message)
}
