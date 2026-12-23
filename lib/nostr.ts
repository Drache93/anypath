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
// Of those, kept between runs, for as far back as any relay will be asked,
// up to a month: a relay not reached since then may bring one in again.
const KEEP = 2000
const MONTH = 30 * 24 * 60 * 60

// What the app saves between runs and hands back, as `toJSON()` gives it.
export interface NostrState {
  // Where to ask a relay from that isn't in `relays` yet (seconds).
  since: number | null
  // Where to ask each relay from, or null for all it holds. One you were
  // away from for days still holds what the others never had.
  relays?: Record<string, number | null>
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
  // The newest wrap it brought before EOSE. Relays send the newest first,
  // so hanging up before EOSE leaves older ones still to ask for.
  newest: number | null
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
// goes to those and no other, and they aren't reached while none is on. A
// relay kept `aside` brings messages in, and takes only those `only` (or the
// send) names it for.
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
  // Relays that get a copy of what we send someone besides, which counts for
  // nothing: they may read it there, or not.
  too: (pub: string) => string[]
  // Whether a relay is for those `only` names it for, and nobody else.
  aside: (url: string) => boolean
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
  _sinces: Map<string, number | null>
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
      too?: (pub: string) => string[]
      aside?: (url: string) => boolean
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
    this.too = opts.too ?? (() => [])
    this.aside = opts.aside ?? (() => false)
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
    this._sinces = new Map()
    for (const [url, at] of Object.entries(opts.state?.relays ?? {})) {
      this._sinces.set(url, at === null ? null : Math.min(at, latest))
    }
    this._senders = new Map()
    this._strangers = []
    this._subId = 'dm'
    this._nextId = 1
  }

  // What to hand back next run: where to ask each relay from, and the wraps
  // already taken that one may send again (newest first, at most `KEEP`).
  toJSON(): NostrState {
    const from = [this._since, ...this._sinces.values()].map((at) => at ?? -Infinity)
    const oldest = Math.max(Math.min(...from), Math.floor(this.now() / 1000) - MONTH)
    const seen = [...this._ids]
      .filter(([, at]) => at >= oldest)
      .sort((a, b) => b[1] - a[1])
      .slice(0, KEEP)
    return { since: this._since, relays: Object.fromEntries(this._sinces), seen }
  }

  get state(): CarrierState {
    if (this._relays.size === 0) return 'off'
    return [...this._relays.values()].some((r) => r.on) ? 'on' : 'connecting'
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
      newest: null,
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
    if (!this._sinces.has(url)) this._sinces.set(url, this._since)
    this._subscribe(relay)
    this.emit('update')
  }

  detach(url: string): void {
    const relay = this._relays.get(url)
    if (relay === undefined) return
    this._onclose(relay)
    relay.socket.end()
  }

  // Whether a relay for anyone is on.
  live(): boolean {
    return this._for(null).length > 0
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

  // `relays`: to these only, whatever `only` says, with a copy to `too`.
  send(peer: Peer, out: Outgoing, opts: { relays?: string[]; too?: string[] } = {}): Sent {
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
    const data = out.data ?? null

    if (keys.length === 0) return fail(sent, 'NO_KEY')
    const only = opts.relays ?? this.only(keys[0])
    const relays = this._for(only)
    const copies = opts.relays === undefined ? this.too(keys[0]) : (opts.too ?? [])
    const others = this._for(copies).filter((relay) => !relays.includes(relay))
    if (relays.length === 0 && others.length === 0) {
      return fail(sent, only === null ? 'NOSTR_OFFLINE' : 'RELAY_OFFLINE')
    }
    const size = data === null ? b4a.byteLength(said(out)) : b4a.byteLength(data.type + data.body)
    if (size > this.caps.text) return fail(sent, 'TOO_LONG')

    sent.address = keys[0]
    // Data is sealed like a message, as application data (NIP-78), which
    // chat clients pass over.
    const rumor = this._rumor(sent.address, out)
    const wrap = nip59.createWrap(nip59.createSeal(rumor, this._secret, sent.address), sent.address)
    sent.ref = rumor.id
    for (const relay of others) relay.socket.write(JSON.stringify(['EVENT', wrap]))
    // It may reach them by a copy, but nothing says it does.
    if (relays.length === 0) return fail(sent, 'RELAY_OFFLINE')
    this._pending.set(wrap.id, { sent, left: relays.length })
    for (const relay of relays) {
      relay.waiting.add(wrap.id)
      relay.socket.write(JSON.stringify(['EVENT', wrap]))
    }
    return sent
  }

  // The rumor id a message with this date goes by, sent or not: for an app to
  // carry it another way under the id it would come in with here.
  ref(peer: Peer, out: Outgoing & { written: number }): string {
    return this._rumor(peer.addresses[this.name][0], out).id
  }

  // A message as NIP-17 makes one, by hand so its rumor's id is known: the
  // same id the recipient gets, whichever way it reaches them.
  _rumor(to: string, out: Outgoing) {
    const data = out.data ?? null
    return nip59.createRumor(
      data === null
        ? {
            kind: 14,
            content: said(out),
            // What it answers, as NIP-17 says it: only an event's id will do.
            tags: isId(out.answering)
              ? [
                  ['p', to],
                  ['e', out.answering]
                ]
              : [['p', to]],
            ...dated(out.written)
          }
        : { kind: DATA, content: data.body, tags: [['d', data.type]], ...dated(out.written) },
      this._secret
    )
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

  // The relays that are on, of those named or of all not kept aside.
  _for(urls: string[] | null): Relay[] {
    return [...this._relays.values()].filter(
      (r) => r.on && (urls === null ? !this.aside(r.url) : urls.includes(r.url))
    )
  }

  _subscribe(relay: Relay): void {
    const filter: Record<string, unknown> = { kinds: [1059], '#p': [this.publicKey] }
    const since = this._sinces.get(relay.url) ?? null
    if (since !== null) filter.since = since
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
    if (relay.newest !== null) this._advance(relay, relay.newest)
    this.emit('update')
  }

  // It brought a wrap made then, so it's asked from two days before next
  // time: once it has served everything older.
  _advance(relay: Relay, at: number): void {
    if (!relay.on) {
      relay.newest = Math.max(relay.newest ?? at, at)
      return
    }
    const since = this._sinces.get(relay.url) ?? null
    if (since === null || at - BACKDATE > since) this._sinces.set(relay.url, at - BACKDATE)
  }

  _event(relay: Relay, event: unknown): void {
    if (!isWrap(event, this.publicKey)) return
    // Already in from another relay: this one has it too.
    const taken = this._ids.get(event.id)
    if (taken !== undefined) return this._advance(relay, taken)
    if (this._dropped.has(event.id)) return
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
    this._advance(relay, at)

    this._senders.set(from, this.now())
    // The seal is signed by its sender's key, checked by unwrapEvent.
    const proof = { kind: 'key' as const, key: from }
    // When its sender wrote it: the rumor's own date, which the seal and
    // wrap hide behind random ones. Never later than now nor before 1970,
    // and now if it says nothing a date can be: a relay that held it while
    // the other side couldn't reach one hands it over late. Not `at`, which
    // says it came from another device's history.
    // The rumor's id, as its sender's `Sent.ref` says: worked out from what
    // it holds, never taken from what it claims.
    let id: string | undefined
    try {
      id = pure.getEventHash(rumor)
    } catch {
      id = undefined
    }
    const date = typeof rumor.created_at === 'number' ? Math.floor(rumor.created_at) * 1000 : NaN
    const written = Number.isFinite(date) ? Math.max(0, Math.min(date, this.now())) : this.now()
    const came = {
      via: this.name,
      from,
      relay: relay.url,
      proof,
      written,
      ...(id === undefined ? {} : { id })
    }
    if (type !== undefined && type !== null) {
      const data = { type, body: rumor.content }
      this.emit('message', { ...came, text: '', data })
    } else {
      const answering = answeringOf(rumor.tags)
      this.emit('message', {
        ...came,
        text: rumor.content,
        ...(answering === null ? {} : { answering })
      })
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

function isId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

// The message a rumor says it answers. Its tags may be anything. Some clients
// name the whole thread too: the one marked as answered, else the last.
function answeringOf(tags: unknown): string | null {
  if (!Array.isArray(tags)) return null
  const named = tags.filter((t) => Array.isArray(t) && t[0] === 'e' && isId(t[1]))
  const tag = named.find((t) => t[3] === 'reply') ?? named.at(-1)
  return tag === undefined ? null : tag[1]
}

// The words it goes out as: an action the way chat clients write one.
function said(out: Outgoing): string {
  return out.action === undefined ? out.text : '/me ' + out.action
}

// A rumor's date, in seconds, where it isn't now.
function dated(written: number | undefined): { created_at?: number } {
  return written === undefined ? {} : { created_at: Math.floor(written / 1000) }
}

function fail(sent: Sent, reason: string): Sent {
  sent.state = 'failed'
  sent.reason = reason
  return sent
}

// The `d` tag of application data: its type, or null when it has none.
