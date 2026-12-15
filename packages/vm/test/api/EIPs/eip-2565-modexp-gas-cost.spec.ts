import { Common, TronMainnet } from '@tvmjs/common'
import { Address, createZeroAddress, hexToBytes } from '@tvmjs/util'
import { assert, describe, it } from 'vitest'

import { createVM } from '../../../src/index.ts'

// Arithmetic inputs/outputs retained from go-ethereum's EIP-2565 corpus:
// https://github.com/holiman/go-ethereum/blob/2c99023b68c573ba24a5b01db13e000bd9b82417/core/vm/testdata/precompiles/modexp_eip2565.json
// Charges below are source-derived from java-tron 5c449a18, not measured Java results.
import { eip2565Data } from '../testdata/eip-2565.ts'

const energy: Record<string, readonly [bigint, bigint]> = {
  eip_example1: [13056n, 4080n],
  eip_example2: [13056n, 4080n],
  'nagydani-1-square': [204n, 500n],
  'nagydani-1-qube': [204n, 500n],
  'nagydani-1-pow0x10001': [3276n, 2048n],
  'nagydani-2-square': [665n, 512n],
  'nagydani-2-qube': [665n, 512n],
  'nagydani-2-pow0x10001': [10649n, 8192n],
  'nagydani-3-square': [1894n, 2048n],
  'nagydani-3-qube': [1894n, 2048n],
  'nagydani-3-pow0x10001': [30310n, 32768n],
  'nagydani-4-square': [5580n, 8192n],
  'nagydani-4-qube': [5580n, 8192n],
  'nagydani-4-pow0x10001': [89292n, 131072n],
  'nagydani-5-square': [17868n, 32768n],
  'nagydani-5-qube': [17868n, 32768n],
  'nagydani-5-pow0x10001': [285900n, 524288n],
}

describe('TRON ModExp charges for retained arithmetic vectors', () => {
  it.each([false, true])('checks return values and exact Energy (Osaka: %s)', async (osaka) => {
    const common = new Common({ chain: TronMainnet, activatedProposals: osaka ? [96] : [] })
    const vm = await createVM({ common })
    assert.sameMembers(
      Object.keys(energy),
      eip2565Data.map(({ Name }) => Name),
    )
    for (const vector of eip2565Data) {
      const result = await vm.tvm.runCall({
        caller: createZeroAddress(),
        gasLimit: 0xffffffffffn,
        to: new Address(hexToBytes('0x0000000000000000000000000000000000000005')),
        data: hexToBytes(`0x${vector.Input}`),
      })
      assert.isUndefined(result.execResult.exceptionError, vector.Name)
      assert.strictEqual(
        result.execResult.executionGasUsed,
        energy[vector.Name][osaka ? 1 : 0],
        vector.Name,
      )
      assert.deepEqual(
        result.execResult.returnValue,
        hexToBytes(`0x${vector.Expected}`),
        vector.Name,
      )
    }
  })
})
