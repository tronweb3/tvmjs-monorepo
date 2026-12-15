import assert from 'node:assert/strict'
import { execFileSync, fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { cpus, platform, release, totalmem } from 'node:os'
import { resolve } from 'node:path'
import { constants, PerformanceObserver, performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import { DIAGNOSTIC_SCHEMA_VERSION } from '../../src/development/diagnosticErrors.ts'
import { assessP2 } from './assessment.ts'
import { FailureLog, runWorkers } from './control.ts'
import { fixture, json, operation, snapshot } from './model.ts'
import type { Category } from './model.ts'

const args = Object.fromEntries(
  process.argv.slice(2).map((arg) => {
    const split = arg.indexOf('=')
    if (!arg.startsWith('--') || split < 0) throw new Error('Use --name=value options')
    return [arg.slice(2, split), arg.slice(split + 1)]
  }),
)
for (const name of Object.keys(args))
  if (
    ![
      'seconds',
      'clients',
      'requests-per-second',
      'batch',
      'max-batches',
      'warmup',
      'min-transactions',
      'p2-max-rss-drift-percent',
      'max-rss-mib',
      'output',
    ].includes(name)
  )
    throw new Error(`Unknown option ${name}`)
const number = (name: string, fallback: number) => {
  const value = Number(args[name] ?? fallback)
  if (!Number.isSafeInteger(value) || value < 1)
    throw new RangeError(`${name} must be a positive integer`)
  return value
}
const duration = number('seconds', 14400),
  clients = number('clients', 50),
  requestsPerSecond =
    args['requests-per-second'] === undefined ? null : number('requests-per-second', 1),
  batchSize = number('batch', 100),
  maxBatches = args['max-batches'] === undefined ? undefined : number('max-batches', 1),
  warmup = number('warmup', 900),
  minTransactions = number('min-transactions', 1000000),
  maxRss = args['max-rss-mib'] === 'off' ? null : number('max-rss-mib', 2048) * 1024 * 1024
const driftOption = args['p2-max-rss-drift-percent']
const p2MaxRssDriftPercent = driftOption === undefined ? null : Number(driftOption)
if (
  p2MaxRssDriftPercent !== null &&
  (!driftOption.trim() || !Number.isFinite(p2MaxRssDriftPercent) || p2MaxRssDriftPercent < 0)
)
  throw new RangeError('p2-max-rss-drift-percent must be a nonnegative percentage')
if (batchSize % 100 !== 0 || batchSize > 10000 || clients > 1000)
  throw new RangeError('batch must be a multiple of 100 up to 10000; clients at most 1000')
const output = resolve(args.output ?? `/private/tmp/tvmjs-v130-stability-${Date.now()}`)
mkdirSync(output, { recursive: true })
const entry = fileURLToPath(new URL('./server.ts', import.meta.url))
const child = fork(entry, [], {
  execArgv: ['--import', 'tsx', '--conditions=typescript'],
  stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
})
child.stdout?.on('data', (text) => appendFileSync(resolve(output, 'server.log'), text))
child.stderr?.on('data', (text) => appendFileSync(resolve(output, 'server.log'), text))
const failures = new FailureLog()
let readyResolve: (value: any) => void = () => {},
  sequence = 0,
  requestID = 0
let loadStarted: number | undefined
process.once('SIGINT', () => {
  failures.record('signal', 'Interrupted by SIGINT')
})
process.once('SIGTERM', () => {
  failures.record('signal', 'Interrupted by SIGTERM')
})
const ready = new Promise<any>((resolve) => {
  readyResolve = resolve
})
const pending = new Map<
  number,
  {
    resolve: (value: any) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
  }
>()
const samples: any[] = [],
  latencies: number[] = Array.from({ length: 6001 }, () => 0)
let supervisorHeapAfterMajorGc: number | null = null
const gcObserver = new PerformanceObserver((list) => {
  if (
    list
      .getEntries()
      .some(
        (entry) =>
          (entry as unknown as { detail: { kind: number } }).detail.kind ===
          constants.NODE_PERFORMANCE_GC_MAJOR,
      )
  )
    supervisorHeapAfterMajorGc = process.memoryUsage().heapUsed
})
gcObserver.observe({ entryTypes: ['gc'] })
const counters: Record<Category, number> = { native: 0, contract: 0, failure: 0, debug: 0 }
let completed = 0,
  transactions = 0,
  timeouts = 0,
  checks = 0,
  traces = 0,
  requestsOver5s = 0,
  latencyMax = 0,
  elapsedMs = 0
child.on('message', (message: any) => {
  if (message.kind === 'ready') readyResolve(message)
  else if (message.kind === 'fatal') failures.record('server fatal', message.error)
  else if (message.kind === 'metrics') {
    const sample = {
      ...message,
      supervisor: { ...process.memoryUsage(), heapAfterMajorGc: supervisorHeapAfterMajorGc },
    }
    samples.push(sample)
    appendFileSync(resolve(output, 'metrics.jsonl'), JSON.stringify(sample) + '\n')
    if (maxRss !== null && message.rss > maxRss)
      failures.record('server RSS', `server RSS ${message.rss} exceeded limit ${maxRss}`)
    if (maxRss !== null && sample.supervisor.rss > maxRss)
      failures.record(
        'supervisor RSS',
        `supervisor RSS ${sample.supervisor.rss} exceeded limit ${maxRss}`,
      )
  } else if (message.id !== undefined) {
    const item = pending.get(message.id)
    if (item) {
      clearTimeout(item.timer)
      pending.delete(message.id)
      if (message.error) item.reject(new Error(message.error))
      else item.resolve(message)
    }
  }
})
child.on('exit', (code) => {
  if (code !== 0) failures.record('server exit', `server exited with code ${code}`)
  for (const item of pending.values()) {
    clearTimeout(item.timer)
    item.reject(new Error(failures.first ?? 'server exited'))
  }
  pending.clear()
})
const command = (kind: string) =>
  new Promise<any>((resolve, reject) => {
    const id = ++requestID
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`${kind} command timed out`))
    }, 30000)
    pending.set(id, { resolve, reject, timer })
    child.send({ id, kind })
  })
const normalize = (text: string) => {
  const state = JSON.parse(text)
  delete state.dbEntries
  return state
}
const percentile = (p: number) => {
  const total = latencies.reduce((a, b) => a + b, 0)
  let n = 0
  for (let i = 0; i < latencies.length; i++) {
    n += latencies[i]
    if (n >= total * p) return i
  }
  return 0
}
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)] ?? 0
}
let url = '',
  traceID: string | undefined,
  lastHead: { number: string; blockID: string } = { number: '0', blockID: '' }
const begin = performance.now(),
  startedAt = new Date().toISOString()
try {
  const server = await Promise.race([
    ready,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('server startup timeout')), 30000).unref(),
    ),
  ])
  url = server.url
  lastHead = JSON.parse(server.state).head
  const reference = await fixture()
  assert.deepEqual(normalize(server.state), normalize(json(await snapshot(reference.core))))
  await command('start')
  const loadStart = performance.now()
  let nextRequestAt = loadStart
  loadStarted = loadStart
  while (
    performance.now() - loadStart < duration * 1000 &&
    (maxBatches === undefined || checks < maxBatches) &&
    failures.first === undefined
  ) {
    const operations = Array.from({ length: batchSize }, () =>
      operation(sequence++, lastHead, traceID),
    )
    const byID = new Map(operations.filter((o) => o.tx !== undefined).map((o) => [o.tx!.txID, o]))
    let next = 0
    await runWorkers(Math.min(clients, batchSize), failures, async () => {
      for (;;) {
        if (failures.first !== undefined) return
        const i = next++
        if (i >= operations.length) return
        if (requestsPerSecond !== null) {
          // Recheck after waking: another worker may already have taken this slot.
          while (failures.first === undefined) {
            const remainingMs = nextRequestAt - performance.now()
            if (remainingMs <= 0) break
            await delay(Math.ceil(remainingMs))
          }
          if (failures.first !== undefined) return
          nextRequestAt = performance.now() + 1000 / requestsPerSecond
        }
        const op = operations[i],
          start = performance.now()
        const rpc = op.method.startsWith('debug_')
        try {
          const response = await fetch(`${url}/${rpc ? 'tre' : op.method}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(
              rpc ? { jsonrpc: '2.0', id: i + 1, method: op.method, params: op.params } : op.params,
            ),
            signal: AbortSignal.any([AbortSignal.timeout(5000), failures.abort.signal]),
          })
          assert.equal(response.status, 200)
          const body = await response.json()
          if (rpc) {
            assert.equal(body.error, undefined)
            assert.equal(body.result.tracer, 'diagnostic')
            assert.equal(body.result.schemaVersion, DIAGNOSTIC_SCHEMA_VERSION)
            assert.equal(body.result.txid, traceID)
            assert.equal(body.result.failed, false)
            traces++
          } else if (op.tx) assert.equal(body.result, true, JSON.stringify(body))
          else assert.equal(body.result?.result, true, JSON.stringify(body))
          counters[op.category]++
          completed++
        } catch (error) {
          if (String(error).includes('Timeout')) timeouts++
          throw error
        } finally {
          const ms = performance.now() - start
          latencyMax = Math.max(latencyMax, ms)
          if (ms > 5000) requestsOver5s++
          latencies[Math.min(6000, Math.ceil(ms))]++
        }
      }
    })
    if (failures.first !== undefined) break
    const actual = await command('snapshot')
    assert.equal(actual.committed.length, byID.size)
    for (const txID of actual.committed) {
      const op = byID.get(txID)
      assert.notEqual(op?.tx, undefined, `unexpected commit ${txID}`)
      const reply = await reference.provider.request({
        method: 'wallet/broadcasttransaction',
        params: op!.tx!,
      })
      assert.equal(reply.result, true, `reference rejected ${txID}`)
      const receipt = await reference.provider.request({
        method: 'wallet/gettransactioninfobyid',
        params: { value: txID },
      })
      const result = receipt.receipt?.result ?? 'SUCCESS'
      assert.equal(result, op!.expected, `${op!.category} ${txID}`)
      transactions++
      if (op!.category === 'contract') traceID = txID
    }
    assert.deepEqual(normalize(actual.state), normalize(json(await snapshot(reference.core))))
    checks++
    lastHead = JSON.parse(actual.state).head
    elapsedMs = performance.now() - loadStart
    writeFileSync(
      resolve(output, 'progress.json'),
      JSON.stringify(
        {
          phase: 'running',
          startedAt,
          elapsedSeconds: elapsedMs / 1000,
          completed,
          transactions,
          checks,
          counters,
          traceRequests: traces,
          requestsOver5s,
          latencyP99Ms: percentile(0.99),
          rss: samples.at(-1)?.rss ?? null,
          head: lastHead,
        },
        null,
        2,
      ) + '\n',
    )
  }
  elapsedMs = performance.now() - loadStart
} catch (error) {
  failures.record('run', error)
} finally {
  if (loadStarted !== undefined) elapsedMs = performance.now() - loadStarted
  try {
    if (child.connected) await command('stop')
  } catch (error) {
    failures.record('shutdown', error)
    child.kill('SIGTERM')
  }
  gcObserver.disconnect()
  const settled = samples.filter((s) => s.elapsedMs >= warmup * 1000)
  const first = settled.filter((s) => s.elapsedMs <= (settled[0]?.elapsedMs ?? 0) + 300000)
  const last = settled.filter((s) => s.elapsedMs >= (settled.at(-1)?.elapsedMs ?? 0) - 300000)
  const separateWindows = first.at(-1)?.elapsedMs < last[0]?.elapsedMs
  const rssDrift = (baseline: number, end: number) =>
    baseline > 0 && separateWindows ? (end / baseline - 1) * 100 : null
  const baseline = median(first.map((s) => s.rss))
  const end = median(last.map((s) => s.rss))
  const drift = rssDrift(baseline, end)
  const supervisorDrift = rssDrift(
    median(first.map((s) => s.supervisor.rss)),
    median(last.map((s) => s.supervisor.rss)),
  )
  const loop = samples.at(-1)?.loopP99Ms ?? null
  const p2 = assessP2(
    {
      duration: elapsedMs >= 14400000,
      stateChecks: checks > 0 && checks * batchSize === completed,
      noUnexpectedErrors: failures.first === undefined,
      noHangs: timeouts === 0 && requestsOver5s === 0,
    },
    drift,
    supervisorDrift,
    p2MaxRssDriftPercent,
  )
  const capacityChecks = {
    concurrency: clients >= 50,
    transactions: transactions >= minTransactions,
    eventLoopP99: loop !== null && loop <= 30,
    memory: warmup >= 900 && drift !== null && settled.length >= 2 && drift <= 8,
    lightweightDiagnostics: traces > 0,
    productionSwapWorkload: false,
  }
  const report = {
    schemaVersion: 2,
    startedAt,
    finishedAt: new Date().toISOString(),
    status: failures.first !== undefined ? 'failed' : 'completed',
    p2,
    capacityChecks,
    failure: failures.first ?? null,
    failureChain: failures.entries,
    configuration: {
      durationSeconds: duration,
      clients,
      requestsPerSecond,
      batchSize,
      maxBatches,
      warmupSeconds: warmup,
      minTransactions,
      p2MaxRssDriftPercent,
      maxRssBytes: maxRss,
    },
    observed: {
      elapsedSeconds: elapsedMs / 1000,
      wallSeconds: (performance.now() - begin) / 1000,
      completed,
      completedRequestsPerSecond: elapsedMs > 0 ? (completed * 1000) / elapsedMs : 0,
      transactions,
      counters,
      checks,
      traceRequests: traces,
      timeouts,
      requestsOver5s,
      latencyP99Ms: percentile(0.99),
      latencyMaxMs: latencyMax,
      eventLoopP99Ms: loop,
      rssMedianAfterWarmup: baseline,
      rssMedianEnd: end,
      rssDriftPercent: drift,
      supervisorRssDriftPercent: supervisorDrift,
      lastServerMetrics: samples.at(-1) ?? null,
    },
    environment: {
      files: Object.fromEntries(
        [
          'run.ts',
          'assessment.ts',
          'control.ts',
          'server.ts',
          'model.ts',
          'Workload.sol',
          'contracts.json',
        ].map((name) => [
          name,
          createHash('sha256')
            .update(readFileSync(new URL(name, import.meta.url)))
            .digest('hex'),
        ]),
      ),
      node: process.version,
      platform: platform(),
      release: release(),
      cpus: cpus().length,
      memoryBytes: totalmem(),
      commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      harnessSha256: createHash('sha256')
        .update(readFileSync(fileURLToPath(import.meta.url)))
        .digest('hex'),
    },
    limitations: [
      'Router is a small deterministic constant-product fixture, not Uniswap/SunSwap.',
      'All canonical history is retained; no hidden reset, pruning or node rotation.',
      'Server memory is measured in a separate process; reference replay and HTTP load run in the parent.',
      'Serial reference replay checks roots and ledgers between concurrent batches, introducing verification pauses.',
      'Fixture bytecode uses pinned standard Solidity targeting Paris; not a TRON compiler differential.',
    ],
  }
  writeFileSync(resolve(output, 'report.json'), JSON.stringify(report, null, 2) + '\n')
  process.stdout.write(
    JSON.stringify({
      output,
      status: report.status,
      p2,
      capacityChecks,
      observed: report.observed,
      failure: report.failure,
    }) + '\n',
  )
  if (failures.first !== undefined) process.exitCode = 1
}
