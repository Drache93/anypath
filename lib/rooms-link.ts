import b4a from 'b4a'
import c from 'compact-encoding'
import Protomux from 'protomux'
import type { Event } from 'nostr-tools/pure'
import { RECORDS, label, newer } from './rooms.ts'
import type Rooms from './rooms.ts'

// The most a message may be, checked before it's read: an event is under a
// relay's frame, and a list holds at most `RECORDS` records.
const MAX = 65536
// Events that aren't records before a link's channel is closed.
const BAD = 8

interface Channel {
  id: string
  channel: any
  proof: { send(data: Uint8Array): boolean }
  have: { send(data: Uint8Array): boolean }
  event: { send(data: Uint8Array): boolean }
  // They proved they hold the room's secret.
  proved: boolean
  bad: number
  // Closes it for the rest of the connection.
  drop(): void
}

// A connection as Hyperswarm and ble-swarm give them: a Noise stream, open.
interface Connection {
  handshakeHash: Uint8Array
  isInitiator: boolean
  on(event: 'close', fn: () => void): unknown
}

// A connection's rooms: a channel for each the other side is in too, and what
// each is opened by, kept for when they join it later.
interface Link {
  channels: Map<string, Channel>
  names: Map<string, { protocol: string; id: Uint8Array }>
}

type Entry = [name: string, at: number, id: string]

// A room's records (./rooms.ts) over direct links, with no relay: each side
// says what it holds, and sends what the other lacks, then anything new.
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
        if (link?.proved && link !== from) link.event.send(json(event))
      }
    })
  }

  // Any open link, whoever it's with.
  add(conn: Connection): void {
    if (this._conns.has(conn)) return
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
    const mux = Protomux.from(conn)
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
      const open = () => {
        if (!channels.has(id)) this._open(conn, channels, id, key, name)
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
    const link = { id, proved: false, bad: 0 } as Channel
    link.channel = Protomux.from(conn).createChannel({
      ...name,
      onopen: () => link.proof.send(mine),
      onclose: () => {
        link.proved = false
        if (channels.get(id) === link) channels.delete(id)
      }
    })
    // For the rest of this connection.
    const drop = () => {
      Protomux.from(conn).unpair(name)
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
      link.have.send(json(this.rooms.events(id).map(entry)))
    })
    link.have = add((data) => {
      if (link.proved) this._onhave(link, parse(data))
    })
    link.event = add((data) => {
      if (link.proved) this._onevent(link, parse(data))
    })
    channels.set(id, link)
    link.channel.open()
  }

  _onhave(link: Channel, list: unknown): void {
    if (!Array.isArray(list) || list.length > RECORDS * 2 || !list.every(isEntry)) {
      return link.drop()
    }
    const theirs = new Map(list.map(([name, at, id]) => [name, { created_at: at, id }]))
    for (const event of this.rooms.events(link.id)) {
      const held = theirs.get(event.tags[0][1])
      if (held === undefined || newer(event, held)) link.event.send(json(event))
    }
  }

  // Only this room's: another's would have come on its own channel.
  _onevent(link: Channel, event: unknown): void {
    const key = (event as Event | null)?.pubkey
    const ours = typeof key === 'string' && this.rooms.keys().get(key) === link.id
    if (ours && this.rooms.take(event, link) !== null) return
    if (++link.bad >= BAD) link.drop()
  }
}

// Holding the room's secret, said for one end of this link.
function proof(key: Uint8Array, conn: Connection, initiator: boolean): Uint8Array {
  return label(key, (initiator ? 'a ' : 'b ') + b4a.toString(conn.handshakeHash, 'hex'))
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
