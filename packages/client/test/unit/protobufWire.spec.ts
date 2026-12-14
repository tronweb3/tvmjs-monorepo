import { concatBytes, hexToBytes, utf8ToBytes } from '@tvmjs/util'
import { assert, describe, it } from 'vitest'

import {
  decodeProtobufString,
  joinBytes,
  mergeSingularSubmessages,
  mergedTransaction,
} from '../../src/dialect/tron/wallet/protobufWire.ts'
import { field } from '../contractPacket.ts'

const hex = (value: string) => hexToBytes(`0x${value}`)

describe('protobuf string decoding', () => {
  it.each(['', 'plain', '\ufeff文本😀', 'a\u0000b'])('preserves %j', (text) => {
    assert.strictEqual(decodeProtobufString(utf8ToBytes(text)), text)
  })

  it.each(['c2', 'e282', 'f09f98', '80', 'c0af', 'eda080', 'f4908080'])(
    'rejects invalid UTF-8 %s independently of the next decode',
    (value) => {
      assert.throws(() => decodeProtobufString(hex(value)), /invalid UTF-8/)
      assert.strictEqual(decodeProtobufString(utf8ToBytes('中')), '中')
    },
  )

  it('checks each Any.type_url before merging singular parameter fragments', () => {
    const first = field(2, field(1, hex('ff')))
    const last = field(2, field(1, utf8ToBytes('type.googleapis.com/protocol.TransferContract')))
    const contract = concatBytes(first, last)
    assert.throws(() => mergedTransaction(field(1, field(11, contract))), /invalid UTF-8/)
  })

  it('requires a complete field in each embedded message before merging', () => {
    const url = field(1, utf8ToBytes('protocol.TransferContract'))
    const contract = concatBytes(field(2, url.slice(0, -1)), field(2, url.slice(-1)))
    assert.throws(() => mergedTransaction(field(1, field(11, contract))), /truncated protobuf/)
  })

  it('preserves opaque Any.value, authority.permission_name and unknown bytes', () => {
    const binary = hex('ff80')
    const parameter = concatBytes(field(1, utf8ToBytes('协议')), field(2, binary), field(9, binary))
    const raw = concatBytes(field(9, field(2, binary)), field(11, field(2, parameter)))
    const packet = field(1, raw)
    assert.deepEqual(mergedTransaction(packet), { raw, packet })
  })
})

describe('protobuf raw_data merge', () => {
  it('merges singular embedded messages and appends repeated contracts and authorities', () => {
    const type = field(1, new TextEncoder().encode('type.googleapis.com/protocol.TransferContract'))
    const value = field(2, hex('0801'))
    const parameter = concatBytes(type, value)
    const contract = concatBytes(hex('0801'), field(2, parameter))
    const splitContract = concatBytes(hex('0801'), field(2, type), field(2, value))
    const account = concatBytes(field(1, hex('ab')), field(2, hex('cd')))
    const splitAuthority = concatBytes(field(1, field(1, hex('ab'))), field(1, field(2, hex('cd'))))
    const raw = concatBytes(
      field(9, field(1, account)),
      field(9, new Uint8Array()),
      field(11, contract),
      field(11, contract),
    )
    const packet = concatBytes(
      field(1, concatBytes(field(9, splitAuthority), field(11, splitContract))),
      field(2, hex('aabb')),
      field(1, concatBytes(field(9, new Uint8Array()), field(11, contract))),
    )
    assert.deepEqual(mergedTransaction(packet), {
      raw,
      packet: concatBytes(field(1, raw), field(2, hex('aabb'))),
    })
  })

  it('uses the last scalar including explicit defaults, retaining exact int64 and unknown fields', () => {
    const wide = hex('188180808080808010') // ref_block_num = 9007199254740993
    const unknown = hex('c00201') // unknown field 40, varint 1
    const raw = concatBytes(wide, hex('7001'), unknown)
    assert.deepEqual(
      mergedTransaction(
        concatBytes(
          field(1, concatBytes(unknown, wide, hex('40017002'))),
          field(1, hex('40007001')),
        ),
      ).raw,
      raw,
    )
    assert.deepEqual(
      mergedTransaction(concatBytes(field(1, wide), field(1, hex('1800')))).raw,
      new Uint8Array(),
    )
  })

  it('normalizes a single noncanonical raw_data fragment like fragmented input', () => {
    const noncanonical = concatBytes(hex('7007'), hex('1802'), hex('7000'))
    const expectedRaw = hex('1802')
    const single = mergedTransaction(concatBytes(field(1, noncanonical), field(2, hex('aabb'))))
    const fragmented = mergedTransaction(
      concatBytes(
        field(1, hex('7007')),
        field(2, hex('aabb')),
        field(1, hex('1802')),
        field(1, hex('7000')),
      ),
    )

    assert.deepEqual(single.raw, expectedRaw)
    assert.deepEqual(fragmented.raw, expectedRaw)
    assert.deepEqual(single.packet, fragmented.packet)
  })

  it('handles >130,000 small fields without call-stack overflow', () => {
    // 135,000 two-byte unknown varint fields (field 40 = 0xc0 0x02? use 2-byte field 15 wire 0 value 1: 0x78 0x01)
    const count = 135_000
    const body = new Uint8Array(count * 2)
    for (let i = 0; i < count; i++) {
      body[i * 2] = 0x78 // field 15, wire 0 (unknown in raw_data)
      body[i * 2 + 1] = 0x01
    }
    const packet = field(1, body)
    const merged = mergedTransaction(packet)
    assert.strictEqual(merged.raw?.length, count * 2)
    assert.strictEqual(joinBytes([body]).length, count * 2)
  })

  it('merges repeated occurrences of singular submessages', () => {
    const first = field(2, field(1, hex('aa')))
    const second = field(2, field(2, hex('bb')))
    const untouched = field(4, hex('cc'))
    const merged = mergeSingularSubmessages(concatBytes(first, untouched, second), new Set([2, 3]))
    assert.deepEqual(
      merged,
      concatBytes(untouched, field(2, concatBytes(field(1, hex('aa')), field(2, hex('bb'))))),
    )
  })
})
