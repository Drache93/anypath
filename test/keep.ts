import test from 'brittle'
import { Keeper, Kept, IRC } from '../lib/keep.ts'
import type { Call, KeptEntry } from '../lib/keep.ts'
import type { Irc } from '../lib/types.ts'
import IrcCarrier from '../lib/irc.ts'
import { FakeIrc, clock, peer } from './fake.ts'

// An always-on device keeping an IRC client, and a log between it and
// another device, as JSON, the way entries travel.
function setup() {
  const c = clock()
  const irc = new FakeIrc('dom')
  const keeper = new Keeper(IRC, { now: c.now })
  const log: KeptEntry[] = []
  keeper.on('entry', (entry: any) => log.push(JSON.parse(JSON.stringify(entry))))
  const calls: Call[] = []
  const kept = new Kept(IRC, (call) => calls.push(JSON.parse(JSON.stringify(call))))
  const catchUp = () => {
    while (kept.applied < log.length) kept.apply(log[kept.applied])
  }
  return { c, irc, keeper, log, kept, calls, catchUp }
}

test('attaching a client writes its properties', (t) => {
  const { irc, keeper, log } = setup()

  keeper.attach(irc)
  t.alike(log, [{ at: 1000, name: null, args: [], props: { ready: false, nick: 'dom' } }])
})

test('what the client does becomes entries, dated, with its properties after', (t) => {
  const { c, irc, keeper, log } = setup()
  keeper.attach(irc)

  c.tick(500)
  irc.welcome()
  irc.emit('message', { from: 'ana', to: '#mesh', text: 'hi', direct: false })

  t.alike(log.slice(1), [
    { at: 1500, name: 'ready', args: [], props: { ready: true, nick: 'dom' } },
    {
      at: 1500,
      name: 'message',
      args: [{ from: 'ana', to: '#mesh', text: 'hi', direct: false }],
      props: { ready: true, nick: 'dom' }
    }
  ])
})

test('events outside the spec are not kept', (t) => {
  const { irc, keeper, log } = setup()
  keeper.attach(irc)

  irc.emit('whatever', 1)
  t.is(log.length, 1)
})

test('a device that was away gets everything it missed, in order, dated', (t) => {
  const { c, irc, keeper, kept, catchUp } = setup()
  keeper.attach(irc)
  irc.welcome()

  c.tick(60_000)
  irc.emit('message', { from: 'ana', to: '#mesh', text: 'one', direct: false })
  c.tick(60_000)
  irc.emit('message', { from: 'bo', to: 'dom', text: 'two', direct: true })

  const got: [string, number | null][] = []
  kept.on('message', (m: any) => got.push([m.text, kept.at]))
  catchUp()

  t.alike(got, [
    ['one', 61_000],
    ['two', 121_000]
  ])
  t.is(kept.at, null, 'no date outside an entry')
  t.is(kept.ready, true)
  t.is(kept.nick, 'dom')
  t.is(kept.applied, 4)
})

test('a follower picks up where it stopped', (t) => {
  const { irc, keeper, log, catchUp } = setup()
  keeper.attach(irc)
  irc.welcome()
  irc.emit('message', { from: 'ana', to: '#mesh', text: 'one', direct: false })

  const later = new Kept(IRC, () => {})
  later.applied = 2
  const got: string[] = []
  later.on('message', (m: any) => got.push(m.text))
  while (later.applied < log.length) later.apply(log[later.applied])

  t.alike(got, ['one'])
  catchUp()
})

test('properties follow the client: nick taken, connection closed', (t) => {
  const { irc, keeper, kept, catchUp } = setup()
  keeper.attach(irc)
  irc.welcome()
  irc.nick = 'dom_'
  irc.emit('rename', { from: 'dom', to: 'dom_' })
  catchUp()
  t.is(kept.nick, 'dom_')

  let closed = false
  kept.on('close', () => (closed = true))
  irc.close()
  catchUp()
  t.ok(closed)
  t.is(kept.ready, false)
})

test("a follower's calls run on the kept client", (t) => {
  const { irc, keeper, kept, calls } = setup()
  keeper.attach(irc)

  kept.privmsg('#mesh', 'hello')
  kept.action('ana', 'waves')
  t.alike(calls, [
    { method: 'privmsg', args: ['#mesh', 'hello'] },
    { method: 'action', args: ['ana', 'waves'] }
  ])

  for (const call of calls) t.ok(keeper.call(call))
  t.alike(irc.lines, ['PRIVMSG #mesh :hello', 'PRIVMSG ana :\x01ACTION waves\x01'])
})

test('only methods in the spec run, since calls come from another device', (t) => {
  const { irc, keeper } = setup()
  keeper.attach(irc)

  t.is(keeper.call({ method: 'close', args: [] }), false)
  t.is(keeper.call({ method: 'privmsg', args: 'not a list' as unknown as unknown[] }), false)
  t.is(irc.ready, false)
  t.alike(irc.lines, [])
})

test('with no client attached, calls are refused', (t) => {
  const { keeper } = setup()
  t.is(keeper.call({ method: 'privmsg', args: ['#mesh', 'hi'] }), false)
})

test('a new client after a reconnect replaces the old one', (t) => {
  const { irc, keeper, log } = setup()
  keeper.attach(irc)

  const next = new FakeIrc('dom')
  keeper.attach(next)
  irc.emit('message', { from: 'ana', to: '#mesh', text: 'old', direct: false })
  t.is(log.length, 2, 'the old client is no longer kept')

  keeper.call({ method: 'privmsg', args: ['#mesh', 'hi'] })
  t.alike(next.lines, ['PRIVMSG #mesh :hi'])
  t.alike(irc.lines, [])
})

test('detached, nothing is kept and calls are refused', (t) => {
  const { irc, keeper, log } = setup()
  keeper.attach(irc)
  keeper.detach()

  irc.welcome()
  t.is(log.length, 1)
  t.is(keeper.call({ method: 'privmsg', args: ['#mesh', 'hi'] }), false)
})

test('the IRC carrier runs on a kept client, through the keeper', (t) => {
  const { irc, keeper, kept, calls, catchUp } = setup()
  const carrier = new IrcCarrier()
  keeper.attach(irc)
  catchUp()
  carrier.attach(kept as unknown as Irc)
  t.is(carrier.state, 'connecting')

  irc.welcome()
  catchUp()
  t.is(carrier.state, 'on')

  irc.emit('names', '#mesh', ['dom', 'ana'])
  catchUp()
  t.is(carrier.reaches(peer({ irc: ['ana'] })), 'now', 'knows who is around')

  const sent = carrier.send(peer({ irc: ['ana'] }), { text: 'back now' })
  t.is(sent.state, 'sent')
  keeper.call(calls[0])
  t.alike(irc.lines, ['PRIVMSG ana :back now'])
})
