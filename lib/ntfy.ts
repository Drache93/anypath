import EventEmitter from 'bare-events'
import b4a from 'b4a'
import type {
  Alert,
  Caps,
  CarrierState,
  Incoming,
  Outgoing,
  Peer,
  Reach,
  Seen,
  Sent
} from './types.ts'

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
// And how many of them are saved for each server.
const KEEP = 1000
// The most kept of an alert's title and each tag (characters), its tags, and
// an address.
const TITLE = 250
const TAG = 64
const TAGS = 20
const URL_LENGTH = 2048
// How far back from the last message to ask, in seconds: a server sends a
// scheduled message up to a while after it was due, so one can be older than
// the last seen.
const LATE = 60

// The slice of a WebSocket the carrier reads. Events: data (one frame,
// string or bytes), close.
export interface Socket extends EventEmitter {
  end(): unknown
}

// What the app does for the carrier: open a WebSocket to a URL, and publish
// text to a topic's URL over HTTPS, answering with the status and, on
// success, the new message's id and time. Auth, if the server wants it, is the app's.
export interface Ntfy {
  open(url: string): Socket
  publish(
    url: string,
    text: string
  ): Promise<{ status: number; id: string | null; time?: number | null }>
}

// What the app saves between runs and hands back, as `toJSON()` gives it: for
// each server, how far it was read. All times are the server's, in seconds.
export interface NtfyState {
  [origin: string]: {
    since: number | null
    // Each topic, and when it was followed.
    topics: Record<string, number | null>
    // The last message ids seen, each with when it was sent.
    seen: [string, number][]
  }
}

interface Saved {
  since: number | null
  topics: Map<string, number | null>
  seen: [string, number][]
}

interface Server {
  origin: string
  // Each topic, and when it was followed: null until the server says what
  // time it is. Nothing older comes in.
  topics: Map<string, number | null>
  socket: Socket | null
  open: boolean
  // When this subscription opened: what's older was missed, and is sent now.
  opened: number
  // How far its clock is ahead of ours, as it last said (ms).
  skew: number
  // Everything sent up to here was seen, so what came since is asked for. A
  // time and not the last id: ids go by when a message was published, and one
  // scheduled earlier would be passed over.
  since: number | null
  // Message ids seen, with when they were sent, to drop repeats.
  seen: Map<string, number>
  off: () => void
}

// ntfy (ntfy.sh, or a server of your own): topics as channels. A peer's
// addresses are topic URLs (`https://ntfy.example.org/alerts`). Following a
// topic subscribes to it, one WebSocket per server for all its topics;
// sending publishes over HTTPS. Not private: the server reads everything.
//
// A dropped subscription stays dropped until the app calls `reconnect`,
// which asks for everything since the last message seen. So does the next run,
// given what `toJSON()` said as `state`: what came while the app was closed
// comes in then, for as long as the server keeps it (12 hours, unless it's set
// up otherwise).
//
// Events: update, sent (Sent), message (Incoming).
export default class NtfyCarrier extends EventEmitter {
  name: string
  caps: Caps
  now: () => number
  ntfy: Ntfy

  _servers: Map<string, Server>
  _saved: Map<string, Saved>
  // Our own messages, by id, and those still being published, by topic and
  // text: their echoes aren't news.
  _ours: Set<string>
  _publishing: Map<string, number>
  _held: Map<string, { id: string; incoming: Incoming }[]>
  _nextId: number

  constructor(ntfy: Ntfy, opts: { name?: string; now?: () => number; state?: NtfyState } = {}) {
    super()

    this.name = opts.name ?? 'ntfy'
    this.caps = CAPS
    this.now = opts.now ?? Date.now
    this.ntfy = ntfy

    this._servers = new Map()
    this._saved = new Map()
    for (const [origin, { since, topics, seen }] of Object.entries(opts.state ?? {})) {
      this._saved.set(origin, { since, topics: new Map(Object.entries(topics)), seen })
    }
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
      const saved = this._saved.get(origin)
      server = {
        origin,
        topics: new Map(),
        socket: null,
        open: false,
        opened: 0,
        skew: 0,
        since: saved?.since ?? null,
        seen: new Map(saved?.seen),
        off: () => {}
      }
      this._servers.set(origin, server)
    }
    if (server.topics.has(topic)) return
    server.topics.set(topic, this._saved.get(origin)?.topics.get(topic) ?? null)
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
    // Followed again later, it starts from then.
    this._saved.get(origin)?.topics.delete(topic)
    const server = this._servers.get(origin)
    if (server === undefined || !server.topics.delete(topic)) return
    if (server.topics.size === 0) {
      this._hangUp(server)
      this._servers.delete(origin)
      this._saved.delete(origin)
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

  // How far a followed server's clock is ahead of ours, in ms: far off, and
  // ours is likely wrong. 0 until it says.
  skew(origin: string): number {
    return this._servers.get(originOf(new URL(origin)))?.skew ?? 0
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
      ({ status, id, time }) => this._published(sent, key, status, id, time ?? null),
      () => this._published(sent, key, 0, null, null)
    )
    return sent
  }

  // The topics followed, as someone to write to.
  peers(): Seen[] {
    const seen: Seen[] = []
    for (const server of this._servers.values()) {
      for (const topic of server.topics.keys()) {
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

  // What to save, and hand back as `state` on the next run.
  toJSON(): NtfyState {
    const state: NtfyState = {}
    for (const { origin, since, topics, seen } of this._servers.values()) {
      state[origin] = {
        since,
        topics: Object.fromEntries(topics),
        // However old: a server's clock put back brings `since` back too.
        seen: [...seen].slice(-KEEP)
      }
    }
    return state
  }

  _published(
    sent: Sent,
    key: string,
    status: number,
    id: string | null,
    time: number | null
  ): void {
    const left = this._publishing.get(key)! - 1
    if (left === 0) this._publishing.delete(key)
    else this._publishing.set(key, left)

    if (id !== null) {
      this._ours.add(id)
      // Its echo may only come next run, when `_ours` is gone.
      const server = this._servers.get(parse(sent.address!).origin)
      if (server !== undefined && !server.seen.has(id)) {
        this._remember(server, id, time ?? this._seconds())
      }
    }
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

    const topics = [...server.topics.keys()].join(',')
    const since = server.since === null ? '' : '?since=' + (server.since - LATE)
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

    // Sent as it's said, unlike a message, which may be an old one.
    if ((m.event === 'open' || m.event === 'keepalive') && Number.isInteger(m.time)) {
      server.skew = m.time * 1000 - this.now()
    }
    if (m.event === 'open' && !server.open) {
      server.open = true
      server.opened = Number.isInteger(m.time) ? m.time : this._seconds()
      // Never later than the server's own clock, which may have been put back.
      server.since = Math.min(server.since ?? this._seconds(), server.opened)
      for (const [topic, from] of server.topics) {
        server.topics.set(topic, Math.min(from ?? server.opened, server.opened))
      }
      this.emit('update')
      return
    }
    if (m.event !== 'message' || typeof m.id !== 'string' || typeof m.message !== 'string') return
    if (typeof m.topic !== 'string' || !server.topics.has(m.topic)) return
    if (b4a.byteLength(m.message) > this.caps.text) return
    const time = Number.isInteger(m.time) ? m.time : this._seconds()
    // From before the topic was followed.
    if (time < (server.topics.get(m.topic) ?? 0)) return
    // Never from later than now, or a wrong date would skip what's next.
    // Nor from a live message just after opening: it can come ahead of what
    // was missed, which would be lost if the connection dropped then.
    if (server.open && (time < server.opened || time >= server.opened + LATE)) {
      server.since = Math.max(server.since ?? 0, Math.min(time, this._seconds()))
    }
    if (server.seen.has(m.id)) return
    this._remember(server, m.id, time)
    if (this._ours.has(m.id)) return

    const url = server.origin + '/' + m.topic
    const text =
      typeof m.title === 'string' && m.title !== '' ? m.title + ': ' + m.message : m.message
    const incoming: Incoming = { via: this.name, from: url, to: url, text, alert: alertOf(m) }
    if (time < server.opened) incoming.at = time * 1000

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

  _emit(incoming: Incoming): void {
    this.emit('message', incoming)
  }

  _remember(server: Server, id: string, time: number): void {
    server.seen.set(id, time)
    if (server.seen.size > REMEMBER) server.seen.delete(server.seen.keys().next().value!)
  }

  _seconds(): number {
    return Math.floor(this.now() / 1000)
  }
}

// What a message carries besides its words. Any part that isn't what ntfy
// sends is left out, never the message.
function alertOf(m: any): Alert {
  const alert: Alert = { body: m.message }
  if (typeof m.title === 'string' && m.title !== '') alert.title = cut(m.title, TITLE)
  if (Number.isInteger(m.priority) && m.priority >= 1 && m.priority <= 5 && m.priority !== 3) {
    alert.priority = m.priority
  }
  if (Array.isArray(m.tags)) {
    const tags = m.tags.filter((tag: unknown) => typeof tag === 'string' && tag !== '')
    if (tags.length > 0) alert.tags = tags.slice(0, TAGS).map((tag: string) => cut(tag, TAG))
  }
  if (isAddress(m.click)) alert.click = m.click
  if (typeof m.attachment === 'object' && m.attachment !== null && isAddress(m.attachment.url)) {
    const { name, url, type } = m.attachment
    alert.file = {
      name: typeof name === 'string' ? cut(name, TITLE) : '',
      url,
      type: typeof type === 'string' ? cut(type, TAG) : null
    }
  }
  if (Array.isArray(m.actions) && m.actions.length > 0) alert.buttons = m.actions.length
  return alert
}

// None with spaces or characters that don't show: they'd hide where it goes.
function isAddress(value: unknown): value is string {
  return typeof value === 'string' && value.length <= URL_LENGTH && /^[^\s\p{C}]+$/u.test(value)
}

// By character, so an emoji isn't cut in half.
function cut(value: string, max: number): string {
  return value.length <= max ? value : [...value].slice(0, max).join('')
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
