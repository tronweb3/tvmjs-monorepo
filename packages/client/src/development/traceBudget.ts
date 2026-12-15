import { TraceBudgetError } from './traceErrors.ts'

/**
 * Conservative allocation accounting, including UTF-16 hex strings, references
 * and object/array overhead. This is a per-trace budget, not an exact heap meter.
 * Charges are cumulative: transient copies are not refunded.
 */
export class TraceBudget {
  private remaining: number

  constructor(bytes: number) {
    this.remaining = bytes
    this.reserve(512)
  }

  reserve(bytes: number): void {
    if (bytes > this.remaining) throw new TraceBudgetError()
    this.remaining -= bytes
  }

  tryReserve(bytes: number, minHeadroom = 0): boolean {
    if (bytes + minHeadroom > this.remaining) return false
    this.remaining -= bytes
    return true
  }

  step(memoryBytes: number, stackWords: number, storageSlots: number): void {
    // A 32-byte word produces 64 hex characters plus string and array overhead.
    // Storage also carries keys, cached values and a per-step object copy.
    this.reserve(512 + Math.ceil(memoryBytes / 32) * 192 + stackWords * 192 + storageSlots * 512)
  }
}
