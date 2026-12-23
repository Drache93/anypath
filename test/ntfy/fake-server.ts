import EventEmitter from 'bare-events'

interface Message {
  id: string
  time: number
  event: string
  topic: string
  message: string
  title?: string
  priority?: unknown
  tags?: unknown
  click?: unknown
  attachment?: unknown
  actions?: unknown
}

// An ntfy server in memory: topics with their cached messages, publishing
// over HTTP, and subscriptions over WebSocket (`<server>/<t1,t2>/ws`, with
// `since`). Frames go out on the next tick, as over a network.
export default class FakeNtfy {
  server: string
  messages: Message[]
  sockets: FakeSocket[]
  // Answer every publish with this status, as a full or locked server would.
  status: number
  // Send a subscriber the echo of a publish before answering it.
  echoFirst: boolean
  // The server's clock, in seconds.
  time: number

  _next: number

  constructor(server = 'https://ntfy.example.org') {
    this.server = server
    this.messages = []
    this.sockets = []
    this.status = 200
    this.echoFirst = false
    this.time = 1700000000
    this._next = 1
  }

  // The app's WebSocket opener, for the carrier.
  open(url: string): FakeSocket {
    const parsed = new URL(url)
    const [topics, ws] = parsed.pathname.slice(1).split('/')
    if (ws !== 'ws' || parsed.host !== new URL(this.server).host || parsed.protocol !== 'wss:') {
      throw new Error('not a subscription: ' + url)
    }
    const socket = new FakeSocket(this, topics.split(','), parsed.searchParams.get('since'))
    this.sockets.push(socket)
    socket.send({ id: 'o', time: this.time, event: 'open', topic: topics, message: '' })
    for (const m of socket.missed()) socket.send(m)
    return socket
  }

  // The app's HTTP publisher, for the carrier.
  async publish(
    url: string,
    body: string
  ): Promise<{ status: number; id: string | null; time?: number }> {
    await Promise.resolve()
    if (this.status !== 200) return { status: this.status, id: null }
    const topic = new URL(url).pathname.slice(1)
    const m = this.post(topic, body, { silent: this.echoFirst })
    if (this.echoFirst) {
      for (const s of this.sockets) if (s.wants(m)) s.send(m)
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    return { status: 200, id: m.id, time: m.time }
  }

  // A message from anyone else, as if published by another client.
  post(
    topic: string,
    message: string,
    opts: Partial<Message> & { silent?: boolean } = {}
  ): Message {
    const { silent, ...carried } = opts
    const m: Message = {
      ...carried,
      id: 'm' + this._next++,
      time: opts.time ?? this.time,
      event: 'message',
      topic,
      message
    }
    this.messages.push(m)
    if (!silent) for (const s of this.sockets) if (s.wants(m)) s.send(m)
    return m
  }
}

export class FakeSocket extends EventEmitter {
  server: FakeNtfy
  topics: string[]
  since: string | null
  closed: boolean

  constructor(server: FakeNtfy, topics: string[], since: string | null) {
    super()
    this.server = server
    this.topics = topics
    this.since = since
    this.closed = false
  }

  wants(m: Message): boolean {
    return this.topics.includes(m.topic)
  }

  // Cached messages it asked for with `since`: from that time on, oldest
  // first.
  missed(): Message[] {
    if (this.since === null) return []
    return this.server.messages
      .filter((m) => this.wants(m) && m.time >= Number(this.since))
      .sort((a, b) => a.time - b.time)
  }

  send(m: unknown): void {
    this.raw(JSON.stringify(m))
  }

  raw(frame: string): void {
    queueMicrotask(() => {
      if (!this.closed) this.emit('data', frame)
    })
  }

  end(): void {
    this.destroy()
  }

  destroy(): void {
    if (this.closed) return
    this.closed = true
    this.server.sockets = this.server.sockets.filter((s) => s !== this)
    queueMicrotask(() => this.emit('close'))
  }
}
