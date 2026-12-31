import EventEmitter from 'bare-events'
import type {
  Answer,
  Incoming,
  Caps,
  CarrierState,
  Irc,
  IrcMessage,
  Listed,
  Outgoing,
  Peer,
  Reach,
  Seen,
  Sent
} from './types.ts'

// What may follow WHOIS: one nick, no masks, lists or channels.
const NICK = /^[^\s,*?!@#:][^\s,*?!@]{0,63}$/

// How many channels are listed, and how much of each one's topic: some
// servers have tens of thousands.
const LISTED = 200
const TOPIC = 100
// A long list comes slower than one answer. Less than a RemoteCarrier waits.
const LIST_TIMEOUT = 25_000

const CAPS: Caps = {
  // Longer text is split into several lines. Onto a mesh, a bridge
  // takes 150 bytes at most.
  text: 400,
  direct: true,
  broadcast: true,
  replicate: false,
  files: 400,
  reactions: 'text',
  replies: 'text',
  receipts: null,
  // Online it's fast; onto the mesh, one line per 10 s.
  throughput: 1000,
  range: 'internet',
  private: false,
  proves: 'server',
  data: false
}

interface Nick {
  name: string
  channels: Set<string>
  // When they last said something, or null if only seen in a channel.
  spoke: number | null
}

// IRC, through an Irc client. A peer's addresses are nicks, or the IRC
// channel for a channel. Sends go straight to `sent`: IRC has no receipts.
//
// It knows who's in the channels it's in, and hears who speaks to it.
//
// Events: update, sent (Sent), message (Incoming).
export default class IrcCarrier extends EventEmitter {
  name: string
  caps: Caps
  now: () => number
  // How long to wait for the server to answer a query.
  timeout: number
  listTimeout: number
  irc: Irc | null

  _nicks: Map<string, Nick>
  _unirc: (() => void) | null

  constructor(opts: { name?: string; now?: () => number; timeout?: number } = {}) {
    super()

    this.name = opts.name ?? 'irc'
    this.caps = CAPS
    this.now = opts.now ?? Date.now
    this.timeout = opts.timeout ?? 15_000
    this.listTimeout = opts.timeout ?? LIST_TIMEOUT
    this.irc = null

    this._nicks = new Map()
    this._unirc = null
  }

  get state(): CarrierState {
    if (this.irc === null) return 'off'
    return this.irc.ready ? 'on' : 'connecting'
  }

  // Use an IRC client, connected or connecting. A previous one is let go.
  attach(irc: Irc): void {
    if (this._unirc !== null) this._unirc()

    const handlers: Record<string, (...args: any[]) => void> = {
      ready: () => this.emit('update'),
      names: (channel: string, nicks: string[]) => {
        for (const nick of nicks) this._nick(nick).channels.add(channel)
        this.emit('update')
      },
      join: ({ nick, channel }: { nick: string; channel: string }) => {
        this._nick(nick).channels.add(channel)
        this.emit('update')
      },
      part: ({ nick, channel }: { nick: string; channel: string }) => {
        if (nick.toLowerCase() === irc.nick.toLowerCase()) this._left(channel)
        else this._nick(nick).channels.delete(channel)
        this.emit('update')
      },
      quit: ({ nick }: { nick: string }) => {
        this._nicks.delete(nick.toLowerCase())
        this.emit('update')
      },
      rename: ({ from, to }: { from: string; to: string }) => {
        const known = this._nicks.get(from.toLowerCase())
        this._nicks.delete(from.toLowerCase())
        if (known !== undefined) this._nicks.set(to.toLowerCase(), { ...known, name: to })
        this.emit('update')
      },
      message: (m: IrcMessage) => {
        this._nick(m.from).spoke = this.now()
        this.emit('update')
        const msg: Incoming = {
          via: this.name,
          from: m.from,
          text: m.text,
          to: m.to,
          direct: m.direct
        }
        // A nick alone proves nothing: only the server naming the account.
        if (m.account !== undefined) msg.proof = { kind: 'server', key: m.account }
        this.emit('message', msg)
      },
      close: () => this.detach()
    }

    for (const [event, fn] of Object.entries(handlers)) irc.on(event, fn)

    this.irc = irc
    this._unirc = () => {
      for (const [event, fn] of Object.entries(handlers)) irc.off(event, fn)
    }
    this.emit('update')
  }

  detach(): void {
    if (this._unirc === null) return
    this._unirc()
    this._unirc = null
    this.irc = null
    this._nicks.clear()
    this.emit('update')
  }

  live(): boolean {
    return this.irc !== null && this.irc.ready
  }

  // Anyone with a nick, while logged in: a DM to a nick not online fails on
  // the server, not here, as nobody can see every nick.
  reaches(peer: Peer): Reach {
    if ((peer.addresses[this.name] ?? []).length === 0) return 'no'
    return this.live() ? 'now' : 'maybe'
  }

  send(peer: Peer, out: Outgoing): Sent {
    const sent: Sent = {
      id: 0,
      via: this.name,
      state: 'sending',
      reason: null,
      address: null,
      as: 'native',
      next: []
    }
    const nicks = peer.addresses[this.name] ?? []

    if (!this.live()) return fail(sent, 'IRC_OFFLINE')
    if (nicks.length === 0) return fail(sent, 'NO_NICK')

    sent.address = nicks[0]
    if (out.action !== undefined) this.irc!.action(sent.address, out.action)
    else this.irc!.privmsg(sent.address, out.text)
    sent.state = 'sent'
    return sent
  }

  // `whois` a nick: what the server says of them, null if there's no such
  // nick. `list`: the server's channels, the busiest first and no more than
  // LISTED of them, as another device keeps the answer in its history.
  query(name: string, arg: string): Promise<Answer> {
    const irc = this.irc
    if (name === 'whois') {
      if (!this.live()) return refused('IRC_OFFLINE')
      if (irc!.whois === undefined) return refused('UNKNOWN_QUERY')
      // A nick and nothing else: no spaces or line breaks to start another line.
      if (!NICK.test(arg)) return refused('BAD_QUERY')
      const wanted = arg.toLowerCase()
      return this._answer(
        'whois',
        (nick: string, info: unknown) =>
          nick.toLowerCase() === wanted ? { ok: true, value: info } : null,
        () => irc!.whois!(arg)
      )
    }
    if (name === 'list') {
      if (!this.live()) return refused('IRC_OFFLINE')
      if (irc!.list === undefined) return refused('UNKNOWN_QUERY')
      return this._answer(
        'channels',
        (all: Listed[]) => ({ ok: true, value: busiest(all) }),
        () => irc!.list!(),
        this.listTimeout
      )
    }
    return refused('UNKNOWN_QUERY')
  }

  // Ask, and wait for the first `event` that `read` takes for the answer.
  _answer(
    event: string,
    read: (...args: any[]) => Answer | null,
    ask: () => void,
    timeout = this.timeout
  ): Promise<Answer> {
    const irc = this.irc!
    return new Promise((resolve) => {
      const done = (answer: Answer) => {
        clearTimeout(timer)
        irc.off(event, got)
        resolve(answer)
      }
      const got = (...args: unknown[]) => {
        const answer = read(...args)
        if (answer !== null) done(answer)
      }
      const timer = setTimeout(() => done({ ok: false, reason: 'TIMEOUT' }), timeout)
      irc.on(event, got)
      ask()
    })
  }

  // Everyone in our channels, and anyone who spoke to us since.
  peers(): Seen[] {
    const ours = this.irc?.nick.toLowerCase()
    const seen: Seen[] = []
    for (const [key, nick] of this._nicks) {
      if (key === ours) continue
      seen.push({
        carrier: this.name,
        address: nick.name,
        name: nick.name,
        // In a channel now counts as heard now.
        since: nick.channels.size > 0 ? 0 : this.now() - nick.spoke!,
        reach: this.live() ? 'now' : 'no',
        detail: { channels: [...nick.channels], network: networkOf(nick.name) }
      })
    }
    return seen
  }

  // Out of a channel, nobody says who's still in it: those only seen there
  // are forgotten.
  _left(channel: string): void {
    for (const [key, nick] of this._nicks) {
      nick.channels.delete(channel)
      if (nick.channels.size === 0 && nick.spoke === null) this._nicks.delete(key)
    }
  }

  _nick(name: string): Nick {
    const key = name.toLowerCase()
    let nick = this._nicks.get(key)
    if (nick === undefined) {
      nick = { name, channels: new Set(), spoke: null }
      this._nicks.set(key, nick)
    }
    return nick
  }
}

// Which network a nick is on: mesh bridges name mesh users `name|mt`
// (Meshtastic), `name|mc` (MeshCore) or `name|bc` (Bitchat).
const SUFFIX: Record<string, string> = { mt: 'meshtastic', mc: 'meshcore', bc: 'bitchat' }

function networkOf(nick: string): string {
  const bar = nick.lastIndexOf('|')
  return (bar === -1 ? undefined : SUFFIX[nick.slice(bar + 1).toLowerCase()]) ?? 'irc'
}

function busiest(all: Listed[]): Listed[] {
  return all
    .slice()
    .sort((a, b) => b.users - a.users)
    .slice(0, LISTED)
    .map(({ name, users, topic }) => ({ name, users, topic: [...topic].slice(0, TOPIC).join('') }))
}

function refused(reason: string): Promise<Answer> {
  return Promise.resolve({ ok: false, reason })
}

function fail(sent: Sent, reason: string): Sent {
  sent.state = 'failed'
  sent.reason = reason
  return sent
}
