export type TraceErrorReason = 'TIMEOUT' | 'BUDGET' | 'QUEUE_FULL' | 'UNAVAILABLE' | 'REPLAY'
export interface TraceErrorOptions {
  cause?: unknown
}

export class TraceError extends Error {
  readonly reason: TraceErrorReason
  readonly cause?: unknown

  constructor(message: string, reason: TraceErrorReason, options?: TraceErrorOptions) {
    super(message)
    this.name = new.target.name
    this.reason = reason
    this.cause = options?.cause
  }
}

export class TraceTimeoutError extends TraceError {
  constructor() {
    super('trace execution timeout', 'TIMEOUT')
  }
}

export class TraceBudgetError extends TraceError {
  constructor() {
    super('trace size limit exceeded', 'BUDGET')
  }
}

export class TraceQueueFullError extends TraceError {
  constructor() {
    super('trace queue full', 'QUEUE_FULL')
  }
}

export class TraceReplayError extends TraceError {
  constructor(options?: TraceErrorOptions) {
    super('trace replay failed', 'REPLAY', options)
  }
}
