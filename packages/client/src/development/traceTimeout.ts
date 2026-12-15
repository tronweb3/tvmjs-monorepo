import { InvalidParamsError } from '../provider.ts'

const MAX_TRACE_TIMEOUT_MS = 24 * 60 * 60 * 1000
const units: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }

/** Parses a positive trace duration, capped at 24 hours. Bare numbers use ms. */
export function parseTraceTimeout(timeout: unknown): number {
  if (timeout === undefined) return 5000
  let milliseconds: number
  if (typeof timeout === 'number') {
    milliseconds = timeout
  } else if (typeof timeout === 'string') {
    const match = timeout.trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i)
    if (!match) throw new InvalidParamsError('invalid trace timeout')
    milliseconds = Number(match[1]) * units[(match[2] ?? 'ms').toLowerCase()]
  } else {
    throw new InvalidParamsError('invalid trace timeout')
  }
  if (!Number.isFinite(milliseconds) || milliseconds <= 0 || milliseconds > MAX_TRACE_TIMEOUT_MS) {
    throw new InvalidParamsError('trace timeout must be positive and at most 24h')
  }
  return milliseconds
}
