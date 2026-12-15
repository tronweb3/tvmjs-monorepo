import { vi } from 'vitest'

import { nodeCore } from '../src/core/nodeAccess.ts'
import type { TronNode } from '../src/node.ts'

export async function advanceMiningTime(node: TronNode, milliseconds: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(milliseconds)
  // Interval callbacks enqueue mining without awaiting it. Wait behind those ticks.
  await nodeCore(node).withWriteLock(async () => {})
}
