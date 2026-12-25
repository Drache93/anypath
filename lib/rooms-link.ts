import b4a from 'b4a'
import c from 'compact-encoding'
import muxer from './mux.ts'
import type { Event } from 'nostr-tools/pure'
import { RECORDS, isRecord, label } from './rooms.ts'
import type Rooms from './rooms.ts'

// The most a message may be, checked before it's read: an event is under a
// relay's frame, and a list names at most `LIST` records.
const MAX = 65536
// Messages that make no sense before a link's channel is closed.
const BAD = 8
// The records named in one list we send: a room with more takes several. And
// the most in one of theirs.
const LIST = RECORDS
const MOST = RECORDS * 2

interface Channel {
  id: string
  channel: any
  proof: { send(data: Uint8Array): boolean }
  have: { send(data: Uint8Array): boolean }
  want: { send(data: Uint8Array): boolean }
  event: { send(data: Uint8Array): boolean }
  // They proved they hold the room's secret.
  proved: boolean
  // Records we asked them for, by name, with the id they said they have:
  // nothing else is taken.
  asked: Map<string, string>
  // Records they asked for, going as fast as the link takes them.
  queue: Set<string>
  full: boolean
  // The id of each record sent: none goes twice.
  sent: Map<string, string>
  bad: number
  // Closes it for the rest of the connection.
  drop(): void
}

// A connection as Hyperswarm and ble-swarm give them: a Noise stream, open.
interface Connection {
  handshakeHash: Uint8Array
  isInitiator: boolean
  destroyed: boolean
  destroying?: boolean
  on(event: 'close', fn: () => void): unknown
}

// A connection's rooms: a channel for each the other side is in too, and what
// each is opened by, kept for when they join it later.
interface Link {
  channels: Map<string, Channel>
  names: Map<string, { protocol: string; id: Uint8Array }>
}

// How often the other side may open a room's channel again on one link: each
// time, everything may be asked for again.
const OPENS = 8

type Entry = [name: string, at: number, id: string]

// A room's records (./rooms.ts) over direct links, with no relay: each side
// says what it holds, then what's new, and asks the other for what it lacks.
//
// Each room has a channel of its own, named by its secret and the link's
// handshake: it opens only if the other side is in the room too, and its
// name is different on every link. Whoever isn't in the room sees a name
// they can't place, and how many there are. The name alone proves nothing,
// as it can be sent back, so each side first proves it holds the secret,
// for its own end of this link. Nothing else goes before that.
export default class RoomLinks {
  rooms: Rooms

  _secrets: (id: string) => Uint8Array
  _conns: Map<Connection, Link>

  // `secrets`: the secret each room was followed with.
  constructor(rooms: Rooms, secrets: (id: string) => Uint8Array) {
    this.rooms = rooms

    this._secrets = secrets
    this._conns = new Map()

    rooms.on('rooms', () => {
      for (const conn of this._conns.keys()) this._sync(conn)
    })
    rooms.on('event', (id: unknown, event: unknown, from: unknown) => {
      for (const { channels } of this._conns.values()) {
        const link = channels.get(id as string)
        if (link?.proved && link !== from) link.have.send(json([entry(event as Event)]))
      }
    })
  }

  // Any open link, whoever it's with. One that closed meanwhile is nothing.
  add(conn: Connection): void {
    if (this._conns.has(conn) || conn.destroyed || conn.destroying) return
    this._conns.set(conn, { channels: new Map(), names: new Map() })
    conn.on('close', () => this._conns.delete(conn))
    this._sync(conn)
  }

  // How many links someone in this room is on.
  linked(id: string): number {
    let count = 0
    for (const { channels } of this._conns.values()) if (channels.get(id)?.proved) count++
    return count
  }

  // A channel for each room followed, and none for those left. One the other
  // side isn't in is turned down, and opened again if they ask for it.
  _sync(conn: Connection): void {
    const { channels, names } = this._conns.get(conn)!
    const mux = muxer(conn)
    const followed = this.rooms.followed()
    for (const [id, name] of names) {
      if (followed.includes(id)) continue
      names.delete(id)
      mux.unpair(name)
      channels.get(id)?.channel.close()
    }
    for (const id of followed) {
      if (names.has(id)) continue
      const key = label(this._secrets(id), 'anypath room link')
      const hash = b4a.toString(conn.handshakeHash, 'hex')
      const name = { protocol: 'anypath/rooms/1', id: label(key, 'name ' + hash) }
      names.set(id, name)
      let opens = 0
      const open = () => {
        if (channels.has(id)) return
        if (++opens > OPENS) mux.unpair(name)
        else this._open(conn, channels, id, key, name)
      }
      mux.pair(name, open)
      open()
    }
  }

  _open(
    conn: Connection,
    channels: Map<string, Channel>,
    id: string,
    key: Uint8Array,
    name: { protocol: string; id: Uint8Array }
  ): void {
    const mine = proof(key, conn, conn.isInitiator)
    const theirs = proof(key, conn, !conn.isInitiator)
    const link = {
      id,
      proved: false,
      asked: new Map<string, string>(),
      queue: new Set<string>(),
      full: false,
      sent: new Map<string, string>(),
      bad: 0
    } as unknown as Channel
    link.channel = muxer(conn).createChannel({
      ...name,
      onopen: () => link.proof.send(mine),
      ondrain: () => {
        link.full = false
        this._send(link)
      },
      onclose: () => {
        link.proved = false
        if (channels.get(id) === link) channels.delete(id)
      }
    })
    // The link is closing.
    if (link.channel === null) return
    // For the rest of this connection.
    const drop = () => {
      muxer(conn).unpair(name)
      link.channel.close()
    }
    link.drop = drop
    const add = (fn: (data: Uint8Array) => void) =>
      link.channel.addMessage({
        encoding: c.raw,
        onmessage: (data: Uint8Array) => {
          if (data.byteLength > MAX) drop()
          else fn(data)
        }
      })
    link.proof = add((data) => {
      if (link.proved) return
      if (!b4a.equals(data, theirs)) return drop()
      link.proved = true
      const all = this.rooms.events(id).map(entry)
      do link.have.send(json(all.splice(0, LIST)))
      while (all.length > 0)
    })
    link.have = add((data) => {
      if (link.proved) this._onhave(link, parse(data))
    })
    link.want = add((data) => {
      if (link.proved) this._onwant(link, parse(data))
    })
    link.event = add((data) => {
      if (link.proved) this._onevent(link, parse(data))
    })
    channels.set(id, link)
    link.channel.open()
  }

  _onhave(link: Channel, list: unknown): void {
    if (!isList(list) || !list.every(isEntry)) return bad(link)
    const names: string[] = []
    for (const [name, at, id] of list) {
      if (!this.rooms.wants(link.id, name, at, id) || link.asked.get(name) === id) continue
      // Asked longest ago, and it never came.
      if (link.asked.size >= this.rooms.most * 2) link.asked.delete(link.asked.keys().next().value!)
      link.asked.set(name, id)
      names.push(name)
    }
    if (names.length > 0) link.want.send(json(names))
  }

  _onwant(link: Channel, names: unknown): void {
    if (!isList(names)) return bad(link)
    const held = new Set(this.rooms.events(link.id).map((e) => e.tags[0][1]))
    for (const name of names) if (held.has(name as string)) link.queue.add(name as string)
    // Not now: while a message is read, the mux says there's always room.
    setTimeout(() => this._send(link), 0)
  }

  _send(link: Channel): void {
    if (link.queue.size === 0) return
    const events = new Map(this.rooms.events(link.id).map((e) => [e.tags[0][1], e]))
    for (const name of link.queue) {
      if (link.full || !link.proved) return
      link.queue.delete(name)
      const event = events.get(name)
      if (event === undefined || link.sent.get(name) === event.id) continue
      link.sent.set(name, event.id)
      if (link.event.send(json(event)) === false) link.full = true
    }
  }

  // Only what was asked for is looked at. One of theirs we don't keep after
  // all is fine.
  _onevent(link: Channel, event: unknown): void {
    if (!isRecord(event) || this.rooms.keys().get(event.pubkey) !== link.id) return bad(link)
    const asked = link.asked.get(event.tags[0][1])
    if (asked === undefined) return
    if (asked === event.id) link.asked.delete(event.tags[0][1])
    if (this.rooms.take(event, link) === null) bad(link)
  }
}

function bad(link: Channel): void {
  if (++link.bad >= BAD) link.drop()
}

// Holding the room's secret, said for one end of this link.
function proof(key: Uint8Array, conn: Connection, initiator: boolean): Uint8Array {
  return label(key, (initiator ? 'a ' : 'b ') + b4a.toString(conn.handshakeHash, 'hex'))
}

function isList(value: unknown): value is unknown[] {
  return Array.isArray(value) && value.length <= MOST
}

function entry(event: Event): Entry {
  return [event.tags[0][1], event.created_at, event.id]
}

function isEntry(value: any): value is Entry {
  return (
    Array.isArray(value) &&
    typeof value[0] === 'string' &&
    Number.isSafeInteger(value[1]) &&
    typeof value[2] === 'string'
  )
}

function json(value: unknown): Uint8Array {
  return b4a.from(JSON.stringify(value))
}

function parse(data: Uint8Array): unknown {
  try {
    return JSON.parse(b4a.toString(data))
  } catch {
    return null
  }
}
