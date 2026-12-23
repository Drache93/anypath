import EventEmitter from 'bare-events'
import b4a from 'b4a'
import NostrCarrier from 'anypath/nostr'
import { cleanName } from 'anypath/ways'
import type { Incoming } from 'anypath'
import type { NostrState } from 'anypath/nostr'
import type { InboxState, NostrConfig } from './home.ts'
import type Home from './home.ts'
import type { Over, OverOptions } from './over.ts'
import type { Net } from './types.ts'

const REASONS: Record<string, string> = {
  NOSTR_OFFLINE: "couldn't reach the relay",
  RELAY_OFFLINE: "couldn't reach a relay their phone reads",
  RELAY_CLOSED: 'the relay hung up'
}

// Messages are dated up to two days back, so that's how far to look.
const BACKDATE = 2 * 24 * 60 * 60
// With one relay connected, how long the others get.
const GRACE = 3000
// Whatever strangers send is dropped here, so they needn't be counted closely:
// only so that none of theirs crowds out whoever is being linked.
const STRANGERS = 1000

interface Relay {
  url: string
  wait: number
  timer: any
  // It didn't connect, or hung up: not one to wait for.
  failed: boolean
}

// A machine on Nostr relays: each connected, and connected again after a drop.
//
// Events: message (Incoming), update, log (text).
export default class OverNostr extends EventEmitter implements Over {
  carrier: NostrCarrier
  where: string

  _net: Net
  _relays: Relay[]
  // When it started, in the whole seconds messages are dated in (ms).
  _started: number
  // Nothing says how far was read, so what's from before we started isn't
  // for us.
  _fresh: boolean
  _late: boolean
  _grace: any
  _closed: boolean

  constructor(home: Home, config: NostrConfig, net: Net, opts: OverOptions) {
    super()

    const now = Math.floor(opts.now() / 1000)
    const state = isNostr(opts.state) ? opts.state : undefined
    this.where = config.relays.join(', ')
    this._net = net
    this._relays = config.relays.map((url) => ({ url, wait: 1000, timer: null, failed: false }))
    this._started = now * 1000
    this._fresh = state === undefined
    this._late = false
    this._grace = null
    this._closed = false

    this.carrier = new NostrCarrier(home.secret(), {
      now: opts.now,
      state,
      since: state !== undefined ? undefined : opts.follow ? now - BACKDATE : now,
      known: (key) => home.person(key) !== null,
      only: (key) => {
        const way = home.person(key)?.way
        return way !== undefined && 'relays' in way ? way.relays : []
      },
      strangerLimit: STRANGERS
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

  // By the first relay that says: a wrong one of ours is far off them all.
  async skew(): Promise<number> {
    const all = await Promise.all(this._relays.map((r) => this._net.skew(r.url)))
    return all.find((skew) => skew !== null) ?? 0
  }

  fits(key: string, text: string): boolean {
    return b4a.byteLength(text) <= this.carrier.caps.text
  }

  why(reason: string): string {
    // Anything else is in the relay's own words.
    return REASONS[reason] ?? 'the relay said "' + cleanName(reason) + '"'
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
      if (!this.carrier.up(relay.url)) continue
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

  _onmessage(msg: Incoming): void {
    // Undated, there's no telling what it's about.
    if (msg.signed === undefined) return
    if (this._fresh && msg.old && msg.signed < this._started) return
    this.emit('message', { ...msg, at: msg.signed })
  }
}

function isNostr(state: InboxState | undefined): state is NostrState {
  return state !== undefined && !('ntfy' in state)
}
