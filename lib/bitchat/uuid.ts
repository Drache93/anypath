import { randomBytes } from '@noble/ciphers/utils.js'
import b4a from 'b4a'

// What a message goes by, the way iPhones write one: made up, or from those
// bytes.
export function uuid(from: Uint8Array = randomBytes(16)): string {
  const bytes = b4a.from(from.subarray(0, 16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const all = b4a.toString(bytes, 'hex').toUpperCase()
  const at = [0, 8, 12, 16, 20, 32]
  return at
    .slice(1)
    .map((end, i) => all.slice(at[i], end))
    .join('-')
}
