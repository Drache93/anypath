import '#nostr-globals'
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js'
import { randomBytes } from '@noble/ciphers/utils.js'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import b4a from 'b4a'
import * as pure from 'nostr-tools/pure'
import { decode, encode, packet, ENCRYPTED } from './packet.ts'
import * as inside from './payloads.ts'
import type { Event } from 'nostr-tools/pure'

// Bitchat's private messages over Nostr, for people who met on its mesh. They
// have the shape of NIP-17's (a message, sealed, in a wrap), but both layers
// are locked its own way, from before it spoke NIP-44, and the text is one of
// its packets. Every version of it reads these; only newer ones read plain
// NIP-17, and those then stop saying what arrived.

const PREFIX = 'bitchat1:'
const LOCKED = 'v2:'
const NONCE = 24
const TAG = 16
const INFO = b4a.from('nip44-v2')
const NOTHING = b4a.alloc(0)
// Most of a wrap's date is made up, but iPhones ask relays for one day only.
const AROUND = 15 * 60
const NOBODY = 8

export interface Letter {
  // `text`, or word that the message with this id arrived.
  type: 'text' | 'arrived'
  id: string
  text: string
  // Who its writer says they are on the mesh: the short form of their key there.
  mesh: string
}

// The message inside, as whoever sealed it wrote it: only parsed JSON.
export interface Rumor {
  id: string
  pubkey: string
  created_at: number
  kind: number
  tags: string[][]
  content: string
}

export function isLocked(event: Event): boolean {
  return typeof event.content === 'string' && event.content.startsWith(LOCKED)
}

// Written with an id of our own for it, which is what they answer with.
export function writeText(id: string, text: string, at: number): string {
  return write(inside.TEXT, inside.encodeText(id, text), at)
}

export function writeArrived(id: string, at: number): string {
  return write(inside.DELIVERED, b4a.from(id), at)
}

export function isLetter(content: string): boolean {
  return content.startsWith(PREFIX)
}

// What a letter says, or null for one that says nothing we know of.
export function read(content: string): Letter | null {
  let bytes: Uint8Array
  try {
    // Bare throws on what isn't base64.
    bytes = bytesOf(content.slice(PREFIX.length))
  } catch {
    return null
  }
  const p = decode(bytes)
  if (p === null || p.type !== ENCRYPTED) return null
  const said = inside.decodeInner(p.payload)
  if (said === null) return null
  if (said.type === inside.TEXT) {
    const text = inside.decodeText(said.body)
    return text === null ? null : { type: 'text', ...text, mesh: p.from }
  }
  // Reading it is having it: we never say more, so we show no more.
  if (said.type !== inside.DELIVERED && said.type !== inside.READ) return null
  return { type: 'arrived', id: b4a.toString(said.body), text: '', mesh: p.from }
}

// A wrap for `to` around that, dated `at` (seconds) inside.
export function seal(secret: Uint8Array, to: string, content: string, at: number): Event {
  const rumor = { pubkey: pure.getPublicKey(secret), created_at: at, kind: 14, content }
  const whole = { ...rumor, tags: [['p', to]] }
  const id = pure.getEventHash(whole)
  const sealed = finalize(13, lock(secret, to, JSON.stringify({ id, ...whole })), [], secret)
  const once = pure.generateSecretKey()
  return finalize(1059, lock(once, to, JSON.stringify(sealed)), whole.tags, once)
}

// What's in a wrap whose own signature holds. Throws unless it's for us,
// sealed by the key it names, and says the same author inside.
export function open(secret: Uint8Array, wrap: Event): Rumor {
  const sealed = JSON.parse(unlock(secret, wrap.pubkey, wrap.content))
  if (sealed.kind !== 13 || !pure.verifyEvent(sealed)) throw new Error('Not a seal')
  const rumor = JSON.parse(unlock(secret, sealed.pubkey, sealed.content))
  if (rumor.pubkey !== sealed.pubkey) throw new Error('Sealed by someone else')
  return rumor
}

function write(type: number, body: Uint8Array, at: number): string {
  // The sender's address on the mesh would say more than is needed, and
  // nobody reads it here: made up each time, as Bitchat does in places.
  const from = b4a.toString(randomBytes(NOBODY), 'hex')
  return PREFIX + textOf(encode(packet(ENCRYPTED, from, inside.encodeInner(type, body), { at })))
}

function finalize(kind: number, content: string, tags: string[][], secret: Uint8Array): Event {
  const at = Math.floor(Date.now() / 1000 - Math.random() * AROUND)
  return pure.finalizeEvent({ kind, content, tags, created_at: at }, secret)
}

// Public keys on Nostr leave out which of two points they are. Everyone
// locks for the even one, and the secret may be for the other.
function keyFor(secret: Uint8Array, pub: string, sign: '02' | '03'): Uint8Array {
  const shared = secp256k1.getSharedSecret(secret, b4a.from(sign + pub, 'hex'), true)
  return hkdf(sha256, shared, NOTHING, INFO, 32)
}

function lock(secret: Uint8Array, to: string, text: string): string {
  const nonce = randomBytes(NONCE)
  const sealed = xchacha20poly1305(keyFor(secret, to, '02'), nonce).encrypt(b4a.from(text))
  return LOCKED + textOf(b4a.concat([nonce, sealed]))
}

function unlock(secret: Uint8Array, from: string, content: string): string {
  if (!content.startsWith(LOCKED)) throw new Error('Not locked')
  const bytes = bytesOf(content.slice(LOCKED.length))
  if (bytes.byteLength <= NONCE + TAG) throw new Error('Too short')
  const nonce = bytes.subarray(0, NONCE)
  const sealed = bytes.subarray(NONCE)
  try {
    return b4a.toString(xchacha20poly1305(keyFor(secret, from, '02'), nonce).decrypt(sealed))
  } catch {
    return b4a.toString(xchacha20poly1305(keyFor(secret, from, '03'), nonce).decrypt(sealed))
  }
}

function textOf(bytes: Uint8Array): string {
  return b4a.toString(bytes, 'base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function bytesOf(text: string): Uint8Array {
  return b4a.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
}
