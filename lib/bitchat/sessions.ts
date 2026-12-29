import { idOf } from './keys.ts'
import { Handshake } from './noise.ts'
import type { KeyPair, Session } from './noise.ts'

// The encrypted session with each person on the mesh, by their id: begun by
// either end, begun again when one of them restarts, and the one before kept
// a moment for what was already on its way.

const PATIENCE = 10000
const GRACE = 30000
const LIFE = 60 * 60000
const MESSAGES = 1000
const ANSWERING = 2
const ALL = 120
const MINUTE = 60000

interface Slot {
  // Begun by us, and when.
  asking: Handshake | null
  asked: number
  // Begun by them, and by which link: more than one, as anyone can begin one
  // in their name, and only so many by each, so none crowds out another's.
  answering: { handshake: Handshake; via: unknown; at: number }[]
  heard: number
  current: Session | null
  since: number
  before: Session | null
  until: number
  key: Uint8Array | null
}

export class Sessions {
  now: () => number
  most: number
  _keys: KeyPair
  _me: string
  _slots: Map<string, Slot>
  _taken: number[]

  constructor(keyPair: KeyPair, opts: { now?: () => number; most?: number } = {}) {
    this.now = opts.now ?? Date.now
    this.most = opts.most ?? 256
    this._keys = keyPair
    this._me = idOf(keyPair.publicKey)
    this._slots = new Map()
    this._taken = []
  }

  ready(peer: string): boolean {
    return (this._slots.get(peer)?.current ?? null) !== null
  }

  // Their key, proven by the session.
  key(peer: string): Uint8Array | null {
    return this._slots.get(peer)?.key ?? null
  }

  // Which session it is now: another each time one is made.
  current(peer: string): Session | null {
    return this._slots.get(peer)?.current ?? null
  }

  // One they began is a message short: what comes meanwhile may only have
  // overtaken it.
  answering(peer: string): boolean {
    const slot = this._slots.get(peer)
    if (slot === undefined || slot.answering.length === 0) return false
    return this.now() - slot.heard < PATIENCE
  }

  // The first message of a new session, or null while one is being made.
  begin(peer: string): Uint8Array | null {
    const slot = this._slot(peer)
    const now = this.now()
    if (slot.asking !== null && now - slot.asked < PATIENCE) return null
    slot.asking = new Handshake(this._keys, true)
    slot.asked = now
    return slot.asking.write()
  }

  // One of the three messages, from them. What to answer, if anything, and
  // whether there's now a session.
  take(
    peer: string,
    message: Uint8Array,
    via: unknown = null
  ): { answer: Uint8Array | null; ready: boolean } {
    const nothing = { answer: null, ready: false }
    if (message.byteLength === 32) return this._begun(peer, message, via)

    const slot = this._slots.get(peer)
    if (slot === undefined) return nothing
    if (message.byteLength === 96) {
      if (slot.asking === null || !read(slot.asking, message, peer)) return nothing
      const answer = slot.asking.write()
      this._made(slot, slot.asking)
      return { answer, ready: true }
    }
    if (message.byteLength === 64) {
      const made = slot.answering.find(({ handshake }) => read(handshake, message, peer))
      if (made === undefined) return nothing
      this._made(slot, made.handshake)
      return { answer: null, ready: true }
    }
    return nothing
  }

  seal(peer: string, plain: Uint8Array): Uint8Array {
    return this._slots.get(peer)!.current!.seal(plain)
  }

  open(peer: string, sealed: Uint8Array): Uint8Array | null {
    const slot = this._slots.get(peer)
    if (slot === undefined) return null
    const plain = slot.current?.open(sealed) ?? null
    if (plain !== null) return plain
    if (slot.before === null) return null
    if (this.now() > slot.until) {
      slot.before = null
      return null
    }
    return slot.before.open(sealed)
  }

  // Time for a new one: Bitchat's own apps give one up after an hour, or a
  // thousand messages.
  stale(peer: string): boolean {
    const slot = this._slots.get(peer)
    if (slot === undefined || slot.current === null) return false
    return this.now() - slot.since > LIFE || slot.current.sent >= MESSAGES
  }

  // Over: they left, or we did.
  drop(peer: string): void {
    this._slots.delete(peer)
  }

  _begun(
    peer: string,
    message: Uint8Array,
    via: unknown
  ): { answer: Uint8Array | null; ready: boolean } {
    const nothing = { answer: null, ready: false }
    const now = this.now()
    const known = this._slots.get(peer) ?? null
    // Both began at once: the lower id's goes on, and the other end drops
    // theirs by the same rule.
    const asking = known !== null && known.asking !== null && now - known.asked < PATIENCE
    if (asking && this._me < peer) return nothing

    this._taken = this._taken.filter((at) => now - at < MINUTE)
    if (this._taken.length >= ALL) return nothing
    this._taken.push(now)

    const handshake = new Handshake(this._keys, false)
    let answer
    try {
      handshake.read(message)
      answer = handshake.write()
    } catch {
      return nothing
    }
    const slot = this._slot(peer)
    slot.heard = now
    slot.answering = slot.answering.filter((a) => now - a.at < PATIENCE)
    slot.answering.push({ handshake, via, at: now })
    const theirs = slot.answering.filter((a) => a.via === via)
    if (theirs.length > ANSWERING) slot.answering.splice(slot.answering.indexOf(theirs[0]), 1)
    return { answer, ready: false }
  }

  _made(slot: Slot, handshake: Handshake): void {
    slot.before = slot.current
    slot.until = this.now() + GRACE
    slot.current = handshake.split()
    slot.since = this.now()
    slot.key = handshake.remote
    slot.asking = null
    slot.answering = []
  }

  _slot(peer: string): Slot {
    let slot = this._slots.get(peer)
    if (slot === undefined) {
      if (this._slots.size >= this.most) this._forget()
      slot = {
        asking: null,
        asked: 0,
        answering: [],
        heard: 0,
        current: null,
        since: 0,
        before: null,
        until: 0,
        key: null
      }
    } else {
      this._slots.delete(peer)
    }
    // Last in is last used.
    this._slots.set(peer, slot)
    return slot
  }

  // The one unused longest goes: first of those anyone could have begun, and
  // one we're in the middle of beginning last.
  _forget(): void {
    const all = [...this._slots]
    const found =
      all.find(([, slot]) => slot.current === null && slot.asking === null) ??
      all.find(([, slot]) => slot.asking === null) ??
      all[0]
    this._slots.delete(found[0])
  }
}

// Reads their half, or leaves the handshake as it was: anyone can send
// rubbish in someone's name, and the real one may still come. The key they
// give must be the one their id is made from.
function read(handshake: Handshake, message: Uint8Array, peer: string): boolean {
  const before = { ...handshake }
  try {
    handshake.read(message)
    if (idOf(handshake.remote!) === peer) return true
  } catch {
    // Not theirs, or not for this one.
  }
  Object.assign(handshake, before)
  return false
}
