import { createBlock } from '@tvmjs/block'
import { createBlockchain } from '@tvmjs/blockchain'
import { Common, Hardfork, TronMainnet, createCustomCommon } from '@tvmjs/common'
import { SIGNER_A, SIGNER_G } from '@tvmjs/testdata'
import { createTx } from '@tvmjs/tx'
import {
  bytesToHex,
  createAddressFromPrivateKey,
  createAddressFromString,
  hexToBytes,
} from '@tvmjs/util'
import { encodeFunctionData } from 'viem'
import { assert, describe, it } from 'vitest'

import { createVM, runTx } from '../../src/index.ts'

import type { AccountState, GenesisState } from '@tvmjs/common'
import type { PrefixedHexString } from '@tvmjs/util'

const storage: Array<[PrefixedHexString, PrefixedHexString]> = [
  [
    '0x0000000000000000000000000000000000000000000000000000000000000000',
    '0x0000000000000000000000000000000000000000000000000000000000000004',
  ],
]
const accountState: AccountState = [
  '0x0',
  '0x6080604052348015600f57600080fd5b506004361060285760003560e01c80632e64cec114602d575b600080fd5b60336047565b604051603e9190605d565b60405180910390f35b60008054905090565b6057816076565b82525050565b6000602082019050607060008301846050565b92915050565b600081905091905056fea2646970667358221220338001095242a334ada78025237955fa36b6f2f895ea7f297b69af72f8bc7fd164736f6c63430008070033',
  storage,
  '0x0',
]

/**
 * The bytecode of this contract state represents:
 * contract Storage {
 *     uint256 number = 4;
 *     function retrieve() public view returns (uint256){
 *         return number;
 *     }
 * }
 */

const contractAddress = '0x3651539F2E119a27c606cF0cB615410eCDaAE62a'
const genesisState: GenesisState = {
  [SIGNER_A.address.toString()]: '0x6d6172697573766477000000',
  [SIGNER_G.address.toString()]: '0x6d6172697573766477000000',
  [contractAddress]: accountState,
}

const common = new Common({
  chain: {
    ...TronMainnet,
    name: 'custom-state-fixture',
    chainId: 12345,
    // Explicit local metadata, independent of the imported account state.
    genesis: { gasLimit: 1000000, difficulty: 0, nonce: '0x0000000000000000', extraData: '0x' },
  },
})
const block = createBlock(
  {
    header: {
      gasLimit: 21_000,
    },
  },
  {
    common,
  },
)

describe('VM initialized with custom state', () => {
  it.each([
    { name: 'explicit zero', values: ['0x00'] },
    { name: 'full-width zero', values: [`0x${'00'.repeat(32)}`] },
    { name: 'nonzero followed by zero', values: ['0x01', '0x00'] },
  ] as const)('matches genesis roots for a slot containing $name', async ({ values }) => {
    const slot = '0x0000000000000000000000000000000000000000000000000000000000000001'
    const slots = [...storage]
    for (const value of values) slots.push([slot, value])
    const state: GenesisState = {
      ...genesisState,
      [contractAddress]: [accountState[0], accountState[1], slots, accountState[3]],
    }
    const baseline = await createBlockchain({ common, genesisState })
    const blockchain = await createBlockchain({ common, genesisState: state })
    const vm = await createVM({ common, blockchain })
    await vm.stateManager.generateCanonicalGenesis!(state)

    const root = blockchain.genesisBlock.header.stateRoot
    assert.deepEqual(root, await vm.stateManager.getStateRoot())
    assert.deepEqual(root, baseline.genesisBlock.header.stateRoot)
  })

  it('should transfer TRX from a preallocated account', async () => {
    const blockchain = await createBlockchain({ common, genesisState })
    const vm = await createVM({ blockchain, common })
    await vm.stateManager.generateCanonicalGenesis!(genesisState)

    const to = '0x00000000000000000000000000000000000000ff'
    const tx = createTx(
      {
        type: 0,
        to,
        value: '0x1',
        gasLimit: 21_000,
        gasPrice: 10,
      },
      {
        common,
      },
    ).sign(SIGNER_A.privateKey)
    const result = await runTx(vm, {
      tx,
      block,
    })
    const toAddress = createAddressFromString(to)
    const receiverAddress = await vm.stateManager.getAccount(toAddress)

    assert.strictEqual(result.totalGasSpent.toString(), '21000')
    assert.strictEqual(receiverAddress!.balance.toString(), '1')
  })

  it('should retrieve value from storage', async () => {
    const blockchain = await createBlockchain({ common, genesisState })
    const vm = await createVM({ blockchain, common })
    await vm.stateManager.generateCanonicalGenesis!(genesisState)
    const calldata = encodeFunctionData({
      abi: [
        { type: 'function', name: 'retrieve', inputs: [], outputs: [], stateMutability: 'view' },
      ],
      functionName: 'retrieve',
    })

    const callResult = await vm.tvm.runCall({
      to: createAddressFromString(contractAddress),
      data: hexToBytes(calldata as PrefixedHexString),
      caller: createAddressFromPrivateKey(SIGNER_A.privateKey),
    })

    const storage = genesisState[contractAddress][2]
    // Returned value should be 4, because we are trying to trigger the method `retrieve`
    // in the contract, which returns the variable stored in slot 0x00..00
    assert.strictEqual(bytesToHex(callResult.execResult.returnValue), storage?.[0][1])
  })

  it('preserves the TRON profile with the setHardfork execution option', async () => {
    const common = createCustomCommon({ name: 'custom-tron', chainId: 12345 }, TronMainnet)

    let vm = await createVM({ common, setHardfork: true })
    assert.strictEqual(vm['_setHardfork'], true, 'should set setHardfork option')

    vm = await createVM({ common, setHardfork: 5001 })
    assert.strictEqual(vm['_setHardfork'], 5001, 'should set setHardfork option')
    assert.strictEqual(vm.common.hardfork(), Hardfork.Tron)
    assert.throws(
      () => createCustomCommon({}, TronMainnet, { hardfork: Hardfork.Istanbul }),
      /not supported/,
    )
  })
})
