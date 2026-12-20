import '#nostr-globals'
import test from 'brittle'
import b4a from 'b4a'
import * as pure from 'nostr-tools/pure'
import GeoCarrier, { derive } from '../lib/geo.ts'
import FakeRelay from './nostr/fake-relay.ts'
import { clock, peer } from './fake.ts'

const SOFIA = 'sx8dc'

// Let queued frames go both ways until nothing moves.
async function settle() {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

function seed(byte = 1) {
  return b4a.alloc(32, byte)
}

async function setup(opts: { nick?: string; limit?: number; each?: number } = {}) {
  const c = clock(1_700_000_000_000)
  const relay = new FakeRelay()
  const carrier = new GeoCarrier(seed(), { now: c.now, ...opts })
  carrier.follow(SOFIA)
  carrier.attach(relay.url, relay.connect())
  await settle()
  return { c, relay, carrier }
}

// Someone else in the cell, as Bitchat writes it: kind 20000, the cell in a
// `g` tag, their nickname in `n`.
function said(text: string, opts: { cell?: string; nick?: string; secret?: Uint8Array } = {}) {
  const tags = [['g', opts.cell ?? SOFIA]]
  if (opts.nick !== undefined) tags.push(['n', opts.nick])
  return pure.finalizeEvent(
    { kind: 20000, created_at: 1_700_000_000, tags, content: text },
    opts.secret ?? pure.generateSecretKey()
  )
}

test('off with no relay, connecting until one serves the cells, then on', async (t) => {
  const relay = new FakeRelay()
  const carrier = new GeoCarrier(seed())

  t.is(carrier.name, 'geo')
  t.is(carrier.state, 'off')

  carrier.follow(SOFIA)
  carrier.attach(relay.url, relay.connect())
  t.is(carrier.state, 'connecting')
  await settle()
  t.is(carrier.state, 'on')
  t.ok(carrier.live())
})

test('caps: public, broadcast only, over the internet', (t) => {
  const carrier = new GeoCarrier(seed())
  t.is(carrier.caps.private, false)
  t.is(carrier.caps.broadcast, true)
  t.is(carrier.caps.direct, false)
  t.is(carrier.caps.range, 'internet')
})

test('subscribes to messages and presence in the cells followed, and follows more later', async (t) => {
  const { relay, carrier } = await setup()

  let [, id, filter] = relay.frames('REQ').at(-1) as [string, string, any]
  t.alike(filter.kinds, [20000, 20001])
  t.alike(filter['#g'], [SOFIA])

  carrier.follow('sx8d')
  await settle()
  ;[, , filter] = relay.frames('REQ').at(-1) as [string, string, any]
  t.alike(filter['#g'], [SOFIA, 'sx8d'])
  t.is((relay.frames('REQ').at(-1) as string[])[1], id, 'the same subscription, replaced')
  t.alike(carrier.followed(), [SOFIA, 'sx8d'])

  carrier.unfollow(SOFIA)
  carrier.unfollow('sx8d')
  await settle()
  t.alike(relay.frames('CLOSE').at(-1), ['CLOSE', id], 'nothing followed: closed')
})

test('cells are kept lower case, and a string that is not one is refused', (t) => {
  const carrier = new GeoCarrier(seed())
  carrier.follow('SX8DC')
  t.alike(carrier.followed(), [SOFIA])
  t.exception(() => carrier.follow('sofia'))
})

test('reaches a cell while a relay is on', async (t) => {
  const { carrier } = await setup()
  t.is(carrier.reaches(peer({ geo: [SOFIA] }, true)), 'now')
  t.is(carrier.reaches(peer({ nostr: ['ab'] })), 'no')
  t.is(new GeoCarrier(seed()).reaches(peer({ geo: [SOFIA] }, true)), 'maybe')
})

test('a message goes out as Bitchat writes one, signed by our key for that cell', async (t) => {
  const { relay, carrier } = await setup({ nick: 'ana' })

  const sent = carrier.send(peer({ geo: [SOFIA] }, true), { text: 'anyone at the market?' })
  t.is(sent.state, 'sending')
  t.is(sent.address, SOFIA)
  await settle()

  const [event] = relay.ephemeral
  t.is(event.kind, 20000)
  t.is(event.content, 'anyone at the market?')
  t.alike(event.tags, [
    ['g', SOFIA],
    ['n', 'ana']
  ])
  t.is(event.pubkey, derive(seed(), SOFIA).publicKey)
  t.ok(pure.verifyEvent(event))
  t.is(sent.state, 'sent', 'once a relay takes it')
})

test('each cell has its own key, the same every time, so cells are not linked', (t) => {
  const a = derive(seed(), SOFIA)
  t.alike(derive(seed(), SOFIA), a, 'stable')
  t.not(derive(seed(), 'sx8d').publicKey, a.publicKey, 'another cell, another key')
  t.not(derive(seed(2), SOFIA).publicKey, a.publicKey, 'another install, another key')
  t.is(pure.getPublicKey(a.secret), a.publicKey)
})

test('no nickname, no n tag; a /me goes as its text', async (t) => {
  const { relay, carrier } = await setup()
  carrier.send(peer({ geo: [SOFIA] }, true), { text: '', action: 'waves' })
  await settle()
  t.alike(relay.ephemeral[0].tags, [['g', SOFIA]])
  t.is(relay.ephemeral[0].content, '/me waves')
})

test('fails at once offline, with no cell, or too long', async (t) => {
  const offline = new GeoCarrier(seed())
  t.is(offline.send(peer({ geo: [SOFIA] }, true), { text: 'hi' }).reason, 'GEO_OFFLINE')

  const { carrier } = await setup()
  t.is(carrier.send(peer({ irc: ['#x'] }, true), { text: 'hi' }).reason, 'NO_CELL')
  t.is(
    carrier.send(peer({ geo: [SOFIA] }, true), { text: 'x'.repeat(carrier.caps.text + 1) }).reason,
    'TOO_LONG'
  )
})

test('failed, with the reason, when every relay refuses it', async (t) => {
  const { relay, carrier } = await setup()
  relay.refuse = 'blocked: no'
  const states: string[] = []
  carrier.on('sent', (s: any) => states.push(s.state + ':' + s.reason))
  carrier.send(peer({ geo: [SOFIA] }, true), { text: 'hi' })
  await settle()
  t.alike(states, ['failed:blocked: no'])
})

test('a message in a followed cell comes in, with who, the cell and their nickname', async (t) => {
  const { relay, carrier } = await setup()
  const ivan = pure.generateSecretKey()
  const got: any[] = []
  carrier.on('message', (m: any) => got.push(m))

  relay.inject(said('at the fountain', { nick: 'ivan', secret: ivan }))
  await settle()

  t.alike(got, [
    { via: 'geo', from: pure.getPublicKey(ivan), text: 'at the fountain', to: SOFIA, name: 'ivan' }
  ])
  const [seen] = carrier.peers()
  t.is(seen.address, pure.getPublicKey(ivan))
  t.is(seen.name, 'ivan')
  t.alike(seen.detail, { cell: SOFIA })
})

test('the same event from two relays comes in once', async (t) => {
  const { relay, carrier } = await setup()
  const other = new FakeRelay('wss://other.test')
  carrier.attach(other.url, other.connect())
  await settle()
  const got: any[] = []
  carrier.on('message', (m: any) => got.push(m))

  const event = said('once')
  relay.inject(event)
  other.inject(event)
  await settle()
  t.is(got.length, 1)
})

test('our own messages, cells not followed, bad signatures and other kinds stay out', async (t) => {
  const { relay, carrier } = await setup()
  const got: any[] = []
  carrier.on('message', (m: any) => got.push(m))

  carrier.send(peer({ geo: [SOFIA] }, true), { text: 'mine' })
  const forged = { ...said('forged'), content: 'changed' }
  const elsewhere = said('far', { cell: 'u33d' })
  const socket = relay.sockets[0]
  for (const event of [forged, elsewhere, { ...said('x'), kind: 1 }]) {
    socket.raw(JSON.stringify(['EVENT', 'geo', event]))
  }
  socket.raw('{not json')
  socket.raw(JSON.stringify(['EVENT', 'geo', said('y'.repeat(70000))]))
  await settle()
  t.is(got.length, 0)
})

test('only so many messages a minute come in from each sender', async (t) => {
  const { c, relay, carrier } = await setup({ each: 2 })
  const got: any[] = []
  carrier.on('message', (m: any) => got.push(m.text))

  const spammer = pure.generateSecretKey()
  for (const text of ['1', '2', '3', '4']) relay.inject(said(text, { secret: spammer }))
  relay.inject(said('maria'))
  await settle()
  t.alike(got, ['1', '2', 'maria'], "one sender's flood doesn't drown anyone else")

  c.tick(60_001)
  relay.inject(said('5', { secret: spammer }))
  await settle()
  t.alike(got, ['1', '2', 'maria', '5'])
})

test('and so many from each cell, however many senders', async (t) => {
  const { c, relay, carrier } = await setup({ limit: 2 })
  const got: any[] = []
  carrier.on('message', (m: any) => got.push(m.text))

  for (const text of ['1', '2', '3']) relay.inject(said(text))
  await settle()
  t.alike(got, ['1', '2'])

  c.tick(60_001)
  relay.inject(said('4'))
  await settle()
  t.alike(got, ['1', '2', '4'])
})

test('what a relay replays from before we followed is marked old', async (t) => {
  const c = clock(1_700_000_000_000)
  const relay = new FakeRelay()
  const carrier = new GeoCarrier(seed(), { now: c.now })
  const got: any[] = []
  carrier.on('message', (m: any) => got.push([m.text, m.old === true]))
  const spammer = pure.generateSecretKey()

  carrier.follow(SOFIA)
  const socket = relay.connect()
  // Arrives before the relay says it's caught up: from its last hour.
  for (let i = 0; i < 12; i++) {
    socket.raw(JSON.stringify(['EVENT', 'geo', said('then ' + i, { secret: spammer })]))
  }
  carrier.attach(relay.url, socket)
  await settle()
  relay.inject(said('now'))
  await settle()

  t.is(got.length, 13, "an hour of one sender's lines isn't held to a minute's limit")
  t.ok(
    got.slice(0, 12).every(([, old]) => old),
    'replayed'
  )
  t.alike(got[12], ['now', false])

  // Following another cell asks again, and its replay is old too.
  socket.raw(JSON.stringify(['EVENT', 'geo', said('there', { cell: 'sx8d' })]))
  carrier.follow('sx8d')
  await settle()
  t.alike(got.at(-1), ['there', true])
  relay.inject(said('live', { cell: 'sx8d' }))
  await settle()
  t.alike(got.at(-1), ['live', false])
})

test('presence: announced only in region, province and city cells, and counted coming in', async (t) => {
  const { relay, carrier } = await setup()
  carrier.follow('sx8dcmp')
  await settle()

  carrier.announce()
  await settle()
  const presence = relay.ephemeral.filter((e) => e.kind === 20001)
  t.is(presence.length, 1, 'not in a block-sized cell, which would say where we are')
  t.alike(presence[0].tags, [['g', SOFIA]])
  t.is(presence[0].content, '')
  t.is(presence[0].pubkey, derive(seed(), SOFIA).publicKey)

  const maria = pure.generateSecretKey()
  relay.inject(
    pure.finalizeEvent(
      { kind: 20001, created_at: 1_700_000_000, tags: [['g', SOFIA]], content: '' },
      maria
    )
  )
  await settle()
  t.ok(carrier.peers().some((p) => p.address === pure.getPublicKey(maria)))
  t.is(carrier.here(SOFIA), 1, 'one other here')
})

test('a closed relay is let go', async (t) => {
  const { relay, carrier } = await setup()
  relay.sockets[0].destroy()
  await settle()
  t.is(carrier.state, 'off')
})

test('watching cells: who is there and how much was said, without following or announcing', async (t) => {
  const { c, relay, carrier } = await setup()
  const got: any[] = []
  carrier.on('message', (m: any) => got.push(m))

  carrier.watch(['sx2wn', 'SX2TY'])
  await settle()
  const [, , filter] = relay.frames('REQ').at(-1) as [string, string, any]
  t.alike(filter['#g'], [SOFIA, 'sx2wn', 'sx2ty'], 'one subscription for followed and watched')
  t.alike(carrier.watched(), ['sx2wn', 'sx2ty'])
  t.alike(carrier.followed(), [SOFIA], 'watching is not following')

  const at = 1_700_000_000 - 60
  relay.inject(said('snow on top', { cell: 'sx2wn' }))
  relay.inject(
    pure.finalizeEvent(
      { kind: 20001, created_at: at, tags: [['g', 'sx2ty']], content: '' },
      pure.generateSecretKey()
    )
  )
  await settle()

  t.is(got.length, 0, 'a watched cell’s messages are counted, not delivered')
  t.alike(carrier.activity('sx2wn'), { here: 1, messages: 1, last: 1_700_000_000_000 })
  t.alike(carrier.activity('sx2ty'), { here: 1, messages: 0, last: null })
  t.alike(carrier.activity('u33d'), { here: 0, messages: 0, last: null }, 'a cell never seen')
  t.is(carrier.peers().length, 0, 'nobody in a watched cell is in peers')

  carrier.announce()
  await settle()
  const ours = relay.ephemeral.filter((e) => e.kind === 20001 && e.pubkey !== undefined)
  const where = ours
    .filter((e) => e.pubkey === derive(seed(), e.tags[0][1]).publicKey)
    .map((e) => e.tags[0][1])
  t.alike(where, [SOFIA], 'presence only where followed')

  c.tick(5 * 60_000)
  t.is(carrier.activity('sx2wn').here, 0, 'here means the last five minutes')
  t.is(carrier.activity('sx2wn').messages, 1, 'messages count for the last hour')
  c.tick(60 * 60_000)
  t.alike(carrier.activity('sx2wn'), { here: 0, messages: 0, last: 1_700_000_000_000 })

  carrier.watch([])
  await settle()
  const [, , after] = relay.frames('REQ').at(-1) as [string, string, any]
  t.alike(after['#g'], [SOFIA])
})

test('activity in a followed cell counts too, and its messages still come in', async (t) => {
  const { relay, carrier } = await setup()
  const got: any[] = []
  carrier.on('message', (m: any) => got.push(m.text))

  relay.inject(said('hi'))
  await settle()
  t.alike(got, ['hi'])
  t.is(carrier.activity(SOFIA).messages, 1)
})

test('old events say when they were sent, not when they arrived', async (t) => {
  const { relay, carrier } = await setup()
  carrier.watch(['sx2wn'])
  const old = pure.finalizeEvent(
    {
      kind: 20000,
      created_at: 1_700_000_000 - 30 * 60,
      tags: [['g', 'sx2wn']],
      content: 'earlier'
    },
    pure.generateSecretKey()
  )
  relay.inject(old)
  await settle()
  t.alike(carrier.activity('sx2wn'), {
    here: 0,
    messages: 1,
    last: (1_700_000_000 - 30 * 60) * 1000
  })
})

test('a watched cell that is not a geohash is refused', (t) => {
  const carrier = new GeoCarrier(seed())
  t.exception(() => carrier.watch(['sofia']))
})

test('the last message stays the last, whatever comes after it', async (t) => {
  const { c, relay, carrier } = await setup()
  carrier.watch(['sx2wn'])
  relay.inject(said('earlier', { cell: 'sx2wn' }))
  await settle()
  c.tick(61 * 60_000)
  relay.inject(
    pure.finalizeEvent(
      { kind: 20001, created_at: Math.floor(c.now() / 1000), tags: [['g', 'sx2wn']], content: '' },
      pure.generateSecretKey()
    )
  )
  await settle()
  t.alike(carrier.activity('sx2wn'), { here: 1, messages: 0, last: 1_700_000_000_000 })
})

test('watching the same cells again asks relays nothing new', async (t) => {
  const { relay, carrier } = await setup()
  carrier.watch(['sx2wn', 'sx2ty'])
  await settle()
  const asked = relay.frames('REQ').length
  carrier.watch(['sx2ty', 'SX2WN'])
  await settle()
  t.is(relay.frames('REQ').length, asked)
})

test('activity is kept while a cell is followed or watched, and dropped after', async (t) => {
  const { relay, carrier } = await setup()
  carrier.follow('sx2wn')
  carrier.watch(['sx2wn'])
  relay.inject(said('one', { cell: 'sx2wn' }))
  relay.inject(said('two'))
  await settle()

  carrier.unfollow('sx2wn')
  t.is(carrier.activity('sx2wn').messages, 1, 'still watched')
  carrier.watch([SOFIA])
  carrier.watch([])
  t.is(carrier.activity(SOFIA).messages, 1, 'still followed')
  t.is(carrier.activity('sx2wn').messages, 0, 'neither: forgotten')
  carrier.unfollow(SOFIA)
  t.is(carrier.activity(SOFIA).messages, 0)
})

test('a cell counts at most a thousand people and messages', async (t) => {
  const { relay, carrier } = await setup({ limit: 2000, each: 2000 })
  carrier.watch(['sx2wn'])
  for (let i = 0; i < 1010; i++) relay.inject(said(String(i), { cell: 'sx2wn' }))
  await settle()
  for (let i = 0; i < 20; i++) await settle()
  const busy = carrier.activity('sx2wn')
  t.ok(busy.here <= 1000 && busy.here > 900, 'here capped')
  t.ok(busy.messages <= 1000 && busy.messages > 900, 'messages capped')
})
