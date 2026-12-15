import { constants, PerformanceObserver, monitorEventLoopDelay, performance } from 'node:perf_hooks'

import { startHttpServer } from '../../src/transport/httpServer.ts'
import { fixture, json, snapshot } from './model.ts'

const { core, provider, node } = await fixture()
const { server, url } = await startHttpServer(provider, { port: 0 })
const committed: string[] = []
core.onBlock((block) => {
  for (const tx of block.txs) committed.push(tx.txid)
})
const delay = monitorEventLoopDelay({ resolution: 10 })
delay.enable()
let gcCount = 0,
  gcMs = 0,
  majorGcCount = 0,
  heapAfterMajorGc: number | null = null
const gc = new PerformanceObserver((list) => {
  for (const entry of list.getEntries()) {
    gcCount++
    gcMs += entry.duration
    if (
      (entry as unknown as { detail: { kind: number } }).detail.kind ===
      constants.NODE_PERFORMANCE_GC_MAJOR
    ) {
      majorGcCount++
      heapAfterMajorGc = process.memoryUsage().heapUsed
    }
  }
})
gc.observe({ entryTypes: ['gc'] })
const start = performance.now()
let cpu = process.cpuUsage(),
  cpuAt = start
const send = (value: unknown) => process.send?.(value)
const metrics = () => {
  const now = performance.now(),
    current = process.cpuUsage()
  const result = {
    kind: 'metrics',
    elapsedMs: now - start,
    ...process.memoryUsage(),
    cpuPercent:
      ((current.user - cpu.user + (current.system - cpu.system)) / ((now - cpuAt) * 1000)) * 100,
    gcCount,
    gcMs,
    majorGcCount,
    heapAfterMajorGc,
    loopP99Ms: delay.percentile(99) / 1e6,
    loopMaxMs: delay.max / 1e6,
    retainedTransactions: core.txs.size,
    retainedBlocks: Number(core.head().number) + 1,
  }
  cpu = current
  cpuAt = now
  send(result)
}
const timer = setInterval(metrics, 10_000)
process.on('unhandledRejection', (error) => {
  send({ kind: 'fatal', error: String(error) })
  process.exitCode = 1
})
process.on('uncaughtException', (error) => {
  send({ kind: 'fatal', error: error.stack })
  process.exit(1)
})
process.on('message', (message: { id: number; kind: string }) => {
  void (async () => {
    if (message.kind === 'snapshot') {
      const state = await core.withWriteLock(() => snapshot(core))
      send({ id: message.id, state: json(state), committed: committed.splice(0) })
    } else if (message.kind === 'start') {
      delay.reset()
      send({ id: message.id, started: true })
    } else if (message.kind === 'stop') {
      metrics()
      clearInterval(timer)
      delay.disable()
      gc.disconnect()
      await node.tre.blockTime(0)
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      )
      send({ id: message.id, stopped: true })
      process.disconnect()
    }
  })().catch((error: unknown) => send({ id: message.id, error: String(error) }))
})
send({ kind: 'ready', url, state: json(await snapshot(core)) })
