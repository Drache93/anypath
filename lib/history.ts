import EventEmitter from 'bare-events'
import type AnyPath from '../index.ts'
import type { Answer, CarrierState, Caps, Incoming, Outgoing, Peer, Seen, Sent } from './types.ts'

// The slice of a Hypercore with JSON values that history is kept in: the
// app opens the core, from the Corestore it already has, and replicates it.
export interface Log<T> {
  readonly length: number
  append(value: T): Promise<unknown>
  get(index: number): Promise<T>
  on(event: 'append', listener: () => void): unknown
  off(event: 'append', listener: () => void): unknown
}

// A send another device asked of this one: it holds the carrier, the other
// doesn't. `from` is the asking device, as the app names it.
export interface Ask {
  from: string
  id: number
  via: string
  address: string
  channel: boolean
  text: string
  action?: string
  answering?: string
}

// A question another device asked of a carrier this one holds (IRC's
// `whois`), in the same outbox as sends. Shaped so a device too old to know
// it skips it rather than sending anything.
export interface Query {
  from: string
  id: number
  // When it was asked: one read much later has nobody waiting, so it's
  // skipped (`stale`).
  at: number
  via: string
  query: string
  arg: string
}

// What a device's carriers did, in order, each dated.
export type Record =
  | { type: 'message'; at: number; message: Incoming }
  // A send's state, and who asked for it if another device did.
  | { type: 'sent'; at: number; sent: Sent; ask: { from: string; id: number } | null }
  // A carrier's state, caps and who it sees, whenever they change (at most
  // once per `every`).
  | { type: 'carrier'; at: number; via: string; state: CarrierState; caps: Caps; peers: Seen[] }
  // The answer to another device's query.
  | { type: 'answer'; at: number; ask: { from: string; id: number }; answer: Answer }

// On every device: every message its own carriers bring in, every send and
// how it went, and every change in a carrier, appended to `log`, its own
// core, which its other devices replicate. History is all of those cores
// together: a device that was away reads each from where it stopped, as
// replication brings it, and none has a special role. One that stays on (a
// Pi) just has fewer gaps. It also does what the others ask through their
// outboxes (`follow`), with the carriers it holds, for a path only it has
// up, as an IRC nick allows one connection.
//
// What came from other devices (a RemoteCarrier's) isn't recorded again:
// it's in their cores already.
//
// Events: done (device, index), once a device's outbox has been read that far.
type Listens = {
  on(name: string, fn: (...args: any[]) => void): unknown
  off(name: string, fn: (...args: any[]) => void): unknown
}

export class Recorder extends EventEmitter {
  paths: AnyPath
  log: Log<Record>
  now: () => number
  every: number
  // A question older than this (or dated this far ahead, by a clock that's
  // off) is skipped. Wide, as devices' clocks differ.
  stale: number

  _asks: WeakMap<Sent, { from: string; id: number }>
  _tail: Promise<unknown>
  _carriers: Map<string, string>
  // Each carrier's state as last written, so a change of it isn't held back.
  _states: Map<string, string>
  _timer: ReturnType<typeof setTimeout> | null
  _closed: boolean
  _off: (() => void)[]
  _at: number

  constructor(
    paths: AnyPath,
    log: Log<Record>,
    opts: { now?: () => number; every?: number; stale?: number } = {}
  ) {
    super()
    this.paths = paths
    this.log = log
    this.now = opts.now ?? Date.now
    this.every = opts.every ?? 15_000
    this.stale = opts.stale ?? 5 * 60_000

    this._asks = new WeakMap()
    this._tail = Promise.resolve()
    this._carriers = new Map()
    this._states = new Map()
    this._timer = null
    this._at = -Infinity
    this._closed = false
    this._off = []

    this._on(paths, 'message', (msg) => {
      const message = msg as Incoming
      // A file stays on the device it came to: a core keeps what's in it for
      // good, and every device reads all of it.
      if (message.at !== undefined || message.file !== undefined) return
      this._append({ type: 'message', at: this.now(), message })
    })
    this._on(paths, 'sent', (s) => {
      const sent = s as Sent
      if (!this._remote(sent.via)) this._sent(sent)
    })
    this._on(paths, 'update', () => this._update())
    this._carrierRecords()
  }

  // Do what a device asks in its outbox, from `done`, now and as it grows.
  // `device` is whose outbox it is: an ask saying it's from anyone else is
  // taken as from `device`, so no device can stand in for another. Call what
  // it returns to stop, once the device is no longer one of yours.
  follow(outbox: Log<Ask | Query>, device: string, done = 0): () => void {
    let reading = false
    let stopped = false
    const read = async () => {
      if (reading) return
      reading = true
      while (!this._closed && !stopped && done < outbox.length) {
        let ask: unknown = null
        try {
          ask = await outbox.get(done)
        } catch (err) {
          if (this._closed || stopped) break
          if (!undecodable(err)) {
            reading = false
            throw err
          }
        }
        if (this._closed || stopped) break
        done++
        if (valid(ask)) this._ask({ ...ask, from: device })
        else if (validQuery(ask)) this._query({ ...ask, from: device })
        this.emit('done', device, done)
      }
      reading = false
    }
    this._on(outbox, 'append', read)
    read()
    return () => {
      stopped = true
      outbox.off('append', read)
    }
  }

  flushed(): Promise<unknown> {
    return this._tail
  }

  // Stops listening and following: nothing more is written or asked.
  close(): void {
    this._closed = true
    if (this._timer !== null) clearTimeout(this._timer)
    this._timer = null
    for (const off of this._off) off()
    this._off = []
  }

  _on(emitter: Listens, name: string, fn: (...args: any[]) => void): void {
    emitter.on(name, fn)
    this._off.push(() => emitter.off(name, fn))
  }

  _ask(ask: Ask): void {
    const carrier = this.paths.get(ask.via)
    const who = { from: ask.from, id: ask.id }
    if (carrier === null) {
      const sent: Sent = {
        id: 0,
        via: null,
        state: 'failed',
        reason: 'NO_CARRIER',
        address: null,
        as: 'native',
        next: []
      }
      return this._append({ type: 'sent', at: this.now(), sent, ask: who })
    }
    const peer: Peer = { channel: ask.channel, addresses: { [ask.via]: [ask.address] } }
    const out: Outgoing = { text: ask.text }
    if (ask.action !== undefined) out.action = ask.action
    if (ask.answering !== undefined) out.answering = ask.answering
    const sent = carrier.send(peer, out)
    this._asks.set(sent, who)
    this._sent(sent)
  }

  // Asked, unless it's stale; a carrier that throws or rejects is an answer
  // too, never an error left unhandled.
  async _query(query: Query): Promise<void> {
    if (Math.abs(this.now() - query.at) > this.stale) return
    const carrier = this.paths.get(query.via)
    const ask = { from: query.from, id: query.id }
    let answer: Answer
    try {
      answer =
        carrier?.query === undefined
          ? { ok: false, reason: 'NO_CARRIER' }
          : await carrier.query(query.query, query.arg)
    } catch {
      answer = { ok: false, reason: 'FAILED' }
    }
    if (!this._closed) this._append({ type: 'answer', at: this.now(), ask, answer })
  }

  _sent(sent: Sent): void {
    const ask = this._asks.get(sent) ?? null
    this._append({ type: 'sent', at: this.now(), sent: { ...sent }, ask })
  }

  // Carriers changed: written now, or once `every` has passed since the
  // last, and only those that differ from what was written. A carrier going
  // up or down is written at once: the other devices route by it. Only who
  // a carrier sees, which a busy channel changes all the time, waits.
  _update(): void {
    const moved = this.paths.carriers.some(
      (c) => !(c instanceof RemoteCarrier) && this._states.get(c.name) !== c.state
    )
    if (moved) {
      if (this._timer !== null) clearTimeout(this._timer)
      this._timer = null
      return this._carrierRecords()
    }
    if (this._timer !== null) return
    const wait = this._at + this.every - this.now()
    if (wait <= 0) return this._carrierRecords()
    this._timer = setTimeout(() => {
      this._timer = null
      this._carrierRecords()
    }, wait)
  }

  _carrierRecords(): void {
    this._at = this.now()
    for (const carrier of this.paths.carriers) {
      if (carrier instanceof RemoteCarrier) continue
      const record = {
        state: carrier.state,
        caps: carrier.caps,
        peers: carrier.peers()
      }
      const json = JSON.stringify(record)
      if (this._carriers.get(carrier.name) === json) continue
      this._carriers.set(carrier.name, json)
      this._states.set(carrier.name, carrier.state)
      this._append({ type: 'carrier', at: this._at, via: carrier.name, ...record })
    }
  }

  _remote(name: string | null): boolean {
    return name !== null && this.paths.get(name) instanceof RemoteCarrier
  }

  _append(record: Record): void {
    this._tail = this._tail.then(() => this.log.append(record))
  }
}

// Another device's carrier, as a path of this one's, read from that
// device's history core from `start` as replication brings it: it hears what
// came in there, each message dated (`at`); its state, caps and peers are
// that carrier's; and what it sends goes into this device's outbox, for the
// other device to send, the result coming back through its history. One per
// other device and carrier.
//
// Its `name` is its own (`irc via pi`); `network` is the carrier's (`irc`),
// whose addresses it reads and the `via` its messages carry. This device's
// own IRC carrier sits next to it, and AnyPath picks whichever is up.
//
// Events: those of a carrier (update, sent, message), and read (index), once
// history has been read that far, for the app to save as the next `start`.
export class RemoteCarrier extends EventEmitter {
  name: string
  network: string
  history: Log<Record>
  outbox: Log<Ask | Query>
  self: string
  now: () => number
  // How long to wait for the other device to answer a query.
  timeout: number
  state: CarrierState
  caps: Caps
  read: number
  // Whether the other device can be reached now (its core has peers, say).
  // Its last record may say its carrier is on, long after it went away.
  reachable: () => boolean

  _peers: { at: number; seen: Seen[] }
  _sent: Map<number, Sent>
  _queries: Map<number, (answer: Answer) => void>
  _next: number
  _reading: boolean
  _resumed: boolean
  _closed: boolean
  _tail: Promise<unknown>
  _onappend: () => void

  // `self`: this device, as the device that stays on names it.
  constructor(
    name: string,
    network: string,
    history: Log<Record>,
    outbox: Log<Ask | Query>,
    opts: {
      self: string
      caps: Caps
      start?: number
      now?: () => number
      reachable?: () => boolean
      timeout?: number
    }
  ) {
    super()
    this.name = name
    this.network = network
    this.history = history
    this.outbox = outbox
    this.self = opts.self
    this.now = opts.now ?? Date.now
    this.timeout = opts.timeout ?? 30_000
    this.state = 'off'
    this.caps = opts.caps
    this.read = opts.start ?? 0
    this.reachable = opts.reachable ?? (() => true)

    this._peers = { at: 0, seen: [] }
    this._sent = new Map()
    this._queries = new Map()
    // Ids carry on from the clock, so ones from an earlier run aren't reused.
    this._next = this.now()
    this._reading = false
    this._resumed = this.read === 0
    this._closed = false
    this._tail = Promise.resolve()
    this._onappend = () => this.update()

    history.on('append', this._onappend)
  }

  // The other device is no longer yours: nothing more of its history is
  // read, so how a send went won't be heard, and it's failed. The app may
  // close the core after.
  close(): void {
    this._closed = true
    this.history.off('append', this._onappend)
    for (const sent of this._sent.values()) {
      sent.state = 'failed'
      sent.reason = 'INTERRUPTED'
      this.emit('sent', sent)
    }
    this._sent.clear()
    for (const answered of [...this._queries.values()]) answered({ ok: false, reason: 'OFFLINE' })
  }

  live(): boolean {
    return this.state === 'on' && this.reachable()
  }

  reaches(peer: Peer): 'now' | 'maybe' | 'no' {
    if ((peer.addresses[this.network] ?? []).length === 0) return 'no'
    return this.live() ? 'now' : 'maybe'
  }

  // Into the outbox, whether or not the held carrier is up now: the device
  // holding it says how it went.
  send(peer: Peer, out: Outgoing): Sent {
    const address = peer.addresses[this.network]?.[0] ?? null
    const sent: Sent = {
      id: this._next++,
      via: this.name,
      state: 'sending',
      reason: null,
      address,
      as: 'native',
      next: []
    }
    if (address === null) {
      sent.state = 'failed'
      sent.reason = 'NO_ADDRESS'
      return sent
    }
    this._sent.set(sent.id, sent)
    const ask: Ask = {
      from: this.self,
      id: sent.id,
      via: this.network,
      address,
      channel: peer.channel,
      text: out.text
    }
    if (out.action !== undefined) ask.action = out.action
    if (out.answering !== undefined) ask.answering = out.answering
    this._tail = this._tail.then(() => this.outbox.append(ask))
    return sent
  }

  // Asked of the carrier on the other device, through this one's outbox,
  // and answered through its history: only while it can be reached, as a
  // question asked later has nobody waiting for the answer.
  query(name: string, arg: string): Promise<Answer> {
    if (!this.live()) return Promise.resolve({ ok: false, reason: 'OFFLINE' })
    const id = this._next++
    const query: Query = {
      from: this.self,
      id,
      at: this.now(),
      via: this.network,
      query: name,
      arg
    }
    this._tail = this._tail.then(() => this.outbox.append(query))
    return new Promise((resolve) => {
      const timer = setTimeout(() => answered({ ok: false, reason: 'TIMEOUT' }), this.timeout)
      const answered = (answer: Answer) => {
        clearTimeout(timer)
        this._queries.delete(id)
        resolve(answer)
      }
      this._queries.set(id, answered)
    })
  }

  peers(): Seen[] {
    const ago = this.now() - this._peers.at
    return this._peers.seen.map((s) => ({ ...s, carrier: this.name, since: s.since + ago }))
  }

  // Picking up from `start`: the carrier's state is in the last record of it
  // before there, already read in an earlier run, not in anything after.
  async _resume(): Promise<void> {
    this._resumed = true
    for (let i = this.read - 1; i >= 0 && !this._closed; i--) {
      const record = await this._get(i)
      if (record?.type === 'carrier' && record.via === this.network) return this._apply(record)
    }
  }

  // The record at `index`, or null if it isn't one. Another device wrote it,
  // so it's checked, and one bad record never stops the rest from being read.
  async _get(index: number): Promise<Record | null> {
    let record: unknown
    try {
      record = await this.history.get(index)
    } catch (err) {
      // It came, and isn't JSON; or the core closed under the read.
      if (undecodable(err) || this._closed) return null
      throw err
    }
    return validRecord(record) ? record : null
  }

  // Read what's new in history. Resolves once caught up.
  async update(): Promise<void> {
    if (this._reading || this._closed) return
    this._reading = true
    try {
      if (!this._resumed && this.history.length >= this.read) await this._resume()
      while (!this._closed && this.read < this.history.length) {
        const record = await this._get(this.read)
        if (this._closed) return
        this.read++
        if (record !== null) this._apply(record)
        this.emit('read', this.read)
      }
    } finally {
      this._reading = false
    }
  }

  flushed(): Promise<unknown> {
    return this._tail
  }

  _apply(record: Record): void {
    if (record.type === 'message') {
      if (record.message.via !== this.network) return
      // The proof is as the other device recorded it: trusted only because
      // history comes from your own devices. A contact's core must not pass
      // a proof on unless it carries what proved it, checked again here.
      this.emit('message', { ...record.message, at: record.at })
    } else if (record.type === 'carrier') {
      if (record.via !== this.network) return
      this.state = record.state
      // Recorded before carriers said what they prove: nothing. An ask
      // doesn't carry what a message answers, so there it's written as text.
      this.caps = {
        ...record.caps,
        proves: record.caps.proves ?? null,
        data: false,
        reactions: asText(record.caps.reactions),
        replies: asText(record.caps.replies)
      }
      this._peers = { at: record.at, seen: record.peers }
      this.emit('update')
    } else if (record.type === 'answer') {
      if (record.ask.from === this.self) this._queries.get(record.ask.id)?.(record.answer)
    } else if (record.type === 'sent' && record.ask !== null && record.ask.from === this.self) {
      const sent = this._sent.get(record.ask.id)
      if (sent === undefined) return
      sent.state = record.sent.state
      sent.reason = record.sent.reason
      sent.as = record.sent.as
      if (sent.state === 'failed' || sent.state === 'sent' || sent.state === 'delivered') {
        this._sent.delete(sent.id)
      }
      this.emit('sent', sent)
    }
  }
}

// The longest text taken from another device's history: well past what any
// carrier here carries.
const TEXT_MAX = 65536
// And the most someone's name or address, and how many a carrier sees.
const NAME_MAX = 512
const PEERS_MAX = 10_000

const asText = (cap: 'native' | 'text' | null) => (cap === 'native' ? 'text' : cap)

// An ask, as it comes out of another device's outbox: checked before it's
// done, and capped, as a carrier's own sends are.
function validQuery(query: any): query is Query {
  return (
    Number.isInteger(query?.id) &&
    typeof query.at === 'number' &&
    typeof query.via === 'string' &&
    typeof query.query === 'string' &&
    typeof query.arg === 'string' &&
    query.query.length <= 64 &&
    query.arg.length <= 512
  )
}

function valid(ask: any): ask is Ask {
  return (
    Number.isInteger(ask?.id) &&
    typeof ask.via === 'string' &&
    typeof ask.address === 'string' &&
    typeof ask.channel === 'boolean' &&
    typeof ask.text === 'string' &&
    ask.text.length <= 4096 &&
    (ask.action === undefined || typeof ask.action === 'string') &&
    (ask.answering === undefined || typeof ask.answering === 'string')
  )
}

// Hypercore's error for a block that came and isn't what the core holds.
function undecodable(err: unknown): boolean {
  return (err as { code?: string }).code === 'DECODING_ERROR'
}

const STATES = ['unsupported', 'unauthorized', 'off', 'connecting', 'on', 'waiting', 'failed']

// A record, as it comes out of another device's history. A kind this version
// doesn't know isn't one.
function validRecord(record: any): record is Record {
  if (typeof record?.at !== 'number') return false
  if (record.type === 'message') return validMessage(record.message)
  if (record.type === 'sent') {
    const { sent, ask } = record
    return typeof sent?.state === 'string' && (ask === null || validAsker(ask))
  }
  if (record.type === 'carrier') {
    return (
      typeof record.via === 'string' &&
      STATES.includes(record.state) &&
      typeof record.caps?.text === 'number' &&
      Array.isArray(record.peers) &&
      record.peers.length <= PEERS_MAX &&
      record.peers.every(validSeen)
    )
  }
  if (record.type === 'answer') {
    return validAsker(record.ask) && typeof record.answer?.ok === 'boolean'
  }
  return false
}

function validMessage(message: any): message is Incoming {
  return (
    typeof message?.via === 'string' &&
    named(message.from) &&
    typeof message.text === 'string' &&
    message.text.length <= TEXT_MAX &&
    text(message.to) &&
    (message.link === undefined || named(message.link)) &&
    (message.name === undefined || named(message.name)) &&
    text(message.action) &&
    text(message.id) &&
    (message.proof === undefined || typeof message.proof?.key === 'string')
  )
}

// `since` is null for one only known: JSON has no Infinity.
function validSeen(seen: any): seen is Seen {
  return (
    named(seen?.address) &&
    (seen.name === null || named(seen.name)) &&
    (seen.since === null || typeof seen.since === 'number') &&
    typeof seen.detail === 'object' &&
    seen.detail !== null &&
    (seen.detail.channels === undefined ||
      (Array.isArray(seen.detail.channels) &&
        seen.detail.channels.every((c: unknown) => typeof c === 'string')))
  )
}

function validAsker(ask: any): ask is { from: string; id: number } {
  return typeof ask?.from === 'string' && Number.isInteger(ask.id)
}

const named = (value: unknown) => typeof value === 'string' && value.length <= NAME_MAX

const text = (value: unknown) => value === undefined || typeof value === 'string'
