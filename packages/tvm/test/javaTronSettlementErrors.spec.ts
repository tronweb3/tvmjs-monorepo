import { Common, TronMainnet, TronNile, TronShasta } from '@tvmjs/common'
import { Caches, MerkleStateManager, SimpleStateManager } from '@tvmjs/statemanager'
import { Account, createAddressFromString, hexToBytes } from '@tvmjs/util'
import { assert, describe, it } from 'vitest'

import captured from '../../client/test/testdata/javaTronSettlement.json' with { type: 'json' }
import inputs from '../../client/test/testdata/javaTronSettlementInputs.json' with { type: 'json' }
import { TVMError, createTVM } from '../src/index.ts'

for (const chain of [TronMainnet, TronNile, TronShasta]) {
  for (const cached of [false, true]) {
    describe(`Java opcode Energy errors ${chain.name} / cached=${cached}`, () => {
      for (const [index, vector] of inputs.cases.entries()) {
        const expected = captured.cases[index]
        if (expected.result !== 'OUT_OF_ENERGY') continue
        it(vector.name, async () => {
          const common = new Common({ chain, activatedProposals: vector.p97 ? [97] : [] })
          const state = cached
            ? new MerkleStateManager({ common, caches: new Caches(), prefixStorageTrieKeys: true })
            : new SimpleStateManager({ common })
          const caller = createAddressFromString(`0x${inputs.context.caller.slice(2)}`)
          const target = createAddressFromString(`0x${inputs.context.contract.slice(2)}`)
          await state.putAccount(caller, new Account(0n, BigInt(vector.callerBalance)))
          await state.putCode(target, hexToBytes(`0x${vector.code}`))
          const tvm = await createTVM({ common, stateManager: state })
          // Receipt records the full effective budget on opcode Energy exhaustion.
          const result = await tvm.runCall({
            caller,
            to: target,
            value: BigInt(vector.value),
            gasLimit: BigInt(expected.energy),
          })
          assert.strictEqual(
            result.execResult.exceptionError?.error,
            TVMError.errorMessages.OUT_OF_GAS,
          )
          assert.strictEqual(result.execResult.exceptionError?.detail, expected.message)
          assert.strictEqual(result.execResult.executionGasUsed, BigInt(expected.energy))
          assert.isEmpty(result.execResult.logs ?? [])
          assert.isEmpty(await state.getStorage(target, new Uint8Array(32)))
          assert.strictEqual(
            (await state.getAccount(caller))!.balance,
            BigInt(vector.callerBalance),
          )
        })
      }
    })
  }
}
