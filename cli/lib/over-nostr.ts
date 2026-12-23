import EventEmitter from 'bare-events'
import NostrCarrier from 'anypath/nostr'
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

interface Relay {
  url: string
  wait: number
  timer: any
  // It didn't connect, or hung up: not one to wait for.
  failed: boolean
  up: boolean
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
  // Our clock's error as the relay that said last had it, and the time on the
  // two clocks we have then: one is set right now and then, one never is.
  _skew: { ms: number; clock: number; steady: number } | null
  // What each relay was asked, done when it answered or is late.
  _asked: Map<string, Promise<void>>
  _told: () => void
  _late: boolean
  _grace: any
  _closed: boolean

  constructor(home: Home, config: NostrConfig, net: Net, opts: OverOptions) {
    super()

    const now = Math.floor(opts.now() / 1000)
    const state = isNostr(opts.state) ? opts.state : undefined
    this.where = config.relays.join(', ')
    this._net = net
    this._known = (key) => home.person(key) !== null
    this._relays = config.relays.map((url) => ({
      url,
      wait: 1000,
      timer: null,
      failed: false,
      up: false
    }))
    this._started = now * 1000
    this._fresh = state === undefined
    this._taken = new Set(state?.taken)
    this._skew = null
    this._asked = new Map()
    this._told = () => {}
    this._late = false
    this._grace = null
    this._closed = false

    this.carrier = new NostrCarrier(home.secret(), {
      now: opts.now,
      state,
      since: state !== undefined ? undefined : opts.follow ? now - BACKDATE : now,
      known: this._known,
      only: (key) => {
        const way = home.person(key)?.way
        return way !== undefined && 'relays' in way ? way.relays : []
      },
      strangerLimit: opts.linking ? STRANGERS : undefined,
      pages: PAGES
    })
    this.carrier.on('refused', (url: any, reason: any) => {
      net.emit('problem', 'it said "' + cleanName(reason) + '"')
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

  // Asked on connecting, not when it's needed: that would tell a relay which
  // messages we act on.
  async skew(): Promise<number> {
    if (this._skew === null) {
      const told = new Promise<void>((resolve) => (this._told = resolve))
      await Promise.race([told, Promise.all(this._asked.values())])
    }
    if (this._skew === null) return 0
    const { ms, clock, steady } = this._skew
    // Set right since, or wrong.
    return ms - (Date.now() - clock - (uptime() - steady))
  }

  fits(key: string, text: string): boolean {
    return this.carrier.fits(key, text)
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
    const socket = this._net.relay(relay.url)
    this.carrier.attach(relay.url, socket)
    socket.on('close', () => {
      if (this._closed) return
      if (!relay.failed) this.emit('log', 'not connected to ' + relay.url)
      relay.failed = true
      relay.timer = setTimeout(() => this._connect(relay), relay.wait)
      relay.wait = Math.min(relay.wait * 2, 60_000)
      this.emit('update')
    })
  }

  _onupdate(): void {
    for (const relay of this._relays) {
      const was = relay.up
      relay.up = this.carrier.up(relay.url)
      if (!relay.up) continue
      if (!was) this._ask(relay.url)
      relay.wait = 1000
      if (relay.failed) this.emit('log', 'connected again to ' + relay.url)
      relay.failed = false
    }
    if (this.carrier.live() && this._grace === null) {
      this._grace = setTimeout(() => {
        this._late = true
        this.emit('update')
      }, GRACE)
    }
    this.emit('update')
  }

  _ask(url: string): void {
    const clock = Date.now()
    const steady = uptime()
    const said = this._net.skew(url).then((ms) => {
      if (ms === null) return
      this._skew = { ms, clock, steady }
      this._told()
    })
    let timer: any
    const late = new Promise<void>((resolve) => (timer = setTimeout(resolve, TIME)))
    this._asked.set(
      url,
      Promise.race([said, late]).finally(() => clearTimeout(timer))
    )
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

// On a clock nobody sets (ms).
function uptime(): number {
  return Number(process.hrtime.bigint() / 1_000_000n)
}

function isNostr(state: InboxState | undefined): state is NostrInbox {
  return state !== undefined && !('ntfy' in state)
}
