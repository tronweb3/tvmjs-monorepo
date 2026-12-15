import { decodeProtobufString } from './protobufWire.ts'

/**
 * ByteString.toStringUtf8()/Java's UTF-8 decoder preserves a BOM and replaces
 * a complete encoded surrogate with one replacement character. WHATWG's
 * decoder instead replaces each byte of that surrogate. Normalize just that
 * malformed form before using the shared decoder for the remaining input.
 */
export function decodeContractName(bytes: Uint8Array): string {
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
  const parts: string[] = []
  let start = 0
  let at = 0
  while (at + 1 < bytes.length) {
    if (bytes[at] === 0xed && bytes[at + 1] >= 0xa0 && bytes[at + 1] <= 0xbf) {
      parts.push(decoder.decode(bytes.subarray(start, at)), '\ufffd')
      at += at + 2 < bytes.length && (bytes[at + 2] & 0xc0) === 0x80 ? 3 : 2
      start = at
    } else {
      at++
    }
  }
  parts.push(decoder.decode(bytes.subarray(start)))
  return parts.join('')
}

/** Java's protobuf string parser requires valid UTF-8 before actuator checks. */
export function isValidContractName(bytes: Uint8Array): boolean {
  try {
    decodeProtobufString(bytes)
    return true
  } catch {
    return false
  }
}

/** Reports whether a JS string contains an unpaired UTF-16 surrogate code unit. */
export function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) i++
      else return true
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}
