import test from 'brittle'
import b4a from 'b4a'
import { hello, parseInvite } from 'anypath/ways'
import { ask } from '../lib/asking.ts'
import { choose, link, readRelays, setUp } from '../lib/link.ts'
import Listener from '../lib/listener.ts'
import Machine from '../lib/machine.ts'
import { sendPicture } from '../lib/picture.ts'
import Problem from '../lib/problem.ts'
import { read } from '../lib/reading.ts'
import { parseWords } from '../lib/words.ts'
import FakeRelay from '../../test/nostr/fake-relay.ts'
import { FakeTerminal, NostrPhone, RELAY, setupNostr, settle, until } from './fake.ts'

const HOUR = 60 * 60_000

// `ahead`: the relay's clock of this machine's (ms).
async function start(t: any, opts: { relays?: string[]; ahead?: number } = {}) {
  const all = await setupNostr(t, opts)
  const { home, net, now } = all
  net.ahead = opts.ahead ?? null
  const machine = new Machine(home, net, { now, follow: true })
  t.teardown(() => machine.close())
  const reads = async (opts = {}) => {
    const got: string[] = []
    await read(home, net, (some) => some.forEach((m) => got.push(m.text)), {
      now,
      quiet: 20,
      ...opts
    })
    return got
  }
  return { ...all, machine, reads, person: choose(home, undefined) }
}

test('nostr: setting up takes relays in place of a server', async (t) => {
  const { home } = await setupNostr(t, { alone: true })
  const config = await setUp(home, new FakeTerminal(['wss://A.example.org/ wss://b.test:7']), 'x')
  t.alike((config as any).relays, ['wss://a.example.org', 'wss://b.test:7'])
  t.alike(await setUp(home, new FakeTerminal([]), 'x'), config, 'Enter keeps them')
  t.alike(readRelays('wss://a.test wss://a.test/, wss://a.test/b/'), [
    'wss://a.test',
    'wss://a.test/b'
  ])
  for (const bad of ['wss://', 'ws://a.test', 'wss://a.test https://b.test', 'wss://a.test?x=1']) {
    t.exception(() => readRelays(bad), Problem)
  }
  t.exception(() => readRelays('123456'.replace(/./g, 'wss://$&.test ')), /Up to 5/)
})

test('nostr: linking, and a message goes back', async (t) => {
  const { home, phone, net, now } = await setupNostr(t, { alone: true })
  const terminal = new FakeTerminal(['y'])
  const linking = link(home, net, terminal, { now })
  await until(() => terminal.printed.includes('Waiting'))
  const address = terminal.printed.split('\n').find((line) => line.startsWith('anypath:'))!
  t.alike((parseInvite(address) as any).relays, [RELAY])
  phone.hello()
  t.is((await linking).key, phone.key)
  t.alike(home.config()!.people[0].way, { relays: [RELAY] })
  await until(() => phone.got.length > 0)
  t.ok(phone.got[0].startsWith('Linked.'))
})

test('nostr: a hello from before linking, or another way, is not asked about', async (t) => {
  const { home, phone, key, net, now } = await setupNostr(t, { alone: true })
  phone.say('', { data: hello({ name: 'old', way: { relays: [RELAY] } }), ago: HOUR })
  await settle()
  const terminal = new FakeTerminal(['y'])
  const linking = link(home, net, terminal, { now })
  await until(() => terminal.printed.includes('Waiting'))
  phone.say('', { data: hello({ name: 'ntfy', way: { topic: 'https://ntfy.example.org/x' } }) })
  phone.hello('elsewhere', ['wss://elsewhere.test'])
  const other = new NostrPhone(net, key, now)
  await settle()
  other.hello('new')
  t.is((await linking).name, 'new')
})

test('nostr: send connects first, and says why it could not', async (t) => {
  const { home, phone, net, now, relay, person } = await start(t)
  const sender = new Machine(home, net, { now })
  t.is(await sender.send(person, 'disk full'), null)
  await until(() => phone.got.length > 0)
  t.alike(phone.got, ['disk full'])
  relay.refuse = 'blocked: \u001b[2Jno'
  t.is(await sender.send(person, 'x'), 'the relay said "blocked: [2Jno"')
  t.ok(/too long/.test((await sender.send(person, 'x'.repeat(20_000)))!))
  sender.close()
})

test('nostr: one relay down does not stop the others', async (t) => {
  const { phone, machine, person } = await start(t, { relays: ['wss://gone.test', RELAY] })
  await machine.open()
  t.is(await machine.send(person, 'still here'), null)
  await until(() => phone.got.length > 0)
  t.alike(phone.got, ['still here'])
})

test('nostr: nothing answering is said in words', async (t) => {
  const { machine } = await start(t, { relays: ['wss://gone.test'] })
  await t.exception(machine.open(50), /gone\.test: nobody there/)
})

test('nostr: ask, past what a relay still has from before', async (t) => {
  const { phone, home, net, now, clock, person } = await start(t)
  phone.say('yes', { ago: HOUR })
  await settle()
  const machine = new Machine(home, net, { now, follow: true })
  const asking = ask(machine, person, 'Restart?', { choices: ['yes', 'no'], timeout: 5000 })
  await until(() => phone.got.length > 0)
  t.is(phone.got[0], 'Restart?\n\nAnswer: yes / no')
  clock.ahead += 5000
  phone.say('No')
  t.is(await asking, 'no')
  t.is(phone.got.length, 1, 'nothing said about the old one')
  machine.close()
})

test('nostr: with the clock here wrong, it does not ask', async (t) => {
  const { machine, person } = await start(t, { ahead: HOUR })
  await t.exception(ask(machine, person, 'Go?', { timeout: 50 }), /clock is wrong/)
})

test('nostr: read prints each once, though relays send days again', async (t) => {
  const { phone, reads } = await start(t)
  phone.say('before the first read', { ago: 5 * HOUR })
  await settle()
  t.alike(await reads(), ['before the first read'])
  t.alike(await reads(), [])
  phone.say('one')
  await settle()
  t.alike(await reads(), ['one'])
  const waiting = reads({ wait: true })
  await new Promise((resolve) => setTimeout(resolve, 60))
  phone.say('two')
  t.alike(await waiting, ['two'])
  t.alike(await reads({ wait: true, timeout: 50 }), [])
})

test('nostr: listen runs a word once, and not one from before it ever ran', async (t) => {
  const { phone, home, net, now, clock, machine } = await start(t)
  machine.close()
  phone.say('hi', { ago: HOUR })
  await settle()
  const words = parseWords({ hi: ['echo', 'hello'] }, 'commands.json')
  const run = async (say: () => void) => {
    const one = new Machine(home, net, { now, follow: true, state: home.heard() })
    const listener = new Listener(one, words)
    await one.open()
    say()
    await settle()
    await listener.idle
    await settle()
    one.close()
  }
  await run(() => {})
  t.alike(phone.got, [])
  await run(() => phone.say('hi'))
  t.alike(phone.got, ['hello'])
  await run(() => {})
  t.is(phone.got.length, 1, 'not again after a restart')

  // Missed while it was stopped: too late to run, and it says so.
  clock.ahead += 5000
  phone.say('hi')
  clock.ahead += HOUR
  await run(() => {})
  t.ok(/60 minutes late/.test(phone.got[1]))
  // Dated ahead of now, there's no telling how old it is.
  clock.ahead += HOUR
  await run(() => phone.say('hi', { ago: -HOUR }))
  t.ok(/too far apart/.test(phone.got[2]))
})

test('nostr: a message the phone sends again runs once, and is printed once', async (t) => {
  const { phone, home, net, now, relay, machine, reads } = await start(t)
  machine.close()
  const listening = new Machine(home, net, { now, follow: true, state: home.heard() })
  const words = parseWords({ hi: ['echo', 'hello'] }, 'commands.json')
  let listener = new Listener(listening, words)
  await listening.open()
  // The same message, by its date, in two wraps.
  const written = now() - 1000
  const peer = { channel: false, addresses: { nostr: [phone._machine] } }
  const again = () => phone.carrier.send(peer, { text: 'hi', written })
  again()
  await settle()
  again()
  await settle()
  await listener.idle
  await settle()
  t.alike(phone.got, ['hello'])
  listening.close()

  // Nor after a restart, whatever the relay is full of.
  again()
  const next = new Machine(home, net, { now, follow: true, state: home.heard() })
  listener = new Listener(next, words)
  await next.open()
  await settle()
  await listener.idle
  await settle()
  next.close()
  t.is(phone.got.length, 1)
  t.alike(await reads(), ['hi'])
  again()
  await settle()
  t.alike(await reads(), [])
  t.is(relay.events.length > 4, true)
})

test('nostr: a stranger never makes listen write to disk', async (t) => {
  const { key, home, net, now, machine } = await start(t)
  machine.close()
  const one = new Machine(home, net, { now, follow: true })
  t.teardown(() => one.close())
  new Listener(one, [])
  await one.open()
  let saves = 0
  const save = home.saveHeard.bind(home)
  home.saveHeard = (state) => {
    saves++
    save(state)
  }
  const stranger = new NostrPhone(net, key, now)
  await settle()
  for (let i = 0; i < 5; i++) stranger.say('hi')
  await settle()
  t.is(saves, 0)
})

test('nostr: a relay that stops serving is connected to again', async (t) => {
  const { phone, machine, relay } = await start(t)
  const got: string[] = []
  const logs: string[] = []
  machine.on('message', (msg: any) => got.push(msg.text))
  machine.on('log', (text: any) => logs.push(text))
  await machine.open()
  const mine = relay.sockets[1]
  mine.raw(JSON.stringify(['CLOSED', 'dm', 'error: restarting']))
  await settle()
  t.is(logs[0], 'not connected to ' + RELAY + ': it said "error: restarting"')
  phone.say('meanwhile')
  await until(() => got.length > 0)
  t.alike(got, ['meanwhile'])
})

test('nostr: a clock put right since is asked about again', async (t) => {
  const { net, machine } = await start(t, { ahead: HOUR })
  await machine.open()
  t.ok(await machine.clockOff())
  const real = Date.now
  Date.now = () => real() + HOUR
  net.ahead = 0
  const off = await machine.clockOff()
  Date.now = real
  t.absent(off)
})

test('nostr: with the clock wrong, nothing runs, even what comes before all is in', async (t) => {
  const { phone, home, net, now, relay, machine } = await start(t)
  machine.close()
  home.saveHeard({ since: null, seen: [], taken: [] })
  phone.say('hi')
  await settle()
  net.ahead = HOUR
  const connect = relay.connect.bind(relay)
  relay.connect = () => {
    const socket = connect()
    const push = socket._push.bind(socket)
    socket._push = (msg: any) => {
      if (msg[0] === 'EOSE') setTimeout(() => push(msg), 100)
      else push(msg)
    }
    return socket
  }
  const one = new Machine(home, net, { now, follow: true, state: home.heard() })
  t.teardown(() => one.close())
  const logs: string[] = []
  const listener = new Listener(one, parseWords({ hi: ['echo', 'hello'] }, 'commands.json'))
  listener.on('log', (text: any) => logs.push(text))
  await until(() => logs.length > 0)
  t.is(logs[0], 'hi not run: the clock here is wrong')
})

test('nostr: a picture goes in sealed parts, and back together is the same', async (t) => {
  const { phone, home, net, now, person } = await start(t)
  const data = new Uint8Array(30_000).map((_, i) => i % 251)
  const send = (name: string, data: Uint8Array) =>
    sendPicture(home, net, person, name, data, { now })
  phone.hello('phone', [RELAY], RELAY)
  await settle()
  t.is(await send('night.jpg', data), null)
  await until(() => phone.messages.length === 3)
  const bodies = phone.messages.map((m) => JSON.parse(m.data.body))
  t.ok(phone.messages.every((m) => m.data.type === 'ekho/picture' && m.text === ''))
  t.alike(
    bodies.map((b) => b.n),
    [3, 3, 3]
  )
  t.ok(
    bodies.every((b) => b.id === bodies[0].id && b.type === 'image/jpeg' && b.name === 'night.jpg')
  )
  const whole = b4a.concat(bodies.sort((a, b) => a.i - b.i).map((b) => b4a.from(b.data, 'base64')))
  t.ok(b4a.equals(whole, data))
  t.ok(/not a JPEG/.test((await send('notes.txt', data))!))
  t.ok(/bigger than/.test((await send('big.png', new Uint8Array(400_000)))!))
})

test('nostr: a picture goes only once turned on, and only through the relay picked', async (t) => {
  const { phone, home, net, now, clock, person, relay } = await start(t)
  const OWN = 'wss://own.example.org'
  net.relays.set(OWN, new FakeRelay(OWN))
  phone.carrier.attach(OWN, net.relays.get(OWN)!.connect())
  await settle()
  const data = new Uint8Array(20_000)
  const send = () => sendPicture(home, net, person, 'a.png', data, { now })
  const parts = (at: FakeRelay) => at.events.filter((e) => to(e) === phone.key).length

  t.ok(/hasn't turned on pictures/.test((await send())!))
  t.is(parts(relay) + phone.got.length, 0, 'nothing left this machine')

  // Said long before, on a relay the machine isn't on itself.
  clock.ahead += 1000
  phone.hello('phone', [RELAY], OWN)
  await settle()
  clock.ahead += 40 * 24 * HOUR
  t.is(await send(), null)
  t.is(parts(net.relays.get(OWN)!), 2)
  t.is(parts(relay), 0)

  phone.hello('phone', [RELAY])
  await settle()
  t.ok(/hasn't turned on pictures/.test((await send())!), 'off again')
  t.is(parts(net.relays.get(OWN)!), 2)
})

test('nostr: off counts, whatever else read it first, and in whatever order it comes', async (t) => {
  const { phone, home, net, now, clock, person } = await start(t)
  const send = () => sendPicture(home, net, person, 'a.png', new Uint8Array(10), { now })
  // As a `listen` from before pictures leaves it: read, with nothing of them.
  phone.hello('phone', [RELAY], RELAY)
  await settle()
  home.keep({ ...home.person(phone.key)!, at: now() })
  t.is(await send(), null, 'on')
  clock.ahead += 2000
  phone.hello('phone', [RELAY])
  await settle()
  home.keep({ ...home.person(phone.key)!, at: now() })
  t.ok(/hasn't turned on/.test((await send())!), 'off')

  // Their clock ahead of ours, and the newest first.
  phone.hello('phone', [RELAY], undefined, -20 * 60_000)
  await settle()
  await send()
  phone.hello('phone', [RELAY], RELAY, -10 * 60_000)
  await settle()
  t.ok(/hasn't turned on/.test((await send())!), 'still off')
})

function to(event: any): string {
  return event.tags.find((tag: string[]) => tag[0] === 'p')[1]
}
