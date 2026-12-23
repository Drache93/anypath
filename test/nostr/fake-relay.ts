import EventEmitter from 'bare-events'
import * as pure from 'nostr-tools/pure'
import type { Event } from 'nostr-tools/pure'
import type { Filter } from 'nostr-tools/filter'

// A relay in memory: NIP-01 (EVENT, REQ, CLOSE, OK, EOSE, CLOSED) and NIP-42
// auth, which it requires before serving anyone their gift wraps. Frames go
// out on the next tick, as over a network.
export default class FakeRelay {
  url: string
  events: Event[]
  // Ephemeral events that passed through, for tests to look at.
  ephemeral: Event[]
  sockets: FakeSocket[]
  // Refuse every EVENT with this reason, as a full or hostile relay would.
  refuse: string | null
  // Answer with this many at most, the newest, as if that were all.
  most: number
  // Serve and take nothing before auth.
  private: boolean

  constructor(url = 'wss://relay.test') {
    this.url = url
    this.events = []
    this.ephemeral = []
    this.sockets = []
    this.refuse = null
    this.most = Infinity
    this.private = false
  }

  connect(): FakeSocket {
    const socket = new FakeSocket(this)
    this.sockets.push(socket)
    socket._challenge = 'c' + this.sockets.length
    socket._push(['AUTH', socket._challenge])
    return socket
  }

  // Store and fan out an event as if a client had published it. Ephemeral
  // kinds (20000 to 29999) are fanned out only, never stored.
  inject(event: Event): void {
    if (event.kind >= 20000 && event.kind < 30000) this.ephemeral.push(event)
    else {
      // Addressable kinds: only the newest under a key and `d` tag, by date
      // and then the lower id (NIP-01).
      const old = this.events.find((e) => event.kind >= 30000 && sameAddress(e, event))
      if (old !== undefined) {
        if (!newer(event, old)) return
        this.events.splice(this.events.indexOf(old), 1)
      }
      this.events.push(event)
    }
    for (const socket of this.sockets) socket._fanout(event)
  }

  frames(type: string): unknown[][] {
    return this.sockets.flatMap((s) => s.received.filter((f) => f[0] === type))
  }
}

export class FakeSocket extends EventEmitter {
  relay: FakeRelay
  received: unknown[][]
  closed: boolean
  authed: string | null

  _challenge: string
  _subs: Map<string, Filter>

  constructor(relay: FakeRelay) {
    super()
    this.relay = relay
    this.received = []
    this.closed = false
    this.authed = null
    this._challenge = ''
    this._subs = new Map()
  }

  write(data: string): boolean {
    const msg = JSON.parse(data)
    this.received.push(msg)
    this._onmessage(msg)
    return true
  }

  end(): this {
    this.destroy()
    return this
  }

  destroy(): void {
    if (this.closed) return
    this.closed = true
    this.relay.sockets = this.relay.sockets.filter((s) => s !== this)
    queueMicrotask(() => this.emit('close'))
  }

  // Send the client a raw frame, well formed or not.
  raw(frame: string): void {
    queueMicrotask(() => {
      if (!this.closed) this.emit('data', frame)
    })
  }

  _push(msg: unknown): void {
    this.raw(JSON.stringify(msg))
  }

  _onmessage([type, ...rest]: any[]): void {
    if (type === 'AUTH') {
      const event = rest[0] as Event
      const tag = (name: string) => event.tags.find((t) => t[0] === name)?.[1]
      const ok =
        event.kind === 22242 &&
        pure.verifyEvent(event) &&
        tag('challenge') === this._challenge &&
        tag('relay') === this.relay.url
      if (ok) this.authed = event.pubkey
      this._push(['OK', event.id, ok, ok ? '' : 'auth-required: bad auth'])
      return
    }

    if (type === 'EVENT') {
      const event = rest[0] as Event
      if (this.relay.private && this.authed === null) {
        this._push(['OK', event.id, false, 'auth-required: members only'])
        return
      }
      if (this.relay.refuse !== null) {
        this._push(['OK', event.id, false, this.relay.refuse])
        return
      }
      const ok = pure.verifyEvent(event)
      this._push(['OK', event.id, ok, ok ? '' : 'invalid: bad signature'])
      if (ok) this.relay.inject(event)
      return
    }

    if (type === 'REQ') {
      const [id, filter] = rest as [string, Filter]
      const wraps = filter.kinds?.includes(1059)
      if (wraps && (this.authed === null || !filter['#p']?.every((p) => p === this.authed))) {
        this._push(['CLOSED', id, 'auth-required: gift wraps are for their recipient'])
        return
      }
      if (this.relay.private && this.authed === null) {
        this._push(['CLOSED', id, 'auth-required: members only'])
        return
      }
      this._subs.set(id, filter)
      let stored = this.relay.events.filter((event) => matches(event, filter))
      if (stored.length > this.relay.most) {
        stored = stored.sort((a, b) => b.created_at - a.created_at).slice(0, this.relay.most)
      }
      for (const event of stored) this._push(['EVENT', id, event])
      this._push(['EOSE', id])
      return
    }

    if (type === 'CLOSE') this._subs.delete(rest[0])
  }

  _fanout(event: Event): void {
    for (const [id, filter] of this._subs) {
      if (matches(event, filter)) this._push(['EVENT', id, event])
    }
  }
}

function matches(event: Event, filter: Filter): boolean {
  if (filter.kinds && !filter.kinds.includes(event.kind)) return false
  if (filter.since !== undefined && event.created_at < filter.since) return false
  if (filter.until !== undefined && event.created_at > filter.until) return false
  if (filter.authors && !filter.authors.includes(event.pubkey)) return false
  const p = filter['#p']
  if (p && !event.tags.some((t) => t[0] === 'p' && p.includes(t[1]))) return false
  const g = filter['#g']
  if (g && !event.tags.some((t) => t[0] === 'g' && g.includes(t[1]))) return false
  return true
}

function sameAddress(a: Event, b: Event): boolean {
  const d = (e: Event) => e.tags.find((t) => t[0] === 'd')?.[1]
  return a.kind === b.kind && a.pubkey === b.pubkey && d(a) === d(b)
}

function newer(a: Event, b: Event): boolean {
  return a.created_at === b.created_at ? a.id < b.id : a.created_at > b.created_at
}
