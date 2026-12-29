import EventEmitter from 'bare-events'
import b4a from 'b4a'
import type {
  Carrier,
  Caps,
  CarrierState,
  Incoming,
  Outgoing,
  Peer,
  Reach,
  Seen,
  Sent
} from './lib/types.ts'

export interface Option {
  carrier: string
  reach: Reach
  caps: Caps
}

export interface CarrierInfo {
  name: string
  state: CarrierState
  live: boolean
  enabled: boolean
  caps: Caps
  peers: number
}

// One entry per someone, across carriers: the app says which addresses are
// the same someone with `identify`.
export interface PeerInfo {
  id: string
  name: string | null
  // The carrier that would reach them first, if any can.
  best: string | null
  reach: Reach
  // Most recently heard, on any carrier.
  since: number
  via: Seen[]
}

export interface AnyPathOptions {
  // Order to try carriers in; carriers not named come after, as passed.
  prefer?: string[]
  // Carriers to start turned off, such as sound in a meeting.
  disabled?: string[]
  // Which someone an address belongs to, or null for a stranger.
  identify?: (carrier: string, address: string) => string | null
  // The same message on the same network, from the same sender to the same
  // place, this close in time, is one: heard here and found in another
  // device's history, it's emitted once. Said twice, as a line that comes
  // again in a paste, it's emitted twice. Default 2 minutes.
  window?: number
  now?: () => number
}

const RANK: Record<Reach, number> = { now: 0, maybe: 1, no: 2 }

// Every way this device can reach someone: which are up, what each can do,
// and which to use for a message. One message goes over one carrier; the
// caller names it or takes the best, and chooses what to do if it fails.
//
// Events: update (any carrier's state or peers changed), sent (Sent),
// message (Incoming), connection (conn, { via, caps }) for replication:
// what goes over it is the app's choice.
export default class AnyPath extends EventEmitter {
  carriers: Carrier[]
  identify: (carrier: string, address: string) => string | null
  window: number
  now: () => number

  _disabled: Set<string>
  // Messages lately emitted: how many alike, and how many of them each carrier
  // has brought.
  _recent: { key: string; at: number; emitted: number; from: Map<Carrier, number> }[]
  _prefer: string[]
  _listeners: Map<Carrier, [string, (...args: any[]) => void][]>

  constructor(carriers: Carrier[], opts: AnyPathOptions = {}) {
    super()

    this._prefer = opts.prefer ?? []
    this.carriers = [...carriers].sort((a, b) => this._rank(a) - this._rank(b))
    this.identify = opts.identify ?? (() => null)
    this.window = opts.window ?? 2 * 60 * 1000
    this.now = opts.now ?? Date.now

    this._disabled = new Set(opts.disabled)
    this._recent = []

    this._listeners = new Map()
    for (const carrier of this.carriers) this._listen(carrier)
  }

  // A carrier that came later, such as another device's once it's linked
  // (a RemoteCarrier). It goes last in preferred order unless `prefer`
  // named it.
  add(carrier: Carrier): void {
    this.carriers.push(carrier)
    this.carriers.sort((a, b) => this._rank(a) - this._rank(b))
    this._listen(carrier)
    this.emit('update')
  }

  remove(name: string): void {
    const carrier = this.get(name)
    if (carrier === null) return
    this.carriers = this.carriers.filter((c) => c !== carrier)
    for (const [event, fn] of this._listeners.get(carrier)!) carrier.off(event, fn)
    this._listeners.delete(carrier)
    this.emit('update')
  }

  _listen(carrier: Carrier): void {
    const listeners: [string, (...args: any[]) => void][] = [
      ['update', () => this.emit('update')],
      ['sent', (sent) => this.emit('sent', sent)],
      ['message', (msg) => this._message(msg as Incoming, carrier)],
      [
        'connection',
        (conn, info) => {
          if (this.enabled(carrier.name)) this.emit('connection', conn, info)
        }
      ]
    ]
    for (const [event, fn] of listeners) carrier.on(event, fn)
    this._listeners.set(carrier, listeners)
  }

  _rank(carrier: Carrier): number {
    const i = this._prefer.indexOf(carrier.name)
    return i === -1 ? this._prefer.length : i
  }

  get(name: string): Carrier | null {
    return this.carriers.find((c) => c.name === name) ?? null
  }

  // Turn a carrier on or off without removing it. A carrier turned off is
  // offered for nothing and is never the route; its peers are still listed.
  enable(name: string, on: boolean): void {
    if (on) this._disabled.delete(name)
    else this._disabled.add(name)
    this.emit('update')
  }

  enabled(name: string): boolean {
    return !this._disabled.has(name)
  }

  // Every carrier, as the app shows them.
  list(): CarrierInfo[] {
    return this.carriers.map((c) => ({
      name: c.name,
      state: c.state,
      live: c.live(),
      enabled: this.enabled(c.name),
      caps: c.caps,
      peers: c.peers().length
    }))
  }

  // The carriers that could take a message to `peer`, best first: those
  // that reach them now, then those that might, each in preferred order.
  // `size` leaves out carriers whose messages are too short.
  // `data`: only carriers that carry data for the app. `file`: only those that
  // take a file this long as a message.
  options(peer: Peer, opts: { size?: number; data?: boolean; file?: number } = {}): Option[] {
    const size = opts.size ?? 0
    const options: Option[] = []
    for (const carrier of this.carriers) {
      if (!this.enabled(carrier.name)) continue
      if (carrier.caps.text < size || carrier.caps.text === 0) continue
      if (opts.data === true && !carrier.caps.data) continue
      if (opts.file !== undefined && (carrier.caps.attached ?? 0) < opts.file) continue
      const reach = carrier.reaches(peer)
      if (reach !== 'no') options.push({ carrier: carrier.name, reach, caps: carrier.caps })
    }
    // Stable, so preferred order holds within each reach.
    return options.sort((a, b) => RANK[a.reach] - RANK[b.reach])
  }

  // The first carrier that is up to reach anyone, else the last one: where a
  // message goes when no option fits, so it fails there with a reason. Null
  // with every carrier turned off.
  route(): string | null {
    const on = this.carriers.filter((c) => this.enabled(c.name))
    return (on.find((c) => c.live()) ?? on.at(-1))?.name ?? null
  }

  // Send over `via`, or the best option, or the route. The result carries
  // the remaining options in `next`.
  send(peer: Peer, out: Outgoing, opts: { via?: string } = {}): Sent {
    // Data and files go only where a carrier carries them, never as an empty
    // line.
    const data = out.data ?? null
    const file = out.file?.data.byteLength
    const size = b4a.byteLength(data === null ? out.text : data.type + data.body)
    const options = this.options(peer, { size, data: data !== null, file })
    const via =
      opts.via ?? options[0]?.carrier ?? (data === null && file === undefined ? this.route() : null)
    if (via === null) return noCarrier()
    const sent = this.get(via)!.send(peer, out)
    sent.next = options.map((o) => o.carrier).filter((name) => name !== via)
    return sent
  }

  // Once per message: the same one again, as when it's in another device's
  // history too, is dropped. Only exact copies, never a guess: the same words
  // from one carrier again were said again, unless the message has an id.
  _message(msg: Incoming, carrier: Carrier): void {
    const at = msg.at ?? this.now()
    const key = JSON.stringify([
      msg.via,
      msg.from,
      msg.to ?? null,
      msg.text,
      msg.action ?? null,
      msg.id ?? null,
      msg.data?.type ?? null,
      msg.data?.body ?? null
    ])
    this._recent = this._recent.filter((r) => Math.abs(this.now() - r.at) <= this.window * 2)
    const known = this._recent.find((r) => r.key === key && Math.abs(r.at - at) <= this.window)
    if (known === undefined) {
      this._recent.push({ key, at, emitted: 1, from: new Map([[carrier, 1]]) })
    } else {
      if (msg.id !== undefined) return
      const brought = (known.from.get(carrier) ?? 0) + 1
      known.from.set(carrier, brought)
      if (brought <= known.emitted) return
      known.emitted = brought
    }
    this.emit('message', msg)
  }

  // Everyone any carrier sees, one entry per someone, most recently heard
  // first.
  peers(): PeerInfo[] {
    const byId = new Map<string, PeerInfo>()

    for (const carrier of this.carriers) {
      const enabled = this.enabled(carrier.name)
      for (const seen of carrier.peers()) {
        const id = this.identify(seen.carrier, seen.address) ?? seen.carrier + ':' + seen.address
        let info = byId.get(id)
        if (info === undefined) {
          info = { id, name: null, best: null, reach: 'no', since: Infinity, via: [] }
          byId.set(id, info)
        }
        info.via.push(seen)
        info.name ??= seen.name
        info.since = Math.min(info.since, seen.since)
        // Carriers come in preferred order, so the first best reach wins.
        if (enabled && RANK[seen.reach] < RANK[info.reach]) {
          info.reach = seen.reach
          info.best = seen.carrier
        }
      }
    }

    return [...byId.values()].sort((a, b) => a.since - b.since)
  }
}

function noCarrier(): Sent {
  return {
    id: 0,
    via: null,
    state: 'failed',
    reason: 'NO_CARRIER',
    address: null,
    as: 'native',
    next: []
  }
}

export type * from './lib/types.ts'
