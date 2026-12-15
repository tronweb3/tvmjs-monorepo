/**
 * Example: lightweight transaction diagnostics via `debug_traceTransaction` (`tracer: 'diagnostic'`).
 *
 * Run from the repository root:
 *   npx tsx --conditions=typescript packages/client/examples/diagnoseTransaction.ts
 */
import {
  bigIntToBytes,
  bytesToHex,
  concatBytes,
  hexToBytes,
  setLengthLeft,
  setLengthRight,
} from '@tvmjs/util'
import { TronWeb, utils } from 'tronweb'

import { TronNode, TronProvider } from '../src/index.ts'

function encodeRevertError(message: string): string {
  const textBytes = new TextEncoder().encode(message)
  const paddedLength = Math.ceil(textBytes.length / 32) * 32
  const payload = concatBytes(
    hexToBytes('0x08c379a0'),
    setLengthLeft(bigIntToBytes(32n), 32),
    setLengthLeft(bigIntToBytes(BigInt(textBytes.length)), 32),
    setLengthRight(textBytes, paddedLength),
  )
  return bytesToHex(payload).slice(2)
}

function revertBytecode(payloadHex: string): string {
  const bytesLength = payloadHex.length / 2
  const chunks: string[] = []
  for (let offset = 0; offset < bytesLength; offset += 32) {
    const word = payloadHex.slice(offset * 2, (offset + 32) * 2).padEnd(64, '0')
    const offsetHex = offset.toString(16).padStart(2, '0')
    chunks.push(`7f${word}60${offsetHex}52`)
  }
  return `${chunks.join('')}60${bytesLength.toString(16).padStart(2, '0')}6000fd`
}

async function main(): Promise<void> {
  const node = await TronNode.create()
  const provider = new TronProvider(node)
  const accounts = await node.admin.accounts()
  const owner = TronWeb.address.toHex(
    TronWeb.address.fromPrivateKey(accounts.privateKeys[0]) as string,
  )
  const parent = TronWeb.address.toHex(
    TronWeb.address.fromPrivateKey(accounts.privateKeys[1]) as string,
  )
  const child = TronWeb.address.toHex(utils.accounts.generateAccount().address.base58) as string

  await node.tre.unlockedAccounts([owner])
  await node.tre.setAccountCode(child, revertBytecode(encodeRevertError('insufficient liquidity')))
  // Parent calls child, catches failure (POP) and still completes successfully.
  await node.tre.setAccountCode(parent, `6000600060006000600073${child.slice(-40)}61fffff15000`)

  const built = await provider.request({
    method: 'wallet/triggersmartcontract',
    params: {
      owner_address: owner,
      contract_address: parent,
      data: '00',
      fee_limit: 100_000_000,
    },
  })
  const tx = built.transaction!
  await provider.request({ method: 'wallet/broadcasttransaction', params: tx })

  // 1. Direct programmatic call with the lightweight diagnostic tracer
  const report = await node.debug.traceTransaction(tx.txID, {
    tracer: 'diagnostic',
    tracerConfig: { includeCalls: true },
  })

  // 2. Equivalent provider request (also works identically over HTTP POST /tre)
  const rpcReport = await provider.request({
    method: 'debug_traceTransaction',
    params: [`0x${tx.txID}`, { tracer: 'diagnostic' }],
  })

  process.stdout.write(
    `Provider & direct match: ${JSON.stringify(report) === JSON.stringify(rpcReport)}\n`,
  )
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
}

void main()
