import { Caches, MerkleStateManager } from '@tvmjs/statemanager'
import {
  bytesToBigInt,
  bytesToUnprefixedHex,
  createAccount,
  createAddressFromString,
  hexToBytes,
  tokenIdToKey,
  utf8ToBytes,
} from '@tvmjs/util'
import { TronWeb } from 'tronweb'
import { assert, describe, it, vi } from 'vitest'

import { nodeCore } from '../../src/core/nodeAccess.ts'
import { parseTronAddress, toTronHex } from '../../src/dialect/tron/address.ts'
import { genDeployAddress } from '../../src/dialect/tron/wallet/contractAdapter.ts'
import { TronNode } from '../../src/node.ts'
import { TronProvider } from '../../src/provider.ts'

const TOKEN = 99999n
const holder = createAddressFromString(`0x${'33'.repeat(20)}`)

describe('temporary execution token registries', () => {
  it.each([
    ['revert', false],
    ['revert', true],
    ['deposit', false],
    ['deposit', true],
  ] as const)(
    'discards actual constructor token and storage writes on %s, caches=%s',
    async (failure, cached) => {
      const node = await TronNode.create()
      const core = nodeCore(node)
      const state = core.stateManager
      state['_caches'] = cached ? new Caches() : undefined
      const { privateKeys } = await node.admin.accounts()
      const owner = parseTronAddress(TronWeb.address.fromPrivateKey(privateKeys[0]) as string)
      const txid = 'ef'.repeat(32)
      const deployAddress = genDeployAddress(toTronHex(owner), txid)
      const slot = new Uint8Array(32)
      const temporaryToken = TOKEN + 1n
      await state.putAccount(holder, createAccount({ asset: { [tokenIdToKey(TOKEN)]: 5n } }))
      await state.deleteAccount(holder)
      await state.putStorage(owner, slot, new Uint8Array([9]))
      await state.flush()
      const copy = core.vm.shallowCopy.bind(core.vm)
      let sawEffects = false
      let captureError: unknown
      const spy = vi.spyOn(core.vm, 'shallowCopy').mockImplementationOnce(async () => {
        const trial = await copy()
        trial.tvm.events!.on('step', (step, resolve) => {
          if (step.opcode.name !== (failure === 'revert' ? 'REVERT' : 'RETURN')) {
            resolve?.()
            return
          }
          // Inject an account discovery into the active constructor checkpoint,
          // so this exercises registry rollback rather than an absent-token check.
          void (async () => {
            await trial.stateManager.putAccount(
              holder,
              createAccount({ asset: { [tokenIdToKey(temporaryToken)]: 1n } }),
            )
            await trial.stateManager.putStorage(owner, slot, new Uint8Array([77]))
            assert.strictEqual(
              bytesToBigInt(await trial.stateManager.getStorage(deployAddress, slot)),
              1n,
            )
            assert.isTrue(await trial.stateManager.tokenIdExists(temporaryToken))
            sawEffects = true
          })()
            .catch((error: unknown) => {
              captureError = error
            })
            .finally(resolve)
        })
        return trial
      })
      try {
        const result = await core.execute({
          caller: owner,
          create: true,
          deployAddress,
          rootTransactionId: hexToBytes(`0x${txid}`),
          data: hexToBytes(`0x6001600055${failure === 'revert' ? '60006000fd' : '614e206000f3'}`),
          energyLimit: 100_000n,
        })
        if (captureError !== undefined) throw captureError
        assert.isTrue(sawEffects, 'constructor performed writes before failing')
        assert.isTrue(result.reverted)
        assert.isUndefined(await state.getAccount(deployAddress))
        assert.lengthOf(await state.getCode(deployAddress), 0)
        assert.lengthOf(await state.getStorage(deployAddress, slot), 0)
        assert.strictEqual(bytesToBigInt(await state.getStorage(owner, slot)), 9n)
        assert.isTrue(await state.tokenIdExists(TOKEN))
        assert.isFalse(await state.tokenIdExists(temporaryToken))
        assert.isUndefined(await state.getAccount(holder))
        await state.flush()
        const cold = new MerkleStateManager({ trie: state['_trie'].shallowCopy(false) })
        assert.isTrue(await cold.tokenIdExists(TOKEN))
        assert.isFalse(await cold.tokenIdExists(temporaryToken))
        assert.strictEqual(bytesToBigInt(await cold.getStorage(owner, slot)), 9n)
        assert.lengthOf(await cold.getStorage(deployAddress, slot), 0)
      } finally {
        spy.mockRestore()
      }
    },
  )

  it('preserves holderless IDs across actual deployments without scanning the account tree', async () => {
    const node = await TronNode.create()
    const core = nodeCore(node)
    const state = core.stateManager
    await state.putAccount(holder, createAccount({ asset: { [tokenIdToKey(TOKEN)]: 5n } }))
    await state.flush()
    await state.deleteAccount(holder)
    await state.flush()
    const scan = state['_scanTokenIdsForRoot'].bind(state)
    state['_scanTokenIdsForRoot'] = async () => {
      throw new Error('deployment must not scan accounts')
    }
    try {
      const { privateKeys } = await node.admin.accounts()
      const owner = TronWeb.address.fromPrivateKey(privateKeys[0]) as string
      await node.tre.unlockedAccounts([owner])
      const provider = new TronProvider(node)
      for (let index = 0; index < 2; index++) {
        const tx = await provider.request({
          method: 'wallet/deploycontract',
          params: {
            owner_address: owner,
            name: `Registry${index}`,
            bytecode: '600180600b6000396000f300',
            fee_limit: 100_000_000,
            consume_user_resource_percent: 100,
            origin_energy_limit: 1_000_000,
          },
        })
        if ('Error' in tx) throw new Error(tx.Error)
        const sent = await provider.request({ method: 'wallet/broadcasttransaction', params: tx })
        assert.isTrue(sent.result)
        const info = await provider.request({
          method: 'wallet/gettransactioninfobyid',
          params: { value: tx.txID },
        })
        assert.strictEqual(info.receipt?.result, 'SUCCESS')
        assert.isTrue(await state.tokenIdExists(TOKEN))
        assert.isUndefined(await state.getAccount(holder))
      }
      const cold = new MerkleStateManager({ trie: state['_trie'].shallowCopy(false) })
      assert.isTrue(await cold.tokenIdExists(TOKEN))
    } finally {
      state['_scanTokenIdsForRoot'] = scan
    }
  })

  it('does not add registry records during repeated constant calls, traces and pending previews', async () => {
    const node = await TronNode.create()
    const core = nodeCore(node)
    const provider = new TronProvider(node)
    const { privateKeys } = await node.admin.accounts()
    const [owner, receiver] = privateKeys.map(
      (key) => TronWeb.address.fromPrivateKey(key) as string,
    )
    await node.tre.unlockedAccounts([owner])
    await node.tre.setAccountCode(receiver, '60005000')
    const built = await provider.request({
      method: 'wallet/triggersmartcontract',
      params: {
        owner_address: owner,
        contract_address: receiver,
        data: '00',
        fee_limit: 10_000_000,
      },
    })
    const tx = built.transaction!
    assert.isTrue(
      (await provider.request({ method: 'wallet/broadcasttransaction', params: tx })).result,
    )
    await core.stateManager.flush()
    const backing = core.stateManager['_trie'].database().db as any
    const metadataPrefix = bytesToUnprefixedHex(utf8ToBytes('token-'))
    const keys = () =>
      Array.from(backing._database.keys() as Iterable<string>)
        .filter(
          (key) =>
            key.startsWith(metadataPrefix) ||
            (key.startsWith('74') && (key.length === 66 || key.length === 130)),
        )
        .sort()
    const before = keys()
    for (let index = 0; index < 10; index++) {
      const reply = await provider.request({
        method: 'wallet/triggerconstantcontract',
        params: {
          owner_address: owner,
          contract_address: receiver,
          data: '00',
        },
      })
      assert.isTrue(reply.result?.result)
      assert.isFalse((await node.debug.traceTransaction(tx.txID)).failed)
    }
    assert.deepEqual(keys(), before)
    await node.tre.blockTime(60)
    try {
      const pending = await provider.request({
        method: 'wallet/triggersmartcontract',
        params: {
          owner_address: owner,
          contract_address: receiver,
          data: '00',
          fee_limit: 10_000_000,
        },
      })
      assert.isTrue(
        (
          await provider.request({
            method: 'wallet/broadcasttransaction',
            params: pending.transaction!,
          })
        ).result,
      )
      assert.deepEqual(keys(), before)
    } finally {
      await node.tre.blockTime(0)
    }
  })
})
