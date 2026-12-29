import EventEmitter from 'bare-events'
import b4a from 'b4a'
import { idOf, keys } from './bitchat/keys.ts'
import type { Keys } from './bitchat/keys.ts'
import { Mesh, tidy } from './bitchat/mesh.ts'
import type { After, BitchatLink, Person } from './bitchat/mesh.ts'
import { ENCRYPTED, FILE, HANDSHAKE, MESSAGE, encode, packet } from './bitchat/packet.ts'
import type { Packet } from './bitchat/packet.ts'
import * as inside from './bitchat/payloads.ts'
import type { Attached } from './bitchat/payloads.ts'
import * as route from './bitchat/route.ts'
import { uuid } from './bitchat/uuid.ts'
import { Sessions } from './bitchat/sessions.ts'
import { sha256 } from '@noble/hashes/sha2.js'
import type { Caps, Carrier, CarrierState, Outgoing, Peer, Reach, Seen, Sent } from './types.ts'

// Bitchat's own Bluetooth mesh, so someone with Bitchat and someone with this
// can talk: the chat everyone near is in, private messages, photos and files.
// The app finds the phones and hands each connection over; this speaks what
// Bitchat's apps speak on it.

export type { BitchatLink }

// The one public chat, everyone near and whoever they reach.
export const NEARBY = 'nearby'

// Bluetooth's names for what Bitchat's apps look for.
export const SERVICE = 'f47b5e2d-4a9e-4c5a-9b3f-8e1d2c3a4b5c'
export const CHARACTERISTIC = 'a1b2c3d4-e5f6-4a5b-8c9d-0e1f2a3b4c5d'

// A file goes in at most this many pieces, or Bitchat won't have it.
const MOST_PIECES = 256
// What each holds, at least, on the links Bitchat's apps make.
const PIECE = 440
const AROUND_FILE = 512

const CAPS: Caps = {
  text: 4000,
  direct: true,
  broadcast: true,
  replicate: false,
  files: MOST_PIECES * PIECE - AROUND_FILE,
  attached: MOST_PIECES * PIECE - AROUND_FILE,
  reactions: 'text',
  replies: 'text',
  receipts: 'delivered',
  throughput: 10000,
  range: 'room',
  // A private message is, and what's said to everyone isn't.
  private: false,
  proves: 'key',
  data: false
}

const CAN = inside.FILES | inside.FILE_RECEIPTS
const TICK_AGAIN = 10000
const NO_SESSION = 30000
const NO_ANSWER = 60000
const NEVER_WENT = 10 * 60000
const MOST_TRIES = 3
const MOST_WAITING = 200
const TAKEN_FOR = 7 * 60 * 60000
const MOST_TAKEN = 5000
const FAILURES = 3
// Caught up on, from one person and by one link, in ten minutes.
const OLD_EACH = 200
const OLD_LINK = 1500
// Private messages a minute from someone the app doesn't know.
// A long one is many, and goes up to three times.
const PRIVATE_EACH = 120
const PRIVATE_LINK = 300
const OLD = 2 * 60000
const MINUTE = 60000

// A message to one person until they say they have it: a long one goes in
// parts, each with a name of its own.
interface Pending {
  to: string
  sent: Sent
  parts: Part[]
  file: boolean
  since: number
  // When it last went, and how often it has.
  went: number
  tries: number
  // On its way now, and in which session it went.
  going: boolean
  session: unknown
}

interface Part {
  id: string | null
  body: Uint8Array
  arrived: boolean
}

// The short form of someone's key that packets on the mesh carry, and what
// they write over Nostr too (`Incoming.bitchat`).
export function meshId(address: string): string {
  return idOf(b4a.from(address, 'hex'))
}

export interface BitchatState {
  // Messages taken already, by name, and when: others on the mesh play them
  // back for hours.
  taken?: [string, number][]
  // The same for private ones.
  told?: [string, number][]
  // Keys proven to sign for someone: theirs, and the one they sign with.
  signers?: [string, string][]
}

export default class BitchatCarrier extends EventEmitter implements Carrier {
  name: string
  caps: Caps
  now: () => number
  limit: number
  each: number
  // Ours, as others address us.
  address: string
  _on: boolean
  _keys: Keys
  _mesh: Mesh
  _sessions: Sessions
  _pending: Pending[]
  _taken: Map<string, number>
  _told: Map<string, number>
  // Messages in a row that wouldn't open, and when we last began anew for it.
  _failed: Map<string, { count: number; began: number }>
  _signers: Map<string, string>
  // Who has said, inside the session there is, what they can do.
  _can: Map<string, number>
  _kept: Set<string>
  _counts: Counts
  _nextId: number

  constructor(
    seed: Uint8Array,
    opts: {
      name?: string
      nick?: string
      now?: () => number
      after?: After
      state?: BitchatState | null
      limit?: number
      each?: number
    } = {}
  ) {
    super()

    this.name = opts.name ?? 'bitchat'
    this.caps = CAPS
    this.now = opts.now ?? Date.now
    // Lines a minute let in to the public chat by one link, and from one
    // person. Someone the app knows, who has proven it's them, isn't counted.
    this.limit = opts.limit ?? 300
    this.each = opts.each ?? 30

    this._on = false
    this._keys = keys(seed)
    this.address = hex(this._keys.noise.publicKey)
    this._mesh = new Mesh(this._keys, {
      name: opts.nick,
      can: CAN,
      now: this.now,
      after: opts.after
    })
    this._sessions = new Sessions(this._keys.noise, { now: this.now })
    this._pending = []
    this._taken = new Map(opts.state?.taken ?? [])
    this._told = new Map(opts.state?.told ?? [])
    this._failed = new Map()
    this._signers = new Map(opts.state?.signers ?? [])
    this._can = new Map()
    this._kept = new Set()
    this._counts = new Counts(this.now)
    this._nextId = 1

    this._mesh.on('packet', (p: any, via: any) => this._packet(p, via))
    this._mesh.on('doubted', (id: any) => this._prove(id))
    this._mesh.on('left', (id: any) => this._over(id))
    this._mesh.on('person', (person: any) => this._person(person))
    this._mesh.on('update', () => this.emit('update'))
    for (const [noise, sign] of this._signers) this._known(noise, sign)
  }

  get state(): CarrierState {
    if (!this._on) return 'off'
    return this.live() ? 'on' : 'connecting'
  }

  get nick(): string {
    return this._mesh.name
  }

  set nick(nick: string) {
    if (nick === this._mesh.name) return
    this._mesh.name = nick
    this._mesh.announce()
  }

  // Wanted: the app is looking for phones, whether or not one is linked yet.
  start(): void {
    this._on = true
    this.emit('update')
  }

  // Say goodbye. The app closes the links once `leave` is done.
  stop(): void {
    if (!this._on) return
    this._mesh.leave()
    this._on = false
    for (const id of this._mesh.people.keys()) this._over(id)
    // Nothing more can be heard about these.
    for (const pending of [...this._pending]) this._fail(pending, 'BITCHAT_OFFLINE')
    this.emit('update')
  }

  add(link: BitchatLink): void {
    this._mesh.add(link)
  }

  remove(link: BitchatLink): void {
    this._mesh.remove(link)
  }

  // The address of who's at a link's other end, once they've said so on it.
  // Only a hint, for which link to give up when there's no room for another:
  // anyone can play back what someone else said, so one that works is never
  // closed for this alone.
  whose(link: BitchatLink): string | null {
    const id = this._mesh.whose(link)
    const person = id === null ? undefined : this._mesh.people.get(id)
    return person === undefined ? null : hex(person.noise)
  }

  // To call every second while it's on.
  tick(): void {
    this._mesh.tick()
    const now = this.now()
    for (const pending of [...this._pending]) {
      if (pending.going) {
        // A link that hangs without closing.
        if (now - pending.went > NEVER_WENT) this._fail(pending, 'NOT_SENT')
        continue
      }
      const waited = now - pending.since
      if (pending.tries === 0) {
        if (waited > NO_SESSION) {
          this._fail(pending, this._sessions.ready(pending.to) ? 'NO_FILES' : 'NO_ANSWER')
        } else this._try(pending)
      } else if (waited > NO_ANSWER) this._fail(pending, 'NO_ANSWER')
      else if (now - pending.went > TICK_AGAIN && pending.tries < MOST_TRIES) {
        if (!pending.file || this._lost(pending)) this._try(pending)
      }
    }
  }

  // People the app knows by these addresses: never forgotten, and asked to
  // prove who they are when they're near, so what they say to everyone is
  // known to be theirs.
  keep(addresses: string[]): void {
    this._kept = new Set(addresses.filter(isKey).map((a) => meshId(a)))
    this._mesh.pin([...this._kept])
    for (const id of this._kept) if (this._mesh.around(id)) this._prove(id)
  }

  live(): boolean {
    return this._on && this._mesh.links > 0
  }

  reaches(peer: Peer): Reach {
    const address = peer.addresses[this.name]?.[0]
    if (address === undefined || !this.live()) return 'no'
    if (address === NEARBY) return 'now'
    return isKey(address) && this._mesh.around(meshId(address)) ? 'now' : 'no'
  }

  peers(): Seen[] {
    const now = this.now()
    const seen: Seen[] = []
    for (const person of this._mesh.people.values()) {
      if (person.name === '') continue
      seen.push({
        carrier: this.name,
        address: hex(person.noise),
        name: person.name,
        since: now - person.at,
        reach: this.live() && this._mesh.around(person.id) ? 'now' : 'no',
        detail: { linked: this._mesh.linked(person.id), files: this._takesFiles(person) }
      })
    }
    return seen
  }

  send(peer: Peer, out: Outgoing): Sent {
    const sent: Sent = {
      id: this._nextId++,
      via: this.name,
      state: 'sending',
      reason: null,
      address: null,
      as: 'text',
      next: []
    }
    const address = peer.addresses[this.name]?.[0]
    if (!this.live()) return fail(sent, 'BITCHAT_OFFLINE')
    if (address === undefined) return fail(sent, 'NO_ADDRESS')
    sent.address = address

    const text = out.action === undefined ? out.text : `* ${this.nick} ${out.action} *`
    if (b4a.byteLength(text) > this.caps.text) return fail(sent, 'TOO_LONG')
    if (address === NEARBY) return this._sayAll(sent, text, out)
    if (!isKey(address)) return fail(sent, 'NO_ADDRESS')
    return this._sayOne(sent, address, text, out)
  }

  // Tell someone the Nostr key we read, proven to be ours, so their Bitchat
  // can write to it when we're apart: what adding a favourite does there. It
  // makes the two keys one person to them, so only when the user says so.
  share(address: string, secret: Uint8Array): Sent {
    const sent: Sent = {
      id: this._nextId++,
      via: this.name,
      state: 'sending',
      reason: null,
      address,
      as: 'text',
      next: []
    }
    if (!this.live()) return fail(sent, 'BITCHAT_OFFLINE')
    // An iPhone takes only the signed one, and Android only the key alone; each
    // passes over the other, whichever comes first.
    const said = [route.bind(this._keys, secret), route.name(secret)]
    const parts = said.map((text) => this._part(inside.TEXT, uuid(), text))
    return this._queue(sent, meshId(address), parts, false)
  }

  toJSON(): BitchatState {
    const now = this.now()
    return {
      taken: [...this._taken].filter(([, at]) => now - at < TAKEN_FOR),
      told: [...this._told].filter(([, at]) => now - at < TAKEN_FOR),
      signers: [...this._signers]
    }
  }

  _sayAll(sent: Sent, text: string, out: Outgoing): Sent {
    let type = MESSAGE
    let payload: Uint8Array = b4a.from(text)
    if (out.file !== undefined) {
      const file = named(out.file, this.now())
      if (tooLong(file, this.caps.attached!)) return fail(sent, 'TOO_LONG')
      type = FILE
      payload = inside.encodeFile(file)
    } else if (text.trim() === '') return fail(sent, 'EMPTY')

    const { packet, went } = this._mesh.say(type, payload)
    sent.ref = publicId(packet)
    went.then((ok) => this._settle(sent, ok ? 'sent' : 'failed', ok ? null : 'NOT_SENT'))
    return sent
  }

  _sayOne(sent: Sent, address: string, text: string, out: Outgoing): Sent {
    const to = idOf(b4a.from(address, 'hex'))
    if (!this._mesh.around(to)) return fail(sent, 'NOT_NEAR')
    if (this._pending.length >= MOST_WAITING) return fail(sent, 'BUSY')

    if (out.file !== undefined) {
      const file = named(out.file, this.now())
      if (tooLong(file, this.caps.attached!)) return fail(sent, 'TOO_LONG')
      const id = inside.fileId(this._mesh.me, to, file.name)
      const body = inside.encodeInner(inside.PRIVATE_FILE, inside.encodeFile(file))
      if (id !== null) sent.ref = id
      return this._queue(sent, to, [{ id, body, arrived: false }], true)
    }
    if (text === '') return fail(sent, 'EMPTY')
    const parts = inside
      .split(text, inside.MOST_TEXT)
      .map((part) => this._part(inside.TEXT, uuid(), part))
    sent.ref = parts[0].id!
    return this._queue(sent, to, parts, false)
  }

  _part(type: number, id: string, text: string): Part {
    return { id, body: inside.encodeInner(type, inside.encodeText(id, text)), arrived: false }
  }

  _queue(sent: Sent, to: string, parts: Part[], file: boolean): Sent {
    const pending: Pending = {
      to,
      sent,
      parts,
      file,
      since: this.now(),
      went: -Infinity,
      tries: 0,
      going: false,
      session: null
    }
    this._pending.push(pending)
    this._try(pending)
    return sent
  }

  // Sends what hasn't arrived, once there's a session: begins one if not, and
  // it goes when that's made.
  _try(pending: Pending): void {
    const { to } = pending
    if (!this._sessions.ready(to)) return this._begin(to)
    if (this._sessions.stale(to)) {
      this._begin(to)
      // Too long on the way: theirs may be gone before it's all there.
      if (pending.file) return
    }
    if (pending.file) {
      // Only to an app that said, in this session, that it opens these: an
      // older one would show nothing, and nobody would know.
      const can = this._can.get(to)
      if (can === undefined) return
      if ((can & inside.FILES) === 0) return this._fail(pending, 'NO_FILES')
    }

    pending.went = this.now()
    pending.tries++
    pending.session = this._sessions.current(to)
    const left = pending.parts.filter((part) => !part.arrived)
    const all = left.map((part) => this._tell(to, part.body))
    if (!pending.file) return
    pending.going = true
    Promise.all(all).then((went) => {
      if (!this._pending.includes(pending)) return
      pending.going = false
      if (went.includes(false)) {
        // Cut off with the session it went in: they may be back by another link.
        if (this._lost(pending) && pending.tries < MOST_TRIES) return this._try(pending)
        return this._fail(pending, 'NOT_SENT')
      }
      pending.went = this.now()
      // Whether one with no name for both ends arrived is never said.
      if (this._answered(pending)) return
      this._pending.splice(this._pending.indexOf(pending), 1)
      this._settle(pending.sent, 'sent', null)
    })
  }

  // Whether it went in a session since replaced: they may have started afresh
  // and not been able to read it.
  _lost(pending: Pending): boolean {
    return pending.session !== this._sessions.current(pending.to)
  }

  _answered(pending: Pending): boolean {
    const can = this._can.get(pending.to) ?? 0
    if (pending.parts[0].id === null || (can & inside.FILE_RECEIPTS) === 0) return false
    // From when it had all gone, however long that took.
    pending.since = this.now()
    return true
  }

  _tell(to: string, body: Uint8Array): Promise<boolean> {
    return this._mesh.tell(to, ENCRYPTED, this._sessions.seal(to, body))
  }

  _begin(to: string): void {
    const message = this._sessions.begin(to)
    if (message !== null) this._mesh.tell(to, HANDSHAKE, message)
  }

  _fail(pending: Pending, reason: string): void {
    this._pending.splice(this._pending.indexOf(pending), 1)
    this._settle(pending.sent, 'failed', reason)
  }

  _settle(sent: Sent, state: Sent['state'], reason: string | null): void {
    sent.state = state
    sent.reason = reason
    this.emit('sent', sent)
  }

  // They left, or we did: the next words are in a new session.
  _over(id: string): void {
    this._sessions.drop(id)
    this._can.delete(id)
    this._failed.delete(id)
  }

  _packet(p: Packet, via: any): void {
    if (p.type === HANDSHAKE) this._handshake(p, via)
    else if (p.type === ENCRYPTED) this._encrypted(p, via)
    else this._public(p, via)
  }

  _handshake(p: Packet, via: any): void {
    const { answer, ready } = this._sessions.take(p.from, p.payload, via)
    if (answer !== null) this._mesh.tell(p.from, HANDSHAKE, answer)
    if (!ready) return

    this._can.delete(p.from)
    this._opened(p.from)
    this._mesh.heard(p.from, via)
    this._tell(p.from, inside.encodeInner(inside.STATE, this._state()))
    for (const pending of [...this._pending]) {
      if (pending.to === p.from && !pending.file) this._try(pending)
    }
  }

  _state(): Uint8Array {
    return inside.encodeState(CAN, this._keys.sign.publicKey)
  }

  _encrypted(p: Packet, via: any): void {
    const { from } = p
    const plain = this._sessions.open(from, p.payload)
    if (plain === null) {
      this._unopened(from)
      return
    }
    this._opened(from)
    this._mesh.heard(from, via)
    const found = inside.decodeInner(plain)
    if (found === null) return
    const { type, body } = found

    if (type === inside.STATE) this._stated(from, body)
    else if (type === inside.DELIVERED || type === inside.READ) {
      this._arrived(from, b4a.toString(body))
    } else if (type === inside.ROUTE_EXCHANGE) this._route(from, b4a.toString(body))
    else if (type === inside.TEXT) this._private(p, via, body)
    else if (type === inside.PRIVATE_FILE) this._file(p, via, body)
  }

  // They hold a session we don't: one of us started afresh. But anyone can send
  // something that won't open in their name, so where there is a session it
  // takes several, and then not often.
  _unopened(from: string): void {
    if (!this._mesh.around(from) || this._sessions.answering(from)) return
    if (!this._sessions.ready(from)) return this._begin(from)
    const failed = this._failed.get(from) ?? { count: 0, began: -Infinity }
    failed.count++
    this._failed.set(from, failed)
    if (failed.count < FAILURES || this.now() - failed.began < MINUTE) return
    failed.count = 0
    failed.began = this.now()
    this._begin(from)
  }

  // When we last began anew stays, or what won't open could make us each time.
  _opened(from: string): void {
    const failed = this._failed.get(from)
    if (failed !== undefined) failed.count = 0
  }

  _stated(from: string, body: Uint8Array): void {
    const state = inside.decodeState(body)
    if (state === null) return
    // Once more in answer, in case ours came before they could read it.
    if (!this._can.has(from)) this._tell(from, inside.encodeInner(inside.STATE, this._state()))
    this._can.set(from, state.can)

    const noise = this._sessions.key(from)!
    this._signers.delete(hex(noise))
    this._signers.set(hex(noise), hex(state.sign))
    while (this._signers.size > 500) this._signers.delete(this._signers.keys().next().value!)
    this._mesh.prove(from, noise, state.sign)
    for (const pending of [...this._pending]) {
      // One that went in the session before is likely lost with it. It goes
      // by the same name, so it isn't shown twice. One still going out is
      // left to: it may be read all the same, and twice at once is slower.
      if (pending.to !== from || !pending.file || pending.going) continue
      if (this._lost(pending) && pending.tries < MOST_TRIES) this._try(pending)
    }
  }

  // Only from the one it was sent to: anyone else naming it says nothing.
  _arrived(from: string, id: string): void {
    for (const pending of this._pending) {
      const part = pending.to === from ? pending.parts.find((part) => part.id === id) : undefined
      if (part === undefined) continue
      part.arrived = true
      if (!pending.parts.every((part) => part.arrived)) return
      this._pending.splice(this._pending.indexOf(pending), 1)
      this._settle(pending.sent, 'delivered', null)
      return
    }
  }

  _private(p: Packet, via: unknown, body: Uint8Array): void {
    const said = inside.decodeText(body)
    if (said === null) return
    if (/^\[(UN)?FAVORITED\]/.test(said.text)) {
      this._tell(p.from, inside.encodeInner(inside.DELIVERED, b4a.from(said.id)))
      return this._route(p.from, said.text)
    }
    this._deliver(p, via, said.id, { ...this._words(p.from, said.text) })
  }

  _file(p: Packet, via: unknown, body: Uint8Array): void {
    const file = inside.decodeFile(body)
    if (file === null) return
    const id = inside.fileId(p.from, this._mesh.me, file.name)
    this._deliver(p, via, id, { text: '', file: shown(file) })
  }

  // A private message, said to have arrived each time it comes, as our last
  // answer may be what was lost, but given to the app once.
  _deliver(p: Packet, via: unknown, id: string | null, what: Record<string, unknown>): void {
    const again = id !== null && this._told.has(p.from + ':' + id)
    if (!again && !this._kept.has(p.from) && !this._fewEnough(p.from, via)) return
    if (id !== null) this._tell(p.from, inside.encodeInner(inside.DELIVERED, b4a.from(id)))
    if (again) return
    if (id !== null) take(this._told, p.from + ':' + id, this.now())

    const address = hex(this._sessions.key(p.from)!)
    this.emit('message', {
      via: this.name,
      from: address,
      to: this.address,
      direct: true,
      ...this._named(p.from),
      ...(id === null ? {} : { id }),
      written: Math.min(p.at, this.now()),
      proof: { kind: 'key', key: address },
      ...what
    })
  }

  _public(p: Packet, via: unknown): void {
    const person = this._mesh.people.get(p.from)!
    const id = publicId(p)
    const at = Math.min(p.at, this.now())
    const old = p.answer || this.now() - at > OLD

    let what: Record<string, unknown>
    if (p.type === FILE) {
      const file = inside.decodeFile(p.payload)
      if (file === null) return
      what = { text: '', file: shown(file) }
    } else {
      const text = b4a.toString(p.payload).trim()
      if (text === '' || p.payload.byteLength > 16000) return
      what = this._words(p.from, text)
    }
    if (this._taken.has(id)) return
    const known = person.proven && this._kept.has(p.from)
    if (!known && !this._allowed(p.from, via, old)) return
    take(this._taken, id, this.now())

    const address = hex(person.noise)
    this.emit('message', {
      via: this.name,
      from: address,
      to: NEARBY,
      ...this._named(p.from),
      id,
      written: at,
      ...(old ? { old: true } : {}),
      ...(person.proven ? { proof: { kind: 'key', key: address } } : {}),
      ...what
    })
  }

  // What was said, or done: Bitchat writes that as `* name does it *`.
  _words(from: string, text: string): { text: string; action?: string } {
    const name = this._mesh.people.get(from)?.name ?? ''
    const start = `* ${name} `
    if (name === '' || !text.startsWith(start) || !text.endsWith(' *')) return { text }
    const action = text.slice(start.length, -2)
    return action === '' ? { text } : { text: action, action }
  }

  _named(from: string): { name?: string } {
    const name = this._mesh.people.get(from)?.name ?? ''
    return name === '' ? {} : { name }
  }

  // The Nostr key they read, or word that it's no longer for us. `signed`: with
  // proof it's theirs, which Bitchat on Android doesn't give.
  _route(from: string, text: string): void {
    const address = hex(this._sessions.key(from)!)
    if (text.startsWith('[UNFAVORITED]')) {
      this.emit('route', { from: address, nostr: null, signed: false })
      return
    }
    const proven = route.bound(text, address)
    const nostr = proven ?? route.named(text)
    if (nostr !== null) this.emit('route', { from: address, nostr, signed: proven !== null })
  }

  _person(person: Person): void {
    if (this._kept.has(person.id) && this._mesh.around(person.id)) this._prove(person.id)
    for (const pending of [...this._pending]) {
      if (pending.to === person.id && pending.tries === 0) this._try(pending)
    }
  }

  _prove(id: string): void {
    const person = this._mesh.people.get(id)
    if (person === undefined || person.proven || this._sessions.ready(id)) return
    this._begin(id)
  }

  _known(noise: string, sign: string): void {
    const key = b4a.from(noise, 'hex')
    this._mesh.prove(idOf(key), key, b4a.from(sign, 'hex'))
    this._mesh.people.get(idOf(key))!.at = -Infinity
  }

  _takesFiles(person: Person): boolean {
    const can = this._can.get(person.id) ?? person.can ?? 0
    return (can & inside.FILES) !== 0
  }

  // By link as well as by sender: names cost nothing, so it's what bounds
  // someone who makes many, and it leaves the other links' people alone.
  _allowed(from: string, via: unknown, old: boolean): boolean {
    if (old) {
      return (
        this._counts.under('old ' + from, OLD_EACH, 10 * MINUTE) &&
        this._counts.under(via, OLD_LINK, 10 * MINUTE, 'old')
      )
    }
    return (
      this._counts.under('said ' + from, this.each, MINUTE) &&
      this._counts.under(via, this.limit, MINUTE, 'said')
    )
  }

  _fewEnough(from: string, via: unknown): boolean {
    return (
      this._counts.under('told ' + from, PRIVATE_EACH, MINUTE) &&
      this._counts.under(via, PRIVATE_LINK, MINUTE, 'told')
    )
  }
}

// How many of each thing lately. What's counted by link goes with the link.
class Counts {
  now: () => number
  _by: Map<string, { start: number; count: number; span: number }>
  _links: WeakMap<object, string>
  _next: number

  constructor(now: () => number) {
    this.now = now
    this._by = new Map()
    this._links = new WeakMap()
    this._next = 1
  }

  // Counts one more, unless that's over `most` in this span.
  under(what: unknown, most: number, span: number, kind = ''): boolean {
    const key = typeof what === 'string' ? what : kind + ' ' + this._name(what as object)
    const now = this.now()
    let counted = this._by.get(key)
    if (counted === undefined || now - counted.start >= span) {
      counted = { start: now, count: 0, span }
      this._by.set(key, counted)
      if (this._by.size > 2000) this._clean(now)
    }
    if (counted.count >= most) return false
    counted.count++
    return true
  }

  _name(link: object): string {
    let name = this._links.get(link)
    if (name === undefined) this._links.set(link, (name = 'link ' + this._next++))
    return name
  }

  _clean(now: number): void {
    for (const [key, { start, span }] of this._by) if (now - start >= span) this._by.delete(key)
    while (this._by.size > 2000) this._by.delete(this._by.keys().next().value!)
  }
}

function take(taken: Map<string, number>, id: string, now: number): void {
  taken.set(id, now)
  if (taken.size > MOST_TAKEN) taken.delete(taken.keys().next().value!)
}

function hex(bytes: Uint8Array): string {
  return b4a.toString(bytes, 'hex')
}

function isKey(address: string): boolean {
  return /^[0-9a-f]{64}$/.test(address)
}

function fail(sent: Sent, reason: string): Sent {
  sent.state = 'failed'
  sent.reason = reason
  return sent
}

// What a public message goes by, the same on every phone.
function publicId(p: Packet): string {
  const text = p.type === MESSAGE ? b4a.toString(p.payload).trim() : hex(sha256(p.payload))
  return hex(sha256(b4a.from(`${p.from}|${p.at}|${text}`))).slice(0, 32)
}

// The name Bitchat gives photos and recordings, which it goes by to show them
// and to say they arrived. Any other file keeps its own.
function named(file: { name: string; type: string; data: Uint8Array }, now: number): Attached {
  const stamp = new Date(now).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '_')
  if (file.type === 'image/jpeg') return { ...file, name: `img_${stamp}_${uuid()}.jpg` }
  if (file.type === 'audio/mp4') return { ...file, name: `voice_${stamp}_${uuid()}.m4a` }
  return file
}

function shown(file: Attached): { name: string; type: string | null; data: Uint8Array } {
  // Only its last part: a name is no place to put it.
  const name = tidy((file.name ?? '').split(/[/\\]/).pop()!, 120)
  return { name: name === '' ? 'file' : name, type: file.type, data: file.data }
}

function tooLong(file: Attached, most: number): boolean {
  if (file.data.byteLength === 0 || file.data.byteLength > most) return true
  const p = packet(ENCRYPTED, '0'.repeat(16), inside.encodeFile(file), { to: '0'.repeat(16) })
  return encode(p).byteLength + 64 > MOST_PIECES * PIECE
}
