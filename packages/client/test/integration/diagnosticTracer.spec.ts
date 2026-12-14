import {
  bigIntToBytes,
  bytesToHex,
  concatBytes,
  hexToBytes,
  setLengthLeft,
  setLengthRight,
} from '@tvmjs/util'
import { TronWeb, utils } from 'tronweb'
import { assert, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { nodeCore } from '../../src/core/nodeAccess.ts'
import * as diagnosticErrors from '../../src/development/diagnosticErrors.ts'
import { TraceBudget } from '../../src/development/traceBudget.ts'
import {
  DIAGNOSTIC_SCHEMA_VERSION,
  TronNode,
  TronProvider,
  startHttpServer,
} from '../../src/index.ts'

import type {
  StartedServer,
  TransactionDiagnosticTrace,
  TransactionTrace,
} from '../../src/index.ts'

function pushBytes(hexNo0x: string): string {
  const byteLen = hexNo0x.length / 2
  if (byteLen === 0) return '5f'
  if (byteLen > 32) throw new Error(`pushBytes max 32 bytes, got ${byteLen}`)
  return `${(0x5f + byteLen).toString(16).padStart(2, '0')}${hexNo0x}`
}

/** Build bytecode that stores `payloadHex` in memory and executes REVERT(0, byteLen). */
function revertWithPayloadCode(payloadHex: string): string {
  const clean = payloadHex.replace(/^0x/, '')
  const totalBytes = clean.length / 2
  const chunks: string[] = []
  for (let offset = 0; offset < totalBytes; offset += 32) {
    const slice = clean.slice(offset * 2, (offset + 32) * 2).padEnd(64, '0')
    chunks.push(`${pushBytes(slice)}${pushBytes(offset.toString(16).padStart(2, '0'))}52`)
  }
  const lenHex = totalBytes.toString(16).padStart(2, '0')
  return `${chunks.join('')}60${lenHex}6000fd`
}

function encodeErrorStringHex(message: string): string {
  const textBytes = new TextEncoder().encode(message)
  const paddedLength = Math.ceil(textBytes.length / 32) * 32
  const encoded = concatBytes(
    hexToBytes('0x08c379a0'),
    setLengthLeft(bigIntToBytes(32n), 32),
    setLengthLeft(bigIntToBytes(BigInt(textBytes.length)), 32),
    setLengthRight(textBytes, paddedLength),
  )
  return bytesToHex(encoded).slice(2)
}

function encodePanicHex(code: bigint): string {
  return bytesToHex(
    concatBytes(hexToBytes('0x4e487b71'), setLengthLeft(bigIntToBytes(code), 32)),
  ).slice(2)
}

/** Build parent bytecode calling `targetHex` (41-prefixed or 20-byte) via CALL(gas=0xffff). */
function callChildCode(targetHex: string, afterCallHex: string, value = 0): string {
  const evmHex = targetHex.replace(/^0x/, '').slice(-40)
  // CALL(gas=0xffff, addr, value=0, argsOffset=0, argsLength=0, retOffset=0, retLength=0)
  return `6000600060006000${pushBytes(value.toString(16).padStart(2, '0'))}73${evmHex}61fffff1${afterCallHex}`
}

describe('debug_traceTransaction diagnostic tracer', () => {
  let node: TronNode
  let provider: TronProvider
  let started: StartedServer
  let owner: string
  let receiver: string

  beforeEach(async () => {
    node = await TronNode.create()
    provider = new TronProvider(node)
    started = await startHttpServer(provider, { host: '127.0.0.1', port: 0 })
    const accounts = await node.admin.accounts()
    owner = TronWeb.address.toHex(TronWeb.address.fromPrivateKey(accounts.privateKeys[0]) as string)
    receiver = TronWeb.address.toHex(
      TronWeb.address.fromPrivateKey(accounts.privateKeys[1]) as string,
    )
    await node.tre.unlockedAccounts([owner])
  })

  afterEach(async () => {
    if (started !== undefined) {
      await new Promise<void>((resolve) => started.server.close(() => resolve()))
    }
  })

  async function rpc<T>(method: string, params: unknown[]): Promise<T> {
    const response = await fetch(`${started.url}/tre`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })
    const payload = (await response.json()) as {
      result?: T
      error?: { code: number; message: string }
    }
    if (payload.error !== undefined) {
      throw new Error(`RPC error ${payload.error.code}: ${payload.error.message}`)
    }
    return payload.result as T
  }

  async function runContract(
    codeHex: string,
    options: { feeLimit?: number; data?: string; target?: string } = {},
  ): Promise<{ txid: string; contract: string }> {
    const contract = options.target ?? receiver
    await node.tre.setAccountCode(contract, codeHex)
    const built = await provider.request({
      method: 'wallet/triggersmartcontract',
      params: {
        owner_address: owner,
        contract_address: contract,
        data: options.data ?? '12345678',
        fee_limit: options.feeLimit ?? 100_000_000,
      },
    })
    const tx = built.transaction!
    const broadcast = await provider.request({ method: 'wallet/broadcasttransaction', params: tx })
    assert.isTrue(broadcast.result)
    return { txid: tx.txID, contract }
  }

  it('reuses the reserved tail slots across loop iterations after a failed call', async () => {
    const child = TronWeb.address.toHex(utils.accounts.generateAccount().address.base58) as string
    await node.tre.setAccountCode(child, '60006000fd')
    // Branch on CALL failure, then count down to zero with a JUMPI at the end of each iteration.
    const reservations = vi.spyOn(TraceBudget.prototype, 'tryReserve')
    try {
      const counts: number[] = []
      for (const count of ['01', 'ff']) {
        const suffix = `15602857005b60${count}5b6001900380602b575060006000fd`
        const { txid } = await runContract(callChildCode(child, suffix))
        reservations.mockClear()
        const trace = await node.debug.traceTransaction(txid, { tracer: 'diagnostic' })
        assert.strictEqual(trace.failure?.scope, 'propagated_internal_call')
        counts.push(reservations.mock.calls.length)
      }
      assert.isAbove(counts[0], 0)
      assert.strictEqual(counts[1], counts[0])
    } finally {
      reservations.mockRestore()
    }
  })

  it('budgets non-REVERT CREATE failure fingerprints before copying their payload', async () => {
    const tightNode = await TronNode.create({ runtime: { maxTraceBytes: 65536 } })
    const tightProvider = new TronProvider(tightNode)
    const [owner, target] = (await tightNode.admin.accounts()).privateKeys.map(
      (key) => TronWeb.address.fromPrivateKey(key) as string,
    )
    await tightNode.tre.unlockedAccounts([owner])
    // CREATE returns a 1 MiB runtime, exceeding the code size limit without REVERT.
    await tightNode.tre.setAccountCode(target, '6006600d5f3960065f5ff05000621000005ff3')
    const built = await tightProvider.request({
      method: 'wallet/triggersmartcontract',
      params: {
        owner_address: owner,
        contract_address: target,
        data: '00',
        fee_limit: 1_000_000_000,
      },
    })
    const tx = built.transaction!
    assert.isTrue(
      (await tightProvider.request({ method: 'wallet/broadcasttransaction', params: tx })).result,
    )
    const root = await nodeCore(tightNode).stateManager.getStateRoot()
    await expect(
      tightNode.debug.traceTransaction(tx.txID, {
        tracer: 'diagnostic',
        tracerConfig: { maxReturnDataBytes: 1048576 },
      }),
    ).rejects.toMatchObject({ reason: 'BUDGET' })
    const hashed = await tightNode.debug.traceTransaction(tx.txID, {
      tracer: 'diagnostic',
      tracerConfig: { maxReturnDataBytes: 4096 },
    })
    assert.isTrue(hashed.failed)
    assert.strictEqual(hashed.metrics.failedInternalCalls, 1)
    assert.deepEqual(await nodeCore(tightNode).stateManager.getStateRoot(), root)
  })

  it('preserves structLogger default behavior while providing diagnostic JSON via all boundaries', async () => {
    // Write storage slot 0 = 42, read slot 0, MSTORE 1 at 0, emit LOG1(0, 32, 0xaa), stop
    const { txid, contract } = await runContract('602a60005560005450600160005260aa60206000a100', {
      data: 'deadbeef00000001',
    })

    const defaultTrace: TransactionTrace = await node.debug.traceTransaction(txid)
    assert.isFalse(defaultTrace.failed)
    assert.isAbove(defaultTrace.structLogs.length, 0)

    const diagDirect: TransactionDiagnosticTrace = await node.debug.traceTransaction(txid, {
      tracer: 'diagnostic',
    })
    const diagProvider: TransactionDiagnosticTrace = await provider.request({
      method: 'debug_traceTransaction',
      params: [txid, { tracer: 'diagnostic' }],
    })
    const diagHttp = await rpc<TransactionDiagnosticTrace>('debug_traceTransaction', [
      `0x${txid}`,
      { tracer: 'diagnostic' },
    ])

    assert.deepEqual(diagProvider, diagDirect)
    assert.deepEqual(diagHttp, diagDirect)
    // Standardized JSON must serialize directly via JSON.stringify without bigint errors
    assert.doesNotThrow(() => JSON.stringify(diagDirect))

    assert.strictEqual(diagDirect.schemaVersion, DIAGNOSTIC_SCHEMA_VERSION)
    assert.strictEqual(diagDirect.tracer, 'diagnostic')
    assert.strictEqual(diagDirect.txid, txid)
    assert.strictEqual(diagDirect.status, 'SUCCESS')
    assert.isFalse(diagDirect.failed)
    assert.strictEqual(diagDirect.code, 'SUCCESS')
    assert.isFalse(diagDirect.hasInternalFailure)
    assert.isNull(diagDirect.failure)
    assert.deepEqual(diagDirect.internalFailures, [])

    assert.strictEqual(diagDirect.metrics.storageReads, 1)
    assert.strictEqual(diagDirect.metrics.storageWrites, 1)
    assert.strictEqual(diagDirect.metrics.logOpcodes, 1)
    assert.strictEqual(diagDirect.metrics.committedLogs, 1)
    assert.strictEqual(diagDirect.metrics.maxDepth, 1)
    assert.isAtLeast(diagDirect.metrics.peakMemoryBytes, 32)
    assert.strictEqual(diagDirect.metrics.steps, defaultTrace.structLogs.length)

    assert.strictEqual(BigInt(diagDirect.energy.used), BigInt(defaultTrace.gas))
    assert.strictEqual(
      BigInt(diagDirect.energy.execution) +
        BigInt(diagDirect.energy.memory) +
        BigInt(diagDirect.energy.precompile),
      BigInt(diagDirect.energy.used),
    )
    assert.isDefined(diagDirect.energy.billing)
    assert.lengthOf(diagDirect.calls, 1)
    assert.strictEqual(diagDirect.calls[0].to, contract)
    assert.strictEqual(diagDirect.calls[0].selector, '0xdeadbeef')
    assert.strictEqual(diagDirect.calls[0].type, 'CALL')
    assert.strictEqual(diagDirect.calls[0].status, 'SUCCESS')
    assert.isFalse(diagDirect.calls[0].revertedByAncestor)
  })

  it('executes under a tight trace budget where structLogger exceeds maxTraceBytes', async () => {
    const tightNode = await TronNode.create({ runtime: { maxTraceBytes: 64 * 1024 } })
    const tightProvider = new TronProvider(tightNode)
    const accounts = await tightNode.admin.accounts()
    const tightOwner = TronWeb.address.toHex(
      TronWeb.address.fromPrivateKey(accounts.privateKeys[0]) as string,
    )
    const tightContract = TronWeb.address.toHex(
      TronWeb.address.fromPrivateKey(accounts.privateKeys[1]) as string,
    )
    await tightNode.tre.unlockedAccounts([tightOwner])
    // Expand memory to 16 KiB + 4000 PUSH1/POP steps (~8000 steps, far above 64 KiB structLogs budget)
    await tightNode.tre.setAccountCode(tightContract, `60aa61400053${'600050'.repeat(4000)}00`)
    const built = await tightProvider.request({
      method: 'wallet/triggersmartcontract',
      params: {
        owner_address: tightOwner,
        contract_address: tightContract,
        data: '00',
        fee_limit: 100_000_000,
      },
    })
    const tx = built.transaction!
    assert.isTrue(
      (await tightProvider.request({ method: 'wallet/broadcasttransaction', params: tx })).result,
    )

    let structLoggerFailed = false
    try {
      await tightNode.debug.traceTransaction(tx.txID)
    } catch (error) {
      structLoggerFailed = /trace size limit exceeded/.test((error as Error).message)
    }
    assert.isTrue(structLoggerFailed, 'structLogger should hit the 64 KiB budget')

    const diag = await tightNode.debug.traceTransaction(tx.txID, { tracer: 'diagnostic' })
    assert.strictEqual(diag.status, 'SUCCESS')
    assert.isAbove(diag.metrics.steps, 8000)
    assert.isAtLeast(diag.metrics.peakMemoryBytes, 16_384)
  })

  it('decodes Error(string), Panic(uint256), custom errors, and empty REVERTs', async () => {
    // 1. Error(string)
    const errTx = await runContract(
      revertWithPayloadCode(encodeErrorStringHex('insufficient allowance')),
    )
    const errDiag = await node.debug.traceTransaction(errTx.txid, { tracer: 'diagnostic' })
    assert.strictEqual(errDiag.status, 'FAILED')
    assert.strictEqual(errDiag.code, 'REVERT')
    assert.strictEqual(errDiag.failure?.category, 'REVERT')
    assert.strictEqual(errDiag.failure?.scope, 'transaction')
    assert.strictEqual(errDiag.failure?.location.opcode, 'REVERT')
    assert.strictEqual(errDiag.failure?.revert?.kind, 'Error')
    assert.strictEqual(errDiag.failure?.revert?.message, 'insufficient allowance')

    // 2. Panic(uint256) 0x11
    const panicTx = await runContract(revertWithPayloadCode(encodePanicHex(0x11n)))
    const panicDiag = await node.debug.traceTransaction(panicTx.txid, { tracer: 'diagnostic' })
    assert.strictEqual(panicDiag.failure?.revert?.kind, 'Panic')
    assert.strictEqual(panicDiag.failure?.revert?.panicCode, '0x11')
    assert.include(panicDiag.failure?.revert?.message ?? '', 'underflow or overflow')

    // 3. Custom error
    const customPayload = `cafebabe${'0'.repeat(62)}07`
    const customTx = await runContract(revertWithPayloadCode(customPayload))
    const customDiag = await node.debug.traceTransaction(customTx.txid, { tracer: 'diagnostic' })
    assert.strictEqual(customDiag.failure?.revert?.kind, 'CustomError')
    assert.strictEqual(customDiag.failure?.revert?.selector, '0xcafebabe')
    assert.strictEqual(customDiag.failure?.revert?.argumentsData, `0x${'0'.repeat(62)}07`)

    // 4. Empty REVERT
    const emptyTx = await runContract('60006000fd')
    const emptyDiag = await node.debug.traceTransaction(emptyTx.txid, { tracer: 'diagnostic' })
    assert.strictEqual(emptyDiag.failure?.revert?.kind, 'Empty')
  })

  it('distinguishes caught internal failures from propagated and sibling-reverted failures', async () => {
    const childFail = TronWeb.address.toHex(
      utils.accounts.generateAccount().address.base58,
    ) as string
    const childOk = TronWeb.address.toHex(utils.accounts.generateAccount().address.base58) as string
    await node.tre.setAccountCode(
      childFail,
      revertWithPayloadCode(encodeErrorStringHex('child boom')),
    )
    await node.tre.setAccountCode(childOk, '600160005500')

    // Case A: Parent catches child failure (POP result and STOP) -> transaction SUCCESS, hasInternalFailure true
    const parentCaught = await runContract(callChildCode(childFail, '5000'))
    const caughtDiag = await node.debug.traceTransaction(parentCaught.txid, {
      tracer: 'diagnostic',
    })
    assert.strictEqual(caughtDiag.status, 'SUCCESS')
    assert.isFalse(caughtDiag.failed)
    assert.strictEqual(caughtDiag.code, 'SUCCESS')
    assert.isTrue(caughtDiag.hasInternalFailure)
    assert.isNull(caughtDiag.failure)
    assert.strictEqual(caughtDiag.metrics.failedInternalCalls, 1)
    assert.lengthOf(caughtDiag.internalFailures, 1)
    assert.strictEqual(caughtDiag.internalFailures[0].scope, 'caught_internal_call')
    assert.strictEqual(caughtDiag.internalFailures[0].location.depth, 2)
    assert.strictEqual(caughtDiag.internalFailures[0].location.contract, childFail)
    assert.strictEqual(caughtDiag.internalFailures[0].revert?.message, 'child boom')
    assert.strictEqual(caughtDiag.calls[0].status, 'SUCCESS')
    assert.strictEqual(caughtDiag.calls[1].status, 'FAILED')
    assert.isFalse(caughtDiag.calls[1].revertedByAncestor)

    // Case B: Parent calls childOk (succeeds), then calls childFail, branches on its CALL result
    // (ISZERO -> JUMPI 0x4c), and propagates empty revert
    const parentPropagated = await runContract(
      callChildCode(childOk, `50${callChildCode(childFail, '15604c57005b60006000fd')}`),
    )
    const propDiag = await node.debug.traceTransaction(parentPropagated.txid, {
      tracer: 'diagnostic',
    })
    assert.strictEqual(propDiag.status, 'FAILED')
    assert.strictEqual(propDiag.code, 'REVERT')
    assert.strictEqual(propDiag.failure?.scope, 'propagated_internal_call')
    assert.strictEqual(propDiag.failure?.location.depth, 2)
    assert.strictEqual(propDiag.failure?.location.contract, childFail)
    assert.strictEqual(propDiag.failure?.revert?.message, 'child boom')
    // childOk succeeded locally, but its ancestor reverted so its changes rolled back
    assert.strictEqual(propDiag.calls[1].to, childOk)
    assert.strictEqual(propDiag.calls[1].status, 'SUCCESS')
    assert.isTrue(propDiag.calls[1].revertedByAncestor)
    assert.strictEqual(propDiag.calls[2].to, childFail)
    assert.strictEqual(propDiag.calls[2].status, 'FAILED')

    // Read and discard the return size; branch on the original CALL flag.
    const savedFlag = await runContract(callChildCode(childFail, '3d5015602a57005b60006000fd'))
    const savedDiag = await node.debug.traceTransaction(savedFlag.txid, { tracer: 'diagnostic' })
    assert.strictEqual(savedDiag.failure?.scope, 'propagated_internal_call')

    const emptyCaller = TronWeb.address.toHex(
      utils.accounts.generateAccount().address.base58,
    ) as string
    const secondCall = callChildCode(childOk, '5060006000fd', 1)
    const shortCircuit = await runContract(callChildCode(childFail, `15602857005b${secondCall}`), {
      target: emptyCaller,
    })
    const shortDiag = await node.debug.traceTransaction(shortCircuit.txid, { tracer: 'diagnostic' })
    assert.lengthOf(shortDiag.calls, 2)
    assert.strictEqual(shortDiag.failure?.scope, 'transaction')
    assert.strictEqual(shortDiag.internalFailures[0]?.scope, 'caught_internal_call')

    // Case E: Parent discards CALL result (POP) and unconditionally executes empty REVERT:
    // whether the child succeeded or failed, failure attribution stays at top-level depth 1.
    const directOkTx = await runContract(callChildCode(childOk, '5060006000fd'))
    const directFailTx = await runContract(callChildCode(childFail, '5060006000fd'))
    const directOkDiag = await node.debug.traceTransaction(directOkTx.txid, {
      tracer: 'diagnostic',
    })
    const directFailDiag = await node.debug.traceTransaction(directFailTx.txid, {
      tracer: 'diagnostic',
    })
    assert.strictEqual(directOkDiag.code, 'REVERT')
    assert.strictEqual(directOkDiag.failure?.scope, 'transaction')
    assert.strictEqual(directOkDiag.failure?.location.depth, 1)
    assert.strictEqual(directFailDiag.code, 'REVERT')
    assert.strictEqual(directFailDiag.failure?.scope, 'transaction')
    assert.strictEqual(directFailDiag.failure?.location.depth, 1)
    assert.strictEqual(directFailDiag.failure?.location.opcode, 'REVERT')
    assert.isTrue(directFailDiag.hasInternalFailure)
    assert.strictEqual(directFailDiag.internalFailures[0].scope, 'caught_internal_call')

    // Case C: Parent ignores an earlier child STACK_TOO_SMALL, calls another child that succeeds,
    // and then performs its own empty REVERT -> must attribute to top-level REVERT, not STACK_TOO_SMALL.
    const childStackFail = TronWeb.address.toHex(
      utils.accounts.generateAccount().address.base58,
    ) as string
    await node.tre.setAccountCode(childStackFail, '50')
    const ignoredThenSelfRevert = await runContract(
      callChildCode(childStackFail, `50${callChildCode(childOk, '5060006000fd')}`),
    )
    const ignoredDiag = await node.debug.traceTransaction(ignoredThenSelfRevert.txid, {
      tracer: 'diagnostic',
    })
    assert.strictEqual(ignoredDiag.status, 'FAILED')
    assert.strictEqual(ignoredDiag.code, 'REVERT')
    assert.strictEqual(ignoredDiag.failure?.code, 'REVERT')
    assert.strictEqual(ignoredDiag.failure?.scope, 'transaction')
    assert.strictEqual(ignoredDiag.failure?.location.depth, 1)
    assert.strictEqual(ignoredDiag.failure?.location.opcode, 'REVERT')
    assert.isTrue(ignoredDiag.hasInternalFailure)
    assert.lengthOf(ignoredDiag.internalFailures, 1)
    assert.strictEqual(ignoredDiag.internalFailures[0].code, 'STACK_TOO_SMALL')
    assert.strictEqual(ignoredDiag.internalFailures[0].scope, 'caught_internal_call')
    assert.strictEqual(ignoredDiag.internalFailures[0].location.contract, childStackFail)
    assert.strictEqual(ignoredDiag.calls[1].status, 'FAILED')
    assert.strictEqual(ignoredDiag.calls[2].status, 'SUCCESS')
    assert.isTrue(ignoredDiag.calls[2].revertedByAncestor)

    // Case D: Parent immediately checks child status (ISZERO -> REVERT) after child STACK_TOO_SMALL
    // -> top-level code stays REVERT while scope identifies the propagated internal failure.
    // CALL pushes 0 on failure; 15 (ISZERO) -> 1; 6017 (PUSH1 0x17) -> 57 (JUMPI) -> 00 (STOP) -> 5b (JUMPDEST) 6000 6000 fd
    // Byte length of callChildCode(..., '') is 35 bytes (0x23), so JUMPDEST for failure path is at offset 0x23 + 5 = 0x28 (skip STOP)
    const immediatePropagate = await runContract(
      callChildCode(childStackFail, '15602857005b60006000fd'),
    )
    const immediateDiag = await node.debug.traceTransaction(immediatePropagate.txid, {
      tracer: 'diagnostic',
    })
    assert.strictEqual(immediateDiag.code, 'REVERT')
    assert.strictEqual(immediateDiag.failure?.code, 'REVERT')
    assert.strictEqual(immediateDiag.failure?.scope, 'propagated_internal_call')
    assert.strictEqual(immediateDiag.failure?.location.depth, 2)
    assert.strictEqual(immediateDiag.failure?.location.contract, childStackFail)
    assert.strictEqual(immediateDiag.internalFailures[0].code, 'STACK_TOO_SMALL')
    assert.strictEqual(immediateDiag.internalFailures[0].scope, 'propagated_internal_call')

    // Case F: Parent discards child result and independently constructs the same 4-byte error ->
    // attributed to parent (`transaction`), whereas explicit RETURNDATACOPY forwarding attributes to child.
    const childCustom = TronWeb.address.toHex(
      utils.accounts.generateAccount().address.base58,
    ) as string
    await node.tre.setAccountCode(childCustom, revertWithPayloadCode('cafebabe'))
    const independentCustom = await runContract(
      callChildCode(childCustom, `507fcafebabe${'0'.repeat(56)}60005260046000fd`),
    )
    const independentCustomDiag = await node.debug.traceTransaction(independentCustom.txid, {
      tracer: 'diagnostic',
    })
    assert.strictEqual(independentCustomDiag.code, 'REVERT')
    assert.strictEqual(independentCustomDiag.failure?.scope, 'transaction')
    assert.strictEqual(independentCustomDiag.failure?.location.depth, 1)
    assert.strictEqual(independentCustomDiag.failure?.revert?.selector, '0xcafebabe')
    assert.isTrue(independentCustomDiag.hasInternalFailure)
    assert.strictEqual(independentCustomDiag.internalFailures[0].scope, 'caught_internal_call')

    const forwardedCustom = await runContract(
      callChildCode(childCustom, '15602857005b3d600060003e3d6000fd'),
    )
    const forwardedCustomDiag = await node.debug.traceTransaction(forwardedCustom.txid, {
      tracer: 'diagnostic',
    })
    assert.strictEqual(forwardedCustomDiag.code, 'REVERT')
    assert.strictEqual(forwardedCustomDiag.failure?.scope, 'propagated_internal_call')
    assert.strictEqual(forwardedCustomDiag.failure?.location.depth, 2)
    assert.strictEqual(forwardedCustomDiag.failure?.location.contract, childCustom)
    assert.strictEqual(forwardedCustomDiag.failure?.revert?.selector, '0xcafebabe')

    // Case G: Parent branches via JUMPI on child result, then both paths converge on the same empty REVERT ->
    // stays attributed to parent regardless of child success/failure.
    const convergeSuffix = '15602d576001506031565b6002505b60006000fd'
    const convergeOk = await runContract(callChildCode(childOk, convergeSuffix))
    const convergeFail = await runContract(callChildCode(childFail, convergeSuffix))
    const convergeOkDiag = await node.debug.traceTransaction(convergeOk.txid, {
      tracer: 'diagnostic',
    })
    const convergeFailDiag = await node.debug.traceTransaction(convergeFail.txid, {
      tracer: 'diagnostic',
    })
    assert.strictEqual(convergeOkDiag.failure?.scope, 'transaction')
    assert.strictEqual(convergeOkDiag.failure?.location.depth, 1)
    assert.strictEqual(convergeFailDiag.failure?.scope, 'transaction')
    assert.strictEqual(convergeFailDiag.failure?.location.depth, 1)
    assert.isTrue(convergeFailDiag.hasInternalFailure)
    assert.strictEqual(convergeFailDiag.internalFailures[0].scope, 'caught_internal_call')

    // Case H: Failure-only branch takes > 32 steps before empty REVERT while success branch stops ->
    // still accurately attributes to propagated_internal_call.
    const longBranchSuffix = `15602857005b${'600150'.repeat(25)}60006000fd`
    const longBranchOk = await runContract(callChildCode(childOk, longBranchSuffix))
    const longBranchFail = await runContract(callChildCode(childFail, longBranchSuffix))
    const longBranchOkDiag = await node.debug.traceTransaction(longBranchOk.txid, {
      tracer: 'diagnostic',
    })
    const longBranchFailDiag = await node.debug.traceTransaction(longBranchFail.txid, {
      tracer: 'diagnostic',
    })
    assert.strictEqual(longBranchOkDiag.status, 'SUCCESS')
    assert.strictEqual(longBranchFailDiag.code, 'REVERT')
    assert.strictEqual(longBranchFailDiag.failure?.scope, 'propagated_internal_call')
    assert.strictEqual(longBranchFailDiag.failure?.location.depth, 2)
    assert.strictEqual(longBranchFailDiag.failure?.location.contract, childFail)
    assert.strictEqual(longBranchFailDiag.internalFailures[0].scope, 'propagated_internal_call')

    // Case I: Unvisited opposite branch hits another JUMPI (always-true -> same REVERT) ->
    // opposite CFG returns 'unknown', so attribution stays on parent for both childOk and childFail.
    const secondJumpiSuffix = '15602d576001602d57005b60006000fd'
    const secondJumpiOk = await runContract(callChildCode(childOk, secondJumpiSuffix))
    const secondJumpiFail = await runContract(callChildCode(childFail, secondJumpiSuffix))
    const secondJumpiOkDiag = await node.debug.traceTransaction(secondJumpiOk.txid, {
      tracer: 'diagnostic',
    })
    const secondJumpiFailDiag = await node.debug.traceTransaction(secondJumpiFail.txid, {
      tracer: 'diagnostic',
    })
    assert.strictEqual(secondJumpiOkDiag.failure?.scope, 'transaction')
    assert.strictEqual(secondJumpiOkDiag.failure?.location.depth, 1)
    assert.strictEqual(secondJumpiFailDiag.failure?.scope, 'transaction')
    assert.strictEqual(secondJumpiFailDiag.failure?.location.depth, 1)
    assert.isTrue(secondJumpiFailDiag.hasInternalFailure)
    assert.strictEqual(secondJumpiFailDiag.internalFailures[0].scope, 'caught_internal_call')

    // Case J1: Tail after JUMPI exceeds MAX_TAIL_PC_ENTRIES -> trace succeeds and keeps parent scope.
    const hugeTailSuffix = `15602857005b${'600150'.repeat(135)}60006000fd`
    const hugeTailFail = await runContract(callChildCode(childFail, hugeTailSuffix))
    const hugeTailFailDiag = await node.debug.traceTransaction(hugeTailFail.txid, {
      tracer: 'diagnostic',
    })
    assert.strictEqual(hugeTailFailDiag.code, 'REVERT')
    assert.strictEqual(hugeTailFailDiag.failure?.scope, 'transaction')
    assert.strictEqual(hugeTailFailDiag.failure?.location.depth, 1)
    assert.strictEqual(hugeTailFailDiag.internalFailures[0].scope, 'caught_internal_call')
  })

  it.each([
    { alternate: 'f3', expected: 'STACK_TOO_SMALL', scope: 'transaction' },
    { alternate: '5000', expected: 'STACK_TOO_SMALL', scope: 'transaction' },
    { alternate: '60006000f3', expected: 'SUCCESS', scope: 'propagated_internal_call' },
  ])(
    'checks whether the opposite path $alternate can exit',
    async ({ alternate, expected, scope }) => {
      const child = TronWeb.address.toHex(utils.accounts.generateAccount().address.base58) as string
      const call = callChildCode(child, '')
      const target = ((call.length + alternate.length) / 2 + 4).toString(16).padStart(2, '0')
      const parentCode = `${call}1560${target}57${alternate}5b60006000fd`

      await node.tre.setAccountCode(child, '00')
      const success = await runContract(parentCode)
      const control = await node.debug.traceTransaction(success.txid, { tracer: 'diagnostic' })
      assert.strictEqual(control.code, expected)

      await node.tre.setAccountCode(child, '60006000fd')
      const failed = await runContract(parentCode)
      const trace = await node.debug.traceTransaction(failed.txid, { tracer: 'diagnostic' })
      assert.strictEqual(trace.code, 'REVERT')
      assert.strictEqual(trace.failure?.scope, scope)
      assert.strictEqual(trace.failure?.location.depth, scope === 'transaction' ? 1 : 2)
    },
  )

  it('attributes precompile Energy and precompile flag accurately', async () => {
    // STATICCALL(gas=0xffff, to=0x04 identity, argsOffset=0, argsLen=0, retOffset=0, retLen=0), POP, STOP
    const { txid } = await runContract('6000600060006000600461fffffa5000')
    const diag = await node.debug.traceTransaction(txid, { tracer: 'diagnostic' })
    assert.strictEqual(diag.status, 'SUCCESS')
    assert.lengthOf(diag.calls, 2)
    assert.isTrue(diag.calls[1].precompile)
    assert.strictEqual(diag.calls[1].energyUsed, '15')
    assert.strictEqual(diag.energy.precompile, '15')
    assert.strictEqual(
      BigInt(diag.energy.execution) + BigInt(diag.energy.memory) + BigInt(diag.energy.precompile),
      BigInt(diag.energy.used),
    )
  })

  it('reports the second SSTORE PC when its dynamic gas calculation fails', async () => {
    const tx = await runContract('600160005555')
    const diagnostic = await node.debug.traceTransaction(tx.txid, { tracer: 'diagnostic' })
    assert.strictEqual(diagnostic.failure?.location.opcode, 'SSTORE')
    assert.strictEqual(diagnostic.failure?.location.pc, 5)
  })

  it.each([
    // MSTORE expands to two words. The following RETURNDATACOPY fails during gas calculation.
    { code: '60016000600060006020523e', opcode: 'RETURNDATACOPY', words: 2 },
    // The first MSTORE is paid. The second cannot pay for expanding to offset 1024.
    { code: '6000600052600061040052', opcode: 'MSTORE', words: 1 },
  ])('counts paid memory on $opcode out of energy', async ({ code, opcode, words }) => {
    const { txid } = await runContract(code, {
      feeLimit: 30 * node.config.chainParameters.energyFee,
    })
    const trace = await node.debug.traceTransaction(txid, { tracer: 'diagnostic' })
    assert.strictEqual(trace.code, 'OUT_OF_ENERGY')
    assert.strictEqual(trace.failure?.location.opcode, opcode)
    assert.strictEqual(trace.energy.memory, String(words * 3))
    assert.strictEqual(trace.metrics.peakMemoryBytes, words * 32)
    assert.strictEqual(BigInt(trace.energy.execution) + BigInt(trace.energy.memory), 30n)
  })

  it.each(['structLogger', 'diagnostic'] as const)(
    'checks the deadline after a step-free precompile (%s)',
    async (tracer) => {
      const identity = '41' + '04'.padStart(40, '0')
      const tx = await runContract('00', { target: identity })
      const vm = nodeCore(node).vm
      const originalCopy = vm.shallowCopy.bind(vm)
      let now = Date.now()
      let steps = 0
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
      const copy = vi.spyOn(vm, 'shallowCopy').mockImplementationOnce(async (...args) => {
        const replica = await originalCopy(...args)
        replica.tvm.events!.on('stepSummary', () => {
          steps++
        })
        replica.tvm.events!.on('afterMessage', () => {
          now += 100
        })
        return replica
      })
      try {
        await expect(node.debug.traceTransaction(tx.txid, { tracer, timeout: 10 })).rejects.toThrow(
          /trace execution timeout/,
        )
        assert.strictEqual(steps, 0)
      } finally {
        copy.mockRestore()
        clock.mockRestore()
      }
    },
  )

  it('publishes only storage slots retained by the transaction and its child frames', async () => {
    const child = TronWeb.address.toHex(utils.accounts.generateAccount().address.base58) as string
    await node.tre.setAccountCode(child, '600160005560006000fd')
    const core = nodeCore(node)
    const before = structuredClone(core.storageSlots)
    await runContract(callChildCode(child, '50600260015560006000fd'))
    assert.deepEqual(core.storageSlots, before)
    await runContract(callChildCode(child, '50600260015500'))
    assert.isFalse(core.storageSlots.has(child.slice(2).toLowerCase()))
    assert.strictEqual(core.storageSlots.get(receiver.slice(2).toLowerCase())?.size, 1)
  })

  it('diagnoses OUT_OF_ENERGY, BAD_JUMP_DESTINATION, ILLEGAL_OPERATION, STACK_TOO_SMALL, STATIC_STATE_CHANGE, and OUT_OF_TIME', async () => {
    // 1. OUT_OF_ENERGY on SSTORE (20000 Energy) with small fee_limit (fee_limit 100_000 sun => 1000 Energy at 100 sun/energy)
    const oogTx = await runContract('600160005500', { feeLimit: 100_000 })
    const oogDiag = await node.debug.traceTransaction(oogTx.txid, { tracer: 'diagnostic' })
    assert.strictEqual(oogDiag.status, 'FAILED')
    assert.strictEqual(oogDiag.code, 'OUT_OF_ENERGY')
    assert.strictEqual(oogDiag.failure?.category, 'OUT_OF_ENERGY')
    assert.strictEqual(oogDiag.failure?.location.opcode, 'SSTORE')
    assert.isDefined(oogDiag.failure?.detail)
    assert.isTrue(BigInt(oogDiag.energy.deficit ?? '0') > 0n)

    // 2. BAD_JUMP_DESTINATION: PUSH1 0x05, JUMP
    const jumpTx = await runContract('600556')
    const jumpDiag = await node.debug.traceTransaction(jumpTx.txid, { tracer: 'diagnostic' })
    assert.strictEqual(jumpDiag.code, 'BAD_JUMP_DESTINATION')
    assert.strictEqual(jumpDiag.failure?.location.opcode, 'JUMP')

    // 3. ILLEGAL_OPERATION: 0xfe (INVALID)
    const invalidOpTx = await runContract('fe')
    const invalidOpDiag = await node.debug.traceTransaction(invalidOpTx.txid, {
      tracer: 'diagnostic',
    })
    assert.strictEqual(invalidOpDiag.code, 'ILLEGAL_OPERATION')

    // 4. STACK_TOO_SMALL: POP on empty stack
    const stackTx = await runContract('50')
    const stackDiag = await node.debug.traceTransaction(stackTx.txid, { tracer: 'diagnostic' })
    assert.strictEqual(stackDiag.code, 'STACK_TOO_SMALL')
    assert.strictEqual(stackDiag.failure?.location.opcode, 'POP')

    // 5. STATIC_STATE_CHANGE: parent STATICCALLs child that executes SSTORE
    const childSstore = TronWeb.address.toHex(
      utils.accounts.generateAccount().address.base58,
    ) as string
    await node.tre.setAccountCode(childSstore, '600160005500')
    const staticParent = await runContract(
      `600060006000600073${childSstore.slice(-40)}61fffffa5000`,
    )
    const staticDiag = await node.debug.traceTransaction(staticParent.txid, {
      tracer: 'diagnostic',
    })
    assert.strictEqual(staticDiag.status, 'SUCCESS')
    assert.isTrue(staticDiag.hasInternalFailure)
    assert.strictEqual(staticDiag.internalFailures[0].code, 'STATIC_STATE_CHANGE')
    assert.strictEqual(staticDiag.internalFailures[0].location.opcode, 'SSTORE')
    assert.strictEqual(staticDiag.internalFailures[0].location.contract, childSstore)

    // 6. OUT_OF_TIME: nested SELFDESTRUCT to an already-selfdestructed beneficiary aborts whole transaction
    const beneficiaryA = TronWeb.address.toHex(
      utils.accounts.generateAccount().address.base58,
    ) as string
    const beneficiaryC = TronWeb.address.toHex(
      utils.accounts.generateAccount().address.base58,
    ) as string
    const killerB = TronWeb.address.toHex(utils.accounts.generateAccount().address.base58) as string
    const wrapper = TronWeb.address.toHex(utils.accounts.generateAccount().address.base58) as string
    await node.tre.setAccountCode(beneficiaryA, `73${beneficiaryC.slice(-40)}ff`)
    await node.tre.setAccountCode(killerB, `73${beneficiaryA.slice(-40)}ff`)
    await node.tre.setAccountCode(wrapper, callChildCode(killerB, '5000'))
    const ootTx = await runContract(
      callChildCode(beneficiaryA, `50${callChildCode(wrapper, '5000')}`),
    )
    const ootDiag = await node.debug.traceTransaction(ootTx.txid, { tracer: 'diagnostic' })
    assert.strictEqual(ootDiag.status, 'FAILED')
    assert.strictEqual(ootDiag.code, 'OUT_OF_TIME')
    assert.strictEqual(ootDiag.failure?.category, 'OUT_OF_TIME')
    assert.strictEqual(ootDiag.failure?.scope, 'whole_transaction_abort')
    assert.strictEqual(ootDiag.failure?.location.depth, 3)
    assert.strictEqual(ootDiag.metrics.failedInternalCalls, 2)
    assert.strictEqual(ootDiag.failure?.location.codeAddress, killerB)
    assert.strictEqual(ootDiag.failure?.location.contract, killerB)
    assert.strictEqual(ootDiag.failure?.location.opcode, 'SELFDESTRUCT')
    assert.include(ootDiag.failure?.detail ?? '', 'selfdestructed beneficiary')
    assert.isTrue(ootDiag.hasInternalFailure)
    // Sibling call that already completed keeps SUCCESS and is marked revertedByAncestor: true
    assert.strictEqual(ootDiag.calls[0].status, 'FAILED')
    assert.strictEqual(ootDiag.calls[0].errorCode, 'OUT_OF_TIME')
    assert.strictEqual(ootDiag.calls[0].energyUsed, ootDiag.energy.used)
    assert.strictEqual(ootDiag.calls[1].to, beneficiaryA)
    assert.strictEqual(ootDiag.calls[1].status, 'SUCCESS')
    assert.isUndefined(ootDiag.calls[1].errorCode)
    assert.isTrue(ootDiag.calls[1].revertedByAncestor)
    assert.strictEqual(ootDiag.calls[2].to, wrapper)
    assert.strictEqual(ootDiag.calls[3].to, killerB)
    assert.strictEqual(ootDiag.calls[3].status, 'FAILED')
    assert.strictEqual(ootDiag.calls[2].status, 'FAILED')
    assert.strictEqual(ootDiag.calls[2].errorCode, 'OUT_OF_TIME')
    assert.isTrue(ootDiag.calls[2].revertedByAncestor)
  })

  it('honors tracerConfig options and enforces diagnostic timeout', async () => {
    const child = TronWeb.address.toHex(utils.accounts.generateAccount().address.base58) as string
    await node.tre.setAccountCode(
      child,
      revertWithPayloadCode(encodeErrorStringHex('long error message')),
    )
    const { txid } = await runContract(callChildCode(child, '5000'))

    const noCalls = await node.debug.traceTransaction(txid, {
      tracer: 'diagnostic',
      tracerConfig: { includeCalls: false, maxReturnDataBytes: 12 },
    })
    assert.deepEqual(noCalls.calls, [])
    assert.isFalse(noCalls.callsTruncated)
    assert.isTrue(noCalls.hasInternalFailure)
    assert.strictEqual(noCalls.internalFailures[0].revert?.message, 'long error m')
    assert.isTrue(noCalls.internalFailures[0].revert?.truncated)

    const limitedCalls = await node.debug.traceTransaction(txid, {
      tracer: 'diagnostic',
      tracerConfig: { maxCallFrames: 1 },
    })
    assert.lengthOf(limitedCalls.calls, 1)
    assert.isTrue(limitedCalls.callsTruncated)

    // Infinite loop aborts cleanly on timeout even in diagnostic mode
    const loopTx = await runContract('60005b600101600256', { feeLimit: 10_000_000 })
    let timedOut = false
    try {
      await node.debug.traceTransaction(loopTx.txid, { tracer: 'diagnostic', timeout: 10 })
    } catch (error) {
      timedOut = /trace execution timeout/.test((error as Error).message)
    }
    assert.isTrue(timedOut)

    // Large maxReturnDataBytes reserves TraceBudget before decoding or copying return data
    const tightNode = await TronNode.create({ runtime: { maxTraceBytes: 64 * 1024 } })
    const tightProvider = new TronProvider(tightNode)
    const tightAccounts = await tightNode.admin.accounts()
    const tightOwner = TronWeb.address.toHex(
      TronWeb.address.fromPrivateKey(tightAccounts.privateKeys[0]) as string,
    )
    const tightContract = TronWeb.address.toHex(
      TronWeb.address.fromPrivateKey(tightAccounts.privateKeys[1]) as string,
    )
    await tightNode.tre.unlockedAccounts([tightOwner])
    // REVERT(0, 16384)
    await tightNode.tre.setAccountCode(tightContract, '6140006000fd')
    const builtBigRevert = await tightProvider.request({
      method: 'wallet/triggersmartcontract',
      params: {
        owner_address: tightOwner,
        contract_address: tightContract,
        data: '00',
        fee_limit: 100_000_000,
      },
    })
    const bigRevertTx = builtBigRevert.transaction!
    assert.isTrue(
      (await tightProvider.request({ method: 'wallet/broadcasttransaction', params: bigRevertTx }))
        .result,
    )
    const decodeSpy = vi.spyOn(diagnosticErrors, 'decodeRevertData')
    let budgetExceeded = false
    try {
      await tightNode.debug.traceTransaction(bigRevertTx.txID, {
        tracer: 'diagnostic',
        tracerConfig: { maxReturnDataBytes: 1_000_000 },
      })
    } catch (error) {
      budgetExceeded = /trace size limit exceeded/.test((error as Error).message)
    } finally {
      const calls = decodeSpy.mock.calls.length
      decodeSpy.mockRestore()
      assert.strictEqual(calls, 0)
    }
    assert.isTrue(budgetExceeded)

    // Case J2: When TraceBudget is constrained (65536-byte limit with prior revert budget usage),
    // longBranchSuffix (> remaining tail allowance) still traces cleanly and falls back to parent attribution.
    const tightTailNode = await TronNode.create({ runtime: { maxTraceBytes: 65536 } })
    const tightTailProvider = new TronProvider(tightTailNode)
    const tightTailAccounts = await tightTailNode.admin.accounts()
    const tightTailOwner = TronWeb.address.toHex(
      TronWeb.address.fromPrivateKey(tightTailAccounts.privateKeys[0]) as string,
    )
    const tightTailParent = TronWeb.address.toHex(
      TronWeb.address.fromPrivateKey(tightTailAccounts.privateKeys[1]) as string,
    )
    const tightTailFiller = TronWeb.address.toHex(
      utils.accounts.generateAccount().address.base58,
    ) as string
    const tightTailChild = TronWeb.address.toHex(
      utils.accounts.generateAccount().address.base58,
    ) as string
    await tightTailNode.tre.unlockedAccounts([tightTailOwner])
    // Consume most of the 64 KiB TraceBudget via a 7500-byte revert payload (60256 bytes reserved).
    await tightTailNode.tre.setAccountCode(tightTailFiller, '611d4c6000fd')
    await tightTailNode.tre.setAccountCode(
      tightTailChild,
      revertWithPayloadCode(encodeErrorStringHex('tight boom')),
    )
    await tightTailNode.tre.setAccountCode(
      tightTailParent,
      callChildCode(
        tightTailFiller,
        `50${callChildCode(tightTailChild, `15604c57005b${'600150'.repeat(25)}60006000fd`)}`,
      ),
    )
    const builtTightTail = await tightTailProvider.request({
      method: 'wallet/triggersmartcontract',
      params: {
        owner_address: tightTailOwner,
        contract_address: tightTailParent,
        data: '00',
        fee_limit: 100_000_000,
      },
    })
    const tightTailTx = builtTightTail.transaction!
    assert.isTrue(
      (
        await tightTailProvider.request({
          method: 'wallet/broadcasttransaction',
          params: tightTailTx,
        })
      ).result,
    )
    const tightTailDiag = await tightTailNode.debug.traceTransaction(tightTailTx.txID, {
      tracer: 'diagnostic',
      tracerConfig: { maxReturnDataBytes: 7500 },
    })
    assert.strictEqual(tightTailDiag.code, 'REVERT')
    assert.strictEqual(tightTailDiag.failure?.scope, 'transaction')
    assert.strictEqual(tightTailDiag.failure?.location.depth, 1)
    assert.strictEqual(tightTailDiag.internalFailures[1].scope, 'caught_internal_call')
  })
})
