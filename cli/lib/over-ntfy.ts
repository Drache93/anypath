import EventEmitter from 'bare-events'
import PrivateNtfyCarrier from 'anypath/ntfy/private'
import type { Outgoing } from 'anypath'
import type { PrivateNtfyState } from 'anypath/ntfy/private'
import type { InboxState, NtfyConfig } from './home.ts'
import type Home from './home.ts'
import type { Over, OverOptions } from './over.ts'
import type { Net } from './types.ts'

const REASONS: Record<string, string> = {
  NO_WAY: 'they were linked another way: link again',
  NTFY_UNREACHABLE: "couldn't reach the server",
  NTFY_401: "the server wouldn't take it: it wants a login",
  NTFY_403: "the server wouldn't take it: posting there isn't allowed",
  NTFY_413: 'the server says it is too long',
  NTFY_429: 'the server says too many messages, try again later',
  PUSH_GONE: "their phone's address is gone: link again"
}

// A machine on an ntfy server: its inbox followed, and followed again after a
// drop.
//
// Events: message (Incoming), update, log (text).
export default class OverNtfy extends EventEmitter implements Over {
  carrier: PrivateNtfyCarrier
  where: string

  _now: () => number
  _wait: number
  _timer: any
  _closed: boolean

  constructor(home: Home, config: NtfyConfig, net: Net, opts: OverOptions) {
    super()

    this.where = config.server
    this._now = opts.now
    this._wait = 1000
    this._timer = null
    this._closed = false

    this.carrier = new PrivateNtfyCarrier(home.secret(), net, net.post, {
      now: opts.now,
      way: (key) => {
        const way = home.person(key)?.way ?? null
        return way === null || 'relays' in way ? null : way
      },
      inbox: opts.follow ? config.inbox : undefined,
      state: isNtfy(opts.state) ? opts.state : undefined
    })
    this.carrier.on('message', (msg) => this.emit('message', msg))
    this.carrier.on('update', () => this._onupdate())
  }

  get ready(): boolean {
    return this.carrier.live()
  }

  // Posting needs no connection.
  get sends(): boolean {
    return true
  }

  // How far the server's clock is ahead of ours (ms).
  skew(): Promise<number> {
    return Promise.resolve(this.carrier.skew(this.where))
  }

  fits(key: string, text: string, beside: Pick<Outgoing, 'choices' | 'source'> = {}): boolean {
    return this.carrier.fits(key, text, beside)
  }

  why(reason: string): string {
    return REASONS[reason] ?? 'the server said ' + reason.replace('NTFY_', '')
  }

  toJSON(): PrivateNtfyState {
    return this.carrier.toJSON()
  }

  close(): void {
    this._closed = true
    clearTimeout(this._timer)
    this.carrier.close()
  }

  _onupdate(): void {
    this.emit('update')
    if (this.carrier.live()) {
      if (this._wait > 1000) this.emit('log', 'connected again')
      this._wait = 1000
    } else if (this.carrier.state === 'off' && !this._closed && this._timer === null) {
      this.emit('log', 'not connected')
      this._timer = setTimeout(() => {
        this._timer = null
        this.carrier.reconnect(this.where)
      }, this._wait)
      this._wait = Math.min(this._wait * 2, 60_000)
    }
  }
}

function isNtfy(state: InboxState | undefined): state is PrivateNtfyState {
  return state !== undefined && 'ntfy' in state
}
