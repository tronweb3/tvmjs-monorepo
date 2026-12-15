import { hexToBytes } from '@tvmjs/util'
import { assert, describe, it } from 'vitest'

import { decodeContractName } from '../../src/dialect/tron/wallet/contractName.ts'

describe('Java UTF-8 contract-name projection', () => {
  it.each([
    { hex: '', text: '' },
    { hex: 'efbbbf61', text: '\ufeffa' },
    { hex: 'e4b8adf09f9880', text: '中😀' },
    { hex: '80ff', text: '\ufffd\ufffd' },
    { hex: 'c261', text: '\ufffda' },
    { hex: 'e282', text: '\ufffd' },
    { hex: 'f09f98', text: '\ufffd' },
    { hex: 'eda080', text: '\ufffd' },
    { hex: 'edbfbf', text: '\ufffd' },
    { hex: 'eda0', text: '\ufffd' },
    { hex: 'eda061', text: '\ufffda' },
    { hex: 'eda080edb080', text: '\ufffd\ufffd' },
    { hex: 'e08080', text: '\ufffd\ufffd\ufffd' },
    { hex: 'c0af', text: '\ufffd\ufffd' },
    { hex: 'f4908080', text: '\ufffd\ufffd\ufffd\ufffd' },
    { hex: '610062', text: 'a\u0000b' },
  ])('projects $hex without dropping or combining invalid bytes', ({ hex, text }) => {
    assert.strictEqual(decodeContractName(hexToBytes(`0x${hex}`)), text)
  })
})
