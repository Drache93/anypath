import '#nostr-globals'
import EventEmitter from 'bare-events'
import b4a from 'b4a'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import * as pure from 'nostr-tools/pure'
import * as nip42 from 'nostr-tools/nip42'
import type { Event } from 'nostr-tools/pure'
import { valid, level } from './geohash.ts'
import type { Socket } from './nostr.ts'
import type { Caps, CarrierState, Outgoing, Peer, Reach, Seen, Sent } from './types.ts'

export type { Socket }

const CAPS: Caps = {
  text: 2000,
  direct: false,
  broadcast: true,
  replicate: false,
  files: 2000,
  reactions: 'text',
  replies: 'text',
  receipts: null,
  throughput: 10000,
  range: 'internet',
  // Anyone following the cell reads it.
  private: false,
  proves: null,
  data: false
}

// Bitchat's kinds: a message in a cell, and a heartbeat saying you're there.
const MESSAGE = 20000
const PRESENCE = 20001
// Presence goes only to cells this big or bigger: a smaller one says where
// you are.
const ANNOUNCED = new Set(['region', 'province', 'city'])
const MAX_FRAME = 65536
const MINUTE = 60_000
// Someone counts as here this long after they were last seen.
const HERE = 5 * MINUTE
// Ask relays that keep these anyway for the last hour.
const LOOKBACK = 60 * 60
const REMEMBER = 10_000
// What a cell's activity keeps: people and messages in the last hour, at
// most this many of each, so a flood can't grow it without end.
const KEEP = 1000
// How many of a cell's events are remembered as counted: its messages, and
// a while of heartbeats.
const COUNTED = 5000

interface Relay {
  url: string
  socket: Socket
  on: boolean
  authId: string | null
  waiting: Set<string>
  // The subscription asked for last, and when: an event sent before then,
  // arriving before the relay says it's caught up, is replayed.
  sub: string
  asked: number
  replaying: boolean
  off: () => void
}

interface Pending {
  sent: Sent
  left: number
}

// What's been happening in a cell: when each key was last heard there, and
// when each message was sent, both by the event's own time.
interface Activity {
  people: Map<string, number>
  messages: number[]
  last: number | null
  // The events counted, as each relay sends its own copy.
  ids: Set<string>
}

export interface Busy {
  // Others heard in the last five minutes.
  here: number
  // Messages sent in the last hour.
  messages: number
  // When the last message was sent, or null if none was seen.
  last: number | null
}

interface Someone {
  cell: string
  name: string | null
  at: number
}

// Bitchat's location channels: public chat in a geohash cell over Nostr. A
// peer's addresses are cells (`sx8dc`). Messages and presence are ephemeral
// events relays pass on without keeping, so there's no history. Each cell
// gets its own key, derived from `seed`, so what you say in one cell isn't
// tied to another or to your Nostr key.
//
// The app opens relays and attaches them, as with `NostrCarrier`. Bitchat
// listens on the relays nearest a cell (`closest` in `./geohash.ts`); attach
// those to meet its users.
//
// Coming in, each key gets `each` messages a minute and each cell `limit`;
// the rest are dropped. Keys cost nothing, so `limit` is what really bounds
// a flood; `each` keeps one key from using it all. What a relay replays
// when we ask for a cell, sent before we asked, comes in marked `old`, held
// to `each` for each minute it says it was sent in.
//
// `announce` sends presence to the region, province and city cells
// followed; the app calls it now and then (Bitchat does every minute or so).
//
// Events: update, sent (Sent), message (Incoming with `to`, the cell,
// `name`, their nickname, and `old` when replayed).
export default class GeoCarrier extends EventEmitter {
  name: string
  caps: Caps
  now: () => number
  nick: string | null
  limit: number
  each: number

  _seed: Uint8Array
  // A one-off key for relay auth, tied to nothing else.
  _auth: Uint8Array
  _cells: Set<string>
  _watched: Set<string>
  _activity: Map<string, Activity>
  // Relays kept only for the cells watched, by URL.
  _aside: Set<string>
  _keys: Map<string, { secret: Uint8Array; publicKey: string }>
  _mine: Set<string>
  _relays: Map<string, Relay>
  _pending: Map<string, Pending>
  _ids: Set<string>
  _seen: Map<string, Someone>
  _counts: Map<string, number[]>
  _senders: Map<string, number[]>
  _subs: number
  _nextId: number

  constructor(
    seed: Uint8Array,
    opts: {
      name?: string
      now?: () => number
      nick?: string | null
      limit?: number
      each?: number
    } = {}
  ) {
    super()

    this.name = opts.name ?? 'geo'
    this.caps = CAPS
    this.now = opts.now ?? Date.now
    this.nick = opts.nick ?? null
    this.limit = opts.limit ?? 300
    this.each = opts.each ?? 10

    this._seed = seed
    this._auth = pure.generateSecretKey()
    this._cells = new Set()
    this._watched = new Set()
    this._activity = new Map()
    this._aside = new Set()
    this._keys = new Map()
    this._mine = new Set()
    this._relays = new Map()
    this._pending = new Map()
    this._ids = new Set()
    this._seen = new Map()
    this._counts = new Map()
    this._senders = new Map()
    this._subs = 0
    this._nextId = 1
  }

  get state(): CarrierState {
    if ([...this._relays.keys()].every((url) => this._aside.has(url))) return 'off'
    return this.live() ? 'on' : 'connecting'
  }

  followed(): string[] {
    return [...this._cells]
  }

  follow(cell: string): void {
    if (!valid(cell)) throw new Error('Not a geohash: ' + cell)
    cell = cell.toLowerCase()
    if (this._cells.has(cell)) return
    this._cells.add(cell)
    this._key(cell)
    for (const relay of this._relays.values()) this._subscribe(relay)
  }

  unfollow(cell: string): void {
    cell = cell.toLowerCase()
    if (!this._cells.delete(cell)) return
    this._counts.delete(cell)
    if (!this._watched.has(cell)) this._activity.delete(cell)
    for (const relay of this._relays.values()) this._subscribe(relay)
  }

  watched(): string[] {
    return [...this._watched]
  }

  // Cells to keep an eye on without following them: their people and
  // messages are counted (`activity`), but nothing is delivered and no
  // presence is sent. Replaces the cells watched before.
  watch(cells: string[]): void {
    const next = new Set<string>()
    for (const cell of cells) {
      if (!valid(cell)) throw new Error('Not a geohash: ' + cell)
      next.add(cell.toLowerCase())
    }
    // The same cells: no new subscription, which would replay the last hour.
    if (next.size === this._watched.size && [...next].every((c) => this._watched.has(c))) return
    for (const cell of this._watched) {
      if (!next.has(cell) && !this._cells.has(cell)) this._activity.delete(cell)
    }
    this._watched = next
    for (const relay of this._relays.values()) this._subscribe(relay)
  }

  // Relays attached only for the cells watched: they aren't told the ones
  // followed, and get no messages or presence. Replaces those named before; a
  // relay can be named before it's attached.
  aside(urls: string[]): void {
    const before = this._aside
    this._aside = new Set(urls)
    let changed = false
    for (const relay of this._relays.values()) {
      if (before.has(relay.url) === this._aside.has(relay.url)) continue
      this._subscribe(relay)
      changed = true
    }
    if (changed) this.emit('update')
  }

  // How busy a cell followed or watched is: others here in the last few
  // minutes, messages in the last hour and when the last one was sent.
  activity(cell: string): Busy {
    const activity = this._activity.get(cell.toLowerCase())
    if (activity === undefined) return { here: 0, messages: 0, last: null }
    const busy: Busy = { here: 0, messages: 0, last: activity.last }
    const now = this.now()
    for (const at of activity.people.values()) if (now - at < HERE) busy.here++
    for (const at of activity.messages) if (now - at < LOOKBACK * 1000) busy.messages++
    return busy
  }

  attach(url: string, socket: Socket): void {
    this.detach(url)

    const relay: Relay = {
      url,
      socket,
      on: false,
      authId: null,
      waiting: new Set(),
      sub: '',
      asked: 0,
      replaying: false,
      off: () => {}
    }
    const ondata = (data: any) => this._ondata(relay, data)
    const onclose = () => this._onclose(relay)
    socket.on('data', ondata)
    socket.on('close', onclose)
    relay.off = () => {
      socket.off('data', ondata)
      socket.off('close', onclose)
    }

    this._relays.set(url, relay)
    this._subscribe(relay)
    this.emit('update')
  }

  detach(url: string): void {
    const relay = this._relays.get(url)
    if (relay === undefined) return
    this._onclose(relay)
    relay.socket.end()
  }

  live(): boolean {
    for (const relay of this._relays.values()) {
      if (relay.on && !this._aside.has(relay.url)) return true
    }
    return false
  }

  reaches(peer: Peer): Reach {
    if ((peer.addresses[this.name] ?? []).length === 0) return 'no'
    return this.live() ? 'now' : 'maybe'
  }

  send(peer: Peer, out: Outgoing): Sent {
    const sent: Sent = {
      id: this._nextId++,
      via: this.name,
      state: 'sending',
      reason: null,
      address: null,
      as: 'native',
      next: []
    }
    const cells = peer.addresses[this.name] ?? []
    const text = out.action === undefined ? out.text : '/me ' + out.action

    if (!this.live()) return fail(sent, 'GEO_OFFLINE')
    if (cells.length === 0) return fail(sent, 'NO_CELL')
    if (b4a.byteLength(text) > this.caps.text) return fail(sent, 'TOO_LONG')

    const cell = cells[0].toLowerCase()
    sent.address = cell
    const tags = [['g', cell]]
    if (this.nick !== null && this.nick !== '') tags.push(['n', this.nick])
    const event = this._sign(cell, MESSAGE, tags, text)
    const relays = this._publish(event)
    this._pending.set(event.id, { sent, left: relays })
    return sent
  }

  // Say we're here, in each region, province and city cell followed.
  announce(): void {
    for (const cell of this._cells) {
      if (!ANNOUNCED.has(level(cell) ?? '')) continue
      this._publish(this._sign(cell, PRESENCE, [['g', cell]], ''))
    }
  }

  // How many others were seen in a cell in the last few minutes.
  here(cell: string): number {
    const now = this.now()
    let count = 0
    for (const someone of this._seen.values()) {
      if (someone.cell === cell && now - someone.at < HERE) count++
    }
    return count
  }

  peers(): Seen[] {
    const reach: Reach = this.live() ? 'now' : 'no'
    const now = this.now()
    return [...this._seen].map(([address, someone]) => ({
      carrier: this.name,
      address,
      name: someone.name,
      since: now - someone.at,
      reach,
      detail: { cell: someone.cell }
    }))
  }

  _key(cell: string): { secret: Uint8Array; publicKey: string } {
    let key = this._keys.get(cell)
    if (key === undefined) {
      key = derive(this._seed, cell)
      this._keys.set(cell, key)
      this._mine.add(key.publicKey)
    }
    return key
  }

  _sign(cell: string, kind: number, tags: string[][], content: string): Event {
    const created = Math.floor(this.now() / 1000)
    return pure.finalizeEvent({ kind, created_at: created, tags, content }, this._key(cell).secret)
  }

  // To every relay that's on for the cells followed; how many that was.
  _publish(event: Event): number {
    const relays = [...this._relays.values()].filter((r) => r.on && !this._aside.has(r.url))
    for (const relay of relays) {
      relay.waiting.add(event.id)
      relay.socket.write(JSON.stringify(['EVENT', event]))
    }
    return relays.length
  }

  _subscribe(relay: Relay): void {
    const followed = this._aside.has(relay.url) ? [] : this._cells
    const cells = new Set([...followed, ...this._watched])
    // A new id each time, so an answer to an earlier ask can't be taken for
    // one to this.
    if (relay.sub !== '') relay.socket.write(JSON.stringify(['CLOSE', relay.sub]))
    relay.sub = ''
    relay.replaying = false
    if (cells.size === 0) return

    relay.sub = 'geo-' + ++this._subs
    relay.asked = Math.floor(this.now() / 1000)
    relay.replaying = true
    const filter = { kinds: [MESSAGE, PRESENCE], '#g': [...cells], since: relay.asked - LOOKBACK }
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
    const reason = typeof c === 'string' ? c : ''
    if (type === 'AUTH' && typeof a === 'string') this._answerAuth(relay, a)
    else if (type === 'OK' && typeof a === 'string') this._ok(relay, a, b === true, reason)
    else if (type === 'EOSE' && a === relay.sub) this._served(relay)
    else if (type === 'CLOSED' && a === relay.sub) relay.replaying = false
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
      return
    }
    if (relay.waiting.delete(id)) this._answer(id, ok, reason)
  }

  _answer(id: string, ok: boolean, reason: string): void {
    const pending = this._pending.get(id)
    if (pending === undefined) return
    const { sent } = pending
    pending.left--

    if (ok && sent.state === 'sending') {
      sent.state = 'sent'
      this.emit('sent', sent)
    } else if (!ok) {
      sent.reason = reason
    }
    if (pending.left > 0) return

    this._pending.delete(id)
    if (sent.state !== 'sending') return
    sent.state = 'failed'
    this.emit('sent', sent)
  }

  _served(relay: Relay): void {
    relay.replaying = false
    if (relay.on) return
    relay.on = true
    this.emit('update')
  }

  _event(relay: Relay, event: unknown): void {
    if (!isEvent(event)) return
    if (event.kind !== MESSAGE && event.kind !== PRESENCE) return
    if (this._mine.has(event.pubkey)) return
    const cell = tag(event, 'g')
    if (cell === null) return
    const followed = this._cells.has(cell)
    if (!followed && !this._watched.has(cell)) return
    // Counted and delivered apart: a cell watched before it's followed still
    // brings its messages in, and one dropped and watched again counts anew.
    const counted = this._activity.get(cell)?.ids.has(event.id) ?? false
    const taken = this._ids.has(event.id)
    if (counted && (taken || !followed)) return
    if (!pure.verifyEvent(event)) return
    // Older than we asked for: the relay ignored the filter.
    if (event.created_at < relay.asked - LOOKBACK) return
    const old = relay.replaying && event.created_at < relay.asked
    if (!counted) this._count(cell, event)

    if (!followed || taken) {
      this.emit('update')
      return
    }
    this._remember(event.id)

    const nick = tag(event, 'n')
    const known = this._seen.get(event.pubkey)
    this._seen.set(event.pubkey, {
      cell,
      name: nick ?? known?.name ?? null,
      at: this.now()
    })

    const sender = old ? event.pubkey + '@' + Math.floor(event.created_at / 60) : event.pubkey
    if (event.kind === MESSAGE && this._allowed(cell, sender)) {
      const incoming: Record<string, unknown> = {
        via: this.name,
        from: event.pubkey,
        text: event.content,
        to: cell
      }
      if (nick !== null) incoming.name = nick
      if (old) incoming.old = true
      this.emit('message', incoming)
    }
    this.emit('update')
  }

  // Counts an event in its cell's activity, at the time it says it was sent,
  // or now if it says later.
  _count(cell: string, event: Event): void {
    const now = this.now()
    const at = Math.min(event.created_at * 1000, now)
    let activity = this._activity.get(cell)
    if (activity === undefined) {
      activity = { people: new Map(), messages: [], last: null, ids: new Set() }
      this._activity.set(cell, activity)
    }

    activity.ids.add(event.id)
    if (activity.ids.size > COUNTED) activity.ids.delete(activity.ids.values().next().value!)

    const old = now - LOOKBACK * 1000
    for (const [key, seen] of activity.people) if (seen < old) activity.people.delete(key)
    activity.messages = activity.messages.filter((sent) => sent >= old)

    const seen = activity.people.get(event.pubkey) ?? 0
    activity.people.delete(event.pubkey)
    activity.people.set(event.pubkey, Math.max(seen, at))
    if (activity.people.size > KEEP) activity.people.delete(activity.people.keys().next().value!)

    if (event.kind !== MESSAGE) return
    activity.messages.push(at)
    if (activity.last === null || at > activity.last) activity.last = at
    if (activity.messages.length > KEEP) activity.messages.shift()
  }

  // Whether a message fits this minute's allowance for its cell and its
  // sender (a key, or for a replay a key and the minute it says). Counted
  // only once it fits both.
  _allowed(cell: string, sender: string): boolean {
    const now = this.now()
    const inCell = recent(this._counts, cell, now)
    if (inCell.length >= this.limit) return false
    const bySender = recent(this._senders, sender, now)
    if (bySender.length >= this.each) return false
    bySender.push(now)
    inCell.push(now)
    // Each sender moves to the end when counted, so the first is the one
    // quiet longest.
    if (this._senders.size > REMEMBER) this._senders.delete(this._senders.keys().next().value!)
    return true
  }

  _remember(id: string): void {
    this._ids.add(id)
    if (this._ids.size > REMEMBER) this._ids.delete(this._ids.values().next().value!)
  }

  _onclose(relay: Relay): void {
    if (this._relays.get(relay.url) !== relay) return
    relay.off()
    this._relays.delete(relay.url)
    for (const id of relay.waiting) this._answer(id, false, 'RELAY_CLOSED')
    relay.waiting.clear()
    this.emit('update')
  }
}

// A cell's own key: HMAC-SHA256 of the cell under the seed, as Bitchat
// derives its per-cell identities, counting up in the rare case the result
// isn't a valid key.
export function derive(seed: Uint8Array, cell: string): { secret: Uint8Array; publicKey: string } {
  const name = b4a.from(cell.toLowerCase())
  for (let i = 0; ; i++) {
    const input = b4a.alloc(name.byteLength + 4)
    input.set(name)
    new DataView(input.buffer, input.byteOffset).setUint32(name.byteLength, i)
    const secret = hmac(sha256, seed, input)
    try {
      return { secret, publicKey: pure.getPublicKey(secret) }
    } catch {}
  }
}

// The times under `key` in the last minute, kept back in `counts`.
function recent(counts: Map<string, number[]>, key: string, now: number): number[] {
  const times = (counts.get(key) ?? []).filter((at) => now - at < MINUTE)
  counts.delete(key)
  counts.set(key, times)
  return times
}

function tag(event: Event, name: string): string | null {
  const found = event.tags.find((t) => Array.isArray(t) && t[0] === name)
  return typeof found?.[1] === 'string' ? found[1] : null
}

function isEvent(event: any): event is Event {
  return (
    typeof event === 'object' &&
    event !== null &&
    typeof event.id === 'string' &&
    typeof event.pubkey === 'string' &&
    typeof event.kind === 'number' &&
    typeof event.content === 'string' &&
    Array.isArray(event.tags)
  )
}

function fail(sent: Sent, reason: string): Sent {
  sent.state = 'failed'
  sent.reason = reason
  return sent
}
