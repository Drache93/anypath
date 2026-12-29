import '#nostr-globals'
import { schnorr } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2.js'
import b4a from 'b4a'
import * as nip19 from 'nostr-tools/nip19'
import type { Keys } from './keys.ts'

// How two people on Bitchat's mesh go on writing once they're apart: each
// tells the other a Nostr key, signed with it to say whose it is. Bitchat
// does this when one makes the other a favourite.

const DOMAIN = b4a.from('bitchat-invite-v1')
const START = '[FAVORITED]:'

function digest(noise: Uint8Array, sign: Uint8Array): Uint8Array {
  return sha256(b4a.concat([DOMAIN, noise, sign]))
}

function encode(bytes: Uint8Array): string {
  return b4a.toString(bytes, 'base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function decode(text: string): Uint8Array {
  return b4a.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
}

// What to tell someone, given the secret of the Nostr key.
export function bind(keys: Keys, secret: Uint8Array): string {
  const npub = nip19.npubEncode(b4a.toString(schnorr.getPublicKey(secret), 'hex'))
  const signature = schnorr.sign(digest(keys.noise.publicKey, keys.sign.publicKey), secret)
  const parts = [keys.noise.publicKey, keys.sign.publicKey, signature].map(encode)
  return START + [npub, ...parts].join(':')
}

// The same as Bitchat on Android says and reads it: the key alone, which only
// their word says is theirs.
export function name(secret: Uint8Array): string {
  return START + nip19.npubEncode(b4a.toString(schnorr.getPublicKey(secret), 'hex'))
}

// The Nostr key in one said that way; null in any other.
export function named(text: string): string | null {
  if (!text.startsWith(START)) return null
  try {
    const found = nip19.decode(text.slice(START.length).trim())
    return found.type === 'npub' ? found.data : null
  } catch {
    return null
  }
}

// The Nostr key in what someone told us, if they hold it and it names the
// very key they're talking to us with; else null.
export function bound(text: string, noise: string): string | null {
  if (!text.startsWith(START)) return null
  const [npub, theirs, sign, signature] = text.slice(START.length).split(':')
  if (signature === undefined) return null
  try {
    const found = nip19.decode(npub)
    if (found.type !== 'npub' || b4a.toString(decode(theirs), 'hex') !== noise) return null
    const said = digest(decode(theirs), decode(sign))
    return schnorr.verify(decode(signature), said, b4a.from(found.data, 'hex')) ? found.data : null
  } catch {
    return null
  }
}
