import { sha256 } from '@noble/hashes/sha2.js'
import type { Permission } from '@tvmjs/util'
import {
  Address,
  bigIntToBytes,
  bytesToHex,
  concatBytes,
  createDefaultTronPermissions,
  setLengthLeft,
} from '@tvmjs/util'

import { TronOutOfTimeError, TronPrecompileDecodeError, checkOutOfTime } from '../errors.ts'
import { OOGResult } from '../tvm.ts'
import type { ExecResult } from '../types.ts'
import { DataWord } from './dataWord.ts'
import type { PrecompileInput } from './types.ts'
import {
  convertToTronAddress,
  extractArrayLength,
  extractSigArray,
  isTronOsakaEnabled,
  isValidTronSignatureCalldata,
  recoverAddrBySign,
} from './util.ts'

export async function precompile0a(opts: PrecompileInput): Promise<ExecResult> {
  const rawData = opts.data
  const vm = opts._TVM

  const ENGERYPERSIGN = opts.common.param('validatemultisignGas')
  const MAX_SIZE = 5
  const cnt = Math.max(Math.floor((Math.floor(rawData.length / DataWord.WORD_SIZE) - 5) / 5), 0)
  const gasUsed = BigInt(cnt) * ENGERYPERSIGN

  if (isTronOsakaEnabled(opts) && !isValidTronSignatureCalldata(rawData, 5)) {
    return OOGResult(opts.gasLimit)
  }

  if (opts.gasLimit < gasUsed) {
    return OOGResult(opts.gasLimit)
  }
  let address: Address
  let permissionId: number
  let hash: Uint8Array
  let signatures: Uint8Array[]
  try {
    const words = DataWord.parseArray(rawData)

    const addr = words[0].getLast20Bytes()
    permissionId = words[1].intValueSafe()
    const data = words[2].data

    const tronAddr = convertToTronAddress(addr)
    // permission id must be 4 bytes
    const permissionIdBytes = setLengthLeft(bigIntToBytes(BigInt(permissionId)), 4)
    const combine = concatBytes(tronAddr, permissionIdBytes, data)

    hash = sha256(combine)

    const signaturesOffset = Math.floor(words[3].intValueSafe() / DataWord.WORD_SIZE)
    if (signaturesOffset >= words.length) {
      throw new RangeError('ABI array offset exceeds calldata bounds')
    }
    const signatureCount = extractArrayLength(words, signaturesOffset)
    if (signatureCount === 0 || signatureCount > MAX_SIZE) {
      return {
        executionGasUsed: gasUsed,
        returnValue: new Uint8Array(DataWord.WORD_SIZE),
      }
    }
    signatures = extractSigArray(words, signaturesOffset, signatureCount, rawData)
    address = new Address(addr)
  } catch {
    return {
      executionGasUsed: opts.gasLimit,
      returnValue: new Uint8Array(),
      exceptionError: new TronPrecompileDecodeError(),
    }
  }
  const account = await vm.stateManager.getAccount(address)

  if (account) {
    try {
      // AccountCapsule supplies an owner permission even for bare accounts
      // (including contracts), but never synthesizes an active/witness permission.
      const permission =
        account.getPermissionById(permissionId) ??
        (permissionId === 0 ? createDefaultTronPermissions(address.bytes)[0] : null)
      if (permission) {
        let totalWeight = 0n
        const executedSignList = new Set()
        const executedAddrList = new Set()
        for (const sign of signatures) {
          const signHexStr = bytesToHex(sign)
          if (executedSignList.has(signHexStr)) {
            continue
          }
          const recoveredAddr = recoverAddrBySign(sign, hash)
          if (executedAddrList.has(bytesToHex(recoveredAddr))) {
            // The same signer again under different signature bytes. Before
            // 4.7.1 java-tron counted its weight a second time.
            checkOutOfTime(opts.common, '4.7.1', 'CPU timeout for 0x0a executing')
          }

          const weight = getWeight(permission, recoveredAddr)
          if (weight === 0n) {
            return {
              executionGasUsed: gasUsed,
              returnValue: new Uint8Array(DataWord.WORD_SIZE),
            }
          }

          totalWeight = BigInt.asIntN(64, totalWeight + weight)
          executedAddrList.add(bytesToHex(recoveredAddr))
          executedSignList.add(signHexStr)
        }

        if (totalWeight >= BigInt(permission.threshold)) {
          const returnValue = new Uint8Array(DataWord.WORD_SIZE)
          returnValue[DataWord.WORD_SIZE - 1] = 1
          return {
            executionGasUsed: gasUsed,
            returnValue,
          }
        }
      }
    } catch (e) {
      if (e instanceof TronOutOfTimeError) throw e
    }
  }

  const returnData = new Uint8Array(DataWord.WORD_SIZE)

  return {
    executionGasUsed: gasUsed,
    returnValue: returnData,
  }
}

function getWeight(permission: Permission, address: Uint8Array) {
  const keys = permission.keys
  for (const key of keys) {
    if (DataWord.equalAddressByteArray(key.address, address)) {
      return BigInt(key.weight)
    }
  }
  return 0n
}
