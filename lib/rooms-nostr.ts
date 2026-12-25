import '#nostr-globals'
import EventEmitter from 'bare-events'
import b4a from 'b4a'
import * as nip42 from 'nostr-tools/nip42'
import * as pure from 'nostr-tools/pure'
import type { Event } from 'nostr-tools/pure'
import { KIND, isRecord, newer } from './rooms.ts'
import type Rooms from './rooms.ts'
import type { Socket } from './nostr.ts'

export type { Socket }

const MAX_FRAME = 65536
const DAY = 24 * 60 * 60
// How long a relay has to answer before we go on without it, in seconds.
const ANSWER = 30
// A relay may answer with only its newest, however many it holds, and say
// that's all. An answer this long may be cut off, so older ones are asked for.
const LONG = 50
// A relay saying one of these won't take the event however often it's asked.
const FINAL = ['invalid:', 'blocked:', 'pow:', 'restricted:', 'replaced:']

// What a relay is known to hold, kept while it comes and goes.
interface Known {
  // When it was last asked for everything (seconds), or null to ask again.
  full: number | null
  // By room key and `d` tag, the id it holds.
  has: Map<string, string>
  refused: Set<string>
  // Why it last refused to give or take one, until it does.
  refusal: string | null
}

// Which relays hold what, for `RoomRelays` to go on from: when each was last
// asked for everything, of which rooms by their keys, and the ids of ours it
// holds.
export interface RelaysState {
  [url: string]: { full: number | null; rooms: string[]; has: string[] }
}

interface Sub {
  key: string
  state: 'asked' | 'served' | 'closed'
  at: number
  // How many answers came before this one, and the latest date it asks for:
  // the first, with no end, stays open for what's new.
  page: number
  until: number
  // What it asks from, in seconds; null for everything.
  since: number | null
  // The dates of what it brought so far.
  dates: number[]
  // Answered in full before: closed since, only what's new is missing.
  read: boolean
}

interface Relay {
  url: string
  socket: Socket
  // Everything asked for was sent: what we hold can go to it.
  on: boolean
  // One subscription a room, so one with thousands of records can't use up
  // what the relay sends for the others.
  subs: Map<string, Sub>
  // What they ask from, in seconds; null for everything it has.
  since: number | null
  authId: string | null
  // Refused until our answer to its auth challenge is taken.
  unauthed: boolean
  authed: boolean
  // Events to give it, by room key and `d` tag: one goes at a time.
  queue: Map<string, Event>
  going: { key: string; id: string; at: number } | null
  // It asked us to slow down: nothing more until the next check.
  paused: boolean
  off: () => void
}

// A room's records (./rooms.ts) kept on Nostr relays, so nobody has to be
// online at the same time. Each relay is asked for the rooms' records, and
// given those it lacks.
//
// The app opens each relay's WebSocket, attaches it, and closes it itself:
// it may be the one `NostrCarrier` uses. It calls `check` every minute or
// so, which asks each relay for everything once a day, and tries again what
// one put off.
//
// Events: update.
export default class RoomRelays extends EventEmitter {
  rooms: Rooms
  now: () => number

  _relays: Map<string, Relay>
  _known: Map<string, Known>
  // A one-off key for relay auth.
  _auth: Uint8Array
  // What our subscriptions are called: others may use the same socket, and a
  // relay has one of each name on it.
  _name: string
  _subs: number

  // `state`: what `toJSON` gave last run. Without it every relay is asked for
  // everything at each start.
  constructor(rooms: Rooms, opts: { now?: () => number; state?: RelaysState } = {}) {
    super()

    this.rooms = rooms
    this.now = opts.now ?? Date.now

    this._relays = new Map()
    this._known = new Map()
    this._auth = pure.generateSecretKey()
    this._name = 'rooms-' + b4a.toString(pure.generateSecretKey().subarray(0, 6), 'hex') + '-'
    this._subs = 0
    this._restore(opts.state ?? {})

    rooms.on('rooms', () => this._ask())
    rooms.on('event', (id: unknown, event: unknown) => {
      for (const relay of this._relays.values()) if (relay.on) this._give(relay, event as Event)
    })
  }

  // To save together with the rooms' own `toJSON`.
  toJSON(): RelaysState {
    const ours = new Set(this._events().map((e) => e.id))
    const rooms = [...this.rooms.keys().keys()]
    return Object.fromEntries(
      [...this._known].map(([url, { full, has }]) => [
        url,
        { full, rooms, has: [...has.values()].filter((id) => ours.has(id)) }
      ])
    )
  }

  // Where a record it held is gone from here, or a room is new, everything is
  // asked for again.
  _restore(state: RelaysState): void {
    const events = this._events()
    const keys = [...this.rooms.keys().keys()]
    for (const [url, { full, rooms, has }] of Object.entries(state)) {
      const ids = new Set(has)
      const held = events.filter((e) => ids.has(e.id)).map((e) => [keyOf(e), e.id] as const)
      const whole = held.length === ids.size && keys.every((key) => rooms.includes(key))
      this._known.set(url, {
        full: whole ? full : null,
        has: new Map(held),
        refused: new Set(),
        refusal: null
      })
    }
  }

  _events(): Event[] {
    return this.rooms.followed().flatMap((id) => this.rooms.events(id))
  }

  attach(url: string, socket: Socket): void {
    this.detach(url)

    const relay: Relay = {
      url,
      socket,
      on: false,
      subs: new Map(),
      since: null,
      authId: null,
      unauthed: false,
      authed: false,
      queue: new Map(),
      going: null,
      paused: false,
      off: () => {}
    }
    const ondata = (data: any) => this._ondata(relay, data)
    const onclose = () => this.detach(url)
    socket.on('data', ondata)
    socket.on('close', onclose)
    relay.off = () => {
      socket.off('data', ondata)
      socket.off('close', onclose)
    }

    this._relays.set(url, relay)
    if (!this._known.has(url)) {
      this._known.set(url, { full: null, has: new Map(), refused: new Set(), refusal: null })
    }
    this._subscribe(relay)
    this.emit('update')
  }

  // Stop using a relay's socket. Closing it is the app's.
  detach(url: string): void {
    const relay = this._relays.get(url)
    if (relay === undefined) return
    relay.off()
    this._relays.delete(url)
    this.emit('update')
  }

  // Whether a relay is read, and tells us what's new.
  live(): boolean {
    return [...this._relays.values()].some(
      (relay) => relay.on && [...relay.subs.values()].some((sub) => sub.state === 'served')
    )
  }

  // How many relays are known to hold this event.
  stored(event: Event): number {
    let count = 0
    for (const { has } of this._known.values()) if (has.get(keyOf(event)) === event.id) count++
    return count
  }

  // What a relay said when it wouldn't give or take a record, or null while
  // it does.
  refusal(url: string): string | null {
    return this._known.get(url)?.refusal ?? null
  }

  check(): void {
    const now = this._seconds()
    for (const relay of this._relays.values()) {
      // One still being read goes on from where it was refused.
      const reading =
        this._known.get(relay.url)!.full === null &&
        [...relay.subs.values()].some((sub) => sub.state === 'closed')
      if (relay.on && this._stale(relay) && !reading) {
        this._subscribe(relay)
        continue
      }
      if (!relay.unauthed) {
        for (const [id, sub] of [...relay.subs]) {
          if (sub.state === 'closed') {
            relay.subs.delete(id)
            this._request(relay, sub.key, sub.read ? { since: now - DAY, read: true } : sub)
          } else if (sub.state === 'asked' && now - sub.at >= ANSWER) {
            // It never answered: the other rooms don't wait for it.
            relay.socket.write(JSON.stringify(['CLOSE', id]))
            this._answered(relay, id, 'closed')
          }
        }
      }
      relay.paused = false
      // It never answered: on to the next, and this one at the next ask.
      if (relay.going !== null && now - relay.going.at >= ANSWER) relay.going = null
      this._next(relay)
    }
  }

  _seconds(): number {
    return Math.floor(this.now() / 1000)
  }

  // The rooms changed: ask every relay for everything again.
  _ask(): void {
    for (const known of this._known.values()) known.full = null
    for (const relay of this._relays.values()) this._subscribe(relay)
  }

  // Whether it's time to ask for everything. A last time later than now is
  // from when the clock was wrong.
  _stale(relay: Relay): boolean {
    const { full } = this._known.get(relay.url)!
    const now = this._seconds()
    return full === null || full > now || now - full >= DAY
  }

  // Everything once a day, so what a relay lost is noticed and given back.
  // Between, on coming back, only what's dated from a day before then:
  // pictures aren't fetched again each time a phone changes network.
  _subscribe(relay: Relay): void {
    for (const id of relay.subs.keys()) relay.socket.write(JSON.stringify(['CLOSE', id]))
    relay.subs.clear()
    relay.on = false
    relay.queue.clear()
    relay.going = null
    relay.paused = false

    const known = this._known.get(relay.url)!
    relay.since = this._stale(relay) ? null : known.full! - DAY
    if (relay.since === null) {
      known.has.clear()
      known.refused.clear()
    }
    for (const key of this.rooms.keys().keys()) this._request(relay, key, { since: relay.since })
  }

  _request(
    relay: Relay,
    key: string,
    { since, page = 0, until = Infinity, read = false }: Partial<Sub> & Pick<Sub, 'since'>
  ): void {
    const id = this._name + ++this._subs
    const filter: Record<string, unknown> = { kinds: [KIND], authors: [key] }
    if (since !== null) filter.since = since
    if (until !== Infinity) filter.until = until
    const at = this._seconds()
    relay.subs.set(id, { key, state: 'asked', at, page, until, since, dates: [], read })
    relay.socket.write(JSON.stringify(['REQ', id, filter]))
  }

  _ondata(relay: Relay, data: string | Uint8Array): void {
    const size = typeof data === 'string' ? b4a.byteLength(data) : data.byteLength
    if (size > MAX_FRAME) return

    let frame: unknown
    try {
      frame = JSON.parse(typeof data === 'string' ? data : b4a.toString(data))
    } catch {
      return
    }
    if (!Array.isArray(frame)) return

    const [type, a, b, c] = frame
    const reason = typeof c === 'string' ? c : ''
    if (type === 'AUTH' && typeof a === 'string') this._answerAuth(relay, a)
    else if (type === 'OK' && typeof a === 'string') this._ok(relay, a, b === true, reason)
    else if (type === 'EOSE' && relay.subs.has(a)) this._served(relay, a)
    else if (type === 'CLOSED' && relay.subs.has(a)) this._closed(relay, a, b)
    else if (type === 'EVENT' && relay.subs.has(a)) {
      // Still sending, however slowly: the other rooms wait behind this one.
      for (const sub of relay.subs.values()) sub.at = this._seconds()
      this._read(relay.subs.get(a)!, b)
      this._event(relay, b)
    }
  }

  _answerAuth(relay: Relay, challenge: string): void {
    const event = pure.finalizeEvent(nip42.makeAuthEvent(relay.url, challenge), this._auth)
    relay.authId = event.id
    relay.socket.write(JSON.stringify(['AUTH', event]))
  }

  _ok(relay: Relay, id: string, ok: boolean, reason: string): void {
    if (id === relay.authId) {
      relay.authId = null
      relay.authed = ok
      if (!ok) {
        this._known.get(relay.url)!.refusal = reason
        this.emit('update')
      }
      if (ok && relay.unauthed) this._again(relay)
      return
    }
    if (relay.going?.id !== id) return
    const { key } = relay.going
    relay.going = null
    const known = this._known.get(relay.url)!
    if (ok || reason.startsWith('duplicate:')) {
      known.has.set(key, id)
      known.refusal = null
      this.emit('update')
    } else if (reason.startsWith('auth-required:')) {
      return this._needsAuth(relay)
    } else if (FINAL.some((prefix) => reason.startsWith(prefix))) {
      known.refused.add(id)
      known.refusal = reason
      this.emit('update')
    } else {
      // Rate limited, or trouble of its own: later, unless a newer one is
      // waiting to go in its place.
      relay.paused = true
      const event = this._held(id)
      if (event !== null && !relay.queue.has(key)) relay.queue.set(key, event)
    }
    this._next(relay)
  }

  _closed(relay: Relay, id: string, reason: unknown): void {
    if (typeof reason === 'string') this._known.get(relay.url)!.refusal = reason
    if (typeof reason === 'string' && reason.startsWith('auth-required:')) {
      relay.subs.get(id)!.state = 'closed'
      relay.on = false
      return this._needsAuth(relay)
    }
    this._answered(relay, id, 'closed')
  }

  // Asked again once our answer to its challenge is taken, once a connection.
  _needsAuth(relay: Relay): void {
    relay.unauthed = true
    if (relay.authed) this._again(relay)
  }

  _again(relay: Relay): void {
    relay.unauthed = false
    relay.authed = false
    this._subscribe(relay)
  }

  // One of the records asked for. A relay that ignores `until` brings what's
  // later, which leads nowhere.
  _read(sub: Sub, event: unknown): void {
    if (sub.state !== 'asked' || !isRecord(event) || event.created_at > sub.until) return
    sub.dates.push(event.created_at)
  }

  // One answer is in: ask for what's older, if there may be more.
  _served(relay: Relay, id: string): void {
    const sub = relay.subs.get(id)!
    if (sub.state !== 'asked') return
    const known = this._known.get(relay.url)!
    if (known.refused.size === 0) known.refusal = null
    if (sub.page > 0) {
      relay.socket.write(JSON.stringify(['CLOSE', id]))
      relay.subs.delete(id)
    }
    const until = this._older(sub)
    sub.dates = []
    if (until !== null) {
      this._request(relay, sub.key, { since: sub.since, page: sub.page + 1, until })
    }
    sub.state = 'served'
    sub.read = true
    this._settle(relay)
  }

  // The date to go on from, or null when that was all, or all there's room for.
  // Records come newest first, but for one that's passed on just then and may
  // be of any date: so not the oldest date, but one a little before the end.
  // Holding a whole page already says nothing of what's older: a read cut
  // short, or another device's late ones, leave gaps below it.
  _older({ page, until, dates }: Sub): number | null {
    // Not `a < b || c > (d)`: Bare reads that as a call with type arguments.
    const pages = (this.rooms.most / LONG) * 2
    if (dates.length < LONG || page > pages) return null
    dates.sort((a, b) => b - a)
    const near = dates[Math.floor(dates.length * 0.9)]
    const next = near < until ? near : dates[dates.length - 1]
    // From that second again, as some of it may be missing, unless that's all
    // there was.
    return next === until ? until - 1 : next
  }

  // Once every room is answered for, what we hold and it doesn't goes to it.
  // One it closed is asked for again at the next check.
  _answered(relay: Relay, id: string, state: 'served' | 'closed'): void {
    relay.subs.get(id)!.state = state
    this._settle(relay)
  }

  _settle(relay: Relay): void {
    const subs = [...relay.subs.values()]
    const on = subs.every((sub) => sub.state !== 'asked') && subs.some((sub) => sub.read)
    if (on && subs.every((sub) => sub.read) && relay.since === null) {
      this._known.get(relay.url)!.full = this._seconds()
      relay.since = this._seconds() - DAY
    }
    relay.on = on
    if (on) {
      // Refused part of the way, what it holds of a room isn't known yet.
      const partly = new Set(
        subs.filter((s) => s.page > 0 && s.state === 'closed').map((s) => s.key)
      )
      for (const [key, room] of this.rooms.keys()) {
        if (partly.has(key)) continue
        for (const event of this.rooms.events(room)) this._give(relay, event)
      }
    }
    this.emit('update')
  }

  _give(relay: Relay, event: Event): void {
    const known = this._known.get(relay.url)!
    const key = keyOf(event)
    if (known.has.get(key) === event.id || known.refused.has(event.id)) return
    if (relay.going?.id === event.id) return
    relay.queue.set(key, event)
    this._next(relay)
  }

  _next(relay: Relay): void {
    if (relay.going !== null || relay.paused || !relay.on) return
    const next = relay.queue.entries().next()
    if (next.done) return
    const [key, event] = next.value
    relay.queue.delete(key)
    relay.going = { key, id: event.id, at: this._seconds() }
    relay.socket.write(JSON.stringify(['EVENT', event]))
  }

  _held(id: string): Event | null {
    for (const room of this.rooms.followed()) {
      for (const event of this.rooms.events(room)) if (event.id === id) return event
    }
    return null
  }

  _event(relay: Relay, event: unknown): void {
    if (!isRecord(event)) return
    // Noted first, as taking it gives it to every relay without it, and
    // only what we hold stays noted.
    const { has } = this._known.get(relay.url)!
    has.set(keyOf(event), event.id)
    const taken = this.rooms.take(event, relay)
    if (taken !== true) has.delete(keyOf(event))
    if (taken === null) this._displaced(event)
  }

  // Not a record, yet dated later than one of ours in the same place: the
  // relay would refuse ours until it's dated later still.
  _displaced(event: Event): void {
    const id = this.rooms.keys().get(event.pubkey)
    if (id === undefined || !pure.verifyEvent({ ...event })) return
    const ours = this.rooms.events(id).find((e) => keyOf(e) === keyOf(event))
    if (ours !== undefined && newer(event, ours)) this.rooms.renew(ours, event.created_at)
  }
}

function keyOf(event: Event): string {
  return event.pubkey + ':' + event.tags[0][1]
}
