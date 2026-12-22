import '#nostr-globals'
import EventEmitter from 'bare-events'
import b4a from 'b4a'
import * as pure from 'nostr-tools/pure'
import * as nip17 from 'nostr-tools/nip17'
import * as nip42 from 'nostr-tools/nip42'
import * as nip59 from 'nostr-tools/nip59'
import { DATA, typeOf } from './seal.ts'
import type { Event } from 'nostr-tools/pure'
import type { Caps, CarrierState, Outgoing, Peer, Reach, Seen, Sent } from './types.ts'

const CAPS: Caps = {
  // Relays take far more; this keeps one message a message.
  text: 16384,
  direct: true,
  broadcast: false,
  replicate: false,
  files: 16384,
  reactions: 'text',
  replies: 'text',
  // A relay taking it says nothing about the recipient reading it.
  receipts: null,
  throughput: 10000,
  range: 'internet',
  private: true,
  proves: 'key',
  data: true
}

// A frame bigger than this is refused unread: a gift wrap of the largest
// message is well under it.
const MAX_FRAME = 65536
// Gift wraps are backdated up to two days (NIP-59), so a resubscribe looks
// back that far from the newest one seen.
const BACKDATE = 2 * 24 * 60 * 60
const MINUTE = 60_000
// Wrap ids remembered to drop the copy every other relay sends.
const REMEMBER = 10_000
// Of those, kept between runs: relays resend two days' worth.
const KEEP = 500

// What the app saves between runs and hands back, as `toJSON()` gives it.
export interface NostrState {
  since: number | null
  // Wrap ids, each with when it says it was made (seconds).
  seen: [string, number][]
}

// The slice of a WebSocket the carrier uses: text frames out, frames in.
// Events: data (string or bytes, one frame), close.
export interface Socket extends EventEmitter {
  write(frame: string): unknown
  end(): unknown
}

interface Relay {
  url: string
  socket: Socket
  // Served our gift wraps up to now: the subscription reached EOSE.
  on: boolean
  // Our subscription is open (sent and not CLOSED).
  subscribed: boolean
  authId: string | null
  // Wraps sent to it, awaiting its OK.
  waiting: Set<string>
  off: () => void
}

interface Pending {
  sent: Sent
  // Relays yet to answer.
  left: number
}

// Nostr direct messages (NIP-17) over relays: each message is a gift wrap
// (NIP-59) only the recipient can open, signed by a one-time key. A peer's
// addresses are hex public keys.
//
// The app opens each relay's WebSocket and hands it over with `attach`. The
// carrier answers the relay's auth challenge (NIP-42), subscribes to wraps
// for us, and publishes to every relay that's on: `sent` once any one takes
// it, `failed` once all refuse it. For someone `only` names relays for, it
// goes to those and no other, and they aren't reached while none is on.
//
// What comes in is checked before it's read: the frame's size, the wrap's
// own signature (nostr-tools checks only the seal's), and that the seal and
// the message name the same author. Strangers (anyone `known` says no to)
// get `strangerLimit` messages a minute; the rest are dropped.
//
// Events: update, sent (Sent), message (Incoming).
export default class NostrCarrier extends EventEmitter {
  name: string
  caps: Caps
  now: () => number
  known: (pub: string) => boolean
  // The only relays what we send someone may go to, or null for every one.
  only: (pub: string) => string[] | null
  strangerLimit: number
  publicKey: string

  _secret: Uint8Array
  _relays: Map<string, Relay>
  _pending: Map<string, Pending>
  // Wraps taken, with when each says it was made (never later than now).
  _ids: Map<string, number>
  // Strangers' wraps over the limit this run: dropped, and not saved.
  _dropped: Set<string>
  _since: number | null
  _senders: Map<string, number>
  _strangers: number[]
  _subId: string
  _nextId: number

  constructor(
    secret: Uint8Array,
    opts: {
      name?: string
      now?: () => number
      known?: (pub: string) => boolean
      only?: (pub: string) => string[] | null
      strangerLimit?: number
      // Ask relays only for wraps from this time on (seconds).
      since?: number
      // What the last run had, as `toJSON()` gave it: relays replay what
      // they hold, and each wrap must still come in once.
      state?: NostrState
    } = {}
  ) {
    super()

    this.name = opts.name ?? 'nostr'
    this.caps = CAPS
    this.now = opts.now ?? Date.now
    this.known = opts.known ?? (() => false)
    this.only = opts.only ?? (() => null)
    this.strangerLimit = opts.strangerLimit ?? 10
    this.publicKey = pure.getPublicKey(secret)

    this._secret = secret
    this._relays = new Map()
    this._pending = new Map()
    this._ids = new Map(opts.state?.seen)
    this._dropped = new Set()
    // A saved `since` never asks from later than two days ago, whatever
    // the last run saw.
    const saved = opts.state?.since ?? null
    const latest = Math.floor(this.now() / 1000) - BACKDATE
    this._since = opts.since ?? (saved === null ? null : Math.min(saved, latest))
    this._senders = new Map()
    this._strangers = []
    this._subId = 'dm'
    this._nextId = 1
  }

  // What to hand back next run: where to ask relays from, and the wraps
  // already taken that they'll send again, those made since then (newest
  // first, at most `KEEP`).
  toJSON(): NostrState {
    const since = this._since ?? -Infinity
    const seen = [...this._ids]
      .filter(([, at]) => at >= since)
      .sort((a, b) => b[1] - a[1])
      .slice(0, KEEP)
    return { since: this._since, seen }
  }

  get state(): CarrierState {
    if (this._relays.size === 0) return 'off'
    return this.live() ? 'on' : 'connecting'
  }

  // Use a relay's socket, open or opening. A previous one for the URL is
  // let go.
  attach(url: string, socket: Socket): void {
    this.detach(url)

    const relay: Relay = {
      url,
      socket,
      on: false,
      subscribed: false,
      authId: null,
      waiting: new Set(),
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
    for (const relay of this._relays.values()) if (relay.on) return true
    return false
  }

  // Whether that relay is on.
  up(url: string): boolean {
    return this._relays.get(url)?.on === true
  }

  // Anyone with a key while a relay for them is on: a relay can't say
  // whether the recipient reads it.
  reaches(peer: Peer): Reach {
    const keys = peer.addresses[this.name] ?? []
    if (keys.length === 0) return 'no'
    return this._for(this.only(keys[0])).length > 0 ? 'now' : 'maybe'
  }

  // `relays`: to these only, whatever `only` says.
  send(peer: Peer, out: Outgoing, opts: { relays?: string[] } = {}): Sent {
    const sent: Sent = {
      id: this._nextId++,
      via: this.name,
      state: 'sending',
      reason: null,
      address: null,
      as: 'native',
      next: []
    }
    const keys = peer.addresses[this.name] ?? []
    const text = out.action === undefined ? out.text : '/me ' + out.action
    const data = out.data ?? null

    if (!this.live()) return fail(sent, 'NOSTR_OFFLINE')
    if (keys.length === 0) return fail(sent, 'NO_KEY')
    const relays = this._for(opts.relays ?? this.only(keys[0]))
    if (relays.length === 0) return fail(sent, 'RELAY_OFFLINE')
    const size = data === null ? b4a.byteLength(text) : b4a.byteLength(data.type + data.body)
    if (size > this.caps.text) return fail(sent, 'TOO_LONG')

    sent.address = keys[0]
    // Data is sealed like a message, as application data (NIP-78), which
    // chat clients pass over.
    const wrap =
      data === null
        ? nip17.wrapEvent(this._secret, { publicKey: sent.address }, text)
        : nip59.wrapEvent(
            { kind: DATA, content: data.body, tags: [['d', data.type]] },
            this._secret,
            sent.address
          )
    this._pending.set(wrap.id, { sent, left: relays.length })
    for (const relay of relays) {
      relay.waiting.add(wrap.id)
      relay.socket.write(JSON.stringify(['EVENT', wrap]))
    }
    return sent
  }

  // Everyone who wrote to us since we started.
  peers(): Seen[] {
    const reach: Reach = this.live() ? 'now' : 'no'
    const seen: Seen[] = []
    for (const [address, at] of this._senders) {
      seen.push({
        carrier: this.name,
        address,
        name: null,
        since: this.now() - at,
        reach,
        detail: {}
      })
    }
    return seen
  }

  // The relays that are on, of those named or of all.
  _for(urls: string[] | null): Relay[] {
    return [...this._relays.values()].filter((r) => r.on && (urls === null || urls.includes(r.url)))
  }

  _subscribe(relay: Relay): void {
    const filter: Record<string, unknown> = { kinds: [1059], '#p': [this.publicKey] }
    if (this._since !== null) filter.since = this._since
    relay.subscribed = true
    relay.socket.write(JSON.stringify(['REQ', this._subId, filter]))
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
    if (type === 'AUTH' && typeof a === 'string') this._auth(relay, a)
    else if (type === 'OK' && typeof a === 'string') this._ok(relay, a, b === true, reason)
    else if (type === 'EOSE' && a === this._subId) this._served(relay)
    else if (type === 'CLOSED' && a === this._subId) relay.subscribed = false
    else if (type === 'EVENT' && a === this._subId) this._event(relay, b)
  }

  _auth(relay: Relay, challenge: string): void {
    const event = pure.finalizeEvent(nip42.makeAuthEvent(relay.url, challenge), this._secret)
    relay.authId = event.id
    relay.socket.write(JSON.stringify(['AUTH', event]))
  }

  _ok(relay: Relay, id: string, ok: boolean, reason: string): void {
    if (id === relay.authId) {
      relay.authId = null
      // Refused before auth: ask again now we're known.
      if (ok && !relay.subscribed) this._subscribe(relay)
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
    if (relay.on) return
    relay.on = true
    this.emit('update')
  }

  _event(relay: Relay, event: unknown): void {
    if (!isWrap(event, this.publicKey)) return
    if (this._ids.has(event.id) || this._dropped.has(event.id)) return
    if (!pure.verifyEvent(event)) return
    // Its date is the sender's to pick: never later than now.
    const at = Math.min(event.created_at, Math.floor(this.now() / 1000))
    this._remember(event.id, at)

    let rumor
    try {
      rumor = nip17.unwrapEvent(event, this._secret)
    } catch {
      return
    }
    if ((rumor.kind !== 14 && rumor.kind !== DATA) || rumor.pubkey === this.publicKey) return
    // A rumor is only parsed JSON: its tags may be anything.
    const type = rumor.kind === DATA ? typeOf(rumor.tags) : undefined
    if (rumor.kind === DATA && type === null) return

    const from = rumor.pubkey
    // A stranger over the limit isn't kept as taken: if you save them,
    // their message comes in at the next start.
    if (!this.known(from) && !this._stranger()) {
      this._ids.delete(event.id)
      if (this._dropped.size >= REMEMBER) this._dropped.clear()
      this._dropped.add(event.id)
      return
    }

    if (this._since === null || at - BACKDATE > this._since) this._since = at - BACKDATE

    this._senders.set(from, this.now())
    // The seal is signed by its sender's key, checked by unwrapEvent.
    const proof = { kind: 'key' as const, key: from }
    const came = { via: this.name, from, relay: relay.url, signed: signedAt(rumor), proof }
    if (type !== undefined && type !== null) {
      const data = { type, body: rumor.content }
      this.emit('message', { ...came, text: '', data })
    } else {
      this.emit('message', { ...came, text: rumor.content })
    }
    this.emit('update')
  }

  // Whether a stranger's message fits this minute's allowance.
  _stranger(): boolean {
    const now = this.now()
    this._strangers = this._strangers.filter((at) => now - at < MINUTE)
    if (this._strangers.length >= this.strangerLimit) return false
    this._strangers.push(now)
    return true
  }

  _remember(id: string, at: number): void {
    this._ids.set(id, at)
    if (this._ids.size > REMEMBER) this._ids.delete(this._ids.keys().next().value!)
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

function isWrap(event: any, to: string): event is Event {
  return (
    typeof event === 'object' &&
    event !== null &&
    event.kind === 1059 &&
    typeof event.id === 'string' &&
    typeof event.created_at === 'number' &&
    Array.isArray(event.tags) &&
    event.tags.some((t: unknown) => Array.isArray(t) && t[0] === 'p' && t[1] === to)
  )
}

// When its sender says it was written, in ms, or null for no real time.
function signedAt(rumor: { created_at: unknown }): number | null {
  return Number.isSafeInteger(rumor.created_at) ? (rumor.created_at as number) * 1000 : null
}

function fail(sent: Sent, reason: string): Sent {
  sent.state = 'failed'
  sent.reason = reason
  return sent
}

// The `d` tag of application data: its type, or null when it has none.
