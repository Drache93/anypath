import '#nostr-globals'
import EventEmitter from 'bare-events'
import b4a from 'b4a'
import NtfyCarrier from './ntfy.ts'
import { getPublicKey } from 'nostr-tools/pure'
import { MAX_PLAINTEXT, send as push } from './push.ts'
import { compose, open, seal, unwrap, wrap } from './seal.ts'
import type { Ntfy, NtfyState } from './ntfy.ts'
import type { Post } from './push.ts'
import type { NtfyWay } from './ways.ts'
import type { Caps, CarrierState, Incoming, Outgoing, Peer, Reach, Seen, Sent } from './types.ts'

const CAPS: Caps = {
  // What fits in a push. A topic takes about half: a message that doesn't
  // fit once sealed fails with `TOO_LONG`.
  text: 2282,
  direct: true,
  broadcast: false,
  replicate: false,
  files: 2282,
  reactions: 'text',
  replies: 'text',
  // The server taking it says nothing about the recipient reading it.
  receipts: null,
  throughput: 4096,
  range: 'internet',
  private: true,
  proves: 'key',
  data: true
}

// What ntfy takes as one message.
const MAX_TOPIC = 4096
const MINUTE = 60_000
// How long a push server keeps a message for a phone that's off.
const TTL = 24 * 60 * MINUTE
// Message ids remembered to drop repeats.
const KEEP = 1000

// What the app saves between runs and hands back, as `toJSON()` gives it.
export interface PrivateNtfyState {
  ntfy: NtfyState
  // The ids of messages taken, oldest first.
  seen: string[]
}

export interface PrivateNtfyOptions {
  name?: string
  now?: () => number
  // The topic we follow, by its URL: where others write to us. Without one
  // messages only come in through `take`.
  inbox?: string
  // How to reach someone, by their key, or null for a stranger.
  way?: (key: string) => NtfyWay | null
  // Messages a minute let in from strangers, all together.
  strangerLimit?: number
  state?: PrivateNtfyState
}

// Private messages between two ends that hold each other's keys, over ntfy:
// sealed to the reader and signed by the writer, so the server sees that
// something was sent, not what, nor by whom. A peer's addresses are hex public
// keys, and `way` says how each is reached: posted to a topic they follow, or
// pushed to their push app, which wakes a phone whose app is closed.
//
// Its own keys are Nostr keys and the format is NIP-17's, but no relay is
// involved. The app gives it `ntfy`, as NtfyCarrier takes, and `post`, a fetch
// for pushes.
//
// `at` on what comes in is when the writer signed it, so an app that acts on
// messages can refuse old ones: a server could hold one back, or send it again
// long after. It's by the writer's clock, and left as it is even if it's later
// than now: that means one of the two clocks is wrong, and its age is unknown.
//
// Events: update, sent (Sent), message (Incoming).
export default class PrivateNtfyCarrier extends EventEmitter {
  name: string
  caps: Caps
  now: () => number
  ntfy: Ntfy
  post: Post
  way: (key: string) => NtfyWay | null
  strangerLimit: number
  publicKey: string

  _secret: Uint8Array
  _inbox: NtfyCarrier
  _seen: Set<string>
  _senders: Map<string, number>
  _strangers: number[]
  _nextId: number

  constructor(secret: Uint8Array, ntfy: Ntfy, post: Post, opts: PrivateNtfyOptions = {}) {
    super()

    this.name = opts.name ?? 'ntfy-private'
    this.caps = CAPS
    this.now = opts.now ?? Date.now
    this.ntfy = ntfy
    this.post = post
    this.way = opts.way ?? (() => null)
    this.strangerLimit = opts.strangerLimit ?? 10
    this.publicKey = getPublicKey(secret)

    this._secret = secret
    // Its own, so the wraps are never taken for a topic's messages.
    this._inbox = new NtfyCarrier(ntfy, { now: this.now, state: opts.state?.ntfy })
    this._seen = new Set(opts.state?.seen)
    this._senders = new Map()
    this._strangers = []
    this._nextId = 1

    this._inbox.on('update', () => this.emit('update'))
    this._inbox.on('message', (msg: any) => this._onwrap(msg.text))
    if (opts.inbox !== undefined) this._inbox.follow(opts.inbox)
  }

  get state(): CarrierState {
    return this._inbox.state
  }

  // Follow the inbox again after a drop, for everything since.
  reconnect(server: string): void {
    this._inbox.reconnect(server)
  }

  // How far the inbox server's clock is ahead of ours, in ms.
  skew(server: string): number {
    return this._inbox.skew(server)
  }

  // Stop following the inbox.
  close(): void {
    for (const { address } of this._inbox.peers()) this._inbox.unfollow(address)
  }

  live(): boolean {
    return this._inbox.live()
  }

  // Sending needs no subscription, so `maybe` without one.
  reaches(peer: Peer): Reach {
    const key = (peer.addresses[this.name] ?? [])[0]
    if (key === undefined || this.way(key) === null) return 'no'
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
    const key = (peer.addresses[this.name] ?? [])[0]
    if (key === undefined) return fail(sent, 'NO_KEY')
    const way = this.way(key)
    if (way === null) return fail(sent, 'NO_WAY')

    sent.address = key
    const at = Math.floor(this.now() / 1000)
    const body = this._sealed(key, way, out, at)
    if (body === null) return fail(sent, 'TOO_LONG')
    sent.ref = compose(this._secret, key, said(out), at).id

    this._deliver(way, body).then(
      (reason) => this._settle(sent, reason),
      () => this._settle(sent, 'NTFY_UNREACHABLE')
    )
    return sent
  }

  // Whether a message to `key` fits in one, which depends on how it's reached
  // and on what the text is made of and what goes beside it.
  fits(key: string, text: string, beside: Pick<Outgoing, 'choices' | 'source'> = {}): boolean {
    const way = this.way(key)
    const at = Math.floor(this.now() / 1000)
    return way !== null && this._sealed(key, way, { text, ...beside }, at) !== null
  }

  // A sealed message that came some other way: what a phone's push receiver
  // was given while the app was closed, say.
  take(sealed: unknown): void {
    const note = open(this._secret, sealed)
    if (note === null || note.from === this.publicKey) return
    // It may come both by push and in the inbox, or be sent again.
    if (this._seen.has(note.id)) return
    if (this.way(note.from) === null && !this._stranger()) return
    this._remember(note.id)

    if (this.way(note.from) !== null) this._senders.set(note.from, this.now())
    const incoming: Incoming = {
      via: this.name,
      from: note.from,
      text: note.text,
      id: note.id,
      at: note.at * 1000,
      direct: true,
      proof: { kind: 'key', key: note.from }
    }
    if (note.data !== undefined) incoming.data = note.data
    if (note.answering !== undefined) incoming.answering = note.answering
    if (note.choices !== undefined) incoming.choices = note.choices
    if (note.source !== undefined) incoming.source = note.source
    this.emit('message', incoming)
    this.emit('update')
  }

  // Everyone we know who wrote to us since we started.
  peers(): Seen[] {
    const seen: Seen[] = []
    for (const [address, at] of this._senders) {
      seen.push({
        carrier: this.name,
        address,
        name: null,
        since: this.now() - at,
        reach: this.reaches({ channel: false, addresses: { [this.name]: [address] } }),
        detail: {}
      })
    }
    return seen
  }

  toJSON(): PrivateNtfyState {
    return { ntfy: this._inbox.toJSON(), seen: [...this._seen] }
  }

  // The message as it's sent, or null if it doesn't fit.
  _sealed(key: string, way: NtfyWay, out: Outgoing, at: number): string | null {
    const { text, data } = said(out)
    const size = b4a.byteLength(data === undefined ? text : data.type + data.body)
    if (size > this.caps.text) return null
    const sealed = seal(this._secret, key, said(out), at)
    const body = JSON.stringify('topic' in way ? wrap(sealed, key, at) : sealed)
    return b4a.byteLength(body) > ('topic' in way ? MAX_TOPIC : MAX_PLAINTEXT) ? null : body
  }

  // Null once the server has it, else why not.
  async _deliver(way: NtfyWay, body: string): Promise<string | null> {
    if ('topic' in way) {
      const { status } = await this.ntfy.publish(way.topic, body)
      return status >= 200 && status < 300 ? null : 'NTFY_' + status
    }
    const outcome = await push(this.post, way.push, way.vapid, b4a.from(body), {
      now: this.now(),
      ttl: TTL,
      urgency: 'high'
    })
    if (outcome.result === 'sent') return null
    return outcome.result === 'gone' ? 'PUSH_GONE' : 'NTFY_' + outcome.status
  }

  _settle(sent: Sent, reason: string | null): void {
    sent.state = reason === null ? 'sent' : 'failed'
    sent.reason = reason
    this.emit('sent', sent)
  }

  _onwrap(text: string): void {
    let event
    try {
      event = JSON.parse(text)
    } catch {
      return // something else posted to the topic
    }
    this.take(unwrap(this._secret, event))
  }

  // Whether a stranger's message fits this minute's allowance.
  _stranger(): boolean {
    const now = this.now()
    this._strangers = this._strangers.filter((at) => now - at < MINUTE)
    if (this._strangers.length >= this.strangerLimit) return false
    this._strangers.push(now)
    return true
  }

  _remember(id: string): void {
    this._seen.add(id)
    if (this._seen.size > KEEP) this._seen.delete(this._seen.values().next().value!)
  }
}

// The words it goes out as: an action the way chat clients write one.
function said(out: Outgoing): Outgoing {
  return out.action === undefined ? out : { ...out, text: '/me ' + out.action }
}

function fail(sent: Sent, reason: string): Sent {
  sent.state = 'failed'
  sent.reason = reason
  return sent
}
