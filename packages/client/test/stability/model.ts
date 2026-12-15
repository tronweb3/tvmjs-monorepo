import { Account, bytesToHex, createAddressFromString, hexToBytes } from '@tvmjs/util'
import { TronWeb, utils } from 'tronweb'

import { Clock } from '../../src/core/clock.ts'
import { nodeCore } from '../../src/core/nodeAccess.ts'
import { TronProvider } from '../../src/provider.ts'
import { createNode } from '../createNode.ts'
import contracts from './contracts.json' with { type: 'json' }

import type { NodeCore } from '../../src/core/node.ts'
import type { SignedTronTx } from '../../src/dialect/tron/wallet/types.ts'

export const NOW = 1_800_000_000_000
export const PRIVATE_KEYS = ['2', '3'].map((key) => key.padStart(64, '0'))
export const OWNERS = PRIVATE_KEYS.map((key) =>
  TronWeb.address.toHex(TronWeb.address.fromPrivateKey(key) as string),
)
export const TOKEN_A = `41${'101'.padStart(40, '0')}`
export const TOKEN_B = `41${'102'.padStart(40, '0')}`
export const ROUTER = `41${'103'.padStart(40, '0')}`
export const FAILURES = [
  '600160005560006000fd',
  '6001600055',
  '600156',
  '5b6001600056',
  '64ffffffffff6000fd',
]
export const FAILURE_ADDRESSES = FAILURES.map(
  (_, i) => `41${(0x110 + i).toString(16).padStart(40, '0')}`,
)
export const address = (hex: string) => createAddressFromString(`0x${hex.slice(2)}`)
export const evmAddress = (hex: string) => `0x${hex.slice(2)}`
const token = new utils.ethersUtils.Interface(contracts.contracts.SoakToken.abi)
const router = new utils.ethersUtils.Interface(contracts.contracts.SoakRouter.abi)
export const data = (method: string, args: unknown[] = [], pool = false) =>
  (pool ? router : token).encodeFunctionData(method, args).slice(2)
export type Category = 'native' | 'contract' | 'failure' | 'debug'
export interface Operation {
  category: Category
  method: string
  params: unknown
  tx?: SignedTronTx
  expected?: string
}

export function sign(raw: SignedTronTx['raw_data'], owner = 0): SignedTronTx {
  const tx = { txID: '', raw_data_hex: '', raw_data: raw }
  const packet = utils.transaction.txJsonToPb(tx as never)
  const txID = utils.ethersUtils.sha256(packet.getRawData()!.serializeBinary()).slice(2)
  return {
    ...tx,
    txID,
    raw_data_hex: utils.transaction.txPbToRawDataHex(packet).replace(/^0x/, ''),
    signature: utils.crypto.signTransaction(PRIVATE_KEYS[owner], { txID }).signature,
  }
}

export async function fixture() {
  const node = await createNode(
    {
      accounts: PRIVATE_KEYS.map((privateKey) => ({ privateKey, balance: '9000000000000000' })),
      chainParameters: { witnessPayPerBlock: 0, witness127PayPerBlock: 0 },
      runtime: { common: { activatedProposals: [65, 96, 97, 99] } },
    },
    new Clock(() => NOW),
  )
  const core = nodeCore(node),
    provider = new TronProvider(node)
  for (const [hex, code] of [
    [TOKEN_A, contracts.contracts.SoakToken.runtime],
    [TOKEN_B, contracts.contracts.SoakToken.runtime],
    [ROUTER, contracts.contracts.SoakRouter.runtime],
    ...FAILURE_ADDRESSES.map((hex, i) => [hex, FAILURES[i]]),
  ])
    await core.setCode(address(hex), hexToBytes(`0x${code}`))
  const asset = core.assets.create({
    ownerKey: OWNERS[0].slice(2),
    name: 'Soak',
    abbr: 'S',
    totalSupply: 2_000_000_000n,
    trxNum: 1,
    num: 1,
    precision: 0,
    startTime: 0n,
    endTime: BigInt(NOW + 86400000),
    order: 0n,
    voteScore: 0,
    description: '',
    url: '',
    freeAssetNetLimit: 0,
    publicFreeAssetNetLimit: 0,
    publicFreeAssetNetUsage: 0,
    publicLatestFreeNetTime: 0,
  })
  if (typeof asset === 'string') throw new Error(asset)
  for (const hex of OWNERS) {
    const account = (await core.getAccount(address(hex))) ?? new Account()
    account.asset = { [asset.id]: 1_000_000_000n }
    await core.stateManager.putAccount(address(hex), account)
  }
  for (const to of [TOKEN_A, TOKEN_B]) {
    for (const owner of OWNERS)
      await core.execute({
        caller: address(OWNERS[0]),
        to: address(to),
        data: hexToBytes(`0x${data('mint', [evmAddress(owner), 10n ** 18n])}`),
        energyLimit: 1_000_000n,
      })
    await core.execute({
      caller: address(OWNERS[0]),
      to: address(to),
      data: hexToBytes(`0x${data('mint', [evmAddress(ROUTER), 10n ** 18n])}`),
      energyLimit: 1_000_000n,
    })
  }
  for (const owner of OWNERS)
    await core.execute({
      caller: address(owner),
      to: address(TOKEN_A),
      data: hexToBytes(`0x${data('approve', [evmAddress(ROUTER), (1n << 256n) - 1n])}`),
      energyLimit: 1_000_000n,
    })
  await core.stateManager.flush()
  return { node, core, provider }
}

/** Bounded snapshot payload; compare roots plus all mutable non-trie ledgers. */
export async function snapshot(core: NodeCore) {
  const head = core.head()
  const trie = core.stateManager['_trie']
  const db = trie.database().db as unknown as { _database?: Map<unknown, unknown> }
  return {
    root: bytesToHex(await core.stateManager.getStateRoot()),
    head: { number: String(head.number), blockID: head.blockID },
    transactions: core.txs.size,
    pending: core.pendingSize(),
    records: core.accountRecordEntries(),
    assets: core.assets.list(),
    burned: core.burnedSun,
    pool: core.feePoolSun,
    voterReward: core.feePoolVoterRewardSun,
    shared: core['publicBandwidth'],
    adaptive: core['adaptiveEnergy'],
    dbEntries: db._database?.size ?? null,
  }
}
export const json = (value: unknown) =>
  JSON.stringify(value, (_key, entry) => (typeof entry === 'bigint' ? entry.toString() : entry))

export function operation(
  sequence: number,
  head: { number: string; blockID: string },
  traceID?: string,
): Operation {
  const slot = sequence % 100,
    owner = sequence % 2
  const category: Category =
    slot < 40 ? 'native' : slot < 70 ? 'contract' : slot < 85 ? 'failure' : 'debug'
  if (category === 'debug')
    return traceID !== undefined && sequence % 3 !== 0
      ? {
          category,
          method: 'debug_traceTransaction',
          params: [`0x${traceID}`, { tracer: 'diagnostic' }],
        }
      : {
          category,
          method: 'wallet/triggerconstantcontract',
          params: {
            owner_address: OWNERS[owner],
            contract_address: TOKEN_A,
            data: data('balanceOf', [evmAddress(OWNERS[owner])]),
            fee_limit: 100000000,
          },
        }
  let type = 'TriggerSmartContract',
    value: Record<string, unknown>,
    feeLimit = 100000000,
    expected = 'SUCCESS'
  if (category === 'native') {
    type = sequence % 4 < 2 ? 'TransferContract' : 'TransferAssetContract'
    value = {
      owner_address: OWNERS[owner],
      to_address: OWNERS[1 - owner],
      amount: 1,
      ...(type === 'TransferAssetContract' ? { asset_name: '31303030303031' } : {}),
    }
  } else if (category === 'contract') {
    const choice = sequence % 5
    value = {
      owner_address: OWNERS[owner],
      contract_address: choice > 2 ? ROUTER : TOKEN_A,
      data:
        choice === 0
          ? data('mint', [evmAddress(OWNERS[owner]), 10])
          : choice === 1
            ? data('approve', [evmAddress(ROUTER), (1n << 256n) - 1n])
            : choice === 2
              ? data('transfer', [evmAddress(OWNERS[1 - owner]), 1])
              : choice === 3
                ? data('swap', [1000], true)
                : data('writeMany', [sequence], true),
    }
  } else {
    const choice = sequence % 6
    value = {
      owner_address: OWNERS[owner],
      contract_address: choice === 5 ? ROUTER : FAILURE_ADDRESSES[choice],
      data: choice === 5 ? data('deepRevert', [8], true) : '',
    }
    expected = [
      'REVERT',
      'OUT_OF_ENERGY',
      'BAD_JUMP_DESTINATION',
      'STACK_TOO_LARGE',
      'OUT_OF_ENERGY',
      'REVERT',
    ][choice]
    if ([1, 3, 4].includes(choice)) feeLimit = choice === 3 ? 2000000 : 10000
  }
  const tx = sign(
    {
      ref_block_bytes: BigInt(head.number).toString(16).padStart(4, '0').slice(-4),
      ref_block_hash: head.blockID.slice(16, 32),
      timestamp: NOW + sequence + 1,
      expiration: NOW + 86400000,
      contract: [{ type, parameter: { type_url: `type.googleapis.com/protocol.${type}`, value } }],
      ...(type === 'TriggerSmartContract' ? { fee_limit: feeLimit } : {}),
    },
    owner,
  )
  return { category, method: 'wallet/broadcasttransaction', params: tx, tx, expected }
}
