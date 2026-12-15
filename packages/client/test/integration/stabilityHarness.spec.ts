import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { assert, it } from 'vitest'

import { assessP2 } from '../stability/assessment.ts'
import fixtures from '../stability/contracts.json' with { type: 'json' }

const execute = promisify(execFile)
const entry = new URL('../stability/run.ts', import.meta.url).pathname

it('assesses P2 independently of capacity and requires evidence for a memory verdict', () => {
  const checks = { duration: true, stateChecks: true, noUnexpectedErrors: true, noHangs: true }
  assert.strictEqual(assessP2(checks, 10, 8, null).status, 'pending_review')
  assert.strictEqual(assessP2(checks, null, null, 10).status, 'pending_review')
  assert.strictEqual(assessP2(checks, 10, 8, 10).status, 'passed')
  assert.strictEqual(assessP2(checks, 8, 11, 10).status, 'failed')
  assert.strictEqual(assessP2(checks, 11, 8, 10).status, 'failed')
  assert.strictEqual(assessP2({ ...checks, noHangs: false }, 0, 0, null).status, 'failed')
  assert.strictEqual(assessP2({ ...checks, stateChecks: false }, 0, 0, null).status, 'failed')
})

it('binds the compiled stability fixtures to their Solidity source', async () => {
  const source = await readFile(new URL('../stability/Workload.sol', import.meta.url))
  assert.strictEqual(createHash('sha256').update(source).digest('hex'), fixtures.sourceSha256)
  assert.strictEqual(fixtures.settings.evmVersion, 'paris')
})

it.each([false, true])(
  'exercises real HTTP state checks and reports a short run honestly, RSS guard=%s',
  async (guard) => {
    const output = await mkdtemp(join(tmpdir(), 'tvmjs-stability-test-'))
    try {
      let exitCode = 0
      try {
        await execute(
          process.execPath,
          [
            '--import',
            'tsx',
            '--conditions=typescript',
            entry,
            '--seconds=60',
            `--max-batches=${guard ? 1 : 2}`,
            '--clients=2',
            '--warmup=1',
            '--min-transactions=1',
            `--max-rss-mib=${guard ? 1 : 2048}`,
            `--output=${output}`,
          ],
          { timeout: 30000, maxBuffer: 1000000 },
        )
      } catch (error) {
        const result = error as { code?: number; stdout?: string }
        exitCode = result.code ?? -1
        if (!guard || exitCode !== 1) throw error
      }
      const report = JSON.parse(await readFile(join(output, 'report.json'), 'utf8'))
      assert.strictEqual(exitCode, guard ? 1 : 0)
      assert.strictEqual(report.status, guard ? 'failed' : 'completed')
      assert.strictEqual(report.schemaVersion, 2)
      assert.strictEqual(report.p2.status, guard ? 'failed' : 'incomplete')
      assert.isFalse(report.p2.checks.duration)
      assert.strictEqual(report.p2.checks.memory, 'pending_review')
      assert.isFalse(report.capacityChecks.concurrency)
      assert.isTrue(report.capacityChecks.transactions)
      assert.isFalse(report.capacityChecks.memory)
      assert.strictEqual(
        report.capacityChecks.lightweightDiagnostics,
        report.observed.traceRequests > 0,
      )
      if (!guard) assert.isTrue(report.capacityChecks.lightweightDiagnostics)
      assert.isFalse(report.capacityChecks.productionSwapWorkload)
      assert.isAbove(report.observed.transactions, 0)
      assert.isAbove(report.observed.checks, 0)
      for (const category of ['native', 'contract', 'failure', 'debug'])
        assert.isAbove(report.observed.counters[category], 0)
      assert.strictEqual(report.observed.timeouts, 0)
      assert.strictEqual(report.observed.requestsOver5s, 0)
      assert.isAbove(report.observed.lastServerMetrics.retainedTransactions, 0)
      if (guard) assert.match(report.failure, /RSS .* exceeded limit/)
      else assert.isNull(report.failure)
      assert.lengthOf(report.environment.files['Workload.sol'], 64)
    } finally {
      await rm(output, { recursive: true, force: true })
    }
  },
  30000,
)
