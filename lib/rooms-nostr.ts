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
// How long a relay has to answer an event before the next goes, in seconds.
const ANSWER = 30
// A relay saying one of these won't take the event however often it's asked.
const FINAL = ['invalid:', 'blocked:', 'pow:', 'restricted:', 'replaced:']

// What a relay is known to hold, kept while it comes and goes.
interface Known {
  // When it was last asked for everything (seconds), or null to ask again.
  full: number | null
  // By room key and `d` tag, the id it holds.
  has: Map<string, string>
  refused: Set<string>
}

interface Relay {
  url: string
  socket: Socket
  on: boolean
  sub: string
  // Whether this ask is for everything it has.
  all: boolean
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
  _subs: number

  constructor(rooms: Rooms, opts: { now?: () => number } = {}) {
    super()

    this.rooms = rooms
    this.now = opts.now ?? Date.now

    this._relays = new Map()
    this._known = new Map()
    this._auth = pure.generateSecretKey()
    this._subs = 0

    rooms.on('rooms', () => this._ask())
    rooms.on('event', (id: unknown, event: unknown) => {
      for (const relay of this._relays.values()) if (relay.on) this._give(relay, event as Event)
    })
  }

  attach(url: string, socket: Socket): void {
    this.detach(url)

    const relay: Relay = {
      url,
      socket,
      on: false,
      sub: '',
      all: false,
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
      this._known.set(url, { full: null, has: new Map(), refused: new Set() })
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

  live(): boolean {
    for (const relay of this._relays.values()) if (relay.on) return true
    return false
  }

  // How many relays are known to hold this event.
  stored(event: Event): number {
    let count = 0
    for (const { has } of this._known.values()) if (has.get(keyOf(event)) === event.id) count++
    return count
  }

  check(): void {
    const now = this._seconds()
    for (const relay of this._relays.values()) {
      const { full } = this._known.get(relay.url)!
      const stale = relay.on && full !== null && now - full >= DAY
      if (stale || (relay.sub === '' && !relay.unauthed)) {
        this._subscribe(relay)
        continue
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

  // Everything once a day, so what a relay lost is noticed and given back.
  // Between, on coming back, only what's dated from a day before then:
  // pictures aren't fetched again each time a phone changes network.
  _subscribe(relay: Relay): void {
    if (relay.sub !== '') relay.socket.write(JSON.stringify(['CLOSE', relay.sub]))
    relay.sub = ''
    relay.on = false
    relay.queue.clear()
    relay.going = null
    relay.paused = false
    const authors = [...this.rooms.keys().keys()]
    if (authors.length === 0) return

    const known = this._known.get(relay.url)!
    const filter: Record<string, unknown> = { kinds: [KIND], authors }
    relay.all = known.full === null || this._seconds() - known.full >= DAY
    if (relay.all) {
      known.has.clear()
      known.refused.clear()
    } else {
      filter.since = known.full! - DAY
    }
    relay.sub = 'rooms-' + ++this._subs
    relay.socket.write(JSON.stringify(['REQ', relay.sub, filter]))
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
    if (type === 'AUTH' && typeof a === 'string') this._answerAuth(relay, a)
    else if (type === 'OK' && typeof a === 'string') this._ok(relay, a, b === true, String(c ?? ''))
    else if (type === 'EOSE' && a === relay.sub) this._served(relay)
    else if (type === 'CLOSED' && a === relay.sub) this._closed(relay, String(b ?? ''))
    else if (type === 'EVENT' && a === relay.sub) this._event(relay, b)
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
      if (ok && relay.unauthed) this._again(relay)
      return
    }
    if (relay.going?.id !== id) return
    const { key } = relay.going
    relay.going = null
    const known = this._known.get(relay.url)!
    if (ok || reason.startsWith('duplicate:')) {
      known.has.set(key, id)
      this.emit('update')
    } else if (reason.startsWith('auth-required:')) {
      return this._needsAuth(relay)
    } else if (FINAL.some((prefix) => reason.startsWith(prefix))) {
      known.refused.add(id)
    } else {
      // Rate limited, or trouble of its own: later, unless a newer one is
      // waiting to go in its place.
      relay.paused = true
      const event = this._held(id)
      if (event !== null && !relay.queue.has(key)) relay.queue.set(key, event)
    }
    this._next(relay)
  }

  _closed(relay: Relay, reason: string): void {
    relay.sub = ''
    relay.on = false
    if (reason.startsWith('auth-required:')) this._needsAuth(relay)
    this.emit('update')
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

  // It sent all it has: what we hold and it doesn't goes to it.
  _served(relay: Relay): void {
    if (relay.on) return
    relay.on = true
    if (relay.all) this._known.get(relay.url)!.full = this._seconds()
    for (const id of this.rooms.followed()) {
      for (const event of this.rooms.events(id)) this._give(relay, event)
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
    // Noted first: taking it gives it to every relay without it.
    const known = this._known.get(relay.url)!
    const key = keyOf(event)
    const before = known.has.get(key)
    known.has.set(key, event.id)
    if (this.rooms.take(event, relay) !== null) return
    if (before === undefined) known.has.delete(key)
    else known.has.set(key, before)
    this._displaced(event)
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
