import { TVMError } from '@tvmjs/tvm'
import { bigIntToBytes, concatBytes, hexToBytes, setLengthLeft, setLengthRight } from '@tvmjs/util'
import { describe, expect, it } from 'vitest'

import {
  classifyTVMError,
  decodeRevertData,
  extractEnergyDeficit,
} from '../../src/development/diagnosticErrors.ts'

function encodeErrorString(message: string): Uint8Array {
  const selector = hexToBytes('0x08c379a0')
  const offset = setLengthLeft(bigIntToBytes(32n), 32)
  const textBytes = new TextEncoder().encode(message)
  const length = setLengthLeft(bigIntToBytes(BigInt(textBytes.length)), 32)
  const paddedLength = Math.ceil(textBytes.length / 32) * 32
  const body = setLengthRight(textBytes, paddedLength)
  return concatBytes(selector, offset, length, body)
}

function encodePanic(code: bigint): Uint8Array {
  return concatBytes(hexToBytes('0x4e487b71'), setLengthLeft(bigIntToBytes(code), 32))
}

describe('diagnostic error decoders', () => {
  it('decodes empty and short raw revert payloads', () => {
    expect(decodeRevertData(new Uint8Array())).toEqual({
      kind: 'Empty',
      message: 'Execution reverted without reason data',
      rawData: '0x',
      truncated: false,
    })
    expect(decodeRevertData(hexToBytes('0xdead'))).toEqual({
      kind: 'Raw',
      message: 'Execution reverted with raw data (2 bytes)',
      rawData: '0xdead',
      truncated: false,
    })
  })

  it('decodes standard Error(string) payloads including UTF-8 text', () => {
    const encoded = encodeErrorString('TRC20: transfer amount exceeds balance (余额不足)')
    const decoded = decodeRevertData(encoded)
    expect(decoded.kind).toBe('Error')
    expect(decoded.selector).toBe('0x08c379a0')
    expect(decoded.signature).toBe('Error(string)')
    expect(decoded.message).toBe('TRC20: transfer amount exceeds balance (余额不足)')
    expect(decoded.truncated).toBe(false)

    const emptyMsg = decodeRevertData(encodeErrorString(''))
    expect(emptyMsg.kind).toBe('Error')
    expect(emptyMsg.message).toBe('')
  })

  it('decodes Solidity Panic(uint256) codes and unknown panic codes', () => {
    const overflow = decodeRevertData(encodePanic(0x11n))
    expect(overflow).toMatchObject({
      kind: 'Panic',
      selector: '0x4e487b71',
      signature: 'Panic(uint256)',
      panicCode: '0x11',
      panicReason: 'Arithmetic underflow or overflow',
      truncated: false,
    })
    expect(overflow.message).toContain('0x11')

    const divZero = decodeRevertData(encodePanic(0x12n))
    expect(divZero.panicCode).toBe('0x12')
    expect(divZero.panicReason).toBe('Division or modulo by zero')

    const customPanic = decodeRevertData(encodePanic(0x99n))
    expect(customPanic.kind).toBe('Panic')
    expect(customPanic.panicCode).toBe('0x99')
    expect(customPanic.panicReason).toBeUndefined()
    expect(customPanic.message).toBe('Panic(0x99)')
  })

  it('decodes custom errors and falls back gracefully on malformed Error(string)', () => {
    const customPayload = concatBytes(
      hexToBytes('0xaabbccdd'),
      setLengthLeft(bigIntToBytes(42n), 32),
    )
    const custom = decodeRevertData(customPayload)
    expect(custom.kind).toBe('CustomError')
    expect(custom.selector).toBe('0xaabbccdd')
    expect(custom.argumentsData).toBe(`0x${'0'.repeat(62)}2a`)
    expect(custom.message).toBe('Custom error 0xaabbccdd')

    // Malformed Error(string) with invalid UTF-8 bytes falls back cleanly
    const malformed = concatBytes(
      hexToBytes('0x08c379a0'),
      setLengthLeft(bigIntToBytes(32n), 32),
      setLengthLeft(bigIntToBytes(2n), 32),
      setLengthRight(new Uint8Array([0x61, 0xff]), 32),
    )
    const fallback = decodeRevertData(malformed)
    expect(fallback.kind).toBe('CustomError')
    expect(fallback.selector).toBe('0x08c379a0')
    for (const limit of [0, 1, 2]) {
      expect(decodeRevertData(malformed, limit).kind).toBe('CustomError')
    }
  })

  it('caps captured revert bytes and Error(string) text according to maxReturnDataBytes', () => {
    const encoded = encodeErrorString('a'.repeat(128))
    const decoded = decodeRevertData(encoded, 16)
    expect(decoded.kind).toBe('Error')
    expect(decoded.message).toBe('a'.repeat(16))
    expect(decoded.truncated).toBe(true)
    expect(decoded.rawData.length).toBe(2 + 32)

    // Multi-byte UTF-8 trimming never splits a character boundary
    const utf8 = decodeRevertData(encodeErrorString('你好世界'), 7)
    expect(utf8.kind).toBe('Error')
    expect(utf8.message).toBe('你好')
    expect(utf8.truncated).toBe(true)

    // Zero byte budget suppresses message text as well
    const zeroBudget = decodeRevertData(encodeErrorString('secret'), 0)
    expect(zeroBudget.kind).toBe('Error')
    expect(zeroBudget.message).toBe('')
    expect(zeroBudget.rawData).toBe('0x')
    expect(zeroBudget.truncated).toBe(true)
  })

  it('classifies TVM exceptions and extracts Energy deficits', () => {
    expect(classifyTVMError(new TVMError(TVMError.errorMessages.REVERT)).code).toBe('REVERT')
    expect(classifyTVMError(new TVMError(TVMError.errorMessages.OUT_OF_GAS)).code).toBe(
      'OUT_OF_ENERGY',
    )
    expect(classifyTVMError(new TVMError(TVMError.errorMessages.OUT_OF_TIME)).code).toBe(
      'OUT_OF_TIME',
    )
    expect(classifyTVMError(new TVMError(TVMError.errorMessages.INVALID_JUMP)).code).toBe(
      'BAD_JUMP_DESTINATION',
    )
    expect(classifyTVMError(new TVMError(TVMError.errorMessages.STATIC_STATE_CHANGE)).code).toBe(
      'STATIC_STATE_CHANGE',
    )
    expect(classifyTVMError(new TVMError(TVMError.errorMessages.STACK_UNDERFLOW)).code).toBe(
      'STACK_TOO_SMALL',
    )
    expect(classifyTVMError(new TVMError(TVMError.errorMessages.STACK_OVERFLOW)).code).toBe(
      'STACK_TOO_LARGE',
    )
    expect(classifyTVMError(new TVMError(TVMError.errorMessages.INVALID_OPCODE)).code).toBe(
      'ILLEGAL_OPERATION',
    )

    expect(
      extractEnergyDeficit(
        "Not enough energy for 'SSTORE' operation executing: curInvokeEnergyLimit[1000], curOpEnergy[20000], usedEnergy[100]",
      ),
    ).toBe('19100')
    expect(extractEnergyDeficit(undefined, { gasLeft: 50n, opcodeCost: 5000n })).toBe('4950')
    expect(extractEnergyDeficit(undefined, { gasLeft: 500n, opcodeCost: 100n })).toBeUndefined()
  })
})
