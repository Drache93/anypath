import test from 'brittle'
import AnyPath from '../index.ts'
import FakeCarrier, { peer } from './fake.ts'

function three() {
  const a = new FakeCarrier('a')
  const b = new FakeCarrier('b')
  const c = new FakeCarrier('c')
  return { a, b, c }
}

test('carriers are kept in preferred order, unnamed ones after as passed', (t) => {
  const { a, b, c } = three()
  const paths = new AnyPath([a, b, c], { prefer: ['c', 'a'] })

  t.alike(
    paths.carriers.map((x) => x.name),
    ['c', 'a', 'b']
  )
})

test('with no preference, carriers keep the order passed', (t) => {
  const { a, b, c } = three()
  const paths = new AnyPath([b, c, a])

  t.alike(
    paths.carriers.map((x) => x.name),
    ['b', 'c', 'a']
  )
})

test('get finds a carrier by name, or null', (t) => {
  const { a, b } = three()
  const paths = new AnyPath([a, b])

  t.is(paths.get('b'), b)
  t.is(paths.get('nope'), null)
})

test('list shows each carrier with its state, liveness, caps and peer count', (t) => {
  const { a, b } = three()
  b.state = 'waiting'
  b.isLive = false
  a.see('x', 0)
  a.see('y', 10)
  const paths = new AnyPath([a, b])

  t.alike(paths.list(), [
    { name: 'a', state: 'on', live: true, enabled: true, caps: a.caps, peers: 2 },
    { name: 'b', state: 'waiting', live: false, enabled: true, caps: b.caps, peers: 0 }
  ])
})

test('options put carriers reaching now before those that might', (t) => {
  const { a, b, c } = three()
  a.reach.x = 'maybe'
  b.reach.x = 'now'
  c.reach.x = 'now'
  const paths = new AnyPath([a, b, c], { prefer: ['a', 'b', 'c'] })

  t.alike(
    paths.options(peer({ a: ['x'], b: ['x'], c: ['x'] })).map((o) => [o.carrier, o.reach]),
    [
      ['b', 'now'],
      ['c', 'now'],
      ['a', 'maybe']
    ]
  )
})

test('options leave out carriers that cannot reach the peer', (t) => {
  const { a, b } = three()
  a.reach.x = 'no'
  b.reach.x = 'now'
  const paths = new AnyPath([a, b])

  t.alike(
    paths.options(peer({ a: ['x'], b: ['x'] })).map((o) => o.carrier),
    ['b']
  )
  t.alike(paths.options(peer({})), [])
})

test('options leave out carriers whose messages are too short, or carry none', (t) => {
  const short = new FakeCarrier('short', { caps: { text: 10 } })
  const long = new FakeCarrier('long', { caps: { text: 1000 } })
  const none = new FakeCarrier('none', { caps: { text: 0 } })
  for (const c of [short, long, none]) c.reach.x = 'now'
  const paths = new AnyPath([short, long, none])
  const p = peer({ short: ['x'], long: ['x'], none: ['x'] })

  t.alike(
    paths.options(p).map((o) => o.carrier),
    ['short', 'long']
  )
  t.alike(
    paths.options(p, { size: 11 }).map((o) => o.carrier),
    ['long']
  )
  t.alike(
    paths.options(p, { size: 10 }).map((o) => o.carrier),
    ['short', 'long']
  )
})

test('options carry each carrier’s caps', (t) => {
  const a = new FakeCarrier('a', { caps: { reactions: 'text' } })
  a.reach.x = 'now'
  const paths = new AnyPath([a])

  t.is(paths.options(peer({ a: ['x'] }))[0].caps.reactions, 'text')
})

test('route is the first live carrier in preferred order', (t) => {
  const { a, b, c } = three()
  a.isLive = false
  const paths = new AnyPath([a, b, c])

  t.is(paths.route(), 'b')
  b.isLive = false
  t.is(paths.route(), 'c')
})

test('route falls back to the last carrier when none is live', (t) => {
  const { a, b } = three()
  a.isLive = false
  b.isLive = false
  const paths = new AnyPath([a, b])

  t.is(paths.route(), 'b')
})

test('send takes the best option and names the rest in next', (t) => {
  const { a, b, c } = three()
  a.reach.x = 'maybe'
  b.reach.x = 'now'
  c.reach.x = 'now'
  const paths = new AnyPath([a, b, c])

  const sent = paths.send(peer({ a: ['x'], b: ['x'], c: ['x'] }), { text: 'hi' })

  t.is(sent.via, 'b')
  t.alike(sent.next, ['c', 'a'])
  t.is(b.sends.length, 1)
  t.is(a.sends.length + c.sends.length, 0)
})

test('send over a named carrier, even one that cannot reach them', (t) => {
  const { a, b } = three()
  b.reach.x = 'now'
  const paths = new AnyPath([a, b])

  const sent = paths.send(peer({ a: ['x'], b: ['x'] }), { text: 'hi' }, { via: 'a' })

  t.is(sent.via, 'a')
  t.alike(sent.next, ['b'])
})

test('send with no option goes to the route, to fail there with its reason', (t) => {
  const { a, b } = three()
  a.isLive = false
  const paths = new AnyPath([a, b])

  const sent = paths.send(peer({}), { text: 'hi' })

  t.is(sent.via, 'b')
  t.alike(sent.next, [])
})

test('send leaves out carriers too short for the text, counted in bytes', (t) => {
  const small = new FakeCarrier('small', { caps: { text: 4 } })
  const big = new FakeCarrier('big')
  small.reach.x = 'now'
  big.reach.x = 'now'
  const paths = new AnyPath([small, big])
  const p = peer({ small: ['x'], big: ['x'] })

  t.is(paths.send(p, { text: 'abcd' }).via, 'small')
  // Four letters, eight bytes.
  t.is(paths.send(p, { text: 'здра' }).via, 'big')
})

test('a disabled carrier is offered for nothing and is not the route', (t) => {
  const { a, b } = three()
  a.reach.x = 'now'
  b.reach.x = 'now'
  const paths = new AnyPath([a, b])
  const p = peer({ a: ['x'], b: ['x'] })

  paths.enable('a', false)

  t.alike(
    paths.options(p).map((o) => o.carrier),
    ['b']
  )
  t.is(paths.route(), 'b')
  t.is(paths.send(p, { text: 'hi' }).via, 'b')
  t.is(paths.list()[0].enabled, false)

  paths.enable('a', true)
  t.alike(
    paths.options(p).map((o) => o.carrier),
    ['a', 'b']
  )
})

test('carriers can start disabled', (t) => {
  const { a, b } = three()
  const paths = new AnyPath([a, b], { disabled: ['a'] })

  t.is(paths.route(), 'b')
  t.alike(
    paths.list().map((c) => c.enabled),
    [false, true]
  )
})

test('enabling or disabling a carrier is an update', (t) => {
  t.plan(2)
  const { a } = three()
  const paths = new AnyPath([a])

  paths.on('update', () => t.pass())
  paths.enable('a', false)
  paths.enable('a', true)
})

test('updates and sent events from any carrier come through', (t) => {
  t.plan(3)
  const { a, b } = three()
  const paths = new AnyPath([a, b])
  const sent = a.send(peer({ a: ['x'] }), { text: 'hi' })

  paths.on('update', () => t.pass('update'))
  paths.on('sent', (s) => t.is(s, sent))

  a.emit('update')
  b.emit('update')
  a.emit('sent', sent)
})

test('peers without identify: one entry per carrier and address', (t) => {
  const { a, b } = three()
  a.see('x', 50)
  b.see('x', 5)
  const paths = new AnyPath([a, b])

  t.alike(
    paths.peers().map((p) => [p.id, p.since]),
    [
      ['b:x', 5],
      ['a:x', 50]
    ]
  )
})

test('peers with identify: one entry per someone, across carriers', (t) => {
  const { a, b } = three()
  a.see('node1', 60_000, 'maybe', 'Ivan')
  b.see('ivanp', 0, 'now', 'ivanp')
  b.see('mira', 10, 'now')
  const paths = new AnyPath([a, b], {
    identify: (carrier, address) => (address === 'node1' || address === 'ivanp' ? 'ivan' : null)
  })

  const peers = paths.peers()
  t.alike(
    peers.map((p) => p.id),
    ['ivan', 'b:mira']
  )

  const ivan = peers[0]
  t.is(ivan.name, 'Ivan', 'the first carrier with a name gives it')
  t.is(ivan.since, 0, 'heard most recently on any carrier')
  t.is(ivan.best, 'b', 'the carrier that reaches them now')
  t.is(ivan.reach, 'now')
  t.alike(
    ivan.via.map((v) => v.carrier),
    ['a', 'b']
  )
})

test('peers: best goes to the preferred carrier when reach is equal', (t) => {
  const { a, b } = three()
  a.see('x', 10)
  b.see('x', 0)
  const paths = new AnyPath([a, b], { prefer: ['b', 'a'], identify: () => 'same' })

  t.is(paths.peers()[0].best, 'b')
})

test('peers: someone no carrier reaches has no best', (t) => {
  const { a } = three()
  a.see('x', 10, 'no')
  const paths = new AnyPath([a])

  const [x] = paths.peers()
  t.is(x.best, null)
  t.is(x.reach, 'no')
})

test('peers: a disabled carrier’s peers are listed but reach no one', (t) => {
  const { a } = three()
  a.see('x', 10, 'now')
  const paths = new AnyPath([a], { disabled: ['a'] })

  const [x] = paths.peers()
  t.is(x.best, null)
  t.is(x.reach, 'no')
  t.is(x.via[0].carrier, 'a')
})

test('with every carrier turned off there is no route, and a send fails', (t) => {
  const { a } = three()
  a.reach.x = 'now'
  const paths = new AnyPath([a], { disabled: ['a'] })

  t.is(paths.route(), null)
  const sent = paths.send(peer({ a: ['x'] }), { text: 'hi' })
  t.is(sent.state, 'failed')
  t.is(sent.reason, 'NO_CARRIER')
  t.is(sent.via, null)
  t.is(a.sends.length, 0)
})

test('messages from any carrier come through, with the carrier they came over', (t) => {
  t.plan(1)
  const { a, b } = three()
  const paths = new AnyPath([a, b])

  paths.on('message', (m) => t.alike(m, { via: 'b', from: 'x', text: 'hi' }))
  b.emit('message', { via: 'b', from: 'x', text: 'hi' })
})

test('the same words said again over one carrier are another message', (t) => {
  const { a, b } = three()
  const paths = new AnyPath([a, b], { now: () => 1000 })
  const got: string[] = []
  paths.on('message', (m: any) => got.push(m.text))
  const line = { via: 'irc', from: 'ana', to: '#mesh', text: '----' }

  a.emit('message', line)
  a.emit('message', line)
  t.is(got.length, 2, 'as in a paste')

  // Another device’s history, which has both and one missed here.
  b.emit('message', { ...line, at: 900 })
  b.emit('message', { ...line, at: 1000 })
  t.is(got.length, 2, 'both here already')
  b.emit('message', { ...line, at: 1000 })
  t.is(got.length, 3, 'a third only it heard')

  a.emit('message', { ...line, id: '1' })
  a.emit('message', { ...line, id: '1' })
  t.is(got.length, 4, 'one with an id is itself however often it comes')
})

test('the same words with different ids are two messages', (t) => {
  const { a, b } = three()
  const paths = new AnyPath([a, b])
  const got: unknown[] = []
  paths.on('message', (m) => got.push(m))

  b.emit('message', { via: 'b', from: 'room', text: 'yes', id: 'k1:0' })
  b.emit('message', { via: 'b', from: 'room', text: 'yes', id: 'k2:0' })
  b.emit('message', { via: 'b', from: 'room', text: 'yes', id: 'k1:0' })

  t.is(got.length, 2, 'two devices said it; the copy is dropped')
})

test('connections from carriers that replicate come through, with where from', (t) => {
  t.plan(2)
  const a = new FakeCarrier('a', { caps: { replicate: true } })
  const paths = new AnyPath([a])
  const conn = {}

  paths.on('connection', (c, info) => {
    t.is(c, conn)
    t.alike(info, { via: 'a', caps: a.caps })
  })
  a.emit('connection', conn, { via: 'a', caps: a.caps })
})

test('a disabled carrier’s connections are not handed out', (t) => {
  const a = new FakeCarrier('a', { caps: { replicate: true } })
  const paths = new AnyPath([a], { disabled: ['a'] })

  paths.on('connection', () => t.fail())
  a.emit('connection', {}, { via: 'a', caps: a.caps })
  t.pass()
})

test('a carrier added later is offered and routed like the rest, and can be taken away', (t) => {
  const lora = new FakeCarrier('lora', { live: false })
  const paths = new AnyPath([lora], { prefer: ['irc', 'lora'] })
  let updates = 0
  paths.on('update', () => updates++)

  const irc = new FakeCarrier('irc')
  paths.add(irc)
  t.alike(
    paths.carriers.map((c) => c.name),
    ['irc', 'lora'],
    'in preferred order'
  )
  t.is(paths.route(), 'irc')
  irc.emit('update')
  t.is(updates, 2, 'its updates are ours')

  paths.remove('irc')
  t.is(paths.get('irc'), null)
  irc.emit('update')
  t.is(updates, 3, 'and no longer once it’s gone')
})

test('data goes only over a carrier that carries it, never as an empty line', (t) => {
  const plain = new FakeCarrier('plain')
  const nostr = new FakeCarrier('nostr', { caps: { data: true } })
  plain.reach.x = 'now'
  nostr.reach.x = 'maybe'
  const paths = new AnyPath([plain, nostr])
  const data = { type: 'app/keys', body: '{}' }

  const sent = paths.send(peer({ plain: ['x'], nostr: ['x'] }), { text: '', data })
  t.is(sent.via, 'nostr')
  t.alike(sent.next, [])
  t.is(plain.sends.length, 0)

  const lone = new AnyPath([new FakeCarrier('plain')])
  t.is(lone.send(peer({ plain: ['x'] }), { text: '', data }).via, null, 'none: no carrier')
})

test('two different data messages from one sender both come through', (t) => {
  const a = new FakeCarrier('a')
  const paths = new AnyPath([a])
  const got: any[] = []
  paths.on('message', (m) => got.push(m))
  a.emit('message', { via: 'a', from: 'x', text: '', data: { type: 't', body: '1' } })
  a.emit('message', { via: 'a', from: 'x', text: '', data: { type: 't', body: '2' } })
  t.is(got.length, 2)
})
