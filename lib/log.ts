import EventEmitter from 'bare-events'
import b4a from 'b4a'
import c from 'compact-encoding'
import { blake2b } from '@noble/hashes/blake2.js'
import muxer from './mux.ts'
import type { Caps, CarrierState, Incoming, Outgoing, Peer, Reach, Seen, Sent } from './types.ts'

// The slices of a Corestore and its Hypercores this uses. The app owns the
// store and hands it over; the carrier never makes one.
export interface Store {
  get(opts: { name?: string; key?: Uint8Array; encryption?: { key: Uint8Array } }): Core
}

export interface Core extends EventEmitter {
  readonly key: Uint8Array | null
  readonly length: number
  readonly byteLength: number
  readonly contiguousLength: number
  // Whoever replicates it now, and which blocks each has.
  readonly peers: Holder[]
  ready(): Promise<void>
  append(block: Uint8Array): Promise<{ length: number }>
  // With `wait` false, null when the block isn't here.
  get(index: number, opts?: { timeout?: number; wait?: boolean }): Promise<Uint8Array | null>
  download(range?: { start: number; end: number }): { destroy(): void }
  clear(start: number, end: number): Promise<unknown>
  replicate(stream: unknown): unknown
  purge(): Promise<void>
  close(): Promise<void>
}

export interface Holder {
  readonly remoteContiguousLength: number
  readonly remoteBitfield: { get(index: number): boolean }
}

// A log, as the others need it to follow: its key and the key its blocks
// are encrypted with, hex.
export interface LogKeys {
  key: string
  encryption: string
  // Written by another device of yours: it carries your messages, but its
  // answers don't make them delivered.
  own?: boolean
}

// A conversation: the logs the others in it write, one per device, as you
// learn of them, and the keys their devices connect with, hex. `own` are
// your other devices in it: they carry it too, but one of them having a
// message isn't it delivered.
export interface Follow {
  logs: LogKeys[]
  devices: string[]
  own?: string[]
}

// What the app saves between runs and hands back, as `toJSON()` gives it.
export interface LogState {
  // How far each log was read, by its key.
  positions: Record<string, number>
  // How long your own log in each conversation is: a store that comes back
  // shorter was rolled back, and writing to it would fork the log.
  written: Record<string, number>
  // How many of your own entries the others have said they read.
  answered: Record<string, number>
  // Messages not yet delivered, by conversation: their index in your log,
  // and their id.
  sent: Record<string, [number, number][]>
}

export interface LogOptions {
  name?: string
  state?: LogState
  // The longest text, in bytes.
  max?: number
  // The most entries and bytes followed in one log: past either, it's
  // read no further.
  maxEntries?: number
  maxBytes?: number
  // How long a read waits for a block, in ms.
  timeout?: number
  // How long after reading an answer waits, in ms, so one answer covers
  // everything read meanwhile. A message written meanwhile carries it.
  answer?: number
  now?: () => number
}

// A message, or with no text only an answer: `seen` is how far the writer
// had read each other log that moved since its last answer.
interface Entry {
  at: number
  text: string
  action: string
  seen: Read[]
  // Data for the app, after the rest: readers from before it see an entry
  // with no text, an answer only.
  type: string
  body: string
  // The message it answers, after those.
  answering: string
  // The first entry its writer still keeps: every entry says it once some
  // were cleared, after the rest, so whoever missed those knows from the
  // newest that they won't come.
  from: number
}

interface Read {
  key: Uint8Array
  length: number
}

interface Reader {
  core: Core
  key: string
  own: boolean
  running: boolean
  again: boolean
  // A read again later, after a block that didn't come.
  retry: ReturnType<typeof setTimeout> | null
  // The kind of link each block not read yet came over, by index: null
  // where the app gave it no name.
  links: Map<number, string | null>
  // Blocks before this came last run: how isn't known, nor waited for.
  held: number
  // What's asked of the others, from where it's read to.
  download: { destroy(): void } | null
  // Before this, all was cleared here this run.
  trimmed: number
}

interface Conversation {
  mine: Core
  // The others' logs, by key.
  theirs: Map<string, Reader>
  devices: Set<string>
  own: Set<string>
  ready: Promise<void>
  // Appends, one after another, so each knows its index.
  tail: Promise<unknown>
  // How far each of their logs had been read at your last answer.
  told: Map<string, number>
  timer: ReturnType<typeof setTimeout> | null
  // Blocks of an append still under way that went out already.
  early: [number, Transfer][]
  // The first entry you still keep, as your newest one says: null until
  // that was read.
  from: number | null
}

interface Connection extends EventEmitter {
  remotePublicKey: Uint8Array
}

// The replicating peer a block went to or came from.
interface Transfer {
  stream?: unknown
  remotePublicKey?: Uint8Array
}

const MAX = 4096

// How long a block here already waits to hear how it came, in ms: it can
// be read just before its download is said.
const TOLD = 1_000

// How much of a log Hypercore says at once which blocks it has.
const PART = 4096

// The most logs in one conversation: devices of everyone in it.
export const LOGS = 64

// The longest name of a message answered, in bytes: a log's key and an index,
// or a Nostr id.
const MAX_NAME = 96

// Room in a block for its time, the lengths, an action's name, what it
// answers and an answer naming every log. Readers from before `answering`
// allow this much too, so it can't grow.
const OVERHEAD = 128 + LOGS * 40

// A conversation is a set of logs, one written by each device in it: two
// people, someone's several devices, or a room of many. Every device in it
// follows all of them, and every connection to one of its devices
// replicates them, Bluetooth or the internet, and nothing else. So any two
// devices of the conversation that meet bring each other up to date with
// all it has seen, and messages spread through it with nobody outside
// needed. A message is an entry in your log; each device answers what it
// read with an entry in its own. It's `relayed` once another device has it,
// and `delivered` once a device of the others' has it, or an answer says
// so, however it got there.
//
// A peer's address here is the conversation's id, the app's own. Events:
// update, sent (Sent), message (Incoming, with `id`: the log and index,
// the same every time it's read), full (conversation id, log key) when a
// log passes its caps.
export default class LogCarrier extends EventEmitter {
  name: string
  caps: Caps
  store: Store
  max: number
  maxEntries: number
  maxBytes: number
  timeout: number
  answer: number
  now: () => number
  closed: boolean

  _secret: Uint8Array
  _conversations: Map<string, Conversation>
  // Connections by the key of the device at the other end.
  _connections: Map<string, Set<Connection>>
  // The device each connection was added for, which may not be the key
  // its handshake used.
  _devices: WeakMap<object, string>
  // The kind of link each connection is, where the app said.
  _links: WeakMap<object, string>
  _state: LogState
  // Sent messages by conversation and index in your log.
  _pending: Map<string, Sent>

  constructor(store: Store, secret: Uint8Array, opts: LogOptions = {}) {
    super()
    this.name = opts.name ?? 'log'
    this.store = store
    this.max = opts.max ?? MAX
    this.maxEntries = opts.maxEntries ?? 100_000
    this.maxBytes = opts.maxBytes ?? 64 * 1024 * 1024
    this.timeout = opts.timeout ?? 10_000
    this.answer = opts.answer ?? 3_000
    this.now = opts.now ?? Date.now
    this.closed = false
    this.caps = {
      text: this.max,
      direct: true,
      broadcast: false,
      replicate: false,
      files: 0,
      reactions: null,
      replies: null,
      receipts: 'delivered',
      throughput: 0,
      range: 'room',
      private: true,
      proves: 'key',
      data: true
    }

    this._secret = secret
    this._conversations = new Map()
    this._connections = new Map()
    this._devices = new WeakMap()
    this._links = new WeakMap()
    const state = opts.state
    this._state = {
      positions: { ...state?.positions },
      written: { ...state?.written },
      answered: { ...state?.answered },
      sent: { ...state?.sent }
    }
    this._pending = new Map()
  }

  get state(): CarrierState {
    return this.closed ? 'off' : 'on'
  }

  live(): boolean {
    return this._connections.size > 0
  }

  // Start a conversation, or update it: your log in it is made if it's
  // new, and each of the others' logs is followed from when you learn of
  // it. More than `LOGS` logs is refused.
  follow(id: string, follow: Follow): void {
    const known = this._conversations.get(id)
    const theirs = known?.theirs ?? new Map<string, Reader>()
    const fresh = follow.logs.filter((log) => !theirs.has(log.key))
    if (theirs.size + fresh.length + 1 > LOGS) throw new Error('TOO_MANY_LOGS')

    const mine =
      known?.mine ?? this.store.get({ name: name(id), encryption: { key: this._key(id) } })
    for (const log of fresh) theirs.set(log.key, this._open(id, log))
    const conversation: Conversation = known ?? {
      mine,
      theirs,
      devices: new Set(),
      own: new Set(),
      ready: Promise.resolve(),
      tail: Promise.resolve(),
      told: new Map(),
      timer: null,
      early: [],
      from: null
    }
    conversation.devices = new Set(follow.devices)
    conversation.own = new Set(follow.own)
    conversation.ready = Promise.all([
      mine.ready(),
      ...[...theirs.values()].map((reader) => reader.core.ready())
    ]).then(noop)
    // Waited on by whatever needs it; a store closed meanwhile is no error
    // of the carrier's.
    conversation.ready.catch(noop)

    if (known === undefined) {
      this._conversations.set(id, conversation)
      mine.on('upload', (index, _, peer) => this._onupload(id, index as number, peer as Transfer))
      mine
        .ready()
        .then(() => this._resume(id))
        .catch(noop)
    }
    // Their devices already connected get the new logs too.
    for (const device of [...conversation.devices, ...conversation.own]) {
      for (const conn of this._connections.get(device) ?? []) this._replicate(conversation, conn)
    }
    this.emit('update')
  }

  // End a conversation: its logs stop replicating, and with `purge` they
  // and how far they were read are deleted too.
  unfollow(id: string, opts: { purge?: boolean } = {}): Promise<void> {
    const conversation = this._conversations.get(id)
    if (conversation === undefined) {
      return opts.purge ? this._purge(id, []) : Promise.resolve()
    }
    this._conversations.delete(id)
    if (conversation.timer !== null) clearTimeout(conversation.timer)
    for (const reader of conversation.theirs.values()) stopRetry(reader)
    const cores = [conversation.mine, ...[...conversation.theirs.values()].map((r) => r.core)]
    for (const key of conversation.theirs.keys()) delete this._state.positions[key]
    delete this._state.answered[id]
    delete this._state.sent[id]
    this.emit('update')
    if (!opts.purge) return Promise.all(cores.map((core) => core.close().catch(noop))).then(noop)
    return this._purge(id, cores)
  }

  // Delete every conversation this device wrote to that isn't in `keep`,
  // such as one started for a meeting that never finished.
  async prune(keep: string[]): Promise<void> {
    const gone = Object.keys(this._state.written).filter((id) => !keep.includes(id))
    await Promise.all(gone.map((id) => this.unfollow(id, { purge: true })))
  }

  // Your log in a conversation, for the others to follow: once it's ready.
  // It counts as written to from now, so `prune` can find it.
  async mine(id: string): Promise<LogKeys> {
    const conversation = this._conversations.get(id)!
    await conversation.ready
    this._state.written[id] ??= conversation.mine.length
    return {
      key: b4a.toString(conversation.mine.key!, 'hex'),
      encryption: b4a.toString(this._key(id), 'hex')
    }
  }

  // Every conversation's logs are ready to read and replicate.
  async ready(): Promise<void> {
    await Promise.all([...this._conversations.values()].map((conversation) => conversation.ready))
  }

  // A connection from any carrier that replicates, to the device with
  // `key` (the connection's own key unless the app proved another): only
  // the logs of conversations that device is in go over it. `link` is what
  // the app calls this kind of connection: each message it carries, either
  // way, says so.
  add(
    conn: Connection,
    key: Uint8Array = conn.remotePublicKey,
    opts: { link?: string } = {}
  ): void {
    muxer(conn)
    const device = b4a.toString(key, 'hex')
    const conns = this._connections.get(device) ?? new Set()
    conns.add(conn)
    this._connections.set(device, conns)
    this._devices.set(conn, device)
    if (opts.link !== undefined) this._links.set(conn, opts.link)
    for (const conversation of this._conversations.values()) {
      if (conversation.devices.has(device) || conversation.own.has(device)) {
        this._replicate(conversation, conn)
      }
    }
    conn.on('close', () => {
      conns.delete(conn)
      if (conns.size === 0 && this._connections.get(device) === conns) {
        this._connections.delete(device)
      }
      this.emit('update')
    })
    this.emit('update')
  }

  reaches(peer: Peer): Reach {
    let reach: Reach = 'no'
    for (const id of peer.addresses[this.name] ?? []) {
      const conversation = this._conversations.get(id)
      if (conversation === undefined) continue
      for (const device of conversation.devices) if (this._connections.has(device)) return 'now'
      reach = 'maybe'
    }
    return reach
  }

  send(peer: Peer, out: Outgoing): Sent {
    const sent = newSent(this.name)

    const data = out.data ?? { type: '', body: '' }
    if (b4a.byteLength(out.text) + b4a.byteLength(data.type + data.body) > this.max) {
      sent.state = 'failed'
      sent.reason = 'TOO_LONG'
      return sent
    }

    const id = (peer.addresses[this.name] ?? []).find((id) => this._conversations.has(id))
    if (id === undefined) {
      sent.state = 'failed'
      sent.reason = 'NOT_FOLLOWED'
      return sent
    }

    sent.id = randomId()
    sent.address = id
    // Data goes instead of a line, as on every carrier.
    const entry =
      data.type === ''
        ? { text: out.text, action: out.action ?? '', ...data, answering: named(out.answering) }
        : { text: '', action: '', ...data, answering: '' }
    this._write(id, entry, sent)
    return sent
  }

  // Clear a conversation's entries from before `before`, in ms, from this
  // device: theirs once read, yours once one of the others' devices has
  // them. Their copies stay theirs. Save `toJSON()` first: a message read
  // and not saved can't be read again.
  async trim(id: string, before: number): Promise<void> {
    const conversation = this._conversations.get(id)
    if (conversation === undefined) return
    // As far as they're read now: what's read from here on isn't saved.
    const theirs = [...conversation.theirs.values()].map((reader) =>
      this._trimTheirs(reader, this._state.positions[reader.key] ?? 0, before)
    )
    const mine = conversation.tail.then(() => this._trimMine(id, conversation, before))
    conversation.tail = mine.catch(noop)
    const failed = (await Promise.allSettled([...theirs, mine])).find((r) => !fine(r))
    // One that ended meanwhile had nothing left to clear.
    if (failed === undefined || this._conversations.get(id) !== conversation) return
    throw (failed as PromiseRejectedResult).reason
  }

  // The devices connected now.
  peers(): Seen[] {
    return [...this._connections.keys()].map((key) => ({
      carrier: this.name,
      address: key,
      name: null,
      since: 0,
      reach: 'now' as const,
      detail: {}
    }))
  }

  // For the app to save and hand back as `state`.
  toJSON(): LogState {
    return {
      positions: { ...this._state.positions },
      written: { ...this._state.written },
      answered: { ...this._state.answered },
      sent: { ...this._state.sent }
    }
  }

  // Stop reading and close every log, before the app closes the store.
  async close(): Promise<void> {
    this.closed = true
    const closing: Promise<unknown>[] = []
    for (const conversation of this._conversations.values()) {
      if (conversation.timer !== null) clearTimeout(conversation.timer)
      closing.push(conversation.tail.catch(noop).then(() => conversation.mine.close().catch(noop)))
      for (const reader of conversation.theirs.values()) {
        stopRetry(reader)
        closing.push(reader.core.close().catch(noop))
      }
    }
    this._conversations.clear()
    await Promise.all(closing)
  }

  _replicate(conversation: Conversation, conn: Connection): void {
    conversation.mine.replicate(conn)
    for (const reader of conversation.theirs.values()) reader.core.replicate(conn)
  }

  // Appended in turn: each entry's index is what the append says, and an
  // answer goes with it.
  _write(id: string, entry: Omit<Entry, 'at' | 'seen' | 'from'>, sent: Sent | null): void {
    const conversation = this._conversations.get(id)!
    if (sent !== null && conversation.timer !== null) {
      clearTimeout(conversation.timer)
      conversation.timer = null
    }
    const write = async () => {
      await conversation.ready
      const { mine } = conversation
      if ((this._state.written[id] ?? 0) > mine.length) throw new Error('STALE_LOG')
      const length = await this._append(id, conversation, entry, await kept(conversation))
      if (sent !== null) {
        sent.ref = b4a.toString(mine.key!, 'hex') + ':' + (length - 1)
        this._pending.set(id + ':' + (length - 1), sent)
        this._state.sent[id] = [...(this._state.sent[id] ?? []), [length - 1, sent.id]]
      }
      const early = conversation.early
      conversation.early = []
      for (const [index, peer] of early) this._onupload(id, index, peer)
      this.emit('update')
    }
    conversation.tail = conversation.tail.then(write).catch((err: Error) => {
      if (sent === null) return
      sent.state = 'failed'
      sent.reason = err.message
      this.emit('sent', sent)
    })
  }

  async _append(
    id: string,
    conversation: Conversation,
    entry: Omit<Entry, 'at' | 'seen' | 'from'>,
    from: number
  ): Promise<number> {
    const seen = this._seen(conversation)
    const block = c.encode(ENTRY, { at: this.now(), seen, ...entry, from })
    const { length } = await conversation.mine.append(block)
    this._state.written[id] = length
    for (const read of seen) conversation.told.set(b4a.toString(read.key, 'hex'), read.length)
    return length
  }

  // Their entries from before a date, as far as they were read.
  async _trimTheirs(reader: Reader, read: number, before: number): Promise<void> {
    const { core } = reader
    await core.ready()
    const end = await older(core, reader.trimmed, read, before, this.max)
    if (end === reader.trimmed) return
    // Or what's cleared is asked for again.
    this._download(reader)
    await core.clear(0, end)
    reader.trimmed = end
  }

  // Yours, as far as the others have them. The newest entry says first what
  // is about to go, so nobody ever waits for one that did.
  async _trimMine(id: string, conversation: Conversation, before: number): Promise<void> {
    const { mine } = conversation
    await conversation.ready
    const waiting = (this._state.sent[id] ?? []).map(([index]) => index)
    const has = Math.min(this._state.answered[id] ?? 0, mine.length, ...waiting)
    const from = await kept(conversation)
    // Said to be gone, but the app ended before it was.
    if (from > 0 && (await held(mine, from - 1, this.max)) !== null) await mine.clear(0, from)
    const end = await older(mine, from, has, before, this.max)
    // An answer alone isn't worth a new entry each day, nor is a log that
    // came back shorter to be written to.
    if (end === from || !(await says(mine, from, end, this.max))) return
    if ((this._state.written[id] ?? 0) > mine.length) return
    await this._append(id, conversation, ANSWER, end)
    conversation.from = end
    this.emit('update')
    await mine.clear(from, end)
  }

  // Ask the others for what's not read yet, and no further than it will be.
  // Only as far as the log goes: a range past its end is looked for in the
  // wrong places, and what's there may never come.
  _download(reader: Reader): void {
    if (reader.download !== null) reader.download.destroy()
    const start = this._state.positions[reader.key] ?? 0
    const end = Math.min(reader.core.length, this.maxEntries)
    reader.download = start < end ? reader.core.download({ start, end }) : null
  }

  // The logs read further since your last answer.
  _seen(conversation: Conversation): Read[] {
    const seen: Read[] = []
    for (const reader of conversation.theirs.values()) {
      const length = this._state.positions[reader.key] ?? 0
      if (length > (conversation.told.get(reader.key) ?? 0)) {
        seen.push({ key: reader.core.key!, length })
      }
    }
    return seen
  }

  // Messages sent last run and not yet delivered wait for their answer
  // again, under the same ids.
  _resume(id: string): void {
    const key = b4a.toString(this._conversations.get(id)!.mine.key!, 'hex')
    for (const [index, sentId] of this._state.sent[id] ?? []) {
      const sent = newSent(this.name)
      sent.id = sentId
      sent.address = id
      sent.ref = key + ':' + index
      this._pending.set(id + ':' + index, sent)
    }
    this._delivered(id, this._state.answered[id] ?? 0)
  }

  _open(id: string, log: LogKeys): Reader {
    const core = this.store.get({
      key: b4a.from(log.key, 'hex'),
      encryption: { key: b4a.from(log.encryption, 'hex') }
    })
    const reader: Reader = {
      core,
      key: log.key,
      own: log.own === true,
      running: false,
      again: false,
      retry: null,
      links: new Map(),
      held: Infinity,
      download: null,
      trimmed: 0
    }
    core.on('download', (index, _, peer) =>
      this._ondownload(reader, index as number, peer as Transfer)
    )
    core.on('append', () => {
      this._download(reader)
      this._read(id, reader)
    })
    core.on('peer-add', () => this._read(id, reader))
    core
      .ready()
      .then(() => {
        reader.held = core.contiguousLength
        this._download(reader)
        return this._read(id, reader)
      })
      .catch(noop)
    return reader
  }

  // One reader per log, in order. A position moves on only once its entry
  // was read: a block that won't come is tried again a while later, or
  // sooner on the next append or peer, and only a block that doesn't decode
  // is passed over.
  async _read(id: string, reader: Reader): Promise<void> {
    if (reader.running) {
      reader.again = true
      return
    }
    reader.running = true
    stopRetry(reader)
    const { core, key } = reader
    let read = false
    try {
      while (!this.closed && this._conversations.get(id)?.theirs.get(key) === reader) {
        const index = this._state.positions[key] ?? 0
        if (index >= core.length) break
        if (index >= this.maxEntries || core.byteLength > this.maxBytes) {
          this.emit('full', id, key)
          break
        }
        const asked = [...core.peers]
        let block: Uint8Array
        try {
          block = (await core.get(index, { timeout: this.timeout }))!
        } catch {
          const next = await this._past(core, index, asked)
          if (this.closed || this._conversations.get(id)?.theirs.get(key) !== reader) break
          if (next > index) {
            this._state.positions[key] = next
            for (const i of reader.links.keys()) if (i < next) reader.links.delete(i)
            this._download(reader)
            this.emit('update')
            continue
          }
          reader.retry = setTimeout(() => {
            reader.retry = null
            this._read(id, reader)
          }, this.timeout)
          break
        }
        if (this._named() && index >= reader.held && !reader.links.has(index)) {
          // Not said in time: it, and any other here by now, came last run.
          if (!(await told(core, index))) reader.held = core.length
        }
        if (this._conversations.get(id)?.theirs.get(key) !== reader) break
        this._state.positions[key] = index + 1
        const link = reader.links.get(index) ?? null
        reader.links.delete(index)
        let entry: Entry
        try {
          entry = decode(block, this.max)
        } catch {
          continue
        }
        if (!reader.own) this._answered(id, entry.seen)
        if (entry.text === '' && entry.type === '') continue
        read = true
        const msg: Incoming = {
          via: this.name,
          from: id,
          id: key + ':' + index,
          text: entry.text,
          direct: true,
          at: Math.min(entry.at, this.now())
        }
        if (link !== null) msg.link = link
        if (entry.type !== '') {
          msg.text = ''
          msg.data = { type: entry.type, body: entry.body }
        }
        // Only the device holding this log's key can write to it: proof of
        // that device, which the app matches against the log keys it was
        // handed, never against `from`. Your own devices' logs prove only
        // that you wrote it, so they carry none.
        if (!reader.own) msg.proof = { kind: 'key', key }
        if (entry.action !== '' && entry.type === '') msg.action = entry.action
        if (entry.answering !== '' && entry.type === '') msg.answering = entry.answering
        this.emit('message', msg)
      }
    } finally {
      reader.running = false
    }
    if (read) {
      this._answer(id)
      this.emit('update')
    }
    if (reader.again) {
      reader.again = false
      return this._read(id, reader)
    }
  }

  // Where to read on from when a block won't come: past it only if its
  // writer cleared it and nobody connected has it, up to the first one that
  // can still be read. One who connected since it was `asked` for may not
  // have said yet what they have. Who has what is known only for the part of the log
  // just asked about, so no further than that at once.
  async _past(core: Core, index: number, asked: Holder[]): Promise<number> {
    const lacks = (i: number) =>
      core.peers.length > 0 && core.peers.every((p) => asked.includes(p) && !has(p, i))
    const part = index - (index % PART) + PART
    const from = Math.min(await first(core, this.max), part)
    let next = index
    while (next < from && lacks(next)) {
      if ((await core.get(next, { wait: false }).catch(() => null)) !== null) break
      next++
    }
    return next
  }

  // Say what was read, so the others know it arrived, even by way of
  // another device: once, a moment later, for all read meanwhile.
  _answer(id: string): void {
    const conversation = this._conversations.get(id)
    if (conversation === undefined || conversation.timer !== null) return
    conversation.timer = setTimeout(() => {
      conversation.timer = null
      if (this._conversations.get(id) !== conversation) return
      if (this._seen(conversation).length > 0) {
        this._write(id, ANSWER, null)
      }
    }, this.answer)
  }

  // An answer: every entry of yours before its length reached one of them.
  _answered(id: string, seen: Read[]): void {
    const conversation = this._conversations.get(id)!
    for (const read of seen) {
      if (b4a.equals(read.key, conversation.mine.key!)) this._delivered(id, read.length)
    }
  }

  // An answer that read your log up to `length`: everything before it.
  _delivered(id: string, length: number): void {
    if (length > (this._state.answered[id] ?? 0)) this._state.answered[id] = length
    this._deliver(id, (index) => index < length)
  }

  _deliver(id: string, done: (index: number) => boolean): void {
    const list = this._state.sent[id] ?? []
    for (const [index] of list) {
      if (!done(index)) continue
      const sent = this._pending.get(id + ':' + index)
      this._pending.delete(id + ':' + index)
      if (sent === undefined) continue
      sent.state = 'delivered'
      this.emit('sent', sent)
    }
    const left = list.filter(([index]) => !done(index))
    if (left.length === list.length) return
    if (left.length > 0) this._state.sent[id] = left
    else delete this._state.sent[id]
    this.emit('update')
  }

  // A block of theirs came: over which kind of link, until it's read. The
  // first one brought it, if two did.
  _ondownload(reader: Reader, index: number, peer: Transfer): void {
    if (reader.links.has(index) || index < (this._state.positions[reader.key] ?? 0)) return
    reader.links.set(index, this._linkOf(peer))
  }

  _linkOf(peer: Transfer): string | null {
    return (peer.stream ? this._links.get(peer.stream as object) : undefined) ?? null
  }

  // Whether a link up now has a name to say.
  _named(): boolean {
    for (const conns of this._connections.values()) {
      for (const conn of conns) if (this._links.has(conn)) return true
    }
    return false
  }

  // A block of yours went to a device: one of theirs has that message. It
  // can go before its append is done, and is looked at again then.
  _onupload(id: string, index: number, peer: Transfer): void {
    const conversation = this._conversations.get(id)
    if (conversation === undefined) return
    const sent = this._pending.get(id + ':' + index)
    if (sent === undefined) {
      if (index >= (this._state.written[id] ?? 0)) conversation.early.push([index, peer])
      return
    }
    const device =
      (peer.stream ? this._devices.get(peer.stream as object) : undefined) ??
      (peer.remotePublicKey ? b4a.toString(peer.remotePublicKey, 'hex') : null)
    const theirs = device !== null && conversation.devices.has(device)
    if (!theirs && sent.state !== 'sending') return
    const link = this._linkOf(peer)
    if (link !== null) sent.link = link
    if (theirs) {
      this._deliver(id, (i) => i === index)
    } else {
      sent.state = 'relayed'
      this.emit('sent', sent)
    }
  }

  async _purge(id: string, cores: Core[]): Promise<void> {
    delete this._state.written[id]
    const all =
      cores.length > 0
        ? cores
        : [this.store.get({ name: name(id), encryption: { key: this._key(id) } })]
    await Promise.all(
      all.map(async (core) => {
        await core.ready()
        await core.purge()
      })
    ).catch(noop)
  }

  // Each conversation's own key for the blocks of your log.
  _key(id: string): Uint8Array {
    return logKey(this._secret, id)
  }
}

// The key a conversation's log is encrypted with, from the app's secret and
// the conversation's id. It's handed to the others in person, so it must
// never change.
export function logKey(secret: Uint8Array, id: string): Uint8Array {
  return blake2b(b4a.concat([b4a.from('anypath log\n'), secret, b4a.from(id)]), { dkLen: 32 })
}

function stopRetry(reader: Reader): void {
  if (reader.retry === null) return
  clearTimeout(reader.retry)
  reader.retry = null
}

// Whether how a block came is said soon.
function told(core: Core, index: number): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (yes: boolean) => {
      clearTimeout(timer)
      core.off('download', on)
      resolve(yes)
    }
    const on = (i: unknown) => {
      if (i === index) done(true)
    }
    const timer = setTimeout(() => done(false), TOLD)
    core.on('download', on)
  })
}

// Where a log's entries from before a date end, looked for from `start` up
// to `end`. Entries are in the order they were written, so one that's older
// says all before it are, whatever a wrong clock put on them.
async function older(
  core: Core,
  start: number,
  end: number,
  before: number,
  max: number
): Promise<number> {
  for (let i = end; i > start; i--) {
    const entry = await held(core, i - 1, max)
    if (entry !== null && entry.at < before) return i
  }
  return start
}

// Whether any of these entries is more than an answer.
async function says(core: Core, start: number, end: number, max: number): Promise<boolean> {
  for (let i = start; i < end; i++) {
    const entry = await held(core, i, max)
    if (entry !== null && (entry.text !== '' || entry.type !== '')) return true
  }
  return false
}

// The first entry a log's writer still keeps, as its newest says: no
// further than that one.
async function first(core: Core, max: number): Promise<number> {
  const { length } = core
  if (length === 0) return 0
  const entry = await held(core, length - 1, max)
  return entry === null ? 0 : Math.min(entry.from, length - 1)
}

// The first of your own you still keep: what your log says, so it's right
// even when the app's state wasn't saved.
async function kept(conversation: Conversation): Promise<number> {
  conversation.from ??= await first(conversation.mine, Infinity)
  return conversation.from
}

// An entry, if it's here and can be read.
async function held(core: Core, index: number, max: number): Promise<Entry | null> {
  const block = await core.get(index, { wait: false }).catch(() => null)
  if (block === null) return null
  try {
    return decode(block, max)
  } catch {
    return null
  }
}

function has(peer: Holder, index: number): boolean {
  return index < peer.remoteContiguousLength || peer.remoteBitfield.get(index)
}

function fine(result: PromiseSettledResult<unknown>): boolean {
  return result.status === 'fulfilled'
}

function name(id: string): string {
  return 'anypath/log/' + id
}

function newSent(via: string): Sent {
  return { id: 0, via, state: 'sending', reason: null, address: null, as: 'native', next: [] }
}

const READ = {
  preencode(state: any, m: Read) {
    c.fixed32.preencode(state, m.key)
    c.uint.preencode(state, m.length)
  },
  encode(state: any, m: Read) {
    c.fixed32.encode(state, m.key)
    c.uint.encode(state, m.length)
  },
  decode(state: any): Read {
    return { key: c.fixed32.decode(state), length: c.uint.decode(state) }
  }
}

const READS = c.array(READ)

// An entry with nothing to say but how far you read, and what you keep.
const ANSWER = { text: '', action: '', type: '', body: '', answering: '' }

const ENTRY = {
  preencode(state: any, m: Entry) {
    c.uint.preencode(state, m.at)
    c.string.preencode(state, m.text)
    c.string.preencode(state, m.action)
    READS.preencode(state, m.seen)
    if (m.type === '' && m.answering === '' && m.from === 0) return
    c.string.preencode(state, m.type)
    c.string.preencode(state, m.body)
    if (m.answering !== '' || m.from > 0) c.string.preencode(state, m.answering)
    if (m.from > 0) c.uint.preencode(state, m.from)
  },
  encode(state: any, m: Entry) {
    c.uint.encode(state, m.at)
    c.string.encode(state, m.text)
    c.string.encode(state, m.action)
    READS.encode(state, m.seen)
    if (m.type === '' && m.answering === '' && m.from === 0) return
    c.string.encode(state, m.type)
    c.string.encode(state, m.body)
    if (m.answering !== '' || m.from > 0) c.string.encode(state, m.answering)
    if (m.from > 0) c.uint.encode(state, m.from)
  },
  decode(state: any): Entry {
    return {
      at: c.uint.decode(state),
      text: c.string.decode(state),
      action: c.string.decode(state),
      seen: READS.decode(state),
      type: state.start < state.end ? c.string.decode(state) : '',
      body: state.start < state.end ? c.string.decode(state) : '',
      answering: named(state.start < state.end ? c.string.decode(state) : ''),
      from: state.start < state.end ? c.uint.decode(state) : 0
    }
  }
}

// Checked before it's read: a block longer than any entry can be is
// passed over unread.
function decode(block: Uint8Array, max: number): Entry {
  if (block.byteLength > max + OVERHEAD) throw new Error('Entry too big')
  const entry = c.decode(ENTRY, block)
  const size = b4a.byteLength(entry.text) + b4a.byteLength(entry.type + entry.body)
  if (size > max || entry.seen.length > LOGS) {
    throw new Error('Entry too big')
  }
  return entry
}

// The name of a message answered, or none if it's longer than any is.
function named(answering: string | undefined): string {
  return answering === undefined || b4a.byteLength(answering) > MAX_NAME ? '' : answering
}

function randomId(): number {
  return 1 + Math.floor(Math.random() * 0xfffffffe)
}

function noop() {}
