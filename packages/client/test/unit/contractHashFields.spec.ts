import { hexToBytes } from '@tvmjs/util'
import { TronWeb } from 'tronweb'
import { assert, describe, it } from 'vitest'

import { accountsFromMnemonic, resolveConfig } from '../../src/config.ts'
import { nodeCore } from '../../src/core/nodeAccess.ts'
import { parseTronAddress, toTronHex } from '../../src/dialect/tron/address.ts'
import { adaptContract, genDeployAddress } from '../../src/dialect/tron/wallet/contractAdapter.ts'
import { contractRetOf, runtimeErrorText } from '../../src/dialect/tron/wallet/receipt.ts'
import { TronNode } from '../../src/node.ts'

import type { WriteParams } from '../../src/core/node.ts'
import type { SignedTronTx, TronContractJSON } from '../../src/dialect/tron/wallet/types.ts'

const INC_RUNTIME = '0x6000546001018060005560005260206000f3'
const INC_INITCODE = `0x601280600b6000396000f3${INC_RUNTIME.slice(2)}` as const
const ENERGY_LIMIT = 10_000_000n

async function deploy(forkVersion: string | undefined, contractHashFields: boolean) {
  const config = resolveConfig(
    forkVersion === undefined ? {} : { runtime: { common: { forkVersion } } },
  )
  const node = await TronNode.create(config)
  const owner = parseTronAddress(
    TronWeb.address.fromPrivateKey(accountsFromMnemonic(config.mnemonic)[0].privateKey) as string,
  )
  const txID = 'cd'.repeat(32)
  const deployAddress = genDeployAddress(toTronHex(owner), txID)
  const balanceBefore = await nodeCore(node).getBalance(owner)
  const result = await nodeCore(node).execute({
    caller: owner,
    to: owner,
    create: true,
    deployAddress,
    rootTransactionId: hexToBytes(`0x${txID}`),
    data: hexToBytes(INC_INITCODE),
    energyLimit: ENERGY_LIMIT,
    contractHashFields,
  })
  return { node, owner, deployAddress, balanceBefore, result }
}

describe('deploy request with contract hash fields', () => {
  it('fails the whole deploy and spends the full energy limit from 4.8.2.2', async () => {
    const { node, owner, deployAddress, balanceBefore, result } = await deploy(undefined, true)

    assert.isTrue(result.reverted)
    assert.strictEqual(contractRetOf(result), 'OUT_OF_TIME')
    assert.strictEqual(runtimeErrorText(result), 'CPU timeout for contract hash fields')
    assert.strictEqual(result.energyUsed, ENERGY_LIMIT)
    assert.isAbove(Number(result.energyFeeSun), 0)
    assert.strictEqual(await nodeCore(node).getBalance(owner), balanceBefore - result.energyFeeSun)
    assert.lengthOf(await nodeCore(node).getCode(deployAddress), 0)
    assert.isUndefined(await nodeCore(node).getAccount(deployAddress))
  })

  it('deploys normally before 4.8.2.2 or without the fields', async () => {
    for (const [forkVersion, fields] of [
      ['4.8.2.1', true],
      [undefined, false],
    ] as const) {
      const { node, deployAddress, result } = await deploy(forkVersion, fields)
      assert.isFalse(result.reverted, `${forkVersion} ${fields}`)
      assert.isBelow(Number(result.energyUsed), Number(ENERGY_LIMIT))
      assert.isAbove((await nodeCore(node).getCode(deployAddress)).length, 0)
    }
  })

  it('reads code_hash and trx_hash from the CreateSmartContract request', async () => {
    const config = resolveConfig()
    const node = await TronNode.create(config)
    const owner = TronWeb.address.toHex(
      TronWeb.address.fromPrivateKey(accountsFromMnemonic(config.mnemonic)[0].privateKey) as string,
    )
    const adapt = (extra: Record<string, string>) => {
      const contract = {
        type: 'CreateSmartContract',
        parameter: {
          value: {
            owner_address: owner,
            new_contract: {
              origin_address: owner,
              bytecode: INC_INITCODE.slice(2),
              origin_energy_limit: 1,
              ...extra,
            },
          },
        },
      } as unknown as TronContractJSON
      const tx = { txID: 'ef'.repeat(32), raw_data: {} } as unknown as SignedTronTx
      const adapted = adaptContract(nodeCore(node), contract, tx)
      assert.notProperty(adapted, 'error')
      return (adapted as { params: WriteParams }).params.contractHashFields
    }

    assert.isFalse(adapt({}))
    assert.isFalse(adapt({ code_hash: '', trx_hash: '' }))
    assert.isTrue(adapt({ code_hash: 'aa'.repeat(32) }))
    assert.isTrue(adapt({ trx_hash: 'bb'.repeat(32) }))
  })
})

describe('OUT_OF_TIME raised inside a contract call', () => {
  it('fails the transaction as a whole and bills the full energy limit', async () => {
    const config = resolveConfig()
    const node = await TronNode.create(config)
    const core = nodeCore(node)
    const owner = parseTronAddress(
      TronWeb.address.fromPrivateKey(accountsFromMnemonic(config.mnemonic)[0].privateKey) as string,
    )
    const [b, c, x, outer] = ['b0', 'c0', 'd0', 'f0'].map((byte) =>
      parseTronAddress(TronWeb.address.fromHex(`41${'00'.repeat(19)}${byte}`)),
    )
    const hex = (address: typeof b) => toTronHex(address).slice(2)
    const call = (target: typeof b) => `6000600060006000600073${hex(target)}5af150`
    await core.setCode(b, hexToBytes(`0x73${hex(c)}ff`))
    await core.setCode(x, hexToBytes(`0x73${hex(b)}ff`))
    // SSTORE 0 = 1, B self-destructs to C, then X self-destructs to the already destroyed B
    await core.setCode(outer, hexToBytes(`0x6001600055${call(b)}${call(x)}00`))

    const result = await core.execute({
      caller: owner,
      to: outer,
      data: new Uint8Array(),
      energyLimit: 1_000_000n,
    })

    assert.isTrue(result.reverted)
    assert.strictEqual(contractRetOf(result), 'OUT_OF_TIME')
    assert.strictEqual(
      runtimeErrorText(result),
      'CPU timeout for SELFDESTRUCT with selfdestructed beneficiary',
    )
    assert.strictEqual(result.energyUsed, 1_000_000n)
    assert.lengthOf(await core.storageEntries(outer), 0)
    assert.isAbove((await core.getCode(b)).length, 0)
  })
})
