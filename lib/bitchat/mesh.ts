import EventEmitter from 'bare-events'
import { randomBytes } from '@noble/hashes/utils.js'
import b4a from 'b4a'
import { idOf, sign, verify } from './keys.ts'
import type { Keys } from './keys.ts'
import { Assembler, fragment } from './fragments.ts'
import { Reader } from './link.ts'
import {
  ANNOUNCE,
  ENCRYPTED,
  FILE,
  FRAGMENT,
  HANDSHAKE,
  LEAVE,
  MESSAGE,
  SYNC,
  frame,
  packet
} from './packet.ts'
import type { Packet } from './packet.ts'
import { decodeAnnouncement, encodeAnnouncement } from './payloads.ts'
import type { Announcement } from './payloads.ts'
import { ask, decodeAsk, has, idOf as packetId } from './sync.ts'

// The mesh: everyone linked passes on what they hear, so a message reaches
// phones no single link does. This keeps the links the app hands it, says who
// we are, learns who's around, checks who said what, passes it on once, and
// catches up on what was missed.

// A Bluetooth connection to a Bitchat app, either way round, as the app hands
// it over. `send` may return a promise for when it's gone.
export interface BitchatLink extends EventEmitter {
  // Most bytes it takes at a time.
  readonly max: number
  // Several phones may be at its end, all given what's sent and nobody said
  // which wrote: what one says is passed back on it for the others. To be added
  // once the first can receive, closed when the last goes, and to emit `joined`
  // as each of the others can; `max` is what they all take.
  readonly shared?: boolean
  send(bytes: Uint8Array): Promise<void> | void
}

export interface Person {
  id: string
  name: string
  noise: Uint8Array
  sign: Uint8Array
  // The key they sign with was given inside an encrypted session, so what
  // they sign is theirs. Otherwise it's only what an announcement says.
  proven: boolean
  can: number | null
  // When they last said they're here, by our clock.
  at: number
  // The date on that, by theirs.
  said: number
}

interface Linked {
  link: BitchatLink
  reader: Reader
  // Who's at the other end, once they've said so on it.
  peer: string | null
  // When we last asked what we missed, and when they did.
  asked: number
  next: number
  answered: number[]
  frames: Allowance
  checks: Allowance
  shakes: Allowance
  since: number
  // When we last said who we are on it because they had.
  told: number
  urgent: Job[]
  slow: Job[]
  busy: boolean
  off: () => void
}

interface Job {
  bytes: Uint8Array
  done: ((went: boolean) => void) | null
}

interface Kept {
  packet: Packet
  id: Uint8Array
}

// What others on the mesh speak of that we don't, and still pass on when its
// sender signed it: notices, keys left for later, voice. Bitchat doesn't sign
// groups' messages and relayed Nostr, which have their own proof inside. The
// last are to one person: a test of the way there and back.
const SIGNED_OTHERS = new Set([0x23, 0x24, 0x29])
const UNSIGNED_OTHERS = new Set([0x25, 0x28])
const DIRECT_OTHERS = new Set([0x26, 0x27])

const HOPS = 7
const SKEW = 10 * 60000
const LEAVE_SKEW = 5 * 60000
const KEPT = 6 * 60 * 60000
const KEPT_ANNOUNCEMENT = KEPT + 15 * 60000
const MOST_KEPT = 1000
const MOST_KEPT_BYTES = 2 * 1024 * 1024
const MOST_SEEN = 5000
const SEEN_FOR = 15 * 60000

const ALONE = 4000
const ALONE_FOR = 60000
const TOGETHER = 20000
const LEAST_ANNOUNCE = 1000
const SYNC_FIRST = 3000
const SYNC_EVERY = 15000
const ANSWER_WAIT = 60000
const ANSWERS = 8
const ANSWERS_IN = 30000
const MOST_ANSWER = 300

const PIECE_GAP = 25
const MOST_URGENT = 500
const MOST_SLOW = 2000

// Someone not heard for this long isn't around: Bitchat says it's here every
// half minute at most.
export const AROUND = 90000

export class Mesh extends EventEmitter {
  me: string
  name: string
  can: number
  now: () => number
  people: Map<string, Person>
  most: number
  _keys: Keys
  _after: After
  _links: Map<BitchatLink, Linked>
  _pieces: Assembler
  _seen: Map<string, number>
  _waiting: Map<string, { cancel: () => void; from: Linked }>
  // By which link someone's encrypted words last came, checked by whoever
  // opened them.
  _ways: Map<string, Linked>
  _announcements: Map<string, Kept>
  _messages: Map<string, Kept>
  _bytes: number
  _announced: number
  _last: number
  _pinned: Set<string>

  constructor(
    keys: Keys,
    opts: { name?: string; can?: number; now?: () => number; after?: After; most?: number } = {}
  ) {
    super()
    this.me = idOf(keys.noise.publicKey)
    this.name = opts.name ?? 'anon'
    this.can = opts.can ?? 0
    this.now = opts.now ?? Date.now
    this.people = new Map()
    this.most = opts.most ?? 500
    this._keys = keys
    this._after = opts.after ?? after
    this._links = new Map()
    this._pieces = new Assembler({ now: this.now })
    this._seen = new Map()
    this._waiting = new Map()
    this._ways = new Map()
    this._announcements = new Map()
    this._messages = new Map()
    this._bytes = 0
    this._announced = -Infinity
    this._last = 0
    this._pinned = new Set()
  }

  get links(): number {
    return this._links.size
  }

  // Someone's phone is linked straight to ours.
  linked(id: string): boolean {
    return [...this._links.values()].some((l) => l.peer === id)
  }

  // Who's at the other end, once someone's said so on it: a hint, as anyone
  // can play back what another said.
  whose(link: BitchatLink): string | null {
    return this._links.get(link)?.peer ?? null
  }

  around(id: string): boolean {
    const person = this.people.get(id)
    return person !== undefined && this.now() - person.at < AROUND
  }

  // Those who aren't forgotten, however many others turn up.
  pin(ids: string[]): void {
    this._pinned = new Set(ids)
  }

  add(link: BitchatLink): void {
    const ondata = (bytes: any) => this._ondata(linked, bytes)
    const onclose = () => this.remove(link)
    const onjoined = () => {
      linked.next = Math.min(linked.next, this.now() + SYNC_FIRST)
      this._announceOn([linked])
    }
    const linked: Linked = {
      link,
      reader: new Reader({ now: this.now }),
      peer: null,
      asked: -Infinity,
      next: this.now() + SYNC_FIRST,
      answered: [],
      frames: new Allowance(600, 150, this.now),
      checks: new Allowance(150, 40, this.now),
      shakes: new Allowance(20, 0.5, this.now),
      since: this.now(),
      told: this.now(),
      urgent: [],
      slow: [],
      busy: false,
      off: () => {
        link.off('data', ondata)
        link.off('close', onclose)
        link.off('joined', onjoined)
      }
    }
    link.on('data', ondata)
    link.on('close', onclose)
    link.on('joined', onjoined)
    this._links.set(link, linked)
    this._announceOn([linked])
    this.emit('update')
  }

  remove(link: BitchatLink): void {
    const linked = this._links.get(link)
    if (linked === undefined) return
    linked.off()
    this._links.delete(link)
    for (const [id, way] of this._ways) if (way === linked) this._ways.delete(id)
    for (const job of [...linked.urgent, ...linked.slow]) job.done?.(false)
    linked.urgent = []
    linked.slow = []
    this.emit('update')
  }

  // Say we're going, so nobody waits for us.
  leave(): void {
    this._broadcast(this._signed(LEAVE, b4a.from(this.name)))
  }

  announce(): void {
    this._announced = this.now()
    this._announceOn([...this._links.values()])
  }

  // To do every second or so while there's a link.
  tick(): void {
    const now = this.now()
    this._pieces.expire()
    const links = [...this._links.values()]
    if (links.length === 0) return

    const every = links.some((l) => l.peer === null && now - l.since < ALONE_FOR) ? ALONE : TOGETHER
    if (now - this._announced >= every) this.announce()
    for (const linked of links) {
      if (now < linked.next) continue
      linked.next = now + SYNC_EVERY
      this._ask(linked)
    }
  }

  // Something signed, to everyone. Whether it went out on any link.
  say(type: number, payload: Uint8Array): { packet: Packet; went: Promise<boolean> } {
    const p = this._signed(type, payload)
    this._remember(p)
    if (type === MESSAGE) this._keep(p)
    return { packet: p, went: this._broadcast(p) }
  }

  // Something to one person, encrypted by whoever calls.
  tell(to: string, type: number, payload: Uint8Array): Promise<boolean> {
    const p = packet(type, this.me, payload, { to, at: this._date(), ttl: HOPS })
    this._remember(p)
    return this._send(p, this._towards(p, null))
  }

  // Their words came by this link and opened, so it's a way to them.
  heard(id: string, via: Linked): void {
    if (!this._links.has(via.link)) return
    this._ways.set(id, via)
    if (this._ways.size > this.most) this._ways.delete(this._ways.keys().next().value!)
  }

  // The key they sign with, from inside an encrypted session.
  prove(id: string, noise: Uint8Array, signing: Uint8Array): void {
    const known = this.people.get(id)
    if (known === undefined) {
      this._add({
        id,
        name: '',
        noise,
        sign: signing,
        proven: true,
        can: null,
        at: this.now(),
        said: 0
      })
    } else {
      // Someone else had announced their key as their own: nothing they said of
      // it holds, nor may it keep the real one out.
      if (!b4a.equals(known.sign, signing)) {
        known.name = ''
        known.can = null
        known.said = 0
        this._announcements.delete(id)
      }
      known.sign = signing
      known.proven = true
    }
    this.emit('update')
  }

  _signed(type: number, payload: Uint8Array): Packet {
    const p = packet(type, this.me, payload, { at: this._date(), ttl: HOPS })
    return sign(p, this._keys.sign.secret)
  }

  // Never the same twice: two alike in one millisecond would be one.
  _date(): number {
    // Unless the clock was put back: then it's the clock that's right.
    const now = this.now()
    this._last = this._last - now > 60000 ? now : Math.max(this._last + 1, now)
    return this._last
  }

  _announceOn(links: Linked[]): void {
    if (links.length === 0) return
    const near = [...this._links.values()].flatMap((l) => (l.peer === null ? [] : [l.peer]))
    const p = this._signed(
      ANNOUNCE,
      encodeAnnouncement({
        name: this.name,
        noise: this._keys.noise.publicKey,
        sign: this._keys.sign.publicKey,
        near: [...new Set(near)],
        can: this.can
      })
    )
    this._remember(p)
    this._announcements.set(this.me, { packet: p, id: packetId(p) })
    this._send(p, links)
  }

  _ondata(linked: Linked, bytes: Uint8Array): void {
    for (const p of linked.reader.read(bytes)) {
      if (!linked.frames.take()) return
      this._receive(linked, p)
    }
  }

  // `straight`: from whoever is at the other end, passed on by nobody.
  _receive(linked: Linked, p: Packet, straight = p.ttl === HOPS): void {
    if (p.from === this.me) return
    const now = this.now()
    // Sent again because we asked: only just after we did.
    if (p.answer && now - linked.asked > ANSWER_WAIT) return
    if (p.type === SYNC) return this._asked(linked, p)

    const id = b4a.toString(packetId(p), 'hex')
    if (this._again(id)) {
      // Everyone near it will have had it from them. Not for what's to one
      // person, or in pieces: we may be the only way to the next phone.
      const waiting = this._waiting.get(id)
      if (p.to === null && p.type !== FRAGMENT && this._links.size > 2) {
        if (waiting !== undefined && waiting.from !== linked) this._cancel(id)
      }
      if (p.type === ANNOUNCE && straight) this._bind(linked, p.from, id)
      return
    }

    if (p.type === FRAGMENT) {
      this._mark(id)
      if (p.to !== this.me) this._relay(linked, p, id)
      if (p.to !== null && p.to !== this.me) return
      const whole = this._pieces.take(p)
      // The pieces were passed on, so it isn't again; and it came from
      // nowhere in particular.
      if (whole !== null) {
        this._receive(linked, { ...whole, ttl: 0, answer: p.answer }, straight)
      }
      return
    }

    if (p.to !== null && p.to !== this.me) {
      if (p.type !== HANDSHAKE && p.type !== ENCRYPTED && !DIRECT_OTHERS.has(p.type)) return
      this._mark(id)
      this._relay(linked, p, id)
      return
    }

    if (p.type === HANDSHAKE || p.type === ENCRYPTED) {
      if (p.to === null) return
      if (p.type === HANDSHAKE && !linked.shakes.take()) return
      this._mark(id)
      this.emit('packet', p, linked)
      return
    }

    // The rest is to everyone and signed. Marked as seen only once that holds,
    // so a copy with a false signature can't keep the real one out.
    if (!linked.checks.take() || !this._timely(p)) return
    if (p.type === ANNOUNCE) {
      if (!this._met(p)) return
      this._mark(id)
      if (p.at === this.people.get(p.from)!.said) {
        this._announcements.set(p.from, { packet: p, id: packetId(p) })
      }
      if (straight) this._bind(linked, p.from, id)
      this._relay(linked, p, id)
      this.emit('person', this.people.get(p.from))
      this.emit('update')
      return
    }

    const person = this.people.get(p.from)
    if (person !== undefined && UNSIGNED_OTHERS.has(p.type)) {
      this._mark(id)
      this._relay(linked, p, id)
      return
    }
    if (person === undefined || !verify(p, person.sign)) return
    this._mark(id)
    this._relay(linked, p, id)
    if (SIGNED_OTHERS.has(p.type)) return
    // One from before they last said they're here is played back.
    if (p.type === LEAVE && p.at >= person.said) this._left(p.from)
    if (p.type === MESSAGE) this._keep(p)
    if (p.type === MESSAGE || p.type === FILE) this.emit('packet', p, linked)
  }

  _timely(p: Packet): boolean {
    const age = this.now() - p.at
    if (p.type === LEAVE) return Math.abs(age) <= LEAVE_SKEW
    if (age < -SKEW) return false
    if (p.type === ANNOUNCE) return age <= (p.answer ? KEPT_ANNOUNCEMENT : SKEW)
    return age <= KEPT
  }

  // Who an announcement says they are, if it holds together: the id is their
  // key's, they signed it, and it isn't another signing for a key we know.
  _met(p: Packet): boolean {
    const said = decodeAnnouncement(p.payload)
    if (said === null || idOf(said.noise) !== p.from || !verify(p, said.sign)) return false
    const known = this.people.get(p.from)
    if (known !== undefined && !b4a.equals(known.sign, said.sign)) {
      if (known.proven) return false
      if (this.now() - known.at < SKEW) {
        // Two say they're the same person. Only one can open what's sent.
        this.emit('doubted', p.from)
        return false
      }
    }
    if (known !== undefined && p.at < known.said) return true
    this._add(person(p, said, known, p.answer ? Math.min(p.at, this.now()) : this.now()))
    return true
  }

  _add(someone: Person): void {
    const { people } = this
    people.delete(someone.id)
    if (people.size >= this.most) {
      const all = [...people.values()].filter(({ id }) => !this._pinned.has(id))
      const gone = all.find((p) => !p.proven && !this.linked(p.id)) ?? all[0]
      if (gone !== undefined) {
        people.delete(gone.id)
        this._announcements.delete(gone.id)
      }
    }
    people.set(someone.id, someone)
  }

  _left(id: string): void {
    const person = this.people.get(id)!
    person.at = -Infinity
    this._announcements.delete(id)
    this.emit('left', id)
    this.emit('update')
  }

  // Whose link it is, told on it by an announcement nobody had passed on yet.
  // Only for where to send files and what to ask: anyone could play one back.
  _bind(linked: Linked, from: string, id: string): void {
    const latest = this._announcements.get(from)
    if (latest === undefined || b4a.toString(latest.id, 'hex') !== id) return
    if (linked.peer === from) return
    if (linked.link.shared === true) return
    linked.peer = from
    if (this.now() - linked.told >= LEAST_ANNOUNCE) {
      linked.told = this.now()
      this._announceOn([linked])
    }
    this.emit('update')
  }

  // Passing on: fewer times where many are linked, and after a moment, in
  // which another may do it first.
  _relay(linked: Linked, p: Packet, id: string): void {
    if (p.ttl <= 1 || p.answer) return
    const count = this._links.size
    let ttl = Math.min(p.ttl, HOPS)
    if (p.to === null && count > 2) {
      ttl = Math.min(ttl, count >= 6 ? 5 : p.type === ANNOUNCE ? 7 : 6)
    }
    const links = this._towards(p, linked)
    if (links.length === 0) return
    const wait = p.to === null ? 10 + Math.random() * 90 : 10 + Math.random() * 50
    const cancel = this._after(wait, () => {
      this._waiting.delete(id)
      this._send({ ...p, ttl: ttl - 1 }, links)
    })
    this._waiting.set(id, { cancel, from: linked })
  }

  _cancel(id: string): void {
    this._waiting.get(id)?.cancel()
    this._waiting.delete(id)
  }

  // Every link but the one it came by, unless others are on that too. Files to one person go by theirs alone,
  // where there's one, as on every link they'd be too much: any said to be
  // theirs, and the one their own words came by, as saying so proves nothing.
  _towards(p: Packet, except: Linked | null): Linked[] {
    const links = [...this._links.values()].filter(
      (l) => (l !== except || l.link.shared === true) && l.peer !== p.from
    )
    if (p.to === null) return links
    const long = p.type === FRAGMENT || p.payload.byteLength > 1024
    if (!long || !links.some((l) => l.peer === p.to)) return links
    // A shared one always: nobody can say who's on it.
    return links.filter(
      (l) => l.link.shared === true || l.peer === p.to || this._ways.get(p.to!) === l
    )
  }

  _broadcast(p: Packet): Promise<boolean> {
    return this._send(p, [...this._links.values()])
  }

  // True as soon as it has gone out whole on any of the links.
  _send(p: Packet, links: Linked[]): Promise<boolean> {
    const whole = frame(p)
    const cut = new Map<number, Uint8Array[]>()
    const all = links.map((linked) => {
      if (!this._links.has(linked.link)) return Promise.resolve(false)
      const { max } = linked.link
      if (whole.byteLength <= max) {
        return this._queue(linked, [whole], p.answer || p.type === FRAGMENT)
      }
      // Too long already as a piece, or cut before for a wider link.
      if (p.type === FRAGMENT) return Promise.resolve(false)
      let pieces = cut.get(max)
      if (pieces === undefined) {
        pieces = fragment(p, max, randomBytes(8)).map(frame)
        cut.set(max, pieces)
      }
      return this._queue(linked, pieces, true)
    })
    return new Promise((resolve) => {
      for (const one of all) one.then((went) => went && resolve(true))
      Promise.all(all).then((went) => resolve(went.includes(true)))
    })
  }

  _queue(linked: Linked, frames: Uint8Array[], slow: boolean): Promise<boolean> {
    const line = slow ? linked.slow : linked.urgent
    if (line.length + frames.length > (slow ? MOST_SLOW : MOST_URGENT)) {
      return Promise.resolve(false)
    }
    return new Promise((resolve) => {
      frames.forEach((bytes, i) => {
        line.push({ bytes, done: i === frames.length - 1 ? resolve : null })
      })
      this._pump(linked)
    })
  }

  // One at a time, words before pieces of files, and those with a gap so the
  // other end keeps up.
  async _pump(linked: Linked): Promise<void> {
    if (linked.busy) return
    linked.busy = true
    while (linked.urgent.length > 0 || linked.slow.length > 0) {
      const slow = linked.urgent.length === 0
      const job = (slow ? linked.slow : linked.urgent).shift()!
      try {
        await linked.link.send(job.bytes)
        job.done?.(true)
      } catch {
        // The link says it's closed when it is; this one didn't go.
        job.done?.(false)
      }
      if (slow) await new Promise<void>((resolve) => this._after(PIECE_GAP, resolve))
    }
    linked.busy = false
  }

  _ask(linked: Linked): void {
    const now = this.now()
    this._expire()
    const kept = [...this._announcements.values(), ...this._messages.values()]
    const payload = ask(kept.map(({ packet, id }) => ({ at: packet.at, id })))
    const p = packet(SYNC, this.me, payload, { to: linked.peer, ttl: 0, at: this._date() })
    linked.asked = now
    this._send(sign(p, this._keys.sign.secret), [linked])
  }

  _asked(linked: Linked, p: Packet): void {
    if (p.to !== null && p.to !== this.me) return
    const now = this.now()
    linked.answered = linked.answered.filter((at) => now - at < ANSWERS_IN)
    if (linked.answered.length >= (linked.link.shared === true ? 4 * ANSWERS : ANSWERS)) return
    const wanted = decodeAsk(p.payload)
    if (wanted === null) return
    linked.answered.push(now)

    this._expire()
    const there = has(wanted)
    const missing: Packet[] = []
    const look = (kept: Kept, since: number) => {
      if (kept.packet.from === p.from || kept.packet.from === linked.peer) return
      if (kept.packet.at < since || there(kept.id)) return
      missing.push(kept.packet)
    }
    // Who people are first: what they said can't be checked without.
    if (wanted.announcements) for (const kept of this._announcements.values()) look(kept, 0)
    if (wanted.messages) for (const kept of this._messages.values()) look(kept, wanted.since)
    for (const packet of missing.slice(0, MOST_ANSWER)) {
      this._send({ ...packet, ttl: 0, answer: true }, [linked])
    }
  }

  _keep(p: Packet): void {
    const id = packetId(p)
    this._messages.set(b4a.toString(id, 'hex'), { packet: p, id })
    this._bytes += p.payload.byteLength
    while (this._messages.size > MOST_KEPT || this._bytes > MOST_KEPT_BYTES) this._shift()
  }

  _shift(): void {
    const [id, kept] = this._messages.entries().next().value!
    this._messages.delete(id)
    this._bytes -= kept.packet.payload.byteLength
  }

  _expire(): void {
    const now = this.now()
    for (const [id, kept] of this._messages) {
      if (now - kept.packet.at <= KEPT) continue
      this._messages.delete(id)
      this._bytes -= kept.packet.payload.byteLength
    }
    for (const [id, kept] of this._announcements) {
      if (now - kept.packet.at > KEPT_ANNOUNCEMENT) this._announcements.delete(id)
    }
  }

  _again(id: string): boolean {
    const at = this._seen.get(id)
    return (at !== undefined && this.now() - at < SEEN_FOR) || this._messages.has(id)
  }

  _remember(p: Packet): void {
    this._mark(b4a.toString(packetId(p), 'hex'))
  }

  _mark(id: string): void {
    this._seen.delete(id)
    this._seen.set(id, this.now())
    if (this._seen.size > MOST_SEEN) this._seen.delete(this._seen.keys().next().value!)
  }
}

export type After = (ms: number, then: () => void) => () => void

function after(ms: number, then: () => void): () => void {
  const timer = setTimeout(then, ms)
  return () => clearTimeout(timer)
}

function person(p: Packet, said: Announcement, known: Person | undefined, at: number): Person {
  return {
    id: p.from,
    name: tidy(said.name),
    noise: said.noise,
    sign: said.sign,
    proven: known !== undefined && known.proven,
    can: said.can,
    at: Math.max(at, known?.at ?? 0),
    said: p.at
  }
}

// A name on one line, and not a page of it.
export function tidy(name: string, most = 40): string {
  const line = name.replace(
    /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g,
    ''
  )
  return [...line.trim()].slice(0, most).join('')
}

// So many at once, and so many a second after.
class Allowance {
  now: () => number
  most: number
  second: number
  left: number
  last: number

  constructor(most: number, second: number, now: () => number) {
    this.now = now
    this.most = most
    this.second = second
    this.left = most
    this.last = now()
  }

  take(): boolean {
    const now = this.now()
    this.left = Math.min(this.most, this.left + ((now - this.last) / 1000) * this.second)
    this.last = now
    if (this.left < 1) return false
    this.left--
    return true
  }
}
