import '#nostr-globals'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { randomBytes } from '@noble/hashes/utils.js'
import EventEmitter from 'bare-events'
import b4a from 'b4a'
import * as pure from 'nostr-tools/pure'
import * as nip17 from 'nostr-tools/nip17'
import * as nip42 from 'nostr-tools/nip42'
import * as nip59 from 'nostr-tools/nip59'
import * as letters from './bitchat/letters.ts'
import { split, MOST_TEXT } from './bitchat/payloads.ts'
import { uuid } from './bitchat/uuid.ts'
import { DATA, besideOf, compose, typeOf } from './seal.ts'
import type { Event } from 'nostr-tools/pure'
import type { Caps, CarrierState, Incoming, Outgoing, Peer, Reach, Seen, Sent } from './types.ts'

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
// Left for what a relay puts around a wrap it passes on.
const AROUND = 100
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

// A relay may answer with only its newest, however many it holds, and say
// that's all. An answer this long may be cut off, so older ones are asked for.
const LONG = 50
const PAGES = 4
// How long it gets for each, and to ask who we are once it said it must know.
const PATIENCE = 10_000
// Reading back what someone sent before goes on after this long when a relay stops
// answering, or has more than is read at once, and twice as long each time.
const PAUSE = 60_000
const LONGEST = 60 * 60_000
// Messages from Bitchat remembered by their sender's id for them: one it has
// no word of comes again in a new wrap, for a day.
const LETTERS = 2000
const LETTERS_FOR = 7 * 24 * 60 * 60_000
// Sent to Bitchat, waiting to hear they arrived.
const MOST_WAITING = 500
// A longer text would be a flood of events to a relay.
const MOST_PARTS = 20
// iPhones pass over what says it was written over a day ago, so it says less
// than that, with time left to be fetched (seconds).
const LATEST = 12 * 60 * 60
// Both take what's dated this far ahead.
const AHEAD = 10 * 60

// The date of a message far out of a calendar's reach isn't one (ms).
const FOREVER = 8.64e15

// What the app saves between runs and hands back, as `toJSON()` gives it.
export interface NostrState {
  // Where to ask a relay from that isn't in `relays` yet (seconds).
  since: number | null
  // Where to ask each relay from, or null for all it holds. One you were
  // away from for days still holds what the others never had.
  relays?: Record<string, number | null>
  // Wrap ids, each with when it says it was made (seconds).
  seen: [string, number][]
  // Messages from Bitchat taken, by sender and their id for it, each with
  // when it came (ms).
  letters?: [string, number][]
  // What Bitchat hasn't said arrived: its `Sent.ref`, who to, when it was sent
  // (ms), and the parts still to come.
  waiting?: [string, string, number, string[]][]
  // Keys whose earlier messages each relay is still to be asked for (`again`).
  again?: Record<string, Late[]>
}

// What some keys sent before they were known, still to be read from a relay.
export interface Late {
  keys: string[]
  // Read down to here so far, or null for not at all (seconds).
  until: number | null
  // When they became known (ms).
  at: number
}

// What a message has beside its sender, for the app to say if it's let in: data
// for the app, or who its writer is on Bitchat's mesh.
export type Beside = Pick<Incoming, 'data' | 'bitchat'>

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
  authed: boolean
  // Asked once more, for a relay that answers before it has taken our auth in.
  again: boolean
  // What's older couldn't all be read, so it's asked for again next time.
  cut: boolean
  timer: ReturnType<typeof setTimeout> | null
  // What it holds for us is read newest first, an answer at a time.
  page: Page
  // The same for what keys known since had sent before, while it's asked; when
  // it goes on after a pause, and how long the next one is.
  back: Back | null
  later: ReturnType<typeof setTimeout> | null
  pause: number
  // Wraps sent to it, awaiting its OK.
  waiting: Set<string>
  off: () => void
}

interface Page {
  // The subscription it's asked for with.
  id: string
  // How many answers came before this one.
  before: number
  until: number
  count: number
  // As far down as it goes: the oldest but one, and the oldest.
  oldest: number
  lowest: number
  // The date of the last one, and how many were newer than the one before.
  last: number
  ups: number
}

interface Back {
  late: Late
  keys: Set<string>
  page: Page
  // When it began (ms), and the wraps in it from anyone else.
  at: number
  others: Set<string>
  timer: ReturnType<typeof setTimeout>
}

interface Pending {
  sent: Sent
  // Relays yet to answer, for each of its wraps.
  left: number
  // Wraps no relay has taken yet: one, or one for each part.
  parts: Set<string>
}

interface Part {
  id: string
  text: string
}

// One sent to Bitchat, in parts, that hasn't all arrived.
interface Waiting {
  to: string
  at: number
  // The parts still to arrive.
  left: Set<string>
  // Null for one sent in an earlier run.
  sent: Sent | null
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
// get `strangerLimit` messages a minute; the rest are dropped, and none of
// theirs is taken with a limit of 0. What's dropped comes in once the app knows
// them and says so (`again`), as long as a relay still holds it.
//
// Someone the app says reads with Bitchat (`bitchat`) is written to the way all
// its versions read, a long text in parts, and it says what arrived:
// `delivered`. Such messages are always read, and those we know are told theirs
// arrived.
//
// Events: update, arrived (from, ref) when one sent in an earlier run did, by
// its `Sent.ref`, sent (Sent), message (Incoming), refused (url, reason, was)
// when a relay stays connected but won't serve us, `was` if it did until now:
// it's off until the app attaches it again. skipped (url) when a relay holds
// more for us than we asked it for, and the oldest weren't read. reading (url)
// each time it's asked for older ones, which can take a while.
export default class NostrCarrier extends EventEmitter {
  name: string
  caps: Caps
  now: () => number
  known: (pub: string, beside: Beside) => boolean
  // The only relays what we send someone may go to, or null for every one.
  only: (pub: string) => string[] | null
  // Relays that get a copy of what we send someone besides, which counts for
  // nothing: they may read it there, or not.
  too: (pub: string) => string[]
  // Whether a relay is for those `only` names it for, and nobody else.
  aside: (url: string) => boolean
  // Whether someone reads with Bitchat.
  bitchat: (pub: string) => boolean
  strangerLimit: number
  pages: number
  pause: number
  publicKey: string

  _secret: Uint8Array
  _relays: Map<string, Relay>
  _pending: Map<string, Pending>
  // By `Sent.ref`.
  _waiting: Map<string, Waiting>
  _letters: Map<string, number>
  // The last date a letter to each went with (seconds).
  _dated: Map<string, number>
  // Wraps taken, with when each says it was made (never later than now).
  _ids: Map<string, number>
  // Wraps dropped this run, and not saved: strangers' over the limit, each with
  // who from, and those that don't open, which anyone can make.
  _dropped: Map<string, string | null>
  // Keys known since what they sent was dropped, by relay still to be asked.
  _late: Map<string, Late[]>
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
      known?: (pub: string, beside: Beside) => boolean
      only?: (pub: string) => string[] | null
      too?: (pub: string) => string[]
      aside?: (url: string) => boolean
      bitchat?: (pub: string) => boolean
      strangerLimit?: number
      // How many answers to ask a relay for that holds more for us than it
      // gives at once. What's older than those isn't read.
      pages?: number
      // How long until reading back goes on (`again`), in ms.
      pause?: number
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
    this.bitchat = opts.bitchat ?? (() => false)
    this.strangerLimit = opts.strangerLimit ?? 10
    this.pages = opts.pages ?? PAGES
    this.pause = opts.pause ?? PAUSE
    this.publicKey = pure.getPublicKey(secret)

    this._secret = secret
    this._relays = new Map()
    this._pending = new Map()
    this._waiting = new Map()
    for (const [ref, to, at, left] of opts.state?.waiting ?? []) {
      this._waiting.set(ref, { to, at, left: new Set(left), sent: null })
    }
    this._letters = new Map(opts.state?.letters)
    this._dated = new Map()
    this._ids = new Map(opts.state?.seen)
    this._dropped = new Map()
    this._late = new Map()
    for (const [url, late] of Object.entries(opts.state?.again ?? {})) this._late.set(url, late)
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
  // already taken that one may send again (newest first, at most `KEEP`): as far
  // back as `again` asks, though the relays are asked from later.
  toJSON(): NostrState {
    const oldest = this._month()
    const seen = [...this._ids]
      .filter(([, at]) => at >= oldest)
      .sort((a, b) => b[1] - a[1])
      .slice(0, KEEP)
    const letters = [...this._letters].filter(([, at]) => this.now() - at < LETTERS_FOR)
    const waiting = [...this._waiting]
      .filter(([, w]) => this.now() - w.at < LETTERS_FOR)
      .map(([ref, w]): [string, string, number, string[]] => [ref, w.to, w.at, [...w.left]])
    const relays = Object.fromEntries(this._sinces)
    // One that never came back by now has nothing from then.
    const again: Record<string, Late[]> = {}
    for (const [url, all] of this._late) {
      const left = all.filter((late) => this.now() - late.at < MONTH * 1000)
      if (left.length > 0) again[url] = left
    }
    return { since: this._since, relays, seen, letters, waiting, again }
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
      authed: false,
      again: false,
      cut: false,
      timer: null,
      page: firstPage(this._subId),
      back: null,
      later: null,
      pause: this.pause,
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

  // These keys are known now: what they sent before, dropped then, is asked for
  // again at every relay used so far, up to a month back. One that's away is
  // asked when it's next on. What's older than the wraps kept as taken may come
  // twice: `Incoming.id` says it's the same.
  again(keys: string[]): void {
    if (keys.length === 0) return
    for (const url of this._sinces.keys()) {
      const all = this._late.get(url) ?? []
      // With those it hasn't been asked for yet, or on their own.
      const reading = this._relays.get(url)?.back?.late
      const next = all.find((late) => late.until === null && late !== reading)
      if (next === undefined) all.push({ keys: [...keys], until: null, at: this.now() })
      else {
        next.keys = [...new Set([...next.keys, ...keys])]
        next.at = this.now()
      }
      this._late.set(url, all)
    }
    for (const relay of this._relays.values()) this._lookBack(relay)
    this.emit('update')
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
    const theirs = data === null && this.bitchat(sent.address)
    const cut = theirs ? this._parts(sent.address, out) : []
    if (theirs && cut.length === 0) return fail(sent, 'EMPTY')
    if (cut.length > MOST_PARTS) return fail(sent, 'TOO_LONG')
    const wraps = theirs ? this._letter(sent, cut, out.written) : [this._own(sent, out)]
    const frames = wraps.map((wrap) => JSON.stringify(['EVENT', wrap]))
    // They'd refuse it unread, as we do.
    if (frames.some((frame) => b4a.byteLength(frame) > MAX_FRAME - AROUND)) {
      return fail(sent, 'TOO_LONG')
    }
    for (const relay of others) for (const frame of frames) relay.socket.write(frame)
    // It may reach them by a copy, but nothing says it does.
    if (relays.length === 0) return fail(sent, 'RELAY_OFFLINE')
    const parts = new Set(wraps.map((wrap) => wrap.id))
    const pending = { sent, left: relays.length * wraps.length, parts }
    for (const wrap of wraps) this._pending.set(wrap.id, pending)
    for (const relay of relays) {
      for (const wrap of wraps) relay.waiting.add(wrap.id)
      for (const frame of frames) relay.socket.write(frame)
    }
    return sent
  }

  _own(sent: Sent, out: Outgoing): Event {
    const rumor = this._rumor(sent.address!, out)
    sent.ref = rumor.id
    return this._wrap(rumor, sent.address!)
  }

  // The same for Bitchat, which reads only short ones: a wrap for each part,
  // each dated after the last, as it shows them by date.
  _letter(sent: Sent, parts: Part[], when?: number): Event[] {
    const to = sent.address!
    sent.ref = parts.at(-1)!.id
    sent.as = 'text'

    const now = Math.floor(this.now() / 1000)
    const written = Math.floor((when ?? this.now()) / 1000)
    const after = Math.min((this._dated.get(to) ?? 0) + 1, now + AHEAD - parts.length)
    const at = Math.max(Math.min(written, now), now - LATEST, after)
    this._dated.set(to, at + parts.length - 1)
    // Sent again, what arrived already may never be said again.
    const left = this._waiting.get(sent.ref)?.left ?? new Set(parts.map((part) => part.id))
    this._waiting.set(sent.ref, { to, at: this.now(), left, sent })
    if (this._waiting.size > MOST_WAITING) {
      this._waiting.delete(this._waiting.keys().next().value!)
    }
    return parts.map(({ id, text }, i) =>
      letters.seal(this._secret, to, letters.writeText(id, text, (at + i) * 1000), at + i)
    )
  }

  // A long text in parts. Each has the same id however often it's sent, when
  // it says when it was written: it's all Bitchat has to tell a copy by.
  _parts(to: string, out: Outgoing): Part[] {
    const which = out.written ?? b4a.toString(randomBytes(16), 'hex')
    return split(said(out), MOST_TEXT)
      .filter((text) => text.trim() !== '')
      .map((text, i) => {
        const what = b4a.from(JSON.stringify([to, which, i, text]))
        return { id: uuid(hmac(sha256, this._secret, what)), text }
      })
  }

  // Whether a text fits in one message to that key, which depends on what it's
  // made of and what goes beside it.
  fits(key: string, text: string, beside: Pick<Outgoing, 'choices' | 'source'> = {}): boolean {
    if (b4a.byteLength(text) > this.caps.text) return false
    if (this.bitchat(key)) return this._parts(key, { text }).length <= MOST_PARTS
    const wrap = this._wrap(this._rumor(key, { text, ...beside }), key)
    return b4a.byteLength(JSON.stringify(['EVENT', wrap])) <= MAX_FRAME - AROUND
  }

  // The rumor id a message with this date goes by, sent or not: for an app to
  // carry it another way under the id it would come in with here.
  ref(peer: Peer, out: Outgoing & { written: number }): string {
    const to = peer.addresses[this.name][0]
    const parts = this.bitchat(to) && out.data === undefined ? this._parts(to, out) : []
    return parts.at(-1)?.id ?? this._rumor(to, out).id
  }

  // A message as NIP-17 makes one, by hand so its rumor's id is known: the
  // same id the recipient gets, whichever way it reaches them.
  _rumor(to: string, out: Outgoing) {
    const at = out.written === undefined ? undefined : Math.floor(out.written / 1000)
    return compose(this._secret, to, { ...out, text: said(out) }, at)
  }

  _wrap(rumor: ReturnType<typeof compose>, to: string): Event {
    return nip59.createWrap(nip59.createSeal(rumor, this._secret, to), to)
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
    relay.subscribed = true
    relay.page = firstPage(this._subId)
    this._request(relay, relay.page, this._sinces.get(relay.url) ?? null)
  }

  _request(relay: Relay, page: Page, since: number | null): void {
    const filter: Record<string, unknown> = { kinds: [1059], '#p': [this.publicKey] }
    if (since !== null) filter.since = since
    if (page.until !== Infinity) filter.until = page.until
    relay.socket.write(JSON.stringify(['REQ', page.id, filter]))
  }

  // One answer is in: ask for what's older, if there may be more.
  _paged(relay: Relay): void {
    if (relay.page.count < LONG) return this._served(relay)
    const older = this._older(relay.page, this._subId + '-older')
    if (older === null) {
      this._served(relay)
      this.emit('skipped', relay.url)
      return
    }
    relay.page = older
    this._request(relay, older, this._sinces.get(relay.url) ?? null)
    this._patient(relay, () => this._cutoff(relay))
    this.emit('reading', relay.url)
  }

  // What to ask for after a long answer, or null past the most to ask for.
  _older({ before, until, oldest }: Page, id: string): Page | null {
    if (before + 1 >= this.pages || oldest === Infinity) return null
    // From that second again, as some of it may be missing, unless that's all
    // there was.
    const next = oldest < until ? oldest : until - 1
    return { ...firstPage(id), before: before + 1, until: next }
  }

  // Ask for what keys known since had sent, once it has served the rest. A wrap
  // doesn't say who it's from, so all it holds is asked for, and only theirs
  // is taken.
  _lookBack(relay: Relay): void {
    if (!relay.on || relay.back !== null || relay.later !== null) return
    const all = (this._late.get(relay.url) ?? []).filter(({ at }) => at > this._month() * 1000)
    if (all.length === 0) {
      this._late.delete(relay.url)
      return
    }
    this._late.set(relay.url, all)
    const [late] = all
    const page = firstPage(this._backId())
    page.until = late.until ?? Infinity
    const timer = setTimeout(() => this._pauseBack(relay), PATIENCE)
    const keys = new Set(late.keys)
    relay.back = { late, keys, page, at: this.now(), others: new Set(), timer }
    this._request(relay, page, this._month())
  }

  // Each answer's own, so that nothing left of another counts towards it.
  _backId(): string {
    return this._subId + '-again-' + this._nextId++
  }

  // As long as it keeps coming, it's waited for.
  _patientBack(relay: Relay): void {
    clearTimeout(relay.back!.timer)
    relay.back!.timer = setTimeout(() => this._pauseBack(relay), PATIENCE)
  }

  // From as far as it was read, whether or not it was all of an answer.
  _keepPlace({ late, page }: Back): void {
    if (page.oldest === Infinity) return
    late.until = page.oldest < page.until ? page.oldest : page.until - 1
  }

  _lookedBack(relay: Relay): void {
    const { late, page } = relay.back!
    if (page.count >= LONG && page.oldest !== Infinity) {
      const older = this._older(page, this._backId())
      // More than is read at once: from there, in a while.
      this._keepPlace(relay.back!)
      relay.pause = this.pause
      if (older === null) return this._pauseBack(relay)
      relay.socket.write(JSON.stringify(['CLOSE', page.id]))
      this._patientBack(relay)
      relay.back!.page = older
      this._request(relay, older, this._month())
      return
    }
    this._endBack(relay)
    this._late.set(
      relay.url,
      this._late.get(relay.url)!.filter((other) => other !== late)
    )
    // Those known while it answered are asked for next.
    this._lookBack(relay)
    // Nothing in a long answer said how old it was, so there's no going on.
    if (page.count >= LONG) this.emit('skipped', relay.url)
    this.emit('update')
  }

  _endBack(relay: Relay): void {
    clearTimeout(relay.back!.timer)
    relay.socket.write(JSON.stringify(['CLOSE', relay.back!.page.id]))
    relay.back = null
  }

  _pauseBack(relay: Relay): void {
    const { late, page } = relay.back!
    const before = late.until
    // Cut short, that's how far it was read only if the newest came first, and only
    // enough of it says so.
    const sorted = page.count >= LONG && page.ups < page.count / 4
    if (sorted && page.oldest < page.until) this._keepPlace(relay.back!)
    if (late.until !== before) relay.pause = this.pause
    this._endBack(relay)
    relay.later = setTimeout(() => {
      relay.later = null
      this._lookBack(relay)
    }, relay.pause)
    relay.pause = Math.min(relay.pause * 2, LONGEST)
    this.emit('update')
  }

  _month(): number {
    return Math.floor(this.now() / 1000) - MONTH
  }

  // It serves us, but won't go further back for now.
  _cutoff(relay: Relay): void {
    relay.cut = true
    this._served(relay)
  }

  _refused(relay: Relay, reason: string): void {
    const was = relay.on
    this._hurry(relay)
    relay.on = false
    this.emit('refused', relay.url, reason, was)
    this.emit('update')
  }

  _patient(relay: Relay, late: () => void): void {
    this._hurry(relay)
    relay.timer = setTimeout(late, PATIENCE)
  }

  _hurry(relay: Relay): void {
    if (relay.timer !== null) clearTimeout(relay.timer)
    relay.timer = null
  }

  _ondata(relay: Relay, data: string | Uint8Array): void {
    const size = typeof data === 'string' ? b4a.byteLength(data) : data.byteLength
    if (size > MAX_FRAME) {
      // One of its answers all the same, for telling if there may be more.
      if (!relay.on) relay.page.count++
      else if (relay.back !== null) {
        relay.back.page.count++
        this._patientBack(relay)
      }
      return
    }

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
    else if (type === 'EOSE' && a === relay.page.id && !relay.on) {
      if (relay.subscribed) this._paged(relay)
    } else if (type === 'EOSE' && relay.back !== null && a === relay.back.page.id) {
      this._lookedBack(relay)
    } else if (type === 'CLOSED' && typeof a === 'string') this._closed(relay, a, b)
    else if (type === 'EVENT' && (a === this._subId || a === relay.page.id)) {
      if (a === relay.page.id && !relay.on) count(relay.page, b)
      this._event(relay, b)
    } else if (type === 'EVENT' && relay.back !== null && a === relay.back.page.id) {
      count(relay.back.page, b)
      this._patientBack(relay)
      this._event(relay, b, relay.back)
    }
  }

  _closed(relay: Relay, id: string, said: unknown): void {
    if (id === this._subId) {
      relay.subscribed = false
      const reason = typeof said === 'string' ? said : ''
      // It's about to know us: asked again then, whatever it says now.
      if (relay.authId !== null) return
      if (!relay.authed && reason.startsWith('auth-required')) {
        return this._patient(relay, () => this._refused(relay, reason))
      }
      // Said before it had taken our auth in, maybe.
      if (relay.authed && !relay.on && !relay.again) {
        relay.again = true
        return this._subscribe(relay)
      }
      this._refused(relay, reason)
    } else if (id === relay.page.id && !relay.on && relay.subscribed) {
      this._cutoff(relay)
    } else if (relay.back !== null && id === relay.back.page.id) {
      this._pauseBack(relay)
    }
  }

  _auth(relay: Relay, challenge: string): void {
    const event = pure.finalizeEvent(nip42.makeAuthEvent(relay.url, challenge), this._secret)
    relay.authId = event.id
    if (!relay.on) this._patient(relay, () => this._refused(relay, 'no answer to our auth'))
    relay.socket.write(JSON.stringify(['AUTH', event]))
  }

  _ok(relay: Relay, id: string, ok: boolean, reason: string): void {
    if (id === relay.authId) {
      relay.authId = null
      this._hurry(relay)
      relay.authed = ok
      if (relay.subscribed) {
        if (!ok || relay.later === null) return
        clearTimeout(relay.later)
        relay.later = null
        return this._lookBack(relay)
      }
      // Refused before auth: ask again now we're known.
      if (ok) this._subscribe(relay)
      else this._refused(relay, reason)
      return
    }
    if (relay.waiting.delete(id)) this._answer(id, ok, reason)
  }

  _answer(id: string, ok: boolean, reason: string): void {
    const pending = this._pending.get(id)
    if (pending === undefined) return
    const { sent, parts } = pending
    pending.left--

    if (ok) parts.delete(id)
    else sent.reason = reason
    if (ok && parts.size === 0 && sent.state === 'sending') {
      sent.state = 'sent'
      sent.reason = null
      this.emit('sent', sent)
    }
    if (pending.left > 0) return

    for (const [wrap, other] of this._pending) if (other === pending) this._pending.delete(wrap)
    if (sent.state !== 'sending') return
    sent.state = 'failed'
    this.emit('sent', sent)
  }

  // Bitchat says one of ours arrived. Only whoever it was sent to can say so.
  _arrived(from: string, id: string): void {
    for (const [ref, { to, left, sent }] of this._waiting) {
      if (to !== from || !left.delete(id)) continue
      if (left.size > 0) return
      this._waiting.delete(ref)
      if (sent === null) this.emit('arrived', from, ref)
      else {
        sent.state = 'delivered'
        sent.reason = null
        this.emit('sent', sent)
      }
      return
    }
  }

  // Tell their Bitchat it came, or it sends it again and again.
  _tell(relay: Relay, to: string, id: string): void {
    const only = this.only(to)
    const relays = new Set(this._for(only))
    // The one it came by takes it, though it may still be bringing more.
    if (only === null ? !this.aside(relay.url) : only.includes(relay.url)) relays.add(relay)
    const at = this.now()
    const said = letters.writeArrived(id, at)
    const frame = JSON.stringify([
      'EVENT',
      letters.seal(this._secret, to, said, Math.floor(at / 1000))
    ])
    for (const { socket } of relays) socket.write(frame)
  }

  _served(relay: Relay): void {
    if (relay.on) return
    this._hurry(relay)
    relay.on = true
    if (relay.page.id !== this._subId) {
      relay.socket.write(JSON.stringify(['CLOSE', relay.page.id]))
    }
    if (relay.newest !== null) this._advance(relay, relay.newest)
    this._lookBack(relay)
    this.emit('update')
  }

  // It brought a wrap made then, so it's asked from two days before next
  // time: once it has served everything older.
  _advance(relay: Relay, at: number): void {
    if (!relay.on) {
      relay.newest = Math.max(relay.newest ?? at, at)
      return
    }
    if (relay.cut) return
    const since = this._sinces.get(relay.url) ?? null
    if (since === null || at - BACKDATE > since) this._sinces.set(relay.url, at - BACKDATE)
  }

  // `back`: only from its keys, sent before we knew them.
  _event(relay: Relay, event: unknown, back: Back | null = null): void {
    if (!isWrap(event, this.publicKey)) return
    // Already in from another relay: this one has it too.
    const taken = this._ids.get(event.id)
    if (taken !== undefined) return this._advance(relay, taken)
    const dropped = this._dropped.get(event.id)
    if (dropped !== undefined && (dropped === null || !back?.keys.has(dropped))) return
    if (back?.others.has(event.id)) return
    this._dropped.delete(event.id)
    if (!pure.verifyEvent(event)) return
    // Its date is the sender's to pick: never later than now.
    const at = Math.min(event.created_at, Math.floor(this.now() / 1000))
    this._remember(event.id, at)

    let rumor
    try {
      rumor = letters.isLocked(event)
        ? letters.open(this._secret, event)
        : nip17.unwrapEvent(event, this._secret)
    } catch {
      return this._drop(event.id)
    }
    if ((rumor.kind !== 14 && rumor.kind !== DATA) || rumor.pubkey === this.publicKey) {
      return this._drop(event.id)
    }
    if (typeof rumor.content !== 'string') return this._drop(event.id)
    // A rumor is only parsed JSON: its tags may be anything.
    const type = rumor.kind === DATA ? typeOf(rumor.tags) : undefined
    if (rumor.kind === DATA && type === null) return this._drop(event.id)

    const from = rumor.pubkey
    // Someone else's comes as it would without this, or would have.
    if (back !== null && !back.keys.has(from)) {
      this._ids.delete(event.id)
      back.others.add(event.id)
      return
    }
    const theirs = rumor.kind !== DATA && letters.isLetter(rumor.content)
    const letter = theirs ? letters.read(rumor.content) : null
    if (theirs && letter === null) return this._drop(event.id)
    const data = type === undefined || type === null ? undefined : { type, body: rumor.content }
    const known = this.known(from, {
      ...(data === undefined ? {} : { data }),
      ...(letter === null ? {} : { bitchat: letter.mesh })
    })
    // Neither of these counts as a stranger's message, so neither may push out
    // what was taken, nor say where to ask from.
    if (letter?.type === 'arrived') {
      if (known) this._advance(relay, at)
      else this._drop(event.id, from)
      return this._arrived(from, letter.id)
    }
    const name = letter === null ? '' : from + ' ' + letter.id
    if (letter !== null && this._letters.has(name)) {
      if (!known) return this._drop(event.id, from)
      this._advance(relay, at)
      return this._tell(relay, from, letter.id)
    }
    // A stranger over the limit isn't kept as taken: if you save them,
    // their message comes in with `again`, or at the next start.
    if (!known && !this._stranger()) {
      return this._drop(event.id, from)
    }

    if (this._since === null || at - BACKDATE > this._since) this._since = at - BACKDATE
    this._advance(relay, at)

    if (letter !== null) {
      this._letters.set(name, this.now())
      if (this._letters.size > LETTERS) this._letters.delete(this._letters.keys().next().value!)
      if (known) this._tell(relay, from, letter.id)
      // Word that they made us a favourite, or no longer: nothing to show.
      if (/^\[(UN)?FAVORITED\]/.test(letter.text)) return
    }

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
      id = letter === null ? pure.getEventHash(rumor) : letter.id
    } catch {
      id = undefined
    }
    const date = typeof rumor.created_at === 'number' ? Math.floor(rumor.created_at) * 1000 : NaN
    const dated = Math.abs(date) <= FOREVER
    const written = dated ? Math.max(0, Math.min(date, this.now())) : this.now()
    const came = {
      via: this.name,
      from,
      relay: relay.url,
      proof,
      written,
      ...(dated ? { signed: date } : {}),
      ...(relay.on && (back === null || written >= back.at - 1000) ? {} : { old: true }),
      ...(id === undefined ? {} : { id })
    }
    if (letter !== null) this.emit('message', { ...came, text: letter.text, bitchat: letter.mesh })
    else if (data !== undefined) {
      this.emit('message', { ...came, text: '', data })
    } else {
      this.emit('message', { ...came, text: rumor.content, ...besideOf(rumor.tags) })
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

  // Kept apart, so that they never push out one that was taken.
  _drop(id: string, from: string | null = null): void {
    this._ids.delete(id)
    if (this._dropped.size >= REMEMBER) this._dropped.clear()
    this._dropped.set(id, from)
  }

  _remember(id: string, at: number): void {
    this._ids.set(id, at)
    if (this._ids.size > REMEMBER) this._ids.delete(this._ids.keys().next().value!)
  }

  _onclose(relay: Relay): void {
    if (this._relays.get(relay.url) !== relay) return
    relay.off()
    this._hurry(relay)
    if (relay.back !== null) clearTimeout(relay.back.timer)
    if (relay.later !== null) clearTimeout(relay.later)
    relay.back = null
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

// One more of an answer, whatever it is. How far down that goes is by the oldest
// but one, as one that's only being passed on may come between, with any date.
function count(page: Page, event: any): void {
  page.count++
  const at = event?.created_at
  if (!Number.isSafeInteger(at)) return
  if (at > page.last) page.ups++
  page.last = at
  page.oldest = Math.min(page.oldest, Math.max(page.lowest, at))
  page.lowest = Math.min(page.lowest, at)
}

function firstPage(id: string): Page {
  const none = { count: 0, oldest: Infinity, lowest: Infinity, last: Infinity, ups: 0 }
  return { id, before: 0, until: Infinity, ...none }
}

// The words it goes out as: an action the way chat clients write one.
function said(out: Outgoing): string {
  return out.action === undefined ? out.text : '/me ' + out.action
}

function fail(sent: Sent, reason: string): Sent {
  sent.state = 'failed'
  sent.reason = reason
  return sent
}

// The `d` tag of application data: its type, or null when it has none.
