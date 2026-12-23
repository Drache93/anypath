import EventEmitter from 'bare-events'
import b4a from 'b4a'
import c from 'compact-encoding'
import muxer from './mux.ts'
import type { Caps, CarrierState, Incoming, Outgoing, Peer, Reach, Seen, Sent } from './types.ts'

export type Mode = 'text' | 'replicate'

// The slice of a swarm this uses: Hyperswarm, or ble-swarm, which is shaped
// like it. Each connection is an encrypted stream that knows the key of the
// other end.
export interface Swarm extends EventEmitter {
  state?: string
}

export interface StreamOptions {
  name: string
  // What this swarm can do with both modes on; modes left out take theirs
  // away.
  caps: Caps
  // Short messages, replication, or both (the default): one stream per peer
  // carries either.
  modes?: Mode[]
  // How long a message waits for its answer before it has failed, in ms.
  timeout?: number
}

interface Connection extends EventEmitter {
  remotePublicKey: Uint8Array
}

interface Link {
  conn: Connection
  text: { send(m: Wire): boolean } | null
}

type State = ReturnType<typeof c.state>

interface Wire {
  id: number
  text: string
  action: string
}

// Room in a message for its id, the two lengths and an action's name.
const OVERHEAD = 128

// A message nobody has answered in this long has failed: they may have
// stopped reading without hanging up.
const TIMEOUT = 30_000

// A message: its id, for the answer that says it arrived, its text, and the
// action it was, or ''. `max` is the longest text, in bytes: a bigger one is
// refused before it is read, and refusing it closes the connection, as does
// anything that doesn't decode.
function wire(max: number) {
  return {
    preencode: WIRE.preencode,
    encode: WIRE.encode,
    decode(state: State): Wire {
      if (state.end - state.start > max + OVERHEAD) throw new Error('Message too big')
      const m = WIRE.decode(state)
      if (b4a.byteLength(m.text) > max) throw new Error('Message too big')
      return m
    }
  }
}

const WIRE = {
  preencode(state: State, m: Wire) {
    c.uint.preencode(state, m.id)
    c.string.preencode(state, m.text)
    c.string.preencode(state, m.action)
  },
  encode(state: State, m: Wire) {
    c.uint.encode(state, m.id)
    c.string.encode(state, m.text)
    c.string.encode(state, m.action)
  },
  decode(state: State): Wire {
    return {
      id: c.uint.decode(state),
      text: c.string.decode(state),
      action: c.string.decode(state)
    }
  }
}

// Swarm states as carrier states. ble-swarm's `starting` is connecting; a
// swarm with no state, as Hyperswarm, is on.
const STATES: Record<string, CarrierState> = {
  unsupported: 'unsupported',
  unauthorized: 'unauthorized',
  off: 'off',
  starting: 'connecting',
  waiting: 'waiting',
  on: 'on'
}

// A carrier over a swarm of encrypted streams. A peer's addresses are public
// keys, hex. It reaches whoever is connected now.
//
// Messages go on their own protomux channel, so the same connection can
// carry replication too: each connection is handed out as `connection` for
// the app to replicate whatever it likes over. A message is `delivered` once
// the other end answers that it has it.
//
// Events: update, sent (Sent), message (Incoming), connection (conn, { via,
// caps }), warning (err) when a peer was dropped over what it sent.
export default class StreamCarrier extends EventEmitter {
  name: string
  caps: Caps
  swarm: Swarm
  modes: Mode[]
  timeout: number

  _links: Map<string, Link[]>
  _pending: Map<number, { sent: Sent; link: Link; timer: ReturnType<typeof setTimeout> }>

  constructor(swarm: Swarm, opts: StreamOptions) {
    super()

    this.name = opts.name
    this.swarm = swarm
    this.modes = opts.modes ?? ['text', 'replicate']
    this.timeout = opts.timeout ?? TIMEOUT

    const text = this.modes.includes('text')
    const replicate = this.modes.includes('replicate')
    this.caps = {
      ...opts.caps,
      text: text ? opts.caps.text : 0,
      proves: text ? opts.caps.proves : null,
      data: false,
      replicate,
      files: replicate ? opts.caps.files : text ? opts.caps.text : 0
    }

    this._links = new Map()
    this._pending = new Map()

    swarm.on('connection', (conn) => this._onconnection(conn as Connection))
    swarm.on('update', () => this.emit('update'))
  }

  get state(): CarrierState {
    return this.swarm.state === undefined ? 'on' : STATES[this.swarm.state]
  }

  live(): boolean {
    return this._links.size > 0
  }

  reaches(peer: Peer): Reach {
    return this._link(peer) === null ? 'no' : 'now'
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

    if (b4a.byteLength(out.text) > this.caps.text) {
      sent.state = 'failed'
      sent.reason = 'TOO_LONG'
      return sent
    }

    const found = this._link(peer)
    if (found === null) {
      sent.state = 'failed'
      sent.reason = 'NOT_CONNECTED'
      return sent
    }

    sent.id = randomId()
    sent.address = found.key
    const timer = setTimeout(() => this._fail(sent.id, 'TIMEOUT'), this.timeout)
    this._pending.set(sent.id, { sent, link: found.link, timer })
    found.link.text!.send({ id: sent.id, text: out.text, action: out.action ?? '' })
    return sent
  }

  // Everyone connected now.
  peers(): Seen[] {
    return [...this._links.keys()].map((key) => ({
      carrier: this.name,
      address: key,
      name: null,
      since: 0,
      reach: 'now' as const,
      detail: {}
    }))
  }

  // The newest connection to any of a peer's keys.
  _link(peer: Peer): { key: string; link: Link } | null {
    for (const key of peer.addresses[this.name] ?? []) {
      const links = this._links.get(key)
      if (links !== undefined) return { key, link: links.at(-1)! }
    }
    return null
  }

  _onconnection(conn: Connection): void {
    const key = b4a.toString(conn.remotePublicKey, 'hex')
    const link: Link = { conn, text: null }
    // A peer sending what we refuse is hung up on, which errors the
    // connection: that's theirs to lose, not ours to throw. Said, as it may be
    // a fault of ours.
    conn.on('error', (err: any) => {
      if (err.cause) this.emit('warning', err)
    })
    // Before the app has it, whatever goes over it.
    const mux = muxer(conn)

    if (this.modes.includes('text')) {
      const channel = mux.createChannel({ protocol: 'anypath/text' })
      link.text = channel.addMessage({
        encoding: wire(this.caps.text),
        onmessage: (m: Wire) => {
          answer.send(m.id)
          // The Noise handshake proved the key at the other end.
          const msg: Incoming = {
            via: this.name,
            from: key,
            text: m.text,
            proof: { kind: 'key', key }
          }
          if (m.action !== '') msg.action = m.action
          this.emit('message', msg)
        }
      })
      const answer = channel.addMessage({
        encoding: c.uint,
        onmessage: (id: number) => this._ondelivered(id)
      })
      channel.open()
    }

    const links = this._links.get(key) ?? []
    links.push(link)
    this._links.set(key, links)
    conn.on('close', () => this._onclose(key, link))

    this.emit('update')
    if (this.caps.replicate) this.emit('connection', conn, { via: this.name, caps: this.caps })
  }

  _ondelivered(id: number): void {
    const pending = this._pending.get(id)
    if (pending === undefined) return

    clearTimeout(pending.timer)
    this._pending.delete(id)
    pending.sent.state = 'delivered'
    this.emit('sent', pending.sent)
  }

  _fail(id: number, reason: string): void {
    const pending = this._pending.get(id)!
    clearTimeout(pending.timer)
    this._pending.delete(id)
    pending.sent.state = 'failed'
    pending.sent.reason = reason
    this.emit('sent', pending.sent)
  }

  _onclose(key: string, link: Link): void {
    const links = this._links.get(key)!.filter((l) => l !== link)
    if (links.length > 0) this._links.set(key, links)
    else this._links.delete(key)

    for (const [id, pending] of this._pending) {
      if (pending.link === link) this._fail(id, 'CLOSED')
    }

    this.emit('update')
  }
}

// 32 bits, never zero, as LoRa's: to match answers, not a secret.
function randomId(): number {
  return (Math.random() * 0x100000000) >>> 0 || 1
}
