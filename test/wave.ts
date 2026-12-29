import test from 'brittle'
import b4a from 'b4a'
import EventEmitter from 'bare-events'
import AnyPath from '../index.ts'
import WaveCarrier from '../lib/wave.ts'
import type { Incoming, Sent } from '../lib/types.ts'
import { peer } from './fake.ts'

// wave-replicator's Broadcast or MorseBroadcast, played into a test: sends
// resolve when the test says the sound has finished.
class FakeSender extends EventEmitter {
  sent: unknown[]
  _done: (() => void)[]
  _fail: ((err: Error) => void)[]

  constructor() {
    super()
    this.sent = []
    this._done = []
    this._fail = []
  }

  send(payload: unknown): Promise<void> {
    this.sent.push(payload)
    return new Promise((resolve, reject) => {
      this._done.push(resolve)
      this._fail.push(reject)
    })
  }

  finish(): void {
    this._done.shift()!()
    this._fail.shift()
  }

  break(err: Error): void {
    this._done.shift()
    this._fail.shift()!(err)
  }
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

const room = peer({}, true)

test('named wave, in the room, on when given anything to play', (t) => {
  const carrier = new WaveCarrier({ broadcast: new FakeSender() })

  t.is(carrier.name, 'wave')
  t.is(carrier.state, 'on')
  t.is(carrier.live(), true)
  t.is(carrier.caps.range, 'room')
  t.is(carrier.caps.direct, false)
  t.is(carrier.caps.broadcast, true)
})

test('can be given another name', (t) => {
  t.is(new WaveCarrier({ broadcast: new FakeSender() }, { name: 'sound' }).name, 'sound')
})

test('off with nothing to play', (t) => {
  const carrier = new WaveCarrier({})

  t.is(carrier.state, 'off')
  t.is(carrier.live(), false)
  t.is(carrier.caps.text, 0)
  t.is(carrier.reaches(room), 'no')
})

test('reaches the room, maybe: nobody knows who is listening', (t) => {
  const carrier = new WaveCarrier({ broadcast: new FakeSender() })

  t.is(carrier.reaches(room), 'maybe')
})

test('reaches no one person: sound is heard by the whole room', (t) => {
  const carrier = new WaveCarrier({ broadcast: new FakeSender() })

  t.is(carrier.reaches(peer({ wave: ['someone'] })), 'no')
})

test('a broadcast carries about 1 KB; Morse alone, a short line', (t) => {
  const broadcast = new WaveCarrier({ broadcast: new FakeSender() })
  const morse = new WaveCarrier({ morse: new FakeSender() })

  t.ok(broadcast.caps.text >= 900)
  t.ok(morse.caps.text > 0)
  t.ok(morse.caps.text < broadcast.caps.text)
  t.ok(morse.caps.throughput < broadcast.caps.throughput)
})

test('text goes as a broadcast, sending until it has played, then sent', async (t) => {
  const broadcast = new FakeSender()
  const carrier = new WaveCarrier({ broadcast })
  const updates: Sent[] = []
  carrier.on('sent', (s) => updates.push(s as Sent))

  const sent = carrier.send(room, { text: 'meet at the hut' })
  t.is(sent.via, 'wave')
  t.is(sent.state, 'sending')
  t.is(sent.address, 'room')
  t.ok(sent.id > 0)
  t.alike(broadcast.sent, [b4a.from('meet at the hut')])

  broadcast.finish()
  await tick()
  t.is(sent.state, 'sent')
  t.alike(updates, [sent])
})

test('a broadcast that fails to play fails the message', async (t) => {
  const broadcast = new FakeSender()
  const carrier = new WaveCarrier({ broadcast })

  const sent = carrier.send(room, { text: 'hi' })
  broadcast.break(new Error('no speaker'))
  await tick()

  t.is(sent.state, 'failed')
  t.is(sent.reason, 'NOT_PLAYED')
})

test('with only Morse, text goes as Morse', async (t) => {
  const morse = new FakeSender()
  const carrier = new WaveCarrier({ morse })

  const sent = carrier.send(room, { text: 'sos' })
  t.alike(morse.sent, ['sos'])

  morse.finish()
  await tick()
  t.is(sent.state, 'sent')
})

test('with both, text goes as a broadcast unless Morse is asked for', (t) => {
  const broadcast = new FakeSender()
  const morse = new FakeSender()
  const both = new WaveCarrier({ broadcast, morse })
  const audible = new WaveCarrier({ broadcast, morse }, { prefer: 'morse' })

  both.send(room, { text: 'one' })
  audible.send(room, { text: 'two' })

  t.alike(broadcast.sent, [b4a.from('one')])
  t.alike(morse.sent, ['two'])
})

test('Morse can only carry what Morse has, so its caps say text is short', (t) => {
  const carrier = new WaveCarrier({ morse: new FakeSender() })

  t.is(carrier.caps.reactions, null)
  t.is(carrier.caps.receipts, null)
})

test('an action goes as its text', (t) => {
  const broadcast = new FakeSender()
  const carrier = new WaveCarrier({ broadcast })

  carrier.send(room, { text: '* dom waves', action: 'waves' })

  t.alike(broadcast.sent, [b4a.from('* dom waves')])
})

test('fails at once with nothing to play', (t) => {
  const carrier = new WaveCarrier({})

  const sent = carrier.send(room, { text: 'hi' })
  t.is(sent.state, 'failed')
  t.is(sent.reason, 'NO_SOUND')
})

test('a broadcast heard comes in from the room', (t) => {
  t.plan(1)
  const broadcast = new FakeSender()
  const carrier = new WaveCarrier({ broadcast })

  carrier.on('message', (m) =>
    t.alike(m as Incoming, { via: 'wave', from: 'room', text: 'hi all' })
  )
  broadcast.emit('message', b4a.from('hi all'), { id: 1 })
})

test('Morse heard comes in from the room, as Morse gives it', (t) => {
  t.plan(1)
  const morse = new FakeSender()
  const carrier = new WaveCarrier({ morse })

  carrier.on('message', (m) => t.alike(m as Incoming, { via: 'wave', from: 'room', text: 'SOS' }))
  morse.emit('message', 'SOS')
})

test('a broadcast heard that is longer than a broadcast carries is dropped', (t) => {
  const broadcast = new FakeSender()
  const carrier = new WaveCarrier({ broadcast })
  carrier.on('message', () => t.fail('nothing comes in'))

  broadcast.emit('message', b4a.alloc(carrier.caps.text + 1, 0x61), { id: 1 })
  t.pass()
})

test('Morse heard that is longer than Morse carries is dropped', (t) => {
  const morse = new FakeSender()
  const carrier = new WaveCarrier({ morse })
  carrier.on('message', () => t.fail('nothing comes in'))

  morse.emit('message', 'E'.repeat(carrier.caps.text + 1))
  t.pass()
})

test('a broadcast is heard even when text goes as Morse', (t) => {
  t.plan(1)
  const broadcast = new FakeSender()
  const carrier = new WaveCarrier({ broadcast, morse: new FakeSender() }, { prefer: 'morse' })

  carrier.on('message', (m) => t.is((m as Incoming).text.length, 500))
  broadcast.emit('message', b4a.alloc(500, 0x61), { id: 1 })
})

test('text longer than the carrier carries fails at once, and nothing plays', (t) => {
  const morse = new FakeSender()
  const carrier = new WaveCarrier({ morse })

  const sent = carrier.send(room, { text: 'x'.repeat(carrier.caps.text + 1) })
  t.is(sent.state, 'failed')
  t.is(sent.reason, 'TOO_LONG')
  t.alike(morse.sent, [])
})

test('replication: off without a replicator', (t) => {
  const carrier = new WaveCarrier({ broadcast: new FakeSender() })

  t.is(carrier.caps.replicate, false)
})

test('replication: joins the room, and hands out each connection', (t) => {
  t.plan(5)
  const replicator = Object.assign(new EventEmitter(), {
    joined: false,
    join() {
      this.joined = true
    }
  })
  const carrier = new WaveCarrier({ replicator })
  const conn = { replicate() {} }

  t.is(carrier.caps.replicate, true)
  t.ok(carrier.caps.files <= 4096, 'small cores only')
  t.is(replicator.joined, true)

  carrier.on('connection', (c, info) => {
    t.is(c, conn)
    t.alike(info, { via: 'wave', caps: carrier.caps })
  })
  replicator.emit('connection', conn)
})

test('replication alone is on, but carries no messages', (t) => {
  const replicator = Object.assign(new EventEmitter(), { join() {} })
  const carrier = new WaveCarrier({ replicator })

  t.is(carrier.state, 'on')
  t.is(carrier.caps.text, 0)
  t.is(carrier.reaches(room), 'no')
})

test('peers: sound has none to list', (t) => {
  const carrier = new WaveCarrier({ broadcast: new FakeSender() })

  t.alike(carrier.peers(), [])
})

test('a message for one person is never played to the room', (t) => {
  const broadcast = new FakeSender()
  const paths = new AnyPath([new WaveCarrier({ broadcast })])

  const sent = paths.send(peer({ lora: ['!a7c3e91f'] }), { text: 'only for you' })

  t.is(sent.state, 'failed')
  t.is(sent.reason, 'ROOM_ONLY')
  t.alike(broadcast.sent, [])
})
