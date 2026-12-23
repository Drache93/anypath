import EventEmitter from 'bare-events'
import AbortController from 'bare-abort-controller'
import fetch from 'bare-fetch'
import ws from 'bare-ws'
import type { Post } from 'anypath/push'
import type { Net } from './types.ts'

const TIMEOUT = 30_000
// ntfy pings every 45 seconds, unless set up otherwise. A
// connection silent for this long is taken for lost: after a computer slept, or
// a router forgot it, nothing says so.
const SILENT = 150_000
// Relays don't all ping, so we do, twice in this long.
const IDLE = 120_000
// Past anything a relay sends for us. Longer than the carrier reads, so that a
// frame too long is passed over rather than ending the connection.
const FRAME = 1024 * 1024

// ntfy and Nostr over the network. The access token goes to the machine's own
// ntfy server and nowhere else, and only to read: people's topics take
// anyone's messages.
export default class Internet extends EventEmitter implements Net {
  // Null for a machine on Nostr.
  server: string | null
  token: string | null
  timeout: number
  silent: number

  constructor(
    server: string | null,
    token: string | null,
    opts: { timeout?: number; silent?: number } = {}
  ) {
    super()
    this.server = server
    this.token = token
    this.timeout = opts.timeout ?? TIMEOUT
    this.silent = opts.silent ?? SILENT
  }

  open(url: string): any {
    const { protocol, host } = new URL(this.server!)
    const own = url.startsWith(protocol.replace('http', 'ws') + '//' + host + '/')
    const headers: Record<string, string> = {}
    if (own && this.token !== null) headers.authorization = 'Bearer ' + this.token
    const socket = new ws.Socket(url, { maxPayload: 65536, headers })
    socket.on('error', (err: Error) => this.emit('problem', err.message))
    const lost = () => socket.destroy(new Error('the server went silent'))
    let timer = setTimeout(lost, this.silent)
    const alive = () => {
      clearTimeout(timer)
      timer = setTimeout(lost, this.silent)
    }
    socket.on('data', alive)
    socket.on('ping', alive)
    socket.on('close', () => clearTimeout(timer))
    return socket
  }

  relay(url: string): any {
    const socket = new ws.Socket(url, { maxPayload: FRAME, idleTimeout: IDLE })
    socket.on('error', (err: Error) => this.emit('problem', err.message))
    return socket
  }

  async skew(url: string): Promise<number | null> {
    const stop = new AbortController()
    const timer = setTimeout(() => stop.abort(null), this.timeout)
    try {
      // Any answer is dated, whatever it says, so none of it is read.
      const res = await fetch(url.replace(/^ws/, 'http'), {
        method: 'HEAD',
        redirect: 'manual',
        signal: stop.signal
      })
      const at = Date.parse(res.headers.get('date') ?? '')
      return Number.isNaN(at) ? null : at - Date.now()
    } catch {
      return null
    } finally {
      clearTimeout(timer)
      stop.abort(null)
    }
  }

  async publish(url: string, text: string) {
    const { status, body } = await this._fetch(url, { method: 'POST', body: text })
    let answer: any = null
    try {
      answer = JSON.parse(body)
    } catch {} // not every server answers in JSON
    return { status, id: answer?.id ?? null, time: answer?.time ?? null }
  }

  post: Post = (url, init) => this._fetch(url, init)

  // The whole answer, or an error once it has taken too long: a server that
  // stops halfway is let go.
  async _fetch(url: string, init: object) {
    const stop = new AbortController()
    let timer: any
    const late = new Promise<never>((resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error('no answer'))
        stop.abort(null)
      }, this.timeout)
    })
    const whole = async () => {
      const res = await fetch(url, { ...init, signal: stop.signal })
      return { status: res.status, headers: res.headers, body: await res.text() }
    }
    try {
      return await Promise.race([whole(), late])
    } finally {
      clearTimeout(timer)
    }
  }
}
