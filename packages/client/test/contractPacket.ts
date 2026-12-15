import { bytesToHex, concatBytes, hexToBytes } from '@tvmjs/util'
import { utils } from 'tronweb'

import type { SignedTronTx } from '../src/dialect/tron/wallet/types.ts'

const varint = (value: number): Uint8Array => {
  const bytes: number[] = []
  for (; value > 127; value = Math.floor(value / 128)) bytes.push((value & 127) | 128)
  return Uint8Array.from([...bytes, value])
}
export const field = (id: number, bytes: Uint8Array) =>
  concatBytes(varint(id * 8 + 2), varint(bytes.length), bytes)

interface TransactionPb {
  getRawData(): {
    serializeBinary(): Uint8Array
    getContractList(): {
      getParameter(): { getValue_asU8(): Uint8Array; setValue(value: Uint8Array): void }
    }[]
  }
  addSignature(value: Uint8Array): void
  serializeBinary(): Uint8Array
}

export function packetFor(
  unsigned: SignedTronTx,
  privateKey: string,
  nameFields: Uint8Array[],
  trailingFields = new Uint8Array(),
) {
  const packet = utils.transaction.txJsonToPb(unsigned as never) as unknown as TransactionPb
  const raw = packet.getRawData()
  const parameter = raw.getContractList()[0].getParameter()
  const proto = (
    globalThis as unknown as {
      TronWebProto: {
        CreateSmartContract: {
          deserializeBinary(bytes: Uint8Array): {
            getNewContract(): { serializeBinary(): Uint8Array }
          }
        }
      }
    }
  ).TronWebProto
  const smart = proto.CreateSmartContract.deserializeBinary(parameter.getValue_asU8())
    .getNewContract()
    .serializeBinary()
  const owner = String(unsigned.raw_data.contract[0].parameter.value.owner_address)
  // SmartContract.name is field 7 (string). Inject the original bytes without
  // allowing the JS generated string setter to normalize them before signing.
  parameter.setValue(
    concatBytes(
      field(1, hexToBytes(`0x${owner}`)),
      field(2, concatBytes(smart, ...nameFields.map((name) => field(7, name)), trailingFields)),
    ),
  )
  const rawBytes = raw.serializeBinary()
  const id = utils.ethersUtils.sha256(rawBytes).slice(2)
  const signature = utils.crypto.signTransaction(privateKey, { txID: id }).signature![0]
  packet.addSignature(hexToBytes(`0x${signature}`))
  const address = `41${utils.ethersUtils.keccak256(`0x${id}${owner}`).slice(-40)}`
  return {
    id,
    address,
    rawHex: bytesToHex(rawBytes).slice(2),
    wireHex: bytesToHex(packet.serializeBinary()).slice(2),
  }
}
