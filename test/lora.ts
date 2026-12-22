import test from 'brittle'
import LoraCarrier from '../lib/lora.ts'
import type { Sent } from '../lib/types.ts'
import { FakeHeard, FakeRadio, clock, peer } from './fake.ts'

const IVAN = '!a7c3e91f'
const MIRA = '!0000beef'

function setup() {
  const c = clock()
  const heard = new FakeHeard({ window: 60_000, now: c.now })
  const lora = new LoraCarrier(heard)
  const radio = new FakeRadio()
  return { c, heard, lora, radio }
}

function on() {
  const s = setup()
  s.lora.attach(s.radio)
  return s
}

function named(longName: string | null, shortName: string | null) {
  return { user: { longName, shortName } }
}

test('off until a radio is attached, on after', (t) => {
  const { lora, radio } = setup()

  t.is(lora.name, 'lora')
  t.is(lora.state, 'off')
  lora.attach(radio)
  t.is(lora.state, 'on')
})

test('can be given another name', (t) => {
  const { heard } = setup()
  t.is(new LoraCarrier(heard, { name: 'mesh' }).name, 'mesh')
})

test('caps: short text, receipts, no replication', (t) => {
  const { lora } = setup()

  t.is(lora.caps.text, 200)
  t.is(lora.caps.receipts, 'delivered')
  t.is(lora.caps.replicate, false)
  t.is(lora.caps.range, 'radio')
})

test('attaching and losing the radio are updates', (t) => {
  t.plan(3)
  const { lora, radio } = setup()

  lora.on('update', () => t.pass())
  lora.attach(radio)
  radio.emit('close')
  t.is(lora.state, 'off')
})

test('a radio replaced on reconnect is let go', (t) => {
  const { lora, heard } = setup()
  const first = new FakeRadio()
  const second = new FakeRadio()
  heard.mark(IVAN)

  lora.attach(first)
  lora.attach(second)
  first.emit('close')

  t.is(lora.state, 'on', 'the old radio closing changes nothing')
  t.is(lora.radio, second)
})

test('detach without a radio does nothing', (t) => {
  t.plan(1)
  const { lora } = setup()

  lora.on('update', () => t.fail())
  lora.detach()
  t.is(lora.state, 'off')
})

test('live only with a radio and a node heard in the window', (t) => {
  const { c, heard, lora, radio } = setup()

  heard.mark(IVAN)
  t.is(lora.live(), false, 'no radio')

  lora.attach(radio)
  t.is(lora.live(), true)

  c.tick(60_001)
  t.is(lora.live(), false, 'heard too long ago')
})

test('reaches no one while the mesh is quiet', (t) => {
  const { lora, radio } = on()
  radio.nodes = new Map([[0xa7c3e91f, named('Ivan', 'IV')]])

  t.is(lora.reaches(peer({ lora: [IVAN] })), 'no')
  t.is(lora.reaches(peer({ lora: ['0'] }, true)), 'no')
})

test('reaches a node heard this session', (t) => {
  const { heard, lora } = on()
  heard.mark(IVAN)

  t.is(lora.reaches(peer({ lora: [IVAN] })), 'now')
})

test('reaches a node in the radio’s node list, never heard', (t) => {
  const { heard, lora, radio } = on()
  heard.mark(MIRA)
  radio.nodes = new Map([[0xa7c3e91f, named('Ivan', 'IV')]])

  t.is(lora.reaches(peer({ lora: [IVAN] })), 'now')
})

test('does not reach a node the radio has never heard of, or a peer with none', (t) => {
  const { heard, lora, radio } = on()
  heard.mark(MIRA)
  radio.nodes = new Map([[0xa7c3e91f, { user: null }]])

  t.is(lora.reaches(peer({ lora: [IVAN] })), 'no')
  t.is(lora.reaches(peer({ irc: ['ivanp'] })), 'no')
})

test('reaches a channel paired with a radio channel, not one without', (t) => {
  const { heard, lora } = on()
  heard.mark(MIRA)

  t.is(lora.reaches(peer({ lora: ['0'] }, true)), 'now')
  t.is(lora.reaches(peer({ lora: [] }, true)), 'no')
})

test('sends to a node by number, with an id to match the ack', (t) => {
  const { heard, lora, radio } = on()
  heard.mark(IVAN)

  const sent = lora.send(peer({ lora: [IVAN] }), { text: 'on the ridge' })

  t.is(sent.via, 'lora')
  t.is(sent.state, 'sending')
  t.is(sent.address, IVAN)
  t.ok(sent.id > 0)
  t.alike(radio.sent, [{ text: 'on the ridge', opts: { to: 0xa7c3e91f, id: sent.id } }])
})

test('sends to the node of theirs heard most recently', (t) => {
  const { c, heard, lora, radio } = on()
  heard.mark(IVAN)
  c.tick(1000)
  heard.mark(MIRA)

  lora.send(peer({ lora: [IVAN, MIRA] }), { text: 'hi' })

  t.is(radio.sent[0].opts.to, 0xbeef)
})

test('sends to a channel by its index', (t) => {
  const { heard, lora, radio } = on()
  heard.mark(IVAN)

  const sent = lora.send(peer({ lora: ['2'] }, true), { text: 'all well' })

  t.is(sent.address, 'channel 2')
  t.alike(radio.sent, [{ text: 'all well', opts: { id: sent.id, channel: 2 } }])
})

test('an action goes as its text: Meshtastic has no actions', (t) => {
  const { heard, lora, radio } = on()
  heard.mark(IVAN)

  lora.send(peer({ lora: [IVAN] }), { text: '* dom waves', action: 'waves' })

  t.is(radio.sent[0].text, '* dom waves')
})

test('fails at once without a radio', (t) => {
  const { lora } = setup()

  const sent = lora.send(peer({ lora: [IVAN] }), { text: 'hi' })
  t.is(sent.state, 'failed')
  t.is(sent.reason, 'RADIO_OFFLINE')
  t.is(sent.address, null)
})

test('a reply or a reaction names the packet it answers', (t) => {
  const { heard, lora, radio } = on()
  heard.mark(IVAN)

  lora.send(peer({ lora: ['2'] }, true), { text: 'on my way', answers: { id: 7 } })
  lora.send(peer({ lora: [IVAN] }), { text: '👍', answers: { id: 8, reaction: true } })

  t.alike(radio.sent[0].opts.reply, { id: 7, emoji: false })
  t.alike(radio.sent[1].opts.reply, { id: 8, emoji: true })
  t.is(radio.sent[1].text, '👍')
  t.is(lora.caps.reactions, 'native')
})

test('fails at once for a channel with no radio channel', (t) => {
  const { lora, radio } = on()

  const sent = lora.send(peer({ lora: [] }, true), { text: 'hi' })
  t.is(sent.reason, 'NO_RADIO_CHANNEL')
  t.is(radio.sent.length, 0)
})

test('fails at once for a node the radio never heard of', (t) => {
  const { lora, radio } = on()

  t.is(lora.send(peer({ lora: [IVAN] }), { text: 'hi' }).reason, 'NO_NODE')
  t.is(lora.send(peer({}), { text: 'hi' }).reason, 'NO_NODE')
  t.is(radio.sent.length, 0)
})

test('a direct message is delivered when its ack comes', (t) => {
  const { heard, lora, radio } = on()
  heard.mark(IVAN)
  const updates: Sent[] = []
  lora.on('sent', (s) => updates.push(s as Sent))

  const sent = lora.send(peer({ lora: [IVAN] }), { text: 'hi' })
  radio.emit('ack', { id: sent.id, delivered: true, reason: '' })

  t.is(sent.state, 'delivered')
  t.is(sent.reason, null)
  t.alike(updates, [sent])
})

test('a channel message is relayed, not delivered, when its ack comes', (t) => {
  const { heard, lora, radio } = on()
  heard.mark(IVAN)

  const sent = lora.send(peer({ lora: ['0'] }, true), { text: 'hi' })
  radio.emit('ack', { id: sent.id, delivered: true, reason: '' })

  t.is(sent.state, 'relayed')
})

test('a failed ack fails the message with the radio’s reason', (t) => {
  const { heard, lora, radio } = on()
  heard.mark(IVAN)

  const sent = lora.send(peer({ lora: [IVAN] }), { text: 'hi' })
  radio.emit('ack', { id: sent.id, delivered: false, reason: 'MAX_RETRANSMIT' })

  t.is(sent.state, 'failed')
  t.is(sent.reason, 'MAX_RETRANSMIT')
})

test('an ack for something else, or a second one, changes nothing', (t) => {
  t.plan(2)
  const { heard, lora, radio } = on()
  heard.mark(IVAN)
  lora.on('sent', () => t.pass('once'))

  const sent = lora.send(peer({ lora: [IVAN] }), { text: 'hi' })
  radio.emit('ack', { id: sent.id + 1, delivered: true, reason: '' })
  radio.emit('ack', { id: sent.id, delivered: true, reason: '' })
  radio.emit('ack', { id: sent.id, delivered: false, reason: 'LATE' })

  t.is(sent.state, 'delivered')
})

test('peers: nodes heard, with name, when, and signal', (t) => {
  const { c, heard, lora, radio } = on()
  radio.nodes = new Map([[0xa7c3e91f, named('Ivan', 'IV')]])
  heard.mark(IVAN)
  radio.emit('message', {
    from: IVAN,
    name: 'IV',
    text: 'hi',
    snr: 5.5,
    rssi: -90,
    hops: 2,
    direct: true
  })
  c.tick(3000)

  t.alike(lora.peers(), [
    {
      carrier: 'lora',
      address: IVAN,
      name: 'Ivan',
      since: 3000,
      reach: 'now',
      detail: { snr: 5.5, rssi: -90, hops: 2, shortName: 'IV' }
    }
  ])
})

test('peers: a node heard of but never heard is listed, as never heard', (t) => {
  const { heard, lora, radio } = on()
  heard.mark(IVAN)
  radio.nodes = new Map<number, { user: unknown }>([
    [0xbeef, named(null, 'MR')],
    [0x1234, { user: null }]
  ])

  const mira = lora.peers().find((p) => p.address === MIRA)!
  t.is(mira.name, 'MR', 'the short name when there is no long one')
  t.is(mira.since, Infinity)
  t.is(lora.peers().length, 2, 'a node with no user info is left out')
})

test('peers: reach no one while the mesh is quiet', (t) => {
  const { c, heard, lora } = on()
  heard.mark(IVAN)
  c.tick(60_001)

  t.is(lora.peers()[0].reach, 'no')
})

test('a message heard is an update', (t) => {
  t.plan(1)
  const { lora, radio } = on()

  lora.on('update', () => t.pass())
  radio.emit('message', {
    from: IVAN,
    name: 'IV',
    text: 'hi',
    snr: 1,
    rssi: -100,
    hops: 0,
    direct: false
  })
})
