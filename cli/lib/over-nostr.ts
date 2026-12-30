import EventEmitter from 'bare-events'
import NostrCarrier from 'anypath/nostr'
import type { Outgoing } from 'anypath'
import { cleanName } from 'anypath/ways'
import type { Incoming } from 'anypath'
import process from 'bare-process'
import type { InboxState, NostrConfig, NostrInbox } from './home.ts'
import type Home from './home.ts'
import type { Over, OverOptions } from './over.ts'
import type { Net } from './types.ts'

const REASONS = new Map([
  ['NOSTR_OFFLINE', "couldn't reach the relay"],
  ['RELAY_OFFLINE', "couldn't reach a relay their phone reads"],
  ['RELAY_CLOSED', 'the relay hung up']
])

// Messages are dated up to two days back, so that's how far to look.
const BACKDATE = 2 * 24 * 60 * 60
// With one relay connected, how long the others get.
const GRACE = 3000
// Messages a minute from strangers while linking, so that nobody else's crowd
// out the phone's.
const STRANGERS = 1000
// Answers to ask a relay for, which others may have filled.
const PAGES = 20
// Ids of messages kept, only from people we're linked with: more than they'd
// write in as long as a relay is asked for again.
const KEEP = 5000
// How long a relay gets to say what time it is.
const TIME = 5000
// How far our two clocks may drift apart before the time is asked again.
const DRIFT = 10_000
// How long a connection must last to count as good.
const STEADY = 30_000

interface Relay {
  url: string
  wait: number
  timer: any
  // It didn't connect, or hung up: not one to wait for.
  failed: boolean
  // Since when it's up, on a clock nobody sets, or null.
  up: number | null
}

// A machine on Nostr relays: each connected, and connected again after a drop.
//
// Events: message (Incoming), update, log (text).
export default class OverNostr extends EventEmitter implements Over {
  carrier: NostrCarrier
  where: string

  _net: Net
  _known: (key: string) => boolean
  _relays: Relay[]
  // When it started, in the whole seconds messages are dated in (ms).
  _started: number
  // Nothing says how far was read, so what's from before we started isn't
  // for us.
  _fresh: boolean
  _taken: Set<string>
  // Our clock's error as the first relay to say had it, and how far apart our
  // clock and one nobody sets were then: another distance, and ours was set
  // since, or this computer slept.
  // `told` false: none of them says.
  _skew: { ms: number; apart: number; told: boolean } | null
  _asking: Promise<void> | null
  _late: boolean
  _grace: any
  _closed: boolean

  constructor(home: Home, config: NostrConfig, net: Net, opts: OverOptions) {
    super()

    const now = Math.floor(opts.now() / 1000)
    const state = isNostr(opts.state) ? opts.state : undefined
    const { through } = opts
    const relays = through === undefined ? config.relays : [through]
    this.where = relays.join(', ')
    this._net = net
    this._known = (key) => home.person(key) !== null
    this._relays = relays.map((url) => ({
      url,
      wait: 1000,
      timer: null,
      failed: false,
      up: null
    }))
    this._started = now * 1000
    this._fresh = state === undefined
    this._taken = new Set(state?.taken)
    this._skew = null
    this._asking = null
    this._late = false
    this._grace = null
    this._closed = false

    this.carrier = new NostrCarrier(home.secret(), {
      now: opts.now,
      state,
      since: state !== undefined ? undefined : opts.follow ? now - BACKDATE : now,
      known: this._known,
      only: (key) => {
        if (through !== undefined) return relays
        const way = home.person(key)?.way
        return way !== undefined && 'relays' in way ? way.relays : []
      },
      strangerLimit: opts.linking ? STRANGERS : undefined,
      // What it held before isn't for us, then.
      pages: state === undefined ? 1 : PAGES
    })
    this.carrier.on('refused', (url: any, reason: any) => {
      net.emit('problem', 'it said "' + cleanName(reason) + '"')
      // Connected again, after a while.
      this.carrier.detach(url)
    })
    this.carrier.on('reading', () => this.emit('reading'))
    this.carrier.on('skipped', (url: any) => {
      if (this.carrier.pages === 1) return
      this.emit('log', url + ' holds too many messages for this machine: the oldest were not read')
    })
    this.carrier.on('message', (msg: any) => this._onmessage(msg))
    this.carrier.on('update', () => this._onupdate())
    for (const relay of this._relays) this._connect(relay)
  }

  get ready(): boolean {
    if (!this.carrier.live()) return false
    return this._late || this._relays.every((r) => r.failed || this.carrier.up(r.url))
  }

  get sends(): boolean {
    return this.ready
  }

  // Asked on connecting, not when it's needed unless it has to be: that would
  // tell a relay which messages we act on.
  async skew(): Promise<number> {
    if (!this._timed()) await this._ask()
    return this._skew?.ms ?? 0
  }

  fits(key: string, text: string, beside: Pick<Outgoing, 'choices' | 'source'> = {}): boolean {
    return this.carrier.fits(key, text, beside)
  }

  why(reason: string): string {
    // Anything else is in the relay's own words.
    return REASONS.get(reason) ?? 'the relay said "' + cleanName(reason) + '"'
  }

  toJSON(): NostrInbox {
    return { ...this.carrier.toJSON(), taken: [...this._taken].slice(-KEEP) }
  }

  close(): void {
    this._closed = true
    clearTimeout(this._grace)
    for (const relay of this._relays) {
      clearTimeout(relay.timer)
      this.carrier.detach(relay.url)
    }
  }

  _connect(relay: Relay): void {
    relay.timer = null
    if (!this._timed() || !this._skew!.told) void this._ask()
    const socket = this._net.relay(relay.url)
    this.carrier.attach(relay.url, socket)
    socket.on('close', () => {
      if (this._closed) return
      if (!relay.failed) this.emit('log', 'not connected to ' + relay.url)
      relay.failed = true
      // One that takes us and hangs up at once isn't tried any sooner.
      if (relay.up !== null && uptime() - relay.up > STEADY) relay.wait = 1000
      relay.up = null
      relay.timer = setTimeout(() => this._connect(relay), relay.wait)
      relay.wait = Math.min(relay.wait * 2, 60_000)
      this.emit('update')
    })
  }

  _onupdate(): void {
    for (const relay of this._relays) {
      if (!this.carrier.up(relay.url)) continue
      relay.up ??= uptime()
      if (relay.failed) this.emit('log', 'connected again to ' + relay.url)
      relay.failed = false
    }
    if (this.carrier.live() && this._grace === null) {
      this._grace = setTimeout(() => {
        this._late = true
        // From here on, all it held while we were away is.
        this.carrier.pages = PAGES
        this.emit('update')
      }, GRACE)
    }
    this.emit('update')
  }

  // Whether what we were told of our clock still holds.
  _timed(): boolean {
    return this._skew !== null && Math.abs(apart() - this._skew.apart) < DRIFT
  }

  // Ask every relay the time, until the first says, or for a while.
  _ask(): Promise<void> {
    this._asking ??= new Promise<void>((resolve) => {
      this._skew = null
      let ended = false
      const done = () => {
        if (ended) return
        ended = true
        clearTimeout(timer)
        this._skew ??= { ms: 0, apart: apart(), told: false }
        this._asking = null
        resolve()
      }
      const timer = setTimeout(done, TIME)
      const all = this._relays.map(async ({ url }) => {
        const ms = await this._net.skew(url)
        if (ms === null || this._skew !== null) return
        this._skew = { ms, apart: apart(), told: true }
        done()
      })
      Promise.all(all).then(done)
    })
    return this._asking
  }

  _onmessage(msg: Incoming): void {
    // Undated, there's no telling what it's about.
    if (msg.signed === undefined) return
    if (this._known(msg.from)) {
      if (this._taken.has(msg.id!)) return
      this._taken.add(msg.id!)
      if (this._taken.size > KEEP) this._taken.delete(this._taken.values().next().value!)
    }
    if (this._fresh && msg.old && msg.signed < this._started) return
    this.emit('message', { ...msg, at: msg.signed })
  }
}

function apart(): number {
  return Date.now() - uptime()
}

// On a clock nobody sets (ms).
function uptime(): number {
  return Number(process.hrtime.bigint() / 1_000_000n)
}

function isNostr(state: InboxState | undefined): state is NostrInbox {
  return state !== undefined && !('ntfy' in state)
}
