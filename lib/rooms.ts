import '#nostr-globals'
import EventEmitter from 'bare-events'
import b4a from 'b4a'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import * as nip44 from 'nostr-tools/nip44'
import * as pure from 'nostr-tools/pure'
import type { Event } from 'nostr-tools/pure'
import { derive } from './geo.ts'

// Application data, replaced by its newest under the same `d` tag (NIP-78).
export const KIND = 30078
// The most a record's data may be, and a slot's name, in bytes. Signed,
// sealed and padded, the largest still fits a relay's frame.
export const RECORD = 16 * 1024
const SLOT = 64
// Records kept per room, and per author in it, unless the app says otherwise:
// past either, the oldest goes, as someone's old phone would, and everyone
// keeps the same ones.
export const RECORDS = 256
export const EACH = 8
// How many of ours get the same second: a relay's answer ends at a second, and
// what's past it in that second couldn't be asked for.
const TOGETHER = 20
// How far ahead of our clock a record may be dated, in seconds: further, and
// it couldn't be replaced for as long.
export const AHEAD = 60 * 60
// What replaces a record dated at that limit is dated just past it.
const GRACE = 60

export interface RoomRecord {
  slot: string
  data: Uint8Array
  // Who signed it: a Nostr public key, hex.
  author: string
  // Whether anyone in the room may replace it.
  shared: boolean
  // When it was signed, in seconds.
  at: number
}

interface Held extends RoomRecord {
  event: Event
}

interface Room {
  id: string
  secret: Uint8Array
  publicKey: string
  seal: Uint8Array
  names: Uint8Array
  // By `d` tag.
  records: Map<string, Held>
  // Ids of events in slots we don't take, the latest `most` of them, so
  // each link doesn't bring them again.
  refused: Set<string>
}

// What's kept between runs: each room's records, as signed.
export interface RoomsState {
  [id: string]: Event[]
}

// Small sealed records shared by everyone who holds a room's secret. A record
// has a slot, a name the app picks, and the newest in a slot replaces the one
// before. Each author has slots of their own, which nobody else can write;
// a shared slot is everyone's. Only the shared slots the app names are taken,
// and of people's own ones too if it names those. That keeps out what no one
// reads, not someone with the secret who signs with many keys.
//
// A record is an event signed by its author, sealed inside one signed by a
// key from the room's secret. Both carry the same date, and the inner one
// names the room and the slot, so nobody can pass an old record off as new,
// or as from another room, slot or person. Without the secret it's one
// unknown key with sealed data.
//
// Records go as they were signed, never signed again by whoever passes them
// on, over anything: relays (`RoomRelays` in ./rooms-nostr.ts) and direct
// links (`RoomLinks` in ./rooms-link.ts). Which is newest is the relays' own
// rule (NIP-01), the later date and then the lower id, so everyone settles on
// the same one whichever way it came.
//
// Events: record (id, RoomRecord), event (id, Event, from) with each new
// event for the paths to pass on, rooms when one is followed or left, change
// when there's something to save.
export default class Rooms extends EventEmitter {
  now: () => number
  publicKey: string
  // Records kept in a room, and of each author in it.
  most: number
  each: number

  _author: Uint8Array
  _rooms: Map<string, Room>
  _byKey: Map<string, Room>
  _shared: Set<string>
  // Null for any.
  _own: Set<string> | null
  // Saved records of rooms not followed yet.
  _state: Map<string, unknown[]>
  _trusted: boolean
  _steady: boolean

  // `author`: the Nostr secret key your records are signed with. `shared`:
  // the shared slots a room has. `own`: the slots each author may have of
  // their own; any, if not given. `most` and `each`: how many records a room
  // and an author may have, the same for everyone in it. `trusted`: `state`
  // is only ever what we wrote ourselves, so its signatures, checked when each
  // record came, aren't again: a second or more on a phone for a thousand.
  // `steady`: what you saved keeps its date whatever the clock says now, for
  // a room where losing a change is worse than one waiting. Else one dated
  // ahead is signed again at the next start, so others take it; with a clock
  // that's behind then, an older copy elsewhere would be the newer.
  constructor(
    author: Uint8Array,
    opts: {
      shared?: string[]
      own?: string[]
      most?: number
      each?: number
      now?: () => number
      state?: RoomsState
      trusted?: boolean
      steady?: boolean
    } = {}
  ) {
    super()

    this.now = opts.now ?? Date.now
    this.publicKey = pure.getPublicKey(author)
    this.most = opts.most ?? RECORDS
    this.each = opts.each ?? EACH

    this._author = author
    this._shared = new Set(opts.shared)
    this._own = opts.own === undefined ? null : new Set(opts.own)
    this._rooms = new Map()
    this._byKey = new Map()
    this._state = new Map(Object.entries(opts.state ?? {}))
    this._trusted = opts.trusted === true
    this._steady = opts.steady === true
  }

  toJSON(): RoomsState {
    const state: Record<string, unknown[]> = Object.fromEntries(this._state)
    for (const room of this._rooms.values()) {
      state[room.id] = [...room.records.values()].map((r) => r.event)
    }
    return state as RoomsState
  }

  followed(): string[] {
    return [...this._rooms.keys()]
  }

  // Take part in a room, under the app's own `id` for it: one id for each
  // secret. Its records from the last run are there at once.
  follow(id: string, secret: Uint8Array): void {
    if (this._rooms.has(id)) return
    const key = derive(secret, 'anypath room key')
    if (this._byKey.has(key.publicKey)) throw new Error('Room followed already: ' + id)
    const room: Room = {
      id,
      secret: key.secret,
      publicKey: key.publicKey,
      seal: label(secret, 'anypath room seal'),
      names: label(secret, 'anypath room names'),
      records: new Map(),
      refused: new Set()
    }
    this._rooms.set(id, room)
    this._byKey.set(room.publicKey, room)

    const saved = this._state.get(id)
    this._state.delete(id)
    for (const event of Array.isArray(saved) ? saved : []) this._load(room, event)
    this.emit('rooms')
  }

  // Leave a room, and forget its records here.
  unfollow(id: string): void {
    const room = this._rooms.get(id)
    this._state.delete(id)
    if (room === undefined) return
    this._rooms.delete(id)
    this._byKey.delete(room.publicKey)
    this.emit('rooms')
    this.emit('change')
  }

  // A shared slot's record, or an author's own; yours if none is given.
  get(
    id: string,
    slot: string,
    opts: { shared?: boolean; author?: string } = {}
  ): RoomRecord | null {
    const room = this._rooms.get(id)
    if (room === undefined) return null
    const name = opts.shared ? shared(slot) : owned(opts.author ?? this.publicKey, slot)
    const held = room.records.get(hide(room, name))
    return held === undefined ? null : record(held)
  }

  records(id: string): RoomRecord[] {
    return [...(this._rooms.get(id)?.records.values() ?? [])].map(record)
  }

  // Put a record in a slot of yours, or a shared one, replacing what's there.
  // Past `each` slots of yours, the oldest goes. Empty data takes one away:
  // a record saying so stays, for the others.
  put(id: string, slot: string, data: Uint8Array, opts: { shared?: boolean } = {}): void {
    if (data.byteLength > RECORD) throw new Error('Record too big: ' + data.byteLength)
    if (b4a.byteLength(slot) > SLOT) throw new Error('Slot name too long: ' + slot)
    const place = { slot, shared: opts.shared === true }
    if (!this._takes(place)) throw new Error('Not a slot of this room: ' + slot)
    const name = opts.shared ? shared(slot) : owned(this.publicKey, slot)
    this._put(this._rooms.get(id)!, name, data, 0)
  }

  // Where a room's members look for each other on a DHT.
  topic(secret: Uint8Array): Uint8Array {
    return label(secret, 'anypath room topic')
  }

  // Each room's key, for relays, with its id.
  keys(): Map<string, string> {
    return new Map([...this._byKey].map(([key, room]) => [key, room.id]))
  }

  // One of a room's records as signed, by the name it has outside, or null.
  event(id: string, name: string): Event | null {
    return this._rooms.get(id)?.records.get(name)?.event ?? null
  }

  // Every record of a room as signed, for a path to pass on.
  events(id: string): Event[] {
    return [...(this._rooms.get(id)?.records.values() ?? [])].map((r) => r.event)
  }

  // An event from a path, `from` whichever it was. True if it's what we hold
  // now, new or not; false if it's one we don't keep (older, dated too far
  // ahead, in a slot the app doesn't name, no room for it); null if it isn't a record of a room of ours.
  take(event: unknown, from: unknown = null): boolean | null {
    if (!isRecord(event)) return null
    const room = this._byKey.get(event.pubkey)
    if (room === undefined) return null
    const before = room.records.get(event.tags[0][1])
    if (before?.event.id === event.id) return true
    if (before !== undefined && !newer(event, before.event)) return false
    const held = open(room, event)
    if (held === null) return null
    if (event.created_at > this._latest(before !== undefined)) return false
    if (!this._takes(held)) {
      room.refused.add(event.id)
      if (room.refused.size > this.most) room.refused.delete(room.refused.values().next().value!)
      return false
    }
    room.records.set(event.tags[0][1], held)
    this._trim(room, held)
    if (room.records.get(event.tags[0][1]) !== held) return false
    this._keep(room, held, from)
    return true
  }

  // Which records to ask for of those someone holds, each by its name, date
  // and id.
  wanted(id: string, held: [name: string, at: number, id: string][]): typeof held {
    const room = this._rooms.get(id)!
    // In a full room, what a new one has to be newer than: looked for once.
    // With nothing to make way it's asked for, and `take` decides.
    const full = room.records.size >= this.most
    const oldest = full ? this._replaceable(room) : null
    return held.filter(([name, at, eventId]) => {
      if (room.refused.has(eventId)) return false
      const before = room.records.get(name)
      if (at > this._latest(before !== undefined)) return false
      const event = { created_at: at, id: eventId }
      if (before !== undefined) return newer(event, before.event)
      return oldest === null || newer(event, oldest.event)
    })
  }

  // The first to make way in a full room. One of yours too once you have as
  // many as an author may, as the new one may be yours, from another device.
  _replaceable(room: Room): Held | null {
    const records = [...room.records.values()].filter((r) => !r.shared)
    const mine = records.filter((r) => r.author === this.publicKey)
    return mine.length >= this.each ? oldest(records) : this._oldest(records)
  }

  // Yours, dated again: something later that isn't a record sits in its
  // place on a relay, put there by someone with the room's key.
  renew(event: Event, after: number): void {
    const room = this._byKey.get(event.pubkey)
    const held = room?.records.get(event.tags[0][1])
    if (held === undefined || held.author !== this.publicKey) return
    if (after >= this._seconds() + AHEAD) return
    this._put(room!, nameOf(held), held.data, after + 1)
  }

  _takes({ slot, shared }: { slot: string; shared: boolean }): boolean {
    return shared ? this._shared.has(slot) : this._own === null || this._own.has(slot)
  }

  _seconds(): number {
    return Math.floor(this.now() / 1000)
  }

  // The latest date taken now, in seconds.
  _latest(replacing: boolean): number {
    return this._seconds() + AHEAD + (replacing ? GRACE : 0)
  }

  // The first second from `at` that isn't full of records.
  _free(room: Room, at: number): number {
    const dates = new Map<number, number>()
    for (const held of room.records.values()) {
      if (held.at >= at) dates.set(held.at, (dates.get(held.at) ?? 0) + 1)
    }
    while ((dates.get(at) ?? 0) >= TOGETHER) at++
    return at
  }

  _put(room: Room, name: string, data: Uint8Array, atLeast: number): void {
    const d = hide(room, name)
    const before = room.records.get(d)
    const at = this._free(room, Math.max(this._seconds(), (before?.at ?? 0) + 1, atLeast))
    const inner = pure.finalizeEvent(
      {
        kind: KIND,
        created_at: at,
        tags: [
          ['d', name],
          ['room', room.publicKey]
        ],
        content: b4a.toString(data, 'base64')
      },
      this._author
    )
    const event = pure.finalizeEvent(
      {
        kind: KIND,
        created_at: at,
        tags: [['d', d]],
        content: nip44.encrypt(JSON.stringify(plain(inner)), room.seal)
      },
      room.secret
    )
    this._keep(
      room,
      { ...split(name)!, data, author: this.publicKey, at, event: plain(event) },
      null
    )
  }

  _keep(room: Room, held: Held, from: unknown): void {
    room.records.set(held.event.tags[0][1], held)
    this._trim(room, held)
    this.emit('event', room.id, held.event, from)
    this.emit('record', room.id, record(held))
    this.emit('change')
  }

  // One saved. Yours, dated ahead because the clock was wrong then, is
  // signed again, as nobody would take it, unless dates here are steady.
  _load(room: Room, event: unknown): void {
    if (!isRecord(event) || event.pubkey !== room.publicKey) return
    const held = open(room, event, this._trusted)
    if (held === null) return
    if (!this._takes(held)) return
    const mine = held.author === this.publicKey
    if (event.created_at <= this._latest(true) || (mine && this._steady)) {
      room.records.set(event.tags[0][1], held)
    } else if (mine) {
      this._put(room, nameOf(held), held.data, 0)
    }
  }

  // Down to what's kept once `added` is in: its author's newest, then the
  // room's, where yours and the shared ones stay.
  _trim(room: Room, added: Held): void {
    if (!added.shared && room.records.size > this.each) {
      const theirs = [...room.records.values()].filter(
        (r) => !r.shared && r.author === added.author
      )
      if (theirs.length > this.each) this._drop(room, oldest(theirs))
    }
    if (room.records.size > this.most) this._drop(room, this._oldest([...room.records.values()]))
  }

  _drop(room: Room, held: Held | null): void {
    if (held !== null) room.records.delete(held.event.tags[0][1])
  }

  _oldest(records: Held[]): Held | null {
    return oldest(records.filter((r) => !r.shared && r.author !== this.publicKey))
  }
}

function oldest(records: Held[]): Held | null {
  let found: Held | null = null
  for (const held of records) if (found === null || newer(found.event, held.event)) found = held
  return found
}

// A key for one use, from a room's secret.
export function label(secret: Uint8Array, use: string): Uint8Array {
  return hmac(sha256, secret, b4a.from(use))
}

// As relays keep them (NIP-01): the later date, then the lower id.
export function newer(
  a: { created_at: number; id: string },
  b: { created_at: number; id: string }
): boolean {
  return a.created_at === b.created_at ? a.id < b.id : a.created_at > b.created_at
}

// A record's event, checked and opened: both signatures, and that the inner
// one names this room, this slot and this date. `trusted`: the signatures were
// checked before.
function open(room: Room, event: Event, trusted = false): Held | null {
  if (!trusted && !pure.verifyEvent(plain(event))) return null
  let inner: any
  try {
    inner = JSON.parse(nip44.decrypt(event.content, room.seal))
  } catch {
    return null
  }
  if (!isEvent(inner) || inner.tags.length !== 2) return null
  const [d, where] = inner.tags
  if (d[0] !== 'd' || where[0] !== 'room' || where[1] !== room.publicKey) return null
  if (inner.created_at !== event.created_at || hide(room, d[1]) !== event.tags[0][1]) return null
  const name = split(d[1])
  if (name === null || (!name.shared && !d[1].startsWith(inner.pubkey + ':'))) return null
  const data = bytes(inner.content)
  if (data === null || (!trusted && !pure.verifyEvent(plain(inner)))) return null
  const { slot, shared } = name
  return { slot, shared, data, author: inner.pubkey, at: inner.created_at, event: plain(event) }
}

function bytes(content: string): Uint8Array | null {
  try {
    const data = b4a.from(content, 'base64')
    return data.byteLength > RECORD ? null : data
  } catch {
    return null
  }
}

// A slot's full name: `*:picture`, everyone's, or `<author>:profile`.
function shared(slot: string): string {
  return '*:' + slot
}

function owned(author: string, slot: string): string {
  return author + ':' + slot
}

function nameOf(held: Held): string {
  return held.shared ? shared(held.slot) : owned(held.author, held.slot)
}

function split(name: string): { slot: string; shared: boolean } | null {
  const at = name.indexOf(':')
  const slot = name.slice(at + 1)
  if (at === -1 || b4a.byteLength(slot) > SLOT) return null
  return { slot, shared: name.slice(0, at) === '*' }
}

// As anyone without the secret sees it.
function hide(room: Room, name: string): string {
  return b4a.toString(hmac(sha256, room.names, b4a.from(name)), 'hex')
}

function record({ slot, data, author, shared, at }: Held): RoomRecord {
  return { slot, data, author, shared, at }
}

// Only what's signed. Without this nostr-tools trusts a mark it leaves on
// events it checked before, and whatever a relay added is kept.
function plain(e: Event): Event {
  const { id, pubkey, created_at, kind, tags, content, sig } = e
  return { id, pubkey, created_at, kind, tags, content, sig }
}

function isEvent(event: any): event is Event {
  return (
    typeof event === 'object' &&
    event !== null &&
    event.kind === KIND &&
    typeof event.id === 'string' &&
    typeof event.pubkey === 'string' &&
    typeof event.sig === 'string' &&
    typeof event.content === 'string' &&
    Number.isSafeInteger(event.created_at) &&
    Array.isArray(event.tags) &&
    event.tags.every(
      (tag: any) =>
        Array.isArray(tag) && tag.length === 2 && tag.every((v) => typeof v === 'string')
    )
  )
}

export function isRecord(event: unknown): event is Event {
  return isEvent(event) && event.tags.length === 1 && event.tags[0][0] === 'd'
}
