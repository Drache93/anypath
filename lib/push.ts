import b4a from 'b4a'
// The web globals @noble needs on Bare, first.
import '#nostr-globals'
import { p256 } from '@noble/curves/nist.js'
import { gcm } from '@noble/ciphers/aes.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { randomBytes } from '@noble/hashes/utils.js'

// Web Push, as an application server sends it: a message encrypted to one
// device's key (RFC 8291) and signed for its push server (VAPID, RFC 8292).
// UnifiedPush endpoints take exactly this, whichever push app the user has.

// Where to push and what the device decrypts with, as UnifiedPush hands it
// to the app: the endpoint URL, the device's P-256 public key (65 bytes,
// uncompressed) and its 16-byte auth secret, both base64url.
export interface Subscription {
  endpoint: string
  p256dh: string
  auth: string
}

// The sender's signing key: P-256, base64url, the public half as UnifiedPush
// asks for it on registering (65 bytes, uncompressed).
export interface Vapid {
  publicKey: string
  privateKey: string
}

// How urgent a message is (RFC 8030): push apps hold back less urgent ones
// to save battery.
export type Urgency = 'very-low' | 'low' | 'normal' | 'high'

// The answer to a push, as the injected fetch gives it.
export interface Answer {
  status: number
  headers: { get(name: string): string | null }
}

export type Post = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: Uint8Array }
) => Promise<Answer>

// Records are one block: everything fits in a UnifiedPush message (4096
// bytes), and the receiver's record size must cover the ciphertext.
const RECORD = 4096
// What the header and AES-GCM add to the plaintext.
const OVERHEAD = 16 + 4 + 1 + 65 + 1 + 16
// The most a message may carry: 4096 bytes on the wire.
export const MAX_PLAINTEXT = 4096 - OVERHEAD

export function vapidKeys(): Vapid {
  const privateKey = p256.utils.randomSecretKey()
  return {
    publicKey: b64(p256.getPublicKey(privateKey, false)),
    privateKey: b64(privateKey)
  }
}

// A device's own keys, for tests and for decrypting on this side.
export function deviceKeys(): { publicKey: string; privateKey: string; auth: string } {
  const privateKey = p256.utils.randomSecretKey()
  return {
    publicKey: b64(p256.getPublicKey(privateKey, false)),
    privateKey: b64(privateKey),
    auth: b64(randomBytes(16))
  }
}

// `plaintext` encrypted to `sub` (aes128gcm, one record), padded with zeros
// to `pad` bytes so its length says nothing. `salt` and `key` (the sender's
// one-off key) are for the RFC's test vector only.
export function encrypt(
  sub: Subscription,
  plaintext: Uint8Array,
  opts: { pad?: number; salt?: Uint8Array; key?: Uint8Array } = {}
): Uint8Array {
  const pad = Math.max(0, (opts.pad ?? 0) - plaintext.byteLength)
  if (plaintext.byteLength + pad > MAX_PLAINTEXT) throw new Error('too long for a push message')

  const salt = opts.salt ?? randomBytes(16)
  const asPrivate = opts.key ?? p256.utils.randomSecretKey()
  const asPublic = p256.getPublicKey(asPrivate, false)
  const uaPublic = unb64(sub.p256dh)
  const auth = unb64(sub.auth)

  const shared = p256.getSharedSecret(asPrivate, uaPublic, true).subarray(1)
  const keyInfo = b4a.concat([b4a.from('WebPush: info\0'), uaPublic, asPublic])
  const ikm = hkdf(sha256, shared, auth, keyInfo, 32)
  const cek = hkdf(sha256, ikm, salt, b4a.from('Content-Encoding: aes128gcm\0'), 16)
  const nonce = hkdf(sha256, ikm, salt, b4a.from('Content-Encoding: nonce\0'), 12)

  // The last (and only) record ends with 2, then any padding.
  const record = b4a.alloc(plaintext.byteLength + 1 + pad)
  record.set(plaintext)
  record[plaintext.byteLength] = 2
  const sealed = gcm(cek, nonce).encrypt(record)

  const header = b4a.alloc(16 + 4 + 1)
  header.set(salt)
  new DataView(header.buffer, header.byteOffset).setUint32(16, RECORD)
  header[20] = asPublic.byteLength
  return b4a.concat([header, asPublic, sealed])
}

// The other way, as the device does it: null if it isn't for this key and
// secret. Here for tests: a phone's own push receiver does it.
export function decrypt(
  keys: { privateKey: string; publicKey: string; auth: string },
  body: Uint8Array
): Uint8Array | null {
  if (body.byteLength < OVERHEAD) return null
  const salt = body.subarray(0, 16)
  const idlen = body[20]
  if (idlen !== 65) return null
  const asPublic = body.subarray(21, 21 + idlen)
  const sealed = body.subarray(21 + idlen)
  try {
    const shared = p256.getSharedSecret(unb64(keys.privateKey), asPublic, true).subarray(1)
    const uaPublic = unb64(keys.publicKey)
    const keyInfo = b4a.concat([b4a.from('WebPush: info\0'), uaPublic, asPublic])
    const ikm = hkdf(sha256, shared, unb64(keys.auth), keyInfo, 32)
    const cek = hkdf(sha256, ikm, salt, b4a.from('Content-Encoding: aes128gcm\0'), 16)
    const nonce = hkdf(sha256, ikm, salt, b4a.from('Content-Encoding: nonce\0'), 12)
    const record = gcm(cek, nonce).decrypt(sealed)
    let end = record.byteLength - 1
    while (end >= 0 && record[end] === 0) end--
    if (end < 0 || record[end] !== 2) return null
    return record.subarray(0, end)
  } catch {
    return null
  }
}

// The Authorization header for a push to `endpoint`, signed with `vapid`,
// good until `expires` (ms; push servers take at most 24 hours ahead).
export function authorization(endpoint: string, vapid: Vapid, expires: number): string {
  const url = new URL(endpoint)
  // Not `url.origin`: the phone's Bare has no such property.
  const aud = url.protocol + '//' + url.host
  const header = b64(b4a.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })))
  const claims = b64(b4a.from(JSON.stringify({ aud, exp: Math.floor(expires / 1000) })))
  const unsigned = header + '.' + claims
  const signature = p256.sign(b4a.from(unsigned), unb64(vapid.privateKey))
  return 'vapid t=' + unsigned + '.' + b64(signature) + ', k=' + vapid.publicKey
}

// What a push server said: `sent` once it took the message, `gone` if the
// endpoint no longer exists (the device unregistered), `refused` if it won't
// take this message at all (bad signature, too big), `retry` with when to
// try again (ms from now) if the server is busy or failing.
export type Outcome =
  | { result: 'sent' }
  | { result: 'gone'; status: number }
  | { result: 'refused'; status: number }
  | { result: 'retry'; after: number | null; status: number }

export async function send(
  post: Post,
  sub: Subscription,
  vapid: Vapid,
  plaintext: Uint8Array,
  opts: { now: number; ttl: number; urgency?: Urgency; topic?: string; pad?: number }
): Promise<Outcome> {
  const headers: Record<string, string> = {
    authorization: authorization(sub.endpoint, vapid, opts.now + 12 * 60 * 60 * 1000),
    'content-encoding': 'aes128gcm',
    'content-type': 'application/octet-stream',
    ttl: String(Math.floor(opts.ttl / 1000)),
    urgency: opts.urgency ?? 'normal'
  }
  if (opts.topic !== undefined) headers.topic = opts.topic
  const body = encrypt(sub, plaintext, { pad: opts.pad })
  const answer = await post(sub.endpoint, { method: 'POST', headers, body })
  const { status } = answer
  if (status >= 200 && status < 300) return { result: 'sent' }
  if (status === 404 || status === 410) return { result: 'gone', status }
  if (status === 400 || status === 401 || status === 403 || status === 413) {
    return { result: 'refused', status }
  }
  const after = Number(answer.headers.get('retry-after'))
  return { result: 'retry', after: after > 0 ? after * 1000 : null, status }
}

// A topic (at most 32 base64url characters) that names a conversation to
// the push server without saying which: the server replaces a waiting
// message with a newer one of the same topic.
export function topic(conversation: string, auth: string): string {
  return b64(sha256(b4a.from(auth + '\n' + conversation))).slice(0, 32)
}

export function b64(bytes: Uint8Array): string {
  return b4a.toString(bytes, 'base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function unb64(text: string): Uint8Array {
  return b4a.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
}
