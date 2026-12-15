import { rejects } from 'node:assert/strict'
import { createHash } from 'node:crypto'

import { bytesToHex, concatBytes, createAddressFromString, hexToBytes } from '@tvmjs/util'
import { TronWeb, utils } from 'tronweb'
import { assert, describe, it, vi } from 'vitest'

import { nodeCore } from '../../src/core/nodeAccess.ts'
import { DEFAULT_ACTIVE_OPERATIONS, permissionById } from '../../src/dialect/tron/permission.ts'
import { TronNode } from '../../src/node.ts'
import { TronProvider } from '../../src/provider.ts'
import { probeState } from '../stateProbe.ts'

import type { TronTransaction } from '../../src/rpc.ts'

// Forward to 0x0a, store its result in slot 0, and return the word unchanged.
const FORWARD = '36600060003760206000366000600a5afa5060005160005560206000f3'
const ZERO = '0'.repeat(64)
const ONE = '1'.padStart(64, '0')
const HASH = new Uint8Array(32).fill(7)
const hash = (data: Uint8Array) => new Uint8Array(createHash('sha256').update(data).digest())

function calldata(owner: string, id: number, keys: string[], duplicate = false): string {
  const idBytes = hexToBytes(`0x${id.toString(16).padStart(8, '0')}`)
  const digest = hash(concatBytes(hexToBytes(`0x${owner}`), idBytes, HASH))
  const signatures = keys.map((key) => {
    const signer = new utils.ethersUtils.SigningKey(`0x${key.replace(/^0x/, '')}`)
    return utils.ethersUtils.joinSignature(signer.sign(digest))
  })
  if (duplicate) signatures.push(signatures[0])
  return utils.abi
    .encodeParamsV2ByABI(
      {
        type: 'function',
        name: 'validateMultiSign',
        inputs: [
          { name: 'owner', type: 'address' },
          { name: 'id', type: 'uint256' },
          { name: 'hash', type: 'bytes32' },
          { name: 'signatures', type: 'bytes[]' },
        ],
      },
      [owner, id, bytesToHex(HASH), signatures],
    )
    .replace(/^0x/, '')
}

async function fixture(osaka = true) {
  const node = await TronNode.create({
    runtime: { common: { activatedProposals: osaka ? [65, 96] : [65] } },
  })
  const provider = new TronProvider(node)
  const { privateKeys: keys } = await node.admin.accounts()
  const addresses = keys.map((key) =>
    TronWeb.address.toHex(TronWeb.address.fromPrivateKey(key) as string),
  )
  const owner = addresses[0]
  const contract = addresses[3]
  const core = nodeCore(node)
  const ownerAddress = createAddressFromString(`0x${owner.slice(2)}`)
  await node.tre.setAccountCode(contract, FORWARD)
  const call = (data: string) =>
    provider.request({
      method: 'wallet/triggerconstantcontract',
      params: { owner_address: owner, contract_address: contract, data },
    })
  const send = (transaction: TronTransaction) =>
    provider.request({
      method: 'wallet/broadcasttransaction',
      params: utils.crypto.signTransaction(keys[0], transaction as never),
    })
  const update = async (threshold = 2n, weights = [1n, 1n]) => {
    const tx = await provider.request({
      method: 'wallet/accountpermissionupdate',
      params: {
        owner_address: owner,
        owner: {
          type: 0,
          permission_name: 'owner',
          threshold: 1n,
          keys: [{ address: owner, weight: 1n }],
        },
        actives: [
          {
            type: 2,
            permission_name: 'active',
            threshold,
            operations: DEFAULT_ACTIVE_OPERATIONS,
            keys: weights.map((weight, i) => ({ address: addresses[i + 1], weight })),
          },
        ],
      },
    })
    if (!('raw_data' in tx)) throw new Error(String(tx.Error))
    return tx
  }
  return {
    node,
    provider,
    core,
    keys,
    addresses,
    owner,
    ownerAddress,
    contract,
    call,
    send,
    update,
  }
}

describe('wallet permissions and 0x0a share root-bound Account state', () => {
  it('distinguishes missing accounts, new normal accounts and bare contracts', async () => {
    const f = await fixture()
    const fresh = utils.accounts.generateAccount()
    for (const id of [0, 2]) {
      assert.deepEqual(
        (await f.call(calldata(fresh.address.hex, id, [fresh.privateKey]))).constant_result,
        [ZERO],
      )
    }
    await f.node.tre.setAccountBalance(fresh.address.hex, 1n)
    for (const id of [0, 2]) {
      assert.deepEqual(
        (await f.call(calldata(fresh.address.hex, id, [fresh.privateKey]))).constant_result,
        [ONE],
      )
    }
    const contract = utils.accounts.generateAccount()
    await f.node.tre.setAccountCode(contract.address.hex, '00')
    const contractAddress = createAddressFromString(`0x${contract.address.hex.slice(2)}`)
    assert.strictEqual((await permissionById(f.core, contractAddress, 0))!.id, 0)
    assert.isUndefined(await permissionById(f.core, contractAddress, 2))
    assert.deepEqual(
      (await f.call(calldata(contract.address.hex, 0, [contract.privateKey]))).constant_result,
      [ONE],
    )
    assert.deepEqual(
      (await f.call(calldata(contract.address.hex, 2, [contract.privateKey]))).constant_result,
      [ZERO],
    )
  })

  it.each([false, true])(
    'validates defaults and exact int64 updates (Osaka: %s)',
    async (osaka) => {
      const f = await fixture(osaka)
      for (const id of [0, 2]) {
        assert.deepEqual((await f.call(calldata(f.owner, id, [f.keys[0]]))).constant_result, [ONE])
      }
      for (const id of [1, 3]) {
        assert.deepEqual((await f.call(calldata(f.owner, id, [f.keys[0]]))).constant_result, [ZERO])
      }
      const threshold = 9007199254740996n
      const tx = await f.update()
      assert.isTrue((await f.send(tx)).result)
      // The unsigned wallet builder intentionally caps integers at 2^53-1.
      // Exercise wider stored int64s at the state-writing boundary, without
      // sending them through TronWeb's number-based protobuf signer.
      await f.core.withWriteLock(() =>
        f.core.transact(async () => {
          const permissions = (await f.core.storedPermissionsOf(f.ownerAddress))!
          permissions[1].threshold = threshold
          permissions[1].keys[0].weight = threshold - 1n
          permissions[1].keys[1].weight = 1n
          await f.core.setPermissions(f.ownerAddress, permissions)
        }),
      )
      const account = await f.provider.request({
        method: 'wallet/getaccount',
        params: { address: f.owner },
      })
      assert.strictEqual(account.active_permission![0].threshold, threshold)
      const stored = (await f.core.stateManager.getAccount(f.ownerAddress))!.getPermissionById(2)!
      assert.strictEqual(stored.threshold, threshold)
      assert.strictEqual(stored.keys[0].weight, threshold - 1n)
      for (const [keys, expected, duplicate] of [
        [[f.keys[1]], ZERO, false],
        [[f.keys[1], f.keys[2]], ONE, false],
        [[f.keys[0]], ZERO, false],
        [[f.keys[1]], ZERO, true],
      ] as const) {
        assert.deepEqual(
          (await f.call(calldata(f.owner, 2, [...keys], duplicate))).constant_result,
          [expected],
        )
      }
      // Constant calls ran SSTORE on disposable copies, never the canonical contract.
      const contractAddress = createAddressFromString(`0x${f.contract.slice(2)}`)
      assert.isEmpty(await f.core.stateManager.getStorage(contractAddress, new Uint8Array(32)))
    },
  )

  it.each([0, 30])(
    'keeps pending updates isolated and historical trace stable, interval=%s',
    async (interval) => {
      const f = await fixture()
      await f.node.tre.blockTime(interval)
      try {
        const data = calldata(f.owner, 2, [f.keys[1], f.keys[2]])
        const update = await f.update()
        assert.isTrue((await f.send(update)).result)
        assert.deepEqual((await f.call(data)).constant_result, [interval === 0 ? ONE : ZERO])
        const callTx = await f.provider.request({
          method: 'wallet/triggersmartcontract',
          params: {
            owner_address: f.owner,
            contract_address: f.contract,
            data,
            fee_limit: 100_000_000,
          },
        })
        assert.isDefined(callTx.transaction)
        assert.isTrue((await f.send(callTx.transaction!)).result)
        if (interval > 0) await f.node.tre.mine()
        const info = await f.provider.request({
          method: 'wallet/gettransactioninfobyid',
          params: { value: callTx.transaction!.txID },
        })
        assert.strictEqual(info.receipt?.result, 'SUCCESS')
        assert.deepEqual(info.contractResult, [ONE])
        assert.deepEqual((await f.call(data)).constant_result, [ONE])
        // Change the live permission again. Replay must keep the one at execution.
        const replacement = await f.update(1n, [1n])
        assert.isTrue((await f.send(replacement)).result)
        if (interval > 0) await f.node.tre.mine()
        assert.deepEqual((await f.call(data)).constant_result, [ZERO])
        const trace = await f.node.debug.traceTransaction(callTx.transaction!.txID)
        assert.isFalse(trace.failed)
        assert.strictEqual(trace.returnValue, ONE)
        assert.strictEqual(BigInt(trace.gas), info.receipt!.energy_usage_total)
      } finally {
        await f.node.tre.blockTime(0)
      }
    },
  )

  it('restores permissions and all other state after failed block production, then retries', async () => {
    const f = await fixture()
    await f.node.tre.blockTime(30)
    try {
      const tx = await f.update()
      assert.isTrue((await f.send(tx)).result)
      const before = await probeState(f.node)
      const spy = vi
        .spyOn(f.core, 'sealBlock')
        .mockRejectedValueOnce(new Error('permission block fault'))
      try {
        await rejects(f.node.tre.mine(), /permission block fault/)
      } finally {
        spy.mockRestore()
      }
      assert.deepEqual(await probeState(f.node), before)
      const data = calldata(f.owner, 2, [f.keys[1], f.keys[2]])
      assert.deepEqual((await f.call(data)).constant_result, [ZERO])
      await f.node.tre.mine()
      assert.deepEqual((await f.call(data)).constant_result, [ONE])
    } finally {
      await f.node.tre.blockTime(0)
    }
  })

  it('uses the selected state root for wallet and precompile queries', async () => {
    const f = await fixture()
    const before = await f.core.stateManager.getStateRoot()
    assert.isTrue((await f.send(await f.update())).result)
    const after = await f.core.stateManager.getStateRoot()
    const data = calldata(f.owner, 2, [f.keys[1], f.keys[2]])
    for (const [root, expected] of [
      [before, ZERO],
      [after, ONE],
    ] as const) {
      await f.core.stateManager.setStateRoot(root)
      const permissions = await f.core.storedPermissionsOf(f.ownerAddress)
      assert.strictEqual(permissions![1].threshold, expected === ZERO ? 1n : 2n)
      assert.deepEqual((await f.call(data)).constant_result, [expected])
    }
  })
})
