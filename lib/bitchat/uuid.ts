import { randomBytes } from '@noble/ciphers/utils.js'
import b4a from 'b4a'

// What a message goes by, the way iPhones write one.
export function uuid(): string {
  const bytes = randomBytes(16)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const all = b4a.toString(bytes, 'hex').toUpperCase()
  const at = [0, 8, 12, 16, 20, 32]
  return at
    .slice(1)
    .map((end, i) => all.slice(at[i], end))
    .join('-')
}
