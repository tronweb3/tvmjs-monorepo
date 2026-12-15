export class FailureLog {
  readonly entries: { source: string; message: string }[] = []
  readonly abort = new AbortController()

  get first(): string | undefined {
    return this.entries[0]?.message
  }

  record(source: string, error: unknown): void {
    this.entries.push({
      source,
      message: error instanceof Error ? (error.stack ?? error.message) : String(error),
    })
    this.abort.abort()
  }
}

/** Drain active workers before reporting, and stop assigning work after the first failure. */
export async function runWorkers(
  count: number,
  failures: FailureLog,
  work: () => Promise<void>,
): Promise<void> {
  await Promise.all(
    Array.from({ length: count }, async () => {
      try {
        if (failures.first === undefined) await work()
      } catch (error) {
        failures.record('worker', error)
      }
    }),
  )
}
