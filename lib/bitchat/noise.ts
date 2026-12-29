import '#nostr-globals'
import { chacha20poly1305 } from '@noble/ciphers/chacha.js'
import { x25519 } from '@noble/curves/ed25519.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import b4a from 'b4a'

// Noise_XX_25519_ChaChaPoly_SHA256, as Bitchat uses it: three messages, after
// which both ends know each other's key and share two of their own, one each
// way. Holepunch's Noise is another cipher suite, so it can't talk to it.

const PROTOCOL = b4a.from('Noise_XX_25519_ChaChaPoly_SHA256')
const EMPTY = b4a.alloc(0)
const KEY = 32
const TAG = 16
const COUNTER = 4
const WINDOW = 1024
const MOST_COUNTER = 0xffffffff

export interface KeyPair {
  secret: Uint8Array
  publicKey: Uint8Array
}

function dh(secret: Uint8Array, publicKey: Uint8Array): Uint8Array {
  // Throws for a key that gives nothing: one of small order.
  return x25519.getSharedSecret(secret, publicKey)
}

function nonce(counter: number): Uint8Array {
  const out = b4a.alloc(12)
  const view = new DataView(out.buffer, out.byteOffset, 12)
  view.setUint32(4, counter >>> 0, true)
  view.setUint32(8, Math.floor(counter / 0x100000000), true)
  return out
}

export function generate(): KeyPair {
  const secret = x25519.utils.randomSecretKey()
  return { secret, publicKey: x25519.getPublicKey(secret) }
}

// One exchange. `write` and `read` take turns, the one who began writing
// first; both throw on anything that isn't right, and it's then over.
export class Handshake {
  initiator: boolean
  // Theirs, once they've said it.
  remote: Uint8Array | null
  done: boolean
  hash: Uint8Array
  _static: KeyPair
  _ephemeral: KeyPair
  _theirs: Uint8Array | null
  _chain: Uint8Array
  _key: Uint8Array | null
  _counter: number
  _step: number

  constructor(
    keyPair: KeyPair,
    initiator: boolean,
    opts: { prologue?: Uint8Array; ephemeral?: KeyPair } = {}
  ) {
    this.initiator = initiator
    this.remote = null
    this.done = false
    this.hash = PROTOCOL
    this._static = keyPair
    this._ephemeral = opts.ephemeral ?? generate()
    this._theirs = null
    this._chain = PROTOCOL
    this._key = null
    this._counter = 0
    this._step = 0

    this._mixHash(opts.prologue ?? EMPTY)
  }

  write(payload: Uint8Array = EMPTY): Uint8Array {
    const parts: Uint8Array[] = []
    if (this._step === 0) {
      parts.push(this._sayEphemeral())
    } else if (this._step === 1) {
      parts.push(this._sayEphemeral())
      this._mixKey(dh(this._ephemeral.secret, this._theirs!))
      parts.push(this._seal(this._static.publicKey))
      this._mixKey(dh(this._static.secret, this._theirs!))
    } else {
      parts.push(this._seal(this._static.publicKey))
      this._mixKey(dh(this._static.secret, this._theirs!))
    }
    parts.push(this._seal(payload))
    this._next()
    return b4a.concat(parts)
  }

  read(message: Uint8Array): Uint8Array {
    let i = 0
    const take = (n: number) => {
      if (message.byteLength - i < n) throw new Error('Too short')
      return message.subarray(i, (i += n))
    }
    if (this._step < 2) {
      this._theirs = b4a.from(take(KEY))
      this._mixHash(this._theirs)
    }
    if (this._step === 1) {
      this._mixKey(dh(this._ephemeral.secret, this._theirs!))
    }
    if (this._step > 0) {
      this.remote = this._open(take(KEY + TAG))
      this._mixKey(dh(this._ephemeral.secret, this.remote))
    }
    const payload = this._open(message.subarray(i))
    this._next()
    return payload
  }

  // The two keys it comes to, ours to write with first.
  split(): Session {
    const both = hkdf(sha256, EMPTY, this._chain, undefined, 64)
    const first = both.slice(0, KEY)
    const second = both.slice(KEY)
    return this.initiator ? new Session(first, second) : new Session(second, first)
  }

  _next(): void {
    this._step++
    this.done = this._step === 3
  }

  _sayEphemeral(): Uint8Array {
    this._mixHash(this._ephemeral.publicKey)
    return this._ephemeral.publicKey
  }

  _mixHash(bytes: Uint8Array): void {
    this.hash = sha256(b4a.concat([this.hash, bytes]))
  }

  _mixKey(secret: Uint8Array): void {
    const both = hkdf(sha256, secret, this._chain, undefined, 64)
    this._chain = both.slice(0, KEY)
    this._key = both.slice(KEY)
    this._counter = 0
  }

  _seal(plain: Uint8Array): Uint8Array {
    let out = plain
    if (this._key !== null) {
      out = chacha20poly1305(this._key, nonce(this._counter++), this.hash).encrypt(plain)
    }
    this._mixHash(out)
    return out
  }

  _open(sealed: Uint8Array): Uint8Array {
    let out = sealed
    if (this._key !== null) {
      out = chacha20poly1305(this._key, nonce(this._counter++), this.hash).decrypt(sealed)
    }
    this._mixHash(sealed)
    return b4a.from(out)
  }
}

// What two ends say once they share keys. Each message carries its number, as
// a radio loses some and brings others late; none is taken twice.
export class Session {
  sent: number
  _write: Uint8Array
  _read: Uint8Array
  _top: number
  _seen: Set<number>

  constructor(write: Uint8Array, read: Uint8Array) {
    this.sent = 0
    this._write = write
    this._read = read
    this._top = -1
    this._seen = new Set()
  }

  seal(plain: Uint8Array): Uint8Array {
    if (this.sent >= MOST_COUNTER) throw new Error('Used up')
    const counter = this.sent++
    const head = b4a.alloc(COUNTER)
    new DataView(head.buffer, head.byteOffset, COUNTER).setUint32(0, counter)
    return b4a.concat([head, chacha20poly1305(this._write, nonce(counter)).encrypt(plain)])
  }

  // What it says, or null: not for us, changed on the way, or seen before.
  open(sealed: Uint8Array): Uint8Array | null {
    if (sealed.byteLength < COUNTER + TAG) return null
    const counter = new DataView(sealed.buffer, sealed.byteOffset, COUNTER).getUint32(0)
    if (counter <= this._top - WINDOW || this._seen.has(counter)) return null

    let plain
    try {
      plain = chacha20poly1305(this._read, nonce(counter)).decrypt(sealed.subarray(COUNTER))
    } catch {
      return null
    }
    this._seen.add(counter)
    if (counter > this._top) {
      this._top = counter
      if (this._seen.size > WINDOW * 2) {
        for (const n of this._seen) if (n <= counter - WINDOW) this._seen.delete(n)
      }
    }
    return b4a.from(plain)
  }
}
