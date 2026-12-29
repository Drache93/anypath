import EventEmitter from 'bare-events'
import b4a from 'b4a'
import type { Caps, CarrierState, Incoming, Outgoing, Peer, Reach, Seen, Sent } from './types.ts'

// What wave-replicator's parts look like from here: Broadcast and
// MorseBroadcast play a payload and resolve once it has played, and emit
// `message` for what they hear; WaveReplicator joins the room and emits
// `connection`. All share one Air, made by the app.
export interface Sender extends EventEmitter {
  send(payload: never): Promise<void>
}

export interface Replicator extends EventEmitter {
  join(): void
}

export interface Sound {
  broadcast?: Sender
  morse?: Sender
  replicator?: Replicator
}

// A broadcast over OFDM carries about 1 KB less its header; Morse a line
// someone can listen to, at about a word a second.
const BROADCAST = { text: 1000, throughput: 114 }
const MORSE = { text: 64, throughput: 2 }
// The few small cores a room needs to get going.
const REPLICATE = 4096

// Sound, through wave-replicator: whoever is in earshot, all at once. It
// can't address one person, so it reaches only a room (a channel), and only
// `maybe`, as nobody knows who's listening. A message is `sent` once it has
// played; there's no telling who heard it.
//
// Text goes as a broadcast (inaudible, with a sound on top) or, with
// `prefer: 'morse'` or no broadcast, as Morse people can hear. The
// replicator's connections replicate small cores: `conn.replicate(store)`.
//
// Events: update, sent (Sent), message (Incoming), connection (conn, { via,
// caps }).
export default class WaveCarrier extends EventEmitter {
  name: string
  caps: Caps
  sound: Sound

  _text: { sender: Sender; morse: boolean } | null

  constructor(sound: Sound, opts: { name?: string; prefer?: 'broadcast' | 'morse' } = {}) {
    super()

    this.name = opts.name ?? 'wave'
    this.sound = sound

    const morse = sound.morse !== undefined && (opts.prefer === 'morse' || !sound.broadcast)
    const sender = morse ? sound.morse : sound.broadcast
    this._text = sender === undefined ? null : { sender, morse }

    const limits = this._text === null ? null : morse ? MORSE : BROADCAST
    const replicate = sound.replicator !== undefined
    this.caps = {
      text: limits?.text ?? 0,
      direct: false,
      broadcast: limits !== null,
      replicate,
      files: replicate ? REPLICATE : (limits?.text ?? 0),
      reactions: null,
      replies: null,
      receipts: null,
      throughput: limits?.throughput ?? BROADCAST.throughput,
      range: 'room',
      private: false,
      proves: null,
      data: false
    }

    // Anyone in earshot can play anything: what's longer than the sound
    // carries isn't one of ours, and is dropped before it's read.
    sound.broadcast?.on('message', (payload) => {
      const bytes = payload as Uint8Array
      if (bytes.byteLength <= BROADCAST.text) this._heard(b4a.toString(bytes))
    })
    sound.morse?.on('message', (text) => {
      if ((text as string).length <= MORSE.text) this._heard(text as string)
    })

    if (replicate) {
      sound.replicator!.on('connection', (conn) => {
        this.emit('connection', conn, { via: this.name, caps: this.caps })
      })
      sound.replicator!.join()
    }
  }

  get state(): CarrierState {
    const { broadcast, morse, replicator } = this.sound
    return broadcast || morse || replicator ? 'on' : 'off'
  }

  live(): boolean {
    return this.state === 'on'
  }

  reaches(peer: Peer): Reach {
    return peer.channel && this._text !== null ? 'maybe' : 'no'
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

    if (this._text === null) {
      sent.state = 'failed'
      sent.reason = 'NO_SOUND'
      return sent
    }

    // Everyone in earshot would hear what was meant for one person.
    if (!peer.channel) {
      sent.state = 'failed'
      sent.reason = 'ROOM_ONLY'
      return sent
    }

    if (b4a.byteLength(out.text) > this.caps.text) {
      sent.state = 'failed'
      sent.reason = 'TOO_LONG'
      return sent
    }

    const { sender, morse } = this._text
    sent.id = randomId()
    sent.address = 'room'

    const payload = morse ? out.text : b4a.from(out.text)
    sender.send(payload as never).then(
      () => this._played(sent, null),
      () => this._played(sent, 'NOT_PLAYED')
    )
    return sent
  }

  // Sound has no one to list: listeners are silent.
  peers(): Seen[] {
    return []
  }

  _played(sent: Sent, reason: string | null): void {
    sent.state = reason === null ? 'sent' : 'failed'
    sent.reason = reason
    this.emit('sent', sent)
  }

  _heard(text: string): void {
    const msg: Incoming = { via: this.name, from: 'room', text }
    this.emit('message', msg)
  }
}

// 32 bits, never zero, as the other carriers': to name a send, not a secret.
function randomId(): number {
  return (Math.random() * 0x100000000) >>> 0 || 1
}
