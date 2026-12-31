import EventEmitter from 'bare-events'
import type { Caps, CarrierState, Outgoing, Peer, Radio, Reach, Seen, Sent } from '../lib/types.ts'

export const CAPS: Caps = {
  text: 100,
  direct: true,
  broadcast: true,
  replicate: false,
  files: 100,
  reactions: null,
  replies: null,
  receipts: null,
  throughput: 100,
  range: 'internet',
  private: false,
  proves: null,
  data: false
}

// A carrier a test drives by hand: who it reaches, whether it's live, and
// what it saw are set directly; sends are recorded.
export default class FakeCarrier extends EventEmitter {
  name: string
  state: CarrierState
  caps: Caps
  reach: Record<string, Reach>
  isLive: boolean
  seen: Seen[]
  sends: { peer: Peer; out: Outgoing }[]

  constructor(name: string, opts: { caps?: Partial<Caps>; live?: boolean } = {}) {
    super()
    this.name = name
    this.state = 'on'
    this.caps = { ...CAPS, ...opts.caps }
    this.reach = {}
    this.isLive = opts.live ?? true
    this.seen = []
    this.sends = []
  }

  live(): boolean {
    return this.isLive
  }

  reaches(peer: Peer): Reach {
    const address = peer.addresses[this.name]?.[0]
    return address === undefined ? 'no' : (this.reach[address] ?? 'no')
  }

  send(peer: Peer, out: Outgoing): Sent {
    this.sends.push({ peer, out })
    return {
      id: 0,
      via: this.name,
      state: 'sent',
      reason: null,
      address: peer.addresses[this.name]?.[0] ?? null,
      as: 'native',
      next: []
    }
  }

  peers(): Seen[] {
    return this.seen
  }

  see(address: string, since: number, reach: Reach = 'now', name: string | null = null): void {
    this.seen.push({ carrier: this.name, address, name, since, reach, detail: {} })
  }
}

export function peer(addresses: Record<string, string[]>, channel = false): Peer {
  return { channel, addresses }
}

export function clock(start = 1000): { now: () => number; tick: (ms: number) => void } {
  let time = start
  return { now: () => time, tick: (ms) => (time += ms) }
}

type SendOpts = NonNullable<Parameters<Radio['send']>[1]>

// A radio a test drives: sends are recorded, messages and acks emitted.
export class FakeRadio extends EventEmitter {
  id: string
  nodes?: Map<number, { user: unknown }>
  sent: { text: string; opts: NonNullable<Parameters<Radio['send']>[1]> }[]

  constructor() {
    super()
    this.id = '!e2f4a910'
    this.sent = []
  }

  send(text: string, opts: SendOpts = {}): boolean {
    this.sent.push({ text, opts })
    return true
  }
}

// When each node was last heard, on a test's clock.
export class FakeHeard {
  window: number
  now: () => number
  last: Map<string, number>

  constructor(opts: { window: number; now: () => number }) {
    this.window = opts.window
    this.now = opts.now
    this.last = new Map()
  }

  mark(node: string): void {
    this.last.set(node, this.now())
  }

  since(node: string): number {
    const last = this.last.get(node)
    return last === undefined ? Infinity : this.now() - last
  }

  any(): boolean {
    for (const node of this.last.keys()) if (this.since(node) <= this.window) return true
    return false
  }

  toJSON(): Record<string, number> {
    return Object.fromEntries(this.last)
  }
}

// An IRC client as the server would drive it: what it sends is recorded as
// raw lines, and a test plays the server's side by emitting events.
export class FakeIrc extends EventEmitter {
  nick: string
  ready: boolean
  lines: string[]

  constructor(nick: string) {
    super()
    this.nick = nick
    this.ready = false
    this.lines = []
  }

  welcome(): void {
    this.ready = true
    this.emit('ready')
  }

  close(): void {
    this.ready = false
    this.emit('close')
  }

  privmsg(target: string, text: string): void {
    this.lines.push('PRIVMSG ' + target + ' :' + text)
  }

  action(target: string, text: string): void {
    this.privmsg(target, '\x01ACTION ' + text + '\x01')
  }

  whois(nick: string): void {
    this.lines.push('WHOIS ' + nick)
  }

  list(): void {
    this.lines.push('LIST')
  }
}

// A Hypercore stand-in with JSON values, as history cores and outboxes use:
// in memory, copied in and out as replication would.
export class FakeLog<T> extends EventEmitter {
  values: string[]

  constructor() {
    super()
    this.values = []
  }

  get length(): number {
    return this.values.length
  }

  async append(value: T): Promise<void> {
    this.values.push(JSON.stringify(value))
    this.emit('append')
  }

  async get(index: number): Promise<T> {
    return JSON.parse(this.values[index])
  }
}

// Let pending appends and the reads they lead to settle.
export function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10))
}

// Hypercores in memory, shared by every `FakeStore` made with the same
// `cores` map, as if replication were instant. A test can make a read fail
// (`failGets`) or roll a log back (`truncate`).
export class FakeCore extends EventEmitter {
  key: Uint8Array
  // Null where cleared.
  blocks: (Uint8Array | null)[]
  failGets: number
  purged: boolean
  peers: { remoteContiguousLength: number; remoteBitfield: { get(i: number): boolean } }[]

  constructor(key: Uint8Array) {
    super()
    this.key = key
    this.blocks = []
    this.failGets = 0
    this.purged = false
    this.peers = []
  }

  get length(): number {
    return this.blocks.length
  }

  get byteLength(): number {
    return this.blocks.reduce((n, b) => n + (b?.byteLength ?? 0), 0)
  }

  get contiguousLength(): number {
    return this.length
  }

  ready(): Promise<void> {
    return Promise.resolve()
  }

  append(block: Uint8Array): Promise<{ length: number }> {
    this.blocks.push(block)
    this.emit('append')
    return Promise.resolve({ length: this.blocks.length })
  }

  // One that isn't here is waited for as long as asked, as over a link.
  async get(
    index: number,
    opts: { wait?: boolean; timeout?: number } = {}
  ): Promise<Uint8Array | null> {
    if (opts.wait === false) return this.blocks[index]
    if (this.failGets > 0) {
      this.failGets--
      throw new Error('REQUEST_TIMEOUT')
    }
    if (this.blocks[index] === null) {
      await new Promise((resolve) => setTimeout(resolve, opts.timeout))
      if (this.blocks[index] === null) throw new Error('REQUEST_TIMEOUT')
    }
    return this.blocks[index]
  }

  clear(start: number, end: number): Promise<void> {
    this.blocks.fill(null, start, end)
    return Promise.resolve()
  }

  truncate(length: number): void {
    this.blocks.length = length
  }

  download(): { destroy(): void } {
    return { destroy() {} }
  }

  replicate(): void {}

  purge(): Promise<void> {
    this.purged = true
    this.blocks = []
    return Promise.resolve()
  }

  close(): Promise<void> {
    return Promise.resolve()
  }
}

// One device's store: its named cores are its own, a core by key is
// whoever's has it.
export class FakeStore {
  device: string
  cores: Map<string, FakeCore>

  constructor(device: string, cores: Map<string, FakeCore> = new Map()) {
    this.device = device
    this.cores = cores
  }

  get(opts: { name?: string; key?: Uint8Array }): FakeCore {
    const key = opts.key ?? nameKey(this.device + '/' + opts.name)
    const id = toHex(key)
    let core = this.cores.get(id)
    if (core === undefined) {
      core = new FakeCore(key)
      this.cores.set(id, core)
    }
    return core
  }
}

function nameKey(name: string): Uint8Array {
  const key = new Uint8Array(32)
  for (let i = 0; i < name.length; i++) key[i % 32] = (key[i % 32] * 31 + name.charCodeAt(i)) & 255
  return key
}

function toHex(key: Uint8Array): string {
  return Array.from(key, (b) => b.toString(16).padStart(2, '0')).join('')
}
