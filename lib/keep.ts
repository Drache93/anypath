import EventEmitter from 'bare-events'

// What of a client is kept: the events it emits, the methods a follower may
// call, and the properties every entry carries. Event arguments and method
// arguments must survive JSON, since entries go through a log.
export interface Spec {
  events: string[]
  methods: string[]
  props: string[]
}

// One thing the kept client did: an event, with when it happened and the
// client's properties just after. `name` is null for properties alone, as
// when a client is attached.
export interface KeptEntry {
  at: number
  name: string | null
  args: unknown[]
  props: Record<string, unknown>
}

// A follower asking the kept client to do something.
export interface Call {
  method: string
  args: unknown[]
}

// What anypath's IRC carrier needs of an IRC client (the `Irc` slice).
export const IRC: Spec = {
  events: ['ready', 'names', 'join', 'part', 'quit', 'rename', 'message', 'close'],
  methods: ['privmsg', 'action'],
  props: ['ready', 'nick']
}

// On an always-on device: holds a client (an IRC connection, say) and says
// everything it does as entries, for the app to append to a log its other
// devices replicate. That log is the history: a device that was away reads
// it from where it stopped, and misses nothing the client saw.
//
// Events: entry (KeptEntry).
export class Keeper extends EventEmitter {
  spec: Spec
  client: EventEmitter | null
  now: () => number

  _off: (() => void) | null

  constructor(spec: Spec, opts: { now?: () => number } = {}) {
    super()
    this.spec = spec
    this.client = null
    this.now = opts.now ?? Date.now

    this._off = null
  }

  // Keep this client, letting go of the one before (after a reconnect).
  attach(client: EventEmitter): void {
    this.detach()
    this.client = client

    const listeners = this.spec.events.map((name) => {
      const fn = (...args: unknown[]) => this._entry(name, args)
      client.on(name, fn)
      return [name, fn] as const
    })
    this._off = () => {
      for (const [name, fn] of listeners) client.off(name, fn)
    }

    this._entry(null, [])
  }

  detach(): void {
    if (this._off === null) return
    this._off()
    this._off = null
    this.client = null
  }

  // Do what a follower asked. Calls come from another device, so only the
  // methods in the spec run. False if it can't run: not in the spec, or no
  // client attached.
  call(call: Call): boolean {
    if (this.client === null) return false
    if (!this.spec.methods.includes(call.method)) return false
    if (!Array.isArray(call.args)) return false
    const client = this.client as unknown as Record<string, (...args: unknown[]) => unknown>
    client[call.method](...call.args)
    return true
  }

  _entry(name: string | null, args: unknown[]): void {
    const client = this.client as unknown as Record<string, unknown>
    const props: Record<string, unknown> = {}
    for (const prop of this.spec.props) props[prop] = client[prop]
    this.emit('entry', { at: this.now(), name, args, props })
  }
}

// On another device: stands in for the kept client. It has the spec's
// methods, which go to `call` for the app to pass to the keeper, and it
// emits the keeper's events as the app applies its entries, in order. While
// an entry is applied, `at` is when it happened, so a device catching up can
// date what it missed.
export class Kept extends EventEmitter {
  [key: string]: any
  spec: Spec
  at: number | null
  applied: number

  constructor(spec: Spec, call: (call: Call) => void) {
    super()
    this.spec = spec
    this.at = null
    this.applied = 0

    for (const prop of spec.props) this[prop] = undefined
    for (const method of spec.methods) {
      this[method] = (...args: unknown[]) => call({ method, args })
    }
  }

  apply(entry: KeptEntry): void {
    for (const prop of this.spec.props) this[prop] = entry.props[prop]
    this.at = entry.at
    this.applied++
    if (entry.name !== null && this.spec.events.includes(entry.name)) {
      this.emit(entry.name, ...entry.args)
    }
    this.at = null
  }
}
