import test from 'brittle'
import IrcCarrier from '../lib/irc.ts'
import { FakeIrc, clock, peer } from './fake.ts'

function setup() {
  const c = clock()
  const carrier = new IrcCarrier({ now: c.now })
  const irc = new FakeIrc('dom')
  return { c, carrier, irc }
}

function on() {
  const s = setup()
  s.carrier.attach(s.irc)
  s.irc.welcome()
  return s
}

test('off, then connecting, then on once the server accepts the nick', (t) => {
  const { carrier, irc } = setup()

  t.is(carrier.name, 'irc')
  t.is(carrier.state, 'off')
  carrier.attach(irc)
  t.is(carrier.state, 'connecting')
  t.is(carrier.live(), false)

  irc.welcome()
  t.is(carrier.state, 'on')
  t.is(carrier.live(), true)
})

test('can be given another name', (t) => {
  t.is(new IrcCarrier({ name: 'libera' }).name, 'libera')
})

test('caps: reactions and replies as text, no receipts', (t) => {
  const { carrier } = setup()

  t.is(carrier.caps.reactions, 'text')
  t.is(carrier.caps.replies, 'text')
  t.is(carrier.caps.receipts, null)
  t.is(carrier.caps.range, 'internet')
})

test('the server accepting us, and the connection closing, are updates', (t) => {
  t.plan(3)
  const { carrier, irc } = setup()
  carrier.attach(irc)

  carrier.on('update', () => t.pass())
  irc.welcome()
  irc.close()
  t.is(carrier.state, 'off')
})

test('a client replaced on reconnect is let go', (t) => {
  const { carrier, irc } = on()
  const next = new FakeIrc('dom')

  carrier.attach(next)
  irc.close()

  t.is(carrier.irc, next, 'the old one closing changes nothing')
})

test('reaches anyone with a nick: now when logged in, maybe before', (t) => {
  const { carrier, irc } = setup()
  const ivan = peer({ irc: ['ivanp'] })

  t.is(carrier.reaches(ivan), 'maybe', 'not connected yet')
  carrier.attach(irc)
  irc.welcome()
  t.is(carrier.reaches(ivan), 'now')
  t.is(carrier.reaches(peer({ lora: ['!a7c3e91f'] })), 'no', 'no nick')
})

test('sends a message to their first nick, sent at once', (t) => {
  const { carrier, irc } = on()

  const sent = carrier.send(peer({ irc: ['ivanp', 'ivan_'] }), { text: 'on the ridge' })

  t.is(sent.via, 'irc')
  t.is(sent.state, 'sent')
  t.is(sent.address, 'ivanp')
  t.is(sent.id, 0)
  t.alike(irc.lines, ['PRIVMSG ivanp :on the ridge'])
})

test('sends to a channel the same way', (t) => {
  const { carrier, irc } = on()

  carrier.send(peer({ irc: ['#hills'] }, true), { text: 'all well' })

  t.alike(irc.lines, ['PRIVMSG #hills :all well'])
})

test('sends an action as /me does', (t) => {
  const { carrier, irc } = on()

  carrier.send(peer({ irc: ['ivanp'] }), { text: '* dom waves', action: 'waves' })

  t.alike(irc.lines, ['PRIVMSG ivanp :\x01ACTION waves\x01'])
})

test('fails at once while not logged in, or with no nick', (t) => {
  const { carrier } = setup()

  const offline = carrier.send(peer({ irc: ['ivanp'] }), { text: 'hi' })
  t.is(offline.state, 'failed')
  t.is(offline.reason, 'IRC_OFFLINE')

  const s = on()
  t.is(s.carrier.send(peer({}), { text: 'hi' }).reason, 'NO_NICK')
  t.alike(s.irc.lines, [])
})

test('peers: everyone in our channels, without us, with their network', (t) => {
  const { carrier, irc } = on()

  irc.emit('names', '#hills', ['dom', 'ivanp', 'Base|mt', 'Hut|mc', 'Pip|bc'])
  irc.emit('names', '#valley', ['ivanp'])

  const peers = carrier.peers()
  t.alike(
    peers.map((p) => p.address),
    ['ivanp', 'Base|mt', 'Hut|mc', 'Pip|bc']
  )
  t.alike(peers[0], {
    carrier: 'irc',
    address: 'ivanp',
    name: 'ivanp',
    since: 0,
    reach: 'now',
    detail: { channels: ['#hills', '#valley'], network: 'irc' }
  })
  t.alike(
    peers.map((p) => p.detail.network),
    ['irc', 'meshtastic', 'meshcore', 'bitchat']
  )
})

test('peers: joins and parts move people in and out of channels', (t) => {
  const { carrier, irc } = on()

  irc.emit('join', { nick: 'mira', channel: '#hills' })
  t.alike(carrier.peers()[0].detail.channels, ['#hills'])

  irc.emit('part', { nick: 'mira', channel: '#hills' })
  t.alike(carrier.peers()[0].detail.channels, [], 'still listed, as seen before')
})

test('a line comes in with no proof: anyone can use a nick', (t) => {
  const { carrier, irc } = on()
  const got: any[] = []
  carrier.on('message', (m: any) => got.push(m))

  irc.emit('message', { from: 'petko', to: 'dom', text: 'hi', direct: true })

  t.is(got[0].proof, undefined)
  t.is(carrier.caps.proves, 'server')
})

test('a line the server says came from an account says so', (t) => {
  const { carrier, irc } = on()
  const got: any[] = []
  carrier.on('message', (m: any) => got.push(m))

  irc.emit('message', { from: 'petko', to: 'dom', text: 'hi', direct: true, account: 'petko' })

  t.alike(got[0].proof, { kind: 'server', key: 'petko' })
})

test('peers: someone who spoke to us is listed with when', (t) => {
  const { c, carrier, irc } = on()

  irc.emit('message', { from: 'petko', to: 'dom', text: 'are you there', direct: true })
  c.tick(5000)

  const [petko] = carrier.peers()
  t.is(petko.address, 'petko')
  t.is(petko.since, 5000)
  t.alike(petko.detail.channels, [])
})

test('peers: quits leave, renames follow', (t) => {
  const { carrier, irc } = on()
  irc.emit('names', '#hills', ['mira', 'petko'])

  irc.emit('rename', { from: 'mira', to: 'mira_away' })
  irc.emit('quit', { nick: 'petko' })

  const peers = carrier.peers()
  t.alike(
    peers.map((p) => p.address),
    ['mira_away']
  )
  t.alike(peers[0].detail.channels, ['#hills'])
})

test('peers: nicks match whatever their case', (t) => {
  const { carrier, irc } = on()
  irc.emit('names', '#hills', ['Mira'])

  irc.emit('part', { nick: 'mira', channel: '#hills' })

  t.alike(carrier.peers()[0].detail.channels, [])
})

test('peers: reach no one, and are forgotten, once the connection closes', (t) => {
  const { carrier, irc } = on()
  irc.emit('names', '#hills', ['mira'])

  irc.close()

  t.alike(carrier.peers(), [])
})

test('who is where is an update', (t) => {
  t.plan(4)
  const { carrier, irc } = on()

  carrier.on('update', () => t.pass())
  irc.emit('names', '#hills', ['mira'])
  irc.emit('join', { nick: 'petko', channel: '#hills' })
  irc.emit('part', { nick: 'petko', channel: '#hills' })
  irc.emit('message', { from: 'petko', to: 'dom', text: 'hi', direct: true })
})

test('whois: asked of the server, answered when it answers, whatever the case', async (t) => {
  const { irc, carrier } = on()
  const answer = carrier.query('whois', 'Ana')
  t.alike(irc.lines, ['WHOIS Ana'])
  irc.emit('whois', 'bo', { nick: 'bo' })
  irc.emit('whois', 'ana', { nick: 'ana', host: 'x.irc' })
  t.alike(await answer, { ok: true, value: { nick: 'ana', host: 'x.irc' } })
})

test('whois: no such nick is an answer too', async (t) => {
  const { irc, carrier } = on()
  const answer = carrier.query('whois', 'ghost')
  irc.emit('whois', 'ghost', null)
  t.alike(await answer, { ok: true, value: null })
})

test('whois: not while logged out, and nothing else is asked', async (t) => {
  const { carrier } = setup()
  t.alike(await carrier.query('whois', 'ana'), { ok: false, reason: 'IRC_OFFLINE' })
  const { carrier: up } = on()
  t.alike(await up.query('names', ''), { ok: false, reason: 'UNKNOWN_QUERY' })
})

test('whois: a server that never answers times out', async (t) => {
  const carrier = new IrcCarrier({ timeout: 20 })
  const irc = new FakeIrc('dom')
  carrier.attach(irc)
  irc.welcome()
  t.alike(await carrier.query('whois', 'ana'), { ok: false, reason: 'TIMEOUT' })
})

test('whois: only a nick is asked, never another line', async (t) => {
  const { irc, carrier } = on()
  t.alike(await carrier.query('whois', 'ana\r\nQUIT'), { ok: false, reason: 'BAD_QUERY' })
  t.alike(await carrier.query('whois', 'ana bo'), { ok: false, reason: 'BAD_QUERY' })
  t.alike(await carrier.query('whois', ''), { ok: false, reason: 'BAD_QUERY' })
  t.alike(irc.lines, [])
})

test("list: the server's channels, the busiest first", async (t) => {
  const { irc, carrier } = on()
  const answer = carrier.query('list', '')
  t.alike(irc.lines, ['LIST'])
  const all = [
    { name: '#hills', users: 3, topic: 'Walks' },
    { name: '#town', users: 40, topic: '' }
  ]
  irc.emit('channels', all)
  t.alike(await answer, { ok: true, value: [all[1], all[0]] })
  t.is(all[0].name, '#hills', "the client's own list stays as it was")
})

test('list: only so much of a large server', async (t) => {
  const { irc, carrier } = on()
  const answer = carrier.query('list', '')
  irc.emit(
    'channels',
    Array.from({ length: 5000 }, (_, i) => ({ name: '#c' + i, users: i, topic: 'x'.repeat(390) }))
  )
  const { value } = (await answer) as { value: { name: string; topic: string }[] }
  t.is(value.length, 200)
  t.is(value[0].name, '#c4999')
  t.is(value[0].topic.length, 100)
})

test('list: not while logged out, and one that never comes times out', async (t) => {
  const { carrier } = setup()
  t.alike(await carrier.query('list', ''), { ok: false, reason: 'IRC_OFFLINE' })
  const slow = new IrcCarrier({ timeout: 20 })
  const irc = new FakeIrc('dom')
  slow.attach(irc)
  irc.welcome()
  t.alike(await slow.query('list', ''), { ok: false, reason: 'TIMEOUT' })
})

test('leaving a channel forgets who was only seen there', (t) => {
  const { carrier, irc } = on()
  irc.emit('names', '#hills', ['dom', 'mira', 'petko'])
  irc.emit('names', '#town', ['petko'])
  irc.emit('message', { from: 'ana', to: '#hills', text: 'hi', direct: false })
  irc.emit('part', { nick: 'dom', channel: '#hills' })
  t.alike(
    carrier.peers().map((p) => [p.name, p.detail.channels]),
    [
      ['petko', ['#town']],
      ['ana', []]
    ]
  )
})
