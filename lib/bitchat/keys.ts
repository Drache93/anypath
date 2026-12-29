import '#nostr-globals'
import { ed25519, x25519 } from '@noble/curves/ed25519.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import b4a from 'b4a'
import { ID, signed } from './packet.ts'
import type { Packet } from './packet.ts'

// Who we are on Bitchat: a key that private messages are locked with, which
// is also who we are, and one that signs what we say to everyone.
export interface Keys {
  noise: { secret: Uint8Array; publicKey: Uint8Array }
  sign: { secret: Uint8Array; publicKey: Uint8Array }
}

// The two, from one seed, so there's only the seed to keep. Never change how.
export function keys(seed: Uint8Array): Keys {
  const noise = hkdf(sha256, seed, undefined, b4a.from('anypath/bitchat/noise'), 32)
  const sign = hkdf(sha256, seed, undefined, b4a.from('anypath/bitchat/sign'), 32)
  return {
    noise: { secret: noise, publicKey: x25519.getPublicKey(noise) },
    sign: { secret: sign, publicKey: ed25519.getPublicKey(sign) }
  }
}

// What a key goes by in a packet: the start of its hash.
export function idOf(noise: Uint8Array): string {
  return b4a.toString(sha256(noise).subarray(0, ID), 'hex')
}

export function sign(p: Packet, secret: Uint8Array): Packet {
  return { ...p, signature: ed25519.sign(signed(p)[0], secret) }
}

export function verify(p: Packet, publicKey: Uint8Array): boolean {
  const { signature } = p
  if (signature === null) return false
  return signed(p).some((bytes) => check(signature, bytes, publicKey))
}

export function check(signature: Uint8Array, bytes: Uint8Array, publicKey: Uint8Array): boolean {
  try {
    // Strict: a key of small order would sign anything.
    return ed25519.verify(signature, bytes, publicKey, { zip215: false })
  } catch {
    return false
  }
}
