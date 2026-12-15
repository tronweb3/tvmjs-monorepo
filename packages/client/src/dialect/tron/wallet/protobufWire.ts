import { ProtobufParseError } from './types.ts'

export type ProtobufValue = bigint | Uint8Array

// Each decode is confined to one complete string field. A leading BOM is data.
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export function decodeProtobufString(bytes: Uint8Array): string {
  try {
    return utf8.decode(bytes)
  } catch {
    throw new ProtobufParseError('Protocol message had invalid UTF-8.')
  }
}

/** Concatenate an arbitrary number of byte slices without spreading onto the call stack. */
export function joinBytes(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0
  for (const chunk of chunks) total += chunk.length
  const result = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.length
  }
  return result
}

export function protobufFields(
  bytes: Uint8Array,
  visit?: (field: number, wire: number, value: ProtobufValue, raw: Uint8Array) => void,
): Map<number, ProtobufValue[]> {
  const fields = new Map<number, ProtobufValue[]>()
  let at = 0
  const readVarint = (): bigint => {
    let value = 0n
    for (let shift = 0n; shift < 70n; shift += 7n) {
      if (at >= bytes.length) throw new Error('truncated protobuf')
      const byte = bytes[at++]
      if (shift === 63n && byte > 1) throw new Error('invalid protobuf varint')
      value |= BigInt(byte & 127) << shift
      if ((byte & 128) === 0) return value
    }
    throw new Error('invalid protobuf varint')
  }
  while (at < bytes.length) {
    const start = at
    const key = readVarint()
    const field = Number(key >> 3n)
    const wire = Number(key & 7n)
    if (field < 1 || field > 0x1fffffff) throw new Error('invalid protobuf field')
    let value: ProtobufValue
    if (wire === 0) value = readVarint()
    else if (wire === 2) {
      const length = Number(readVarint())
      if (!Number.isSafeInteger(length) || at + length > bytes.length)
        throw new Error('truncated protobuf')
      value = bytes.slice(at, (at += length))
    } else if (wire === 1 || wire === 5) {
      const length = wire === 1 ? 8 : 4
      if (at + length > bytes.length) throw new Error('truncated protobuf')
      value = bytes.slice(at, (at += length))
    } else throw new Error('unsupported protobuf wire type')
    const stated = fields.get(field)
    if (stated === undefined) fields.set(field, [value])
    else stated.push(value)
    visit?.(field, wire, value, bytes.subarray(start, at))
  }
  return fields
}

/** Only follow declared message paths. Opaque bytes and unknown fields stay untouched. */
interface StringFields {
  readonly [field: number]: 'string' | StringFields
}

export function validateStringFields(bytes: Uint8Array, fields: StringFields): void {
  protobufFields(bytes, (id, wire, value) => {
    const field = fields[id]
    if (field === undefined || wire !== 2 || !(value instanceof Uint8Array)) return
    if (field === 'string') decodeProtobufString(value)
    else validateStringFields(value, field)
  })
}

export function varint(value: bigint): Uint8Array {
  const bytes: number[] = []
  for (; value >= 128n; value >>= 7n) bytes.push(Number(value & 127n) | 128)
  bytes.push(Number(value))
  return Uint8Array.from(bytes)
}

interface WireField {
  id: number
  wire: number
  value: ProtobufValue
}
interface FieldType {
  wire: 0 | 2
  utf8?: boolean
  repeated?: boolean
  message?: Schema
  int32?: boolean
}
type Schema = Record<number, FieldType>
const bytes: FieldType = { wire: 2 }
const int64: FieldType = { wire: 0 }
const int32: FieldType = { wire: 0, int32: true }
const accountId: Schema = { 1: bytes, 2: bytes }
const authority: Schema = { 1: { wire: 2, message: accountId }, 2: bytes }
// Any.value is opaque bytes. Merging its payload as a message would change the signed data.
const any: Schema = { 1: { wire: 2, utf8: true }, 2: bytes }
const contract: Schema = { 1: int32, 2: { wire: 2, message: any }, 3: bytes, 4: bytes, 5: int32 }
const rawData: Schema = {
  1: bytes,
  3: int64,
  4: bytes,
  8: int64,
  9: { wire: 2, repeated: true, message: authority },
  10: bytes,
  11: { wire: 2, repeated: true, message: contract },
  12: bytes,
  14: int64,
  18: int64,
}

function encodeField({ id, wire, value }: WireField): Uint8Array {
  const key = varint(BigInt(id * 8 + wire))
  if (typeof value === 'bigint') return joinBytes([key, varint(value)])
  return wire === 2
    ? joinBytes([key, varint(BigInt(value.length)), value])
    : joinBytes([key, value])
}

/** Merge repeated occurrences of singular embedded message fields so google-protobuf JS does not overwrite earlier fragments. */
export function mergeSingularSubmessages(
  bytes: Uint8Array,
  singularFields: ReadonlySet<number>,
): Uint8Array {
  const parts: Uint8Array[] = []
  const merged = new Map<number, Uint8Array[]>()
  protobufFields(bytes, (field, wire, value, raw) => {
    if (wire === 2 && value instanceof Uint8Array && singularFields.has(field)) {
      const existing = merged.get(field)
      if (existing === undefined) merged.set(field, [value])
      else existing.push(value)
    } else {
      parts.push(raw)
    }
  })
  if (merged.size === 0) return bytes
  for (const [field, slices] of merged) {
    parts.push(encodeField({ id: field, wire: 2, value: joinBytes(slices) }))
  }
  return joinBytes(parts)
}

/** Protobuf message merge: scalar last wins, repeated append, singular messages merge. */
function canonicalMessage(fragments: Uint8Array[], schema: Schema): Uint8Array {
  const known = new Map<number, WireField[]>()
  const unknown: WireField[] = []
  // Parse each embedded message within its own bounds, even when merging. Check
  // every type_url before last-value selection can discard an earlier string.
  for (const fragment of fragments) {
    protobufFields(fragment, (id, wire, value) => {
      const field = { id, wire, value }
      if (schema[id]?.wire !== wire) unknown.push(field)
      else {
        if (schema[id].utf8) decodeProtobufString(value as Uint8Array)
        const entries = known.get(id) ?? []
        entries.push(field)
        known.set(id, entries)
      }
    })
  }
  const parts: Uint8Array[] = []
  for (const [id, entries] of [...known].sort(([a], [b]) => a - b)) {
    const type = schema[id]
    if (type.message !== undefined) {
      const values = entries.map(({ value }) => value as Uint8Array)
      const messages = type.repeated ? values.map((value) => [value]) : [values]
      for (const message of messages)
        parts.push(encodeField({ id, wire: 2, value: canonicalMessage(message, type.message) }))
    } else {
      const last = entries.at(-1)!
      const value = type.int32
        ? BigInt.asUintN(64, BigInt.asIntN(32, last.value as bigint))
        : last.value
      if (typeof value === 'bigint' ? value !== 0n : value.length !== 0)
        parts.push(encodeField({ ...last, value }))
    }
  }
  // Java UnknownFieldSet writes fields after the schema fields, by number and wire family.
  const wireOrder: Record<number, number> = { 0: 0, 5: 1, 1: 2, 2: 3 }
  unknown.sort((a, b) => a.id - b.id || wireOrder[a.wire] - wireOrder[b.wire])
  for (const entry of unknown) parts.push(encodeField(entry))
  return joinBytes(parts)
}

/** Normalize before the generated decoder can replace an earlier raw_data fragment. */
export function mergedTransaction(packet: Uint8Array): { packet: Uint8Array; raw?: Uint8Array } {
  const fragments: Uint8Array[] = []
  const rest: Uint8Array[] = []
  protobufFields(packet, (id, wire, value, raw) => {
    if (id === 1 && wire === 2) {
      fragments.push(value as Uint8Array)
    } else {
      // Transaction.ret is also decoded by the generated Transaction reader.
      if (id === 5 && wire === 2) validateStringFields(value as Uint8Array, { 14: 'string' })
      rest.push(raw)
    }
  })
  if (fragments.length === 0) return { packet }
  // Hash and expose one canonical raw_data form for both single and split fields.
  const raw = canonicalMessage(fragments, rawData)
  const packetParts = [encodeField({ id: 1, wire: 2, value: raw })]
  for (const part of rest) packetParts.push(part)
  return { raw, packet: joinBytes(packetParts) }
}
