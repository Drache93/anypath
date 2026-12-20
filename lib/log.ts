import EventEmitter from 'bare-events'
import b4a from 'b4a'
import c from 'compact-encoding'
import { blake2b } from '@noble/hashes/blake2.js'
import type { Caps, CarrierState, Outgoing, Peer, Reach, Seen, Sent } from './types.ts'

// The slices of a Corestore and its Hypercores this uses. The app owns the
// store and hands it over; the carrier never makes one.
export interface Store {
  get(opts: { name?: string; key?: Uint8Array; encryption?: { key: Uint8Array } }): Core
  replicate(stream: unknown): unknown
}

export interface Core extends EventEmitter {
  readonly key: Uint8Array | null
  readonly length: number
  ready(): Promise<void>
  append(block: Uint8Array): Promise<unknown>
  get(index: number): Promise<Uint8Array>
  download(range?: { start: number; end: number }): unknown
  close(): Promise<void>
}

// A log, as the other end needs it to follow: its key and the key its
// blocks are encrypted with, hex.
export interface LogKeys {
  key: string
  encryption: string
}

// Someone you talk to: the log they write to you, once you have it, and
// the keys their devices connect with, hex.
export interface Follow {
  log: LogKeys | null
  devices: string[]
}

export interface LogOptions {
  name?: string
  // How far each log was read last run, by its key: what `positions()`
  // returned. Nothing read before that comes again.
  positions?: Record<string, number>
  // The longest text, in bytes.
  max?: number
  now?: () => number
}

// A message, or with no text only an answer: `seen` is how many entries of
// theirs this side had read when it wrote it.
interface Entry {
  at: number
  text: string
  action: string
  seen: number
}

interface Conversation {
  mine: Core
  theirs: Core | null
  devices: Set<string>
  ready: Promise<void>
  // How many of your own entries they have said they read.
  seen: number
}

// The replicating peer a block was uploaded to.
interface Uploaded {
  remotePublicKey?: Uint8Array
}

interface Connection extends EventEmitter {
  remotePublicKey: Uint8Array
}

const MAX = 4096

// Room in a block for its time, the lengths and an action's name.
const OVERHEAD = 128

// A conversation is two logs, one written by each side, replicated over
// every connection the app hands over, Bluetooth or the internet. A message
// is an entry in your log to them; each side answers what it read with an
// entry in its own. Any device that holds a log carries it on, so a message
// can hop: it's `relayed` once a device other than theirs has it, and
// `delivered` once one of their devices has it, or their answer says so.
//
// A peer's address here is the conversation's id, the app's own. Events:
// update, sent (Sent), message (Incoming).
export default class LogCarrier extends EventEmitter {
  name: string
  caps: Caps
  store: Store
  max: number
  now: () => number

  _secret: Uint8Array
  _conversations: Map<string, Conversation>
  _carried: Map<string, Core>
  _connections: Map<string, number>
  _positions: Record<string, number>
  // Sent messages by conversation and index in its log.
  _pending: Map<string, Sent>

  constructor(store: Store, secret: Uint8Array, opts: LogOptions = {}) {
    super()
    this.name = opts.name ?? 'log'
    this.store = store
    this.max = opts.max ?? MAX
    this.now = opts.now ?? Date.now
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
      private: true
    }

    this._secret = secret
    this._conversations = new Map()
    this._carried = new Map()
    this._connections = new Map()
    this._positions = { ...opts.positions }
    this._pending = new Map()
  }

  get state(): CarrierState {
    return 'on'
  }

  live(): boolean {
    return this._connections.size > 0
  }

  // Start a conversation, or update it: your log to them is made if it's
  // new, and theirs is followed once you have it.
  follow(id: string, follow: Follow): void {
    const known = this._conversations.get(id)
    const mine =
      known?.mine ??
      this.store.get({ name: 'anypath/log/' + id, encryption: { key: this._key(id) } })
    const theirs = known?.theirs ?? (follow.log === null ? null : this._open(id, follow.log))
    const conversation: Conversation = {
      mine,
      theirs,
      devices: new Set(follow.devices),
      ready: Promise.all([mine.ready(), theirs?.ready()]).then(noop),
      seen: known?.seen ?? 0
    }
    if (known === undefined) {
      mine.on('upload', (index, _, peer) => this._onupload(id, index as number, peer as Uploaded))
    }
    // Waited on by whatever needs it; a store closed meanwhile is no error
    // of the carrier's.
    conversation.ready.catch(noop)
    this._conversations.set(id, conversation)
    this.emit('update')
  }

  unfollow(id: string): void {
    const conversation = this._conversations.get(id)
    if (conversation === undefined) return
    this._conversations.delete(id)
    conversation.mine.close().catch(noop)
    conversation.theirs?.close().catch(noop)
    this.emit('update')
  }

  // Hold someone else's log, to carry it on to whoever else follows it:
  // only its key, so its entries stay unreadable here.
  carry(key: string): void {
    if (this._carried.has(key)) return
    const core = this.store.get({ key: b4a.from(key, 'hex') })
    core
      .ready()
      .then(() => core.download({ start: 0, end: -1 }))
      .catch(noop)
    this._carried.set(key, core)
  }

  // Your log to them, for them to follow: once it's ready.
  async mine(id: string): Promise<LogKeys> {
    const conversation = this._conversations.get(id)!
    await conversation.ready
    return {
      key: b4a.toString(conversation.mine.key!, 'hex'),
      encryption: b4a.toString(this._key(id), 'hex')
    }
  }

  // Every conversation's logs are ready to read and replicate.
  async ready(): Promise<void> {
    await Promise.all([...this._conversations.values()].map((conversation) => conversation.ready))
  }

  // A connection from any carrier that replicates: the store goes over it,
  // so every log either side has open moves both ways.
  add(conn: Connection): void {
    const key = b4a.toString(conn.remotePublicKey, 'hex')
    this._connections.set(key, (this._connections.get(key) ?? 0) + 1)
    this.store.replicate(conn)
    conn.on('close', () => {
      const left = this._connections.get(key)! - 1
      if (left === 0) this._connections.delete(key)
      else this._connections.set(key, left)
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
    const sent: Sent = {
      id: 0,
      via: this.name,
      state: 'sending',
      reason: null,
      address: null,
      as: 'native',
      next: []
    }

    if (b4a.byteLength(out.text) > this.max) {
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
    this._write(id, { text: out.text, action: out.action ?? '' }, sent)
    return sent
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

  // How far each log has been read, by its key: for the app to save and
  // hand back as `positions`.
  positions(): Record<string, number> {
    return { ...this._positions }
  }

  // Appended in order: the entry's index is the log's length once the ones
  // before it are in.
  _write(id: string, entry: { text: string; action: string }, sent: Sent | null): void {
    const conversation = this._conversations.get(id)!
    const { mine, ready, theirs } = conversation
    ready
      .then(() => {
        const seen = theirs === null ? 0 : (this._positions[hex(theirs)] ?? 0)
        if (sent !== null) this._pending.set(id + ':' + mine.length, sent)
        return mine.append(c.encode(ENTRY, { at: this.now(), seen, ...entry }))
      })
      .catch((err: Error) => {
        if (sent === null) return
        sent.state = 'failed'
        sent.reason = err.message
        this.emit('sent', sent)
      })
  }

  _open(id: string, log: LogKeys): Core {
    const core = this.store.get({
      key: b4a.from(log.key, 'hex'),
      encryption: { key: b4a.from(log.encryption, 'hex') }
    })
    core.on('append', () => this._read(id, core))
    core
      .ready()
      .then(() => {
        core.download({ start: 0, end: -1 })
        return this._read(id, core)
      })
      .catch(noop)
    return core
  }

  async _read(id: string, core: Core): Promise<void> {
    const key = hex(core)
    let read = false
    while ((this._positions[key] ?? 0) < core.length) {
      const index = this._positions[key] ?? 0
      this._positions[key] = index + 1
      let entry: Entry
      try {
        entry = decode(await core.get(index), this.max)
      } catch {
        continue
      }
      if (!this._conversations.has(id)) return
      this._seen(id, entry.seen)
      if (entry.text === '') continue
      read = true
      const msg: Record<string, unknown> = {
        via: this.name,
        from: id,
        text: entry.text,
        direct: true,
        at: entry.at
      }
      if (entry.action !== '') msg.action = entry.action
      this.emit('message', msg)
    }
    // Say what was read, so their side knows it arrived, even by way of
    // another device.
    if (read) this._write(id, { text: '', action: '' }, null)
  }

  // Their answer: every entry of yours before `seen` reached them.
  _seen(id: string, seen: number): void {
    const conversation = this._conversations.get(id)!
    for (let index = conversation.seen; index < seen; index++) {
      const sent = this._pending.get(id + ':' + index)
      if (sent === undefined) continue
      this._pending.delete(id + ':' + index)
      sent.state = 'delivered'
      this.emit('sent', sent)
    }
    conversation.seen = Math.max(conversation.seen, seen)
  }

  _onupload(id: string, index: number, peer: Uploaded): void {
    const sent = this._pending.get(id + ':' + index)
    const conversation = this._conversations.get(id)
    if (sent === undefined || conversation === undefined) return
    const device = peer.remotePublicKey ? b4a.toString(peer.remotePublicKey, 'hex') : null
    if (device !== null && conversation.devices.has(device)) {
      this._pending.delete(id + ':' + index)
      sent.state = 'delivered'
      this.emit('sent', sent)
    } else if (sent.state === 'sending') {
      sent.state = 'relayed'
      this.emit('sent', sent)
    }
  }

  // Each conversation's own key for the blocks of your log, from your
  // secret.
  _key(id: string): Uint8Array {
    return blake2b(b4a.concat([b4a.from('anypath log\n'), this._secret, b4a.from(id)]), {
      dkLen: 32
    })
  }
}

const ENTRY = {
  preencode(state: any, m: Entry) {
    c.uint.preencode(state, m.at)
    c.string.preencode(state, m.text)
    c.string.preencode(state, m.action)
    c.uint.preencode(state, m.seen)
  },
  encode(state: any, m: Entry) {
    c.uint.encode(state, m.at)
    c.string.encode(state, m.text)
    c.string.encode(state, m.action)
    c.uint.encode(state, m.seen)
  },
  decode(state: any): Entry {
    return {
      at: c.uint.decode(state),
      text: c.string.decode(state),
      action: c.string.decode(state),
      seen: c.uint.decode(state)
    }
  }
}

// Checked before it's read: a block longer than any entry can be is
// skipped unread.
function decode(block: Uint8Array, max: number): Entry {
  if (block.byteLength > max + OVERHEAD) throw new Error('Entry too big')
  const entry = c.decode(ENTRY, block)
  if (b4a.byteLength(entry.text) > max) throw new Error('Entry too big')
  return entry
}

function hex(core: Core): string {
  return b4a.toString(core.key!, 'hex')
}

function randomId(): number {
  return 1 + Math.floor(Math.random() * 0xfffffffe)
}

function noop() {}
