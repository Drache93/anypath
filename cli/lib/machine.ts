import EventEmitter from 'bare-events'
import PrivateNtfyCarrier from 'anypath/ntfy/private'
import Problem from './problem.ts'
import type { PrivateNtfyState } from 'anypath/ntfy/private'
import type { Sent } from 'anypath'
import type Home from './home.ts'
import type { Person } from './home.ts'
import type { Net } from './types.ts'

const REASONS: Record<string, string> = {
  NTFY_UNREACHABLE: "couldn't reach the server",
  NTFY_401: "the server wouldn't take it: it wants a login",
  NTFY_403: "the server wouldn't take it: posting there isn't allowed",
  NTFY_413: 'the server says it is too long',
  NTFY_429: 'the server says too many messages, try again later',
  PUSH_GONE: "their phone's address is gone: link again",
  TOO_LONG: 'it is too long for one message'
}

// How far apart two clocks may be, ours and the server's or a person's.
export const APART = 2 * 60_000

// This machine on ntfy: its inbox followed, and followed again after a drop,
// and messages to the people it's linked with.
//
// Events: message (Incoming), update, log (text).
export default class Machine extends EventEmitter {
  home: Home
  carrier: PrivateNtfyCarrier
  now: () => number

  _server: string
  _problem: string | null
  _wait: number
  _timer: any
  _closed: boolean

  // `follow`: read the inbox too, from where `state` stopped, or from now.
  constructor(
    home: Home,
    net: Net,
    opts: { now?: () => number; follow?: boolean; state?: PrivateNtfyState } = {}
  ) {
    super()

    const config = home.config()!
    this.home = home
    this.now = opts.now ?? Date.now

    this._server = config.server
    this._problem = null
    this._wait = 1000
    this._timer = null
    this._closed = false

    net.on('problem', (text: any) => {
      this._problem = text
    })
    this.carrier = new PrivateNtfyCarrier(home.secret(), net, net.post, {
      now: this.now,
      way: (key) => home.person(key)?.way ?? null,
      inbox: opts.follow ? config.inbox : undefined,
      state: opts.state
    })
    this.carrier.on('message', (msg) => this.emit('message', msg))
    this.carrier.on('update', () => this._onupdate())
  }

  // Once the inbox is followed, so nothing from here on is missed.
  async open(timeout = 20_000): Promise<void> {
    if (this.carrier.live()) return
    await new Promise<void>((resolve, reject) => {
      const done = () => {
        clearTimeout(timer)
        this.off('update', onupdate)
      }
      const onupdate = () => {
        if (!this.carrier.live()) return
        done()
        resolve()
      }
      const timer = setTimeout(() => {
        done()
        const why = this._problem === null ? '' : ': ' + this._problem
        reject(new Problem("Can't read from " + this._server + why))
      }, timeout)
      this.on('update', onupdate)
    })
  }

  // Whether our clock is too far from the server's to tell how old a message
  // is: a small computer's can start hours behind after a power cut.
  clockOff(): boolean {
    return Math.abs(this.carrier.skew(this._server)) > APART
  }

  // Null once the server has it, else why not, in words.
  send(person: Person, text: string): Promise<string | null> {
    const peer = { channel: false, addresses: { [this.carrier.name]: [person.key] } }
    const sent = this.carrier.send(peer, { text })
    if (sent.state !== 'sending') return Promise.resolve(why(sent))
    return new Promise((resolve) => {
      const onsent = (s: any) => {
        if (s !== sent) return
        this.carrier.off('sent', onsent)
        resolve(why(sent))
      }
      this.carrier.on('sent', onsent)
    })
  }

  // As much of the start of `text` as fits in one message.
  cut(person: Person, text: string): string {
    if (this.carrier.fits(person.key, text)) return text
    const letters = [...text]
    let low = 0
    let high = Math.min(letters.length, this.carrier.caps.text)
    while (low < high) {
      const middle = Math.ceil((low + high) / 2)
      const fits = this.carrier.fits(person.key, letters.slice(0, middle).join('') + '…')
      if (fits) low = middle
      else high = middle - 1
    }
    return letters.slice(0, low).join('') + '…'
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
      this._problem = null
    } else if (this.carrier.state === 'off' && !this._closed && this._timer === null) {
      this.emit('log', 'not connected' + (this._problem === null ? '' : ': ' + this._problem))
      this._timer = setTimeout(() => {
        this._timer = null
        this.carrier.reconnect(this._server)
      }, this._wait)
      this._wait = Math.min(this._wait * 2, 60_000)
    }
  }
}

function why(sent: Sent): string | null {
  if (sent.state !== 'failed') return null
  return REASONS[sent.reason!] ?? 'the server said ' + sent.reason!.replace('NTFY_', '')
}
