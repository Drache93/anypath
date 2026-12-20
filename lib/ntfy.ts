import EventEmitter from 'bare-events'
import b4a from 'b4a'
import type { Caps, CarrierState, Outgoing, Peer, Reach, Seen, Sent } from './types.ts'

const CAPS: Caps = {
  // ntfy turns longer messages into attachments.
  text: 4096,
  direct: false,
  broadcast: true,
  replicate: false,
  files: 4096,
  reactions: 'text',
  replies: 'text',
  receipts: null,
  throughput: 4096,
  range: 'internet',
  // The server reads every message.
  private: false,
  proves: null,
  data: false
}

// A frame bigger than this is refused unread: a message is 4 KB at most.
const MAX_FRAME = 65536
// Message ids remembered to drop repeats.
const REMEMBER = 10_000

// The slice of a WebSocket the carrier reads. Events: data (one frame,
// string or bytes), close.
export interface Socket extends EventEmitter {
  end(): unknown
}

// What the app does for the carrier: open a WebSocket to a URL, and publish
// text to a topic's URL over HTTPS, answering with the status and, on
// success, the new message's id. Auth, if the server wants it, is the app's.
export interface Ntfy {
  open(url: string): Socket
  publish(url: string, text: string): Promise<{ status: number; id: string | null }>
}

interface Server {
  origin: string
  topics: Set<string>
  socket: Socket | null
  open: boolean
  // The last message id seen, to ask for what came since on resubscribing.
  last: string | null
  off: () => void
}

// ntfy (ntfy.sh, or a server of your own): topics as channels. A peer's
// addresses are topic URLs (`https://ntfy.example.org/alerts`). Following a
// topic subscribes to it, one WebSocket per server for all its topics;
// sending publishes over HTTPS. Not private: the server reads everything.
//
// A dropped subscription stays dropped until the app calls `reconnect`,
// which asks for everything since the last message seen.
//
// Events: update, sent (Sent), message (Incoming).
export default class NtfyCarrier extends EventEmitter {
  name: string
  caps: Caps
  now: () => number
  ntfy: Ntfy

  _servers: Map<string, Server>
  _ids: Set<string>
  // Our own messages, by id, and those still being published, by topic and
  // text: their echoes aren't news.
  _ours: Set<string>
  _publishing: Map<string, number>
  _held: Map<
    string,
    { id: string; incoming: { via: string; from: string; to: string; text: string } }[]
  >
  _nextId: number

  constructor(ntfy: Ntfy, opts: { name?: string; now?: () => number } = {}) {
    super()

    this.name = opts.name ?? 'ntfy'
    this.caps = CAPS
    this.now = opts.now ?? Date.now
    this.ntfy = ntfy

    this._servers = new Map()
    this._ids = new Set()
    this._ours = new Set()
    this._publishing = new Map()
    this._held = new Map()
    this._nextId = 1
  }

  get state(): CarrierState {
    let connecting = false
    for (const server of this._servers.values()) {
      if (server.open) return 'on'
      if (server.socket !== null) connecting = true
    }
    return connecting ? 'connecting' : 'off'
  }

  // Subscribe to a topic, by its URL.
  follow(url: string): void {
    const { origin, topic } = parse(url)
    let server = this._servers.get(origin)
    if (server === undefined) {
      server = { origin, topics: new Set(), socket: null, open: false, last: null, off: () => {} }
      this._servers.set(origin, server)
    }
    if (server.topics.has(topic)) return
    server.topics.add(topic)
    this._subscribe(server)
  }

  unfollow(url: string): void {
    let parsed
    try {
      parsed = parse(url)
    } catch {
      return // not a topic URL, so never followed
    }
    const { origin, topic } = parsed
    const server = this._servers.get(origin)
    if (server === undefined || !server.topics.delete(topic)) return
    if (server.topics.size === 0) {
      this._hangUp(server)
      this._servers.delete(origin)
      this.emit('update')
      return
    }
    this._subscribe(server)
  }

  // Subscribe again after a drop, for everything since the last message.
  reconnect(origin: string): void {
    const server = this._servers.get(originOf(new URL(origin)))
    if (server === undefined || server.socket !== null) return
    this._subscribe(server)
  }

  live(): boolean {
    return this.state === 'on'
  }

  reaches(peer: Peer): Reach {
    const url = (peer.addresses[this.name] ?? [])[0]
    if (url === undefined) return 'no'
    const { origin, topic } = parse(url)
    const server = this._servers.get(origin)
    return server !== undefined && server.open && server.topics.has(topic) ? 'now' : 'maybe'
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
    const urls = peer.addresses[this.name] ?? []
    const text = out.action === undefined ? out.text : '* ' + out.action

    if (!this.live()) return fail(sent, 'NTFY_OFFLINE')
    if (urls.length === 0) return fail(sent, 'NO_TOPIC')
    if (b4a.byteLength(text) > this.caps.text) return fail(sent, 'TOO_LONG')

    const { origin, topic } = parse(urls[0])
    sent.address = origin + '/' + topic
    const key = sent.address + '\n' + text
    this._publishing.set(key, (this._publishing.get(key) ?? 0) + 1)

    this.ntfy.publish(sent.address, text).then(
      ({ status, id }) => this._published(sent, key, status, id),
      () => this._published(sent, key, 0, null)
    )
    return sent
  }

  // The topics followed, as someone to write to.
  peers(): Seen[] {
    const seen: Seen[] = []
    for (const server of this._servers.values()) {
      for (const topic of server.topics) {
        seen.push({
          carrier: this.name,
          address: server.origin + '/' + topic,
          name: topic,
          since: 0,
          reach: server.open ? 'now' : 'no',
          detail: {}
        })
      }
    }
    return seen
  }

  _published(sent: Sent, key: string, status: number, id: string | null): void {
    const left = this._publishing.get(key)! - 1
    if (left === 0) this._publishing.delete(key)
    else this._publishing.set(key, left)

    if (id !== null) this._ours.add(id)
    // What came in while it was being published: ours dropped, the rest let
    // through as soon as nothing is in flight for that text.
    const held = left === 0 ? (this._held.get(key) ?? []) : []
    if (left === 0) this._held.delete(key)
    for (const h of held) if (!this._ours.has(h.id)) this._emit(h.incoming)

    if (status >= 200 && status < 300) {
      sent.state = 'sent'
    } else {
      sent.state = 'failed'
      sent.reason = status === 0 ? 'NTFY_UNREACHABLE' : 'NTFY_' + status
    }
    this.emit('sent', sent)
  }

  _subscribe(server: Server): void {
    this._hangUp(server)

    const topics = [...server.topics].join(',')
    const since = server.last === null ? '' : '?since=' + encodeURIComponent(server.last)
    const socket = this.ntfy.open(wsOrigin(server.origin) + '/' + topics + '/ws' + since)

    const ondata = (data: any) => this._ondata(server, data)
    const onclose = () => {
      if (server.socket !== socket) return
      server.off()
      server.socket = null
      server.open = false
      this.emit('update')
    }
    socket.on('data', ondata)
    socket.on('close', onclose)
    server.socket = socket
    server.off = () => {
      socket.off('data', ondata)
      socket.off('close', onclose)
    }
    this.emit('update')
  }

  _hangUp(server: Server): void {
    if (server.socket === null) return
    const socket = server.socket
    server.off()
    server.socket = null
    server.open = false
    socket.end()
  }

  _ondata(server: Server, data: string | Uint8Array): void {
    const size = typeof data === 'string' ? b4a.byteLength(data) : data.byteLength
    if (size > MAX_FRAME) return

    let m: any
    try {
      m = JSON.parse(typeof data === 'string' ? data : b4a.toString(data))
    } catch {
      return
    }
    if (typeof m !== 'object' || m === null) return

    if (m.event === 'open' && !server.open) {
      server.open = true
      this.emit('update')
      return
    }
    if (m.event !== 'message' || typeof m.id !== 'string' || typeof m.message !== 'string') return
    if (typeof m.topic !== 'string' || !server.topics.has(m.topic)) return
    if (b4a.byteLength(m.message) > this.caps.text) return
    if (this._ids.has(m.id)) return
    this._remember(m.id)
    server.last = m.id
    if (this._ours.has(m.id)) return

    const url = server.origin + '/' + m.topic
    const text =
      typeof m.title === 'string' && m.title !== '' ? m.title + ': ' + m.message : m.message
    const incoming = { via: this.name, from: url, to: url, text }

    // Perhaps the echo of one of ours, still being published: held until
    // its id is known.
    const key = url + '\n' + m.message
    if (this._publishing.has(key)) {
      const held = this._held.get(key) ?? []
      held.push({ id: m.id, incoming })
      this._held.set(key, held)
      return
    }
    this._emit(incoming)
  }

  _emit(incoming: { via: string; from: string; to: string; text: string }): void {
    this.emit('message', incoming)
  }

  _remember(id: string): void {
    this._ids.add(id)
    if (this._ids.size > REMEMBER) this._ids.delete(this._ids.values().next().value!)
  }
}

// A topic URL as typed, to its server and topic: extra slashes and a
// trailing one are ignored (`https://ntfy.example.org//alerts/`).
export function parse(url: string): { origin: string; topic: string } {
  const parsed = new URL(url)
  const parts = parsed.pathname.split('/').filter((p) => p !== '')
  return { origin: originOf(parsed), topic: parts[parts.length - 1] ?? '' }
}

// Spelled out: some Bare runtimes' URL has no `origin`.
function originOf(url: URL): string {
  return url.protocol + '//' + url.host
}

function wsOrigin(origin: string): string {
  return origin.replace(/^http/, 'ws')
}

function fail(sent: Sent, reason: string): Sent {
  sent.state = 'failed'
  sent.reason = reason
  return sent
}
