import '#nostr-globals'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { npubEncode } from 'nostr-tools/nip19'

// A key pair for the carriers that sign with a Nostr key: the secret half,
// for the app to keep, and the public half, in hex, to hand out.
export function keys(secret: Uint8Array = generateSecretKey()): {
  secret: Uint8Array
  key: string
} {
  return { secret, key: getPublicKey(secret) }
}

// A public key as people compare it: the start and the end.
export function shortKey(key: string): string {
  const full = npubEncode(key)
  return full.slice(0, 12) + '…' + full.slice(-6)
}
