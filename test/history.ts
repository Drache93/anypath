import test from 'brittle'
import Corestore from 'corestore'
import b4a from 'b4a'
import AnyPath from '../index.ts'
import IrcCarrier from '../lib/irc.ts'
import LoraCarrier from '../lib/lora.ts'
import { Recorder, RemoteCarrier } from '../lib/history.ts'
import type { Ask, Record } from '../lib/history.ts'
import { FakeHeard, FakeIrc, FakeLog, clock, peer, settle } from './fake.ts'

// Two of someone's devices, each with its own IRC carrier, its own history
// core and outbox, and the other's core as a remote carrier. Neither is
// special: whichever holds the nick hears IRC, and the other reads it.
function device(name: string, c: { now: () => number }) {
  const irc = new FakeIrc('kai')
  const carrier = new IrcCarrier({ now: c.now })
  carrier.attach(irc)
  const history = new FakeLog<Record>()
  const outbox = new FakeLog<Ask>()
  return { name, irc, carrier, history, outbox }
}

function pair() {
  const c = clock()
  const phone = device('phone', c)
  const pi = device('pi', c)

  const phoneRemote = new RemoteCarrier('irc via pi', 'irc', pi.history, phone.outbox, {
    self: 'phone',
    caps: phone.carrier.caps,
    now: c.now
  })
  const piRemote = new RemoteCarrier('irc via phone', 'irc', phone.history, pi.outbox, {
    self: 'pi',
    caps: pi.carrier.caps,
    now: c.now
  })
  const phonePaths = new AnyPath([phone.carrier, phoneRemote], { now: c.now })
  const piPaths = new AnyPath([pi.carrier, piRemote], { now: c.now })
  const phoneRecorder = new Recorder(phonePaths, phone.history, { now: c.now, every: 0 })
  const piRecorder = new Recorder(piPaths, pi.history, { now: c.now, every: 0 })
  piRecorder.follow(phone.outbox, 'phone')
  phoneRecorder.follow(pi.outbox, 'pi')

  return { c, phone, pi, phoneRemote, piRemote, phonePaths, piPaths, phoneRecorder, piRecorder }
}

async function records(log: FakeLog<Record>): Promise<Record[]> {
  return Promise.all(log.values.map((_, i) => log.get(i)))
}

test('what a device’s carriers hear goes into its own core, dated', async (t) => {
  const { c, pi, piRecorder } = pair()
  pi.irc.welcome()
  c.tick(60_000)
  pi.irc.emit('message', { from: 'ana', to: '#mesh', text: 'anyone on the ridge?', direct: false })
  await piRecorder.flushed()

  const messages = (await records(pi.history)).filter((r) => r.type === 'message')
  t.alike(messages, [
    {
      type: 'message',
      at: 61_000,
      message: { via: 'irc', from: 'ana', text: 'anyone on the ridge?', to: '#mesh', direct: false }
    }
  ])
})

test('a device that was away reads the other’s core from where it stopped', async (t) => {
  const { c, pi, phonePaths, phoneRemote, piRecorder } = pair()
  pi.irc.welcome()
  c.tick(60_000)
  pi.irc.emit('message', { from: 'ana', to: '#mesh', text: 'one', direct: false })
  c.tick(60_000)
  pi.irc.emit('message', { from: 'bo', to: 'kai', text: 'two', direct: true })
  await piRecorder.flushed()
  await settle()

  const got: unknown[] = []
  phonePaths.on('message', (m) => got.push(m))
  const later = new RemoteCarrier('irc via pi', 'irc', pi.history, new FakeLog<Ask>(), {
    self: 'phone',
    caps: phoneRemote.caps,
    start: phoneRemote.read - 1
  })
  const again: any[] = []
  later.on('message', (m) => again.push(m))
  await later.update()

  t.is(again.length, 1, 'only what came after `start`')
  t.is(again[0].text, 'two')
  t.is(again[0].at, 121_000, 'dated when it was said')
  t.is(again[0].via, 'irc', 'on the network it came over')
  t.is(later.read, pi.history.length)
})

test('what proved a message travels with it from the other device', async (t) => {
  const { pi, phonePaths, piRecorder } = pair()
  pi.irc.welcome()
  const got: any[] = []
  phonePaths.on('message', (m) => got.push(m))

  pi.irc.emit('message', { from: 'ana', to: 'kai', text: 'hi', direct: true, account: 'ana' })
  await piRecorder.flushed()
  await settle()

  t.alike(got[0].proof, { kind: 'server', key: 'ana' })
})

test('the remote carrier is the other device’s: state, caps and who it sees', async (t) => {
  const { pi, phone, phoneRemote, phonePaths, piRecorder } = pair()
  t.is(phoneRemote.state, 'off')

  pi.irc.welcome()
  pi.irc.emit('names', '#mesh', ['kai', 'ana'])
  await piRecorder.flushed()
  await phoneRemote.update()

  t.is(phoneRemote.state, 'on')
  t.is(phoneRemote.reaches(peer({ irc: ['ana'] })), 'now')
  t.alike(
    phoneRemote.peers().map((s) => [s.carrier, s.address]),
    [['irc via pi', 'ana']]
  )
  t.is(phonePaths.route(), 'irc via pi', 'with its own IRC off, the phone goes through the other')

  phone.irc.welcome()
  t.is(phonePaths.route(), 'irc', 'and its own once that’s up')
})

test('a send through the other device goes out its carrier, and the result comes back', async (t) => {
  const { pi, phoneRemote, phonePaths, piRecorder } = pair()
  pi.irc.welcome()
  await piRecorder.flushed()
  await phoneRemote.update()

  const changes: string[] = []
  phonePaths.on('sent', (s: any) => changes.push(s.state))
  const sent = phonePaths.send(peer({ irc: ['ana'] }), { text: 'on my way' })
  t.is(sent.via, 'irc via pi')
  t.is(sent.state, 'sending')

  await phoneRemote.flushed()
  await settle()
  await piRecorder.flushed()
  await phoneRemote.update()

  t.alike(pi.irc.lines, ['PRIVMSG ana :on my way'])
  t.is(sent.state, 'sent')
  t.alike(changes, ['sent'])
})

test('a send through the other device still says what it answers', async (t) => {
  const { pi, phonePaths, phoneRemote, piRecorder } = pair()
  pi.irc.welcome()
  await piRecorder.flushed()
  await phoneRemote.update()
  const irc = piRecorder.paths.get('irc')!
  const outs: any[] = []
  const send = irc.send.bind(irc)
  irc.send = (to, out) => {
    outs.push(out)
    return send(to, out)
  }
  phonePaths.send(peer({ irc: ['ana'] }), { text: 'yes', answering: 'a question' })
  await phoneRemote.flushed()
  await settle()
  t.alike(outs, [{ text: 'yes', answering: 'a question' }])
})

test('a message dated by its sender is recorded, and the date travels with it', async (t) => {
  const { pi, phonePaths, piRecorder } = pair()
  pi.irc.welcome()
  const got: any[] = []
  phonePaths.on('message', (m) => got.push(m))

  // As Nostr says it: written a while before it came in.
  pi.carrier.emit('message', { via: 'irc', from: 'ana', text: 'late', written: 5_000 })
  await piRecorder.flushed()
  await settle()

  t.is(got.length, 1)
  t.is(got[0].written, 5_000)
})

test('a device can’t answer for another, and odd asks are skipped', async (t) => {
  const { pi, phone, piRecorder } = pair()
  pi.irc.welcome()

  await phone.outbox.append({
    from: 'mac',
    id: 1,
    via: 'irc',
    address: 'ana',
    channel: false,
    text: 'hi'
  })
  await phone.outbox.append({
    from: 'phone',
    id: 2,
    via: 'lora',
    address: '!a',
    channel: false,
    text: 'hi'
  })
  await phone.outbox.append({
    id: 'x',
    via: 'irc',
    address: 'ana',
    channel: false,
    text: 'hi'
  } as any)
  await phone.outbox.append({
    from: 'phone',
    id: 3,
    via: 'irc',
    address: 'ana',
    channel: false,
    text: 'x'.repeat(5000)
  })
  await settle()
  await piRecorder.flushed()

  const sents = (await records(pi.history)).filter((r) => r.type === 'sent') as any[]
  t.alike(
    sents.map((r) => [r.ask.from, r.ask.id, r.sent.state, r.sent.reason]),
    [
      ['phone', 1, 'sent', null],
      ['phone', 2, 'failed', 'NO_CARRIER']
    ],
    'taken as from the outbox’s device; no carrier fails; the rest skipped'
  )
})

test('a message heard here and found in the other’s core too is one', async (t) => {
  const { c, phone, pi, phonePaths, piRecorder, phoneRemote } = pair()
  const got: any[] = []
  phonePaths.on('message', (m) => got.push(m))

  phone.irc.welcome()
  pi.irc.welcome()
  const line = { from: 'ana', to: '#mesh', text: 'same line', direct: false }
  phone.irc.emit('message', line)
  pi.irc.emit('message', line)
  await piRecorder.flushed()
  await phoneRemote.update()
  t.is(got.length, 1, 'once')

  c.tick(5 * 60_000)
  pi.irc.emit('message', line)
  await piRecorder.flushed()
  await phoneRemote.update()
  t.is(got.length, 2, 'said again later, it’s a new message')

  pi.irc.emit('message', { ...line, text: 'another line' })
  await piRecorder.flushed()
  await phoneRemote.update()
  t.is(got.length, 3)
})

test('what came from the other device isn’t recorded again', async (t) => {
  const { pi, phone, piRecorder, phoneRecorder, phoneRemote } = pair()
  pi.irc.welcome()
  pi.irc.emit('message', { from: 'ana', to: '#mesh', text: 'hi', direct: false })
  await piRecorder.flushed()
  await phoneRemote.update()
  await phoneRecorder.flushed()

  const mine = await records(phone.history)
  t.is(mine.filter((r) => r.type === 'message').length, 0, 'no copy of its messages')
  t.ok(
    mine.every((r) => r.type !== 'carrier' || r.via === 'irc'),
    'nor its carrier’s state'
  )
})

test('who a carrier sees is written at most once per `every`', async (t) => {
  const c = clock()
  const irc = new FakeIrc('kai')
  const carrier = new IrcCarrier({ now: c.now })
  const paths = new AnyPath([carrier])
  const history = new FakeLog<Record>()
  carrier.attach(irc)
  irc.welcome()
  const recorder = new Recorder(paths, history, { now: c.now, every: 50 })
  t.teardown(() => recorder.close())

  irc.emit('names', '#mesh', ['kai', 'ana'])
  irc.emit('names', '#mesh', ['kai', 'ana', 'bo'])
  await recorder.flushed()
  const soon = (await records(history)).filter((r) => r.type === 'carrier').length

  c.tick(100)
  await new Promise((resolve) => setTimeout(resolve, 80))
  await recorder.flushed()
  const all = (await records(history)).filter((r) => r.type === 'carrier') as any[]

  t.is(soon, 1, 'the first right away, the burst after it held back')
  t.is(all.length, 2, 'then the burst in one')
  t.is(all[1].peers.length, 2)
})

test('a carrier going up or down is written at once, however soon after the last', async (t) => {
  const c = clock()
  const irc = new FakeIrc('kai')
  const carrier = new IrcCarrier({ now: c.now })
  const paths = new AnyPath([carrier])
  const history = new FakeLog<Record>()
  const recorder = new Recorder(paths, history, { now: c.now, every: 60_000 })
  t.teardown(() => recorder.close())

  carrier.attach(irc)
  irc.emit('names', '#mesh', ['kai', 'ana'])
  irc.welcome()
  await recorder.flushed()
  const up = (await records(history)).filter((r) => r.type === 'carrier') as any[]
  t.is(up.at(-1).state, 'on', 'up, without waiting')
  t.is(up.at(-1).peers.length, 1, 'with who it sees, held back until then')

  irc.close()
  await recorder.flushed()
  const down = (await records(history)).filter((r) => r.type === 'carrier') as any[]
  t.is(down.at(-1).state, 'off', 'down, without waiting')
})

test('another device that can’t be reached isn’t a way out, whatever it last said', async (t) => {
  const { pi, piRecorder } = pair()
  let reachable = true
  const remote = new RemoteCarrier('irc via pi', 'irc', pi.history, new FakeLog<Ask>(), {
    self: 'phone',
    caps: pi.carrier.caps,
    reachable: () => reachable
  })
  pi.irc.welcome()
  await piRecorder.flushed()
  await remote.update()
  t.is(remote.live(), true)

  reachable = false
  t.is(remote.live(), false)
  t.is(remote.reaches(peer({ irc: ['ana'] })), 'maybe')
})

test('a closed recorder writes nothing more and does no more asks', async (t) => {
  const { c, phone, pi, piRecorder } = pair()
  pi.irc.welcome()
  await piRecorder.flushed()
  const length = pi.history.length

  piRecorder.close()
  c.tick(60_000)
  pi.irc.emit('message', { from: 'ana', to: '#mesh', text: 'anyone on the ridge?', direct: false })
  await phone.outbox.append({
    from: 'phone',
    id: 1,
    via: 'irc',
    address: 'bo',
    channel: false,
    text: 'hi'
  })
  await settle()
  pi.irc.close()
  await settle()
  await piRecorder.flushed()

  t.is(pi.history.length, length, 'nothing written')
  t.alike(pi.irc.lines, [], 'nothing sent')
})

test('restarted after the other device last said its carrier was on, it still knows', async (t) => {
  const { c, pi, phoneRemote, piRecorder } = pair()
  pi.irc.welcome()
  await piRecorder.flushed()
  c.tick(60_000)
  pi.irc.emit('message', { from: 'ana', to: '#mesh', text: 'one', direct: false })
  await piRecorder.flushed()
  await settle()
  t.is(phoneRemote.state, 'on')

  // The phone restarts, picking up from where it read to: past the record
  // that said the pi's IRC was on.
  const restarted = new RemoteCarrier('irc via pi', 'irc', pi.history, new FakeLog<Ask>(), {
    self: 'phone',
    caps: phoneRemote.caps,
    start: phoneRemote.read,
    now: c.now
  })
  const got: unknown[] = []
  restarted.on('message', (m) => got.push(m))
  await restarted.update()

  t.is(restarted.state, 'on', 'its state comes from the last record before `start`')
  t.ok(restarted.live())
  t.is(got.length, 0, 'and nothing already read is said again')
})

test('with nothing recorded yet, the other device’s carrier is off', async (t) => {
  const restarted = new RemoteCarrier(
    'irc via pi',
    'irc',
    new FakeLog<Record>(),
    new FakeLog<Ask>(),
    {
      self: 'phone',
      caps: device('pi', clock()).carrier.caps,
      start: 0
    }
  )
  await restarted.update()
  t.is(restarted.state, 'off')
  t.absent(restarted.live())
})

test('restarted, it takes the newest state before `start`', async (t) => {
  const { pi, phoneRemote, piRecorder } = pair()
  pi.irc.welcome()
  await piRecorder.flushed()
  pi.irc.close()
  await piRecorder.flushed()
  await settle()

  const restarted = new RemoteCarrier('irc via pi', 'irc', pi.history, new FakeLog<Ask>(), {
    self: 'phone',
    caps: phoneRemote.caps,
    start: pi.history.length
  })
  await restarted.update()
  t.is(restarted.state, pi.carrier.state)
  t.not(restarted.state, 'on', 'on, then off: off')
})

test('a question for the other device’s carrier is answered through its core', async (t) => {
  const { pi, phoneRemote, piRecorder } = pair()
  pi.irc.welcome()
  await piRecorder.flushed()
  await phoneRemote.update()

  const answer = phoneRemote.query('whois', 'ana')
  await phoneRemote.flushed()
  await settle()
  t.alike(pi.irc.lines, ['WHOIS ana'], 'asked by the device holding the carrier')
  pi.irc.emit('whois', 'ana', { nick: 'ana', host: 'x.irc' })
  await piRecorder.flushed()
  await settle()
  t.alike(await answer, { ok: true, value: { nick: 'ana', host: 'x.irc' } })
})

test('a question with no carrier to ask is answered as such', async (t) => {
  const { pi, phone, piRecorder } = pair()
  pi.irc.welcome()
  await phone.outbox.append({
    from: 'phone',
    id: 1,
    at: 1000,
    via: 'lora',
    query: 'whois',
    arg: 'ana'
  } as any)
  await settle()
  await piRecorder.flushed()
  const answers = (await records(pi.history)).filter((r) => r.type === 'answer') as any[]
  t.alike(
    answers.map((r) => [r.ask, r.answer]),
    [
      [
        { from: 'phone', id: 1 },
        { ok: false, reason: 'NO_CARRIER' }
      ]
    ]
  )
})

test('a question for a device that can’t be reached isn’t asked', async (t) => {
  const { phone, phoneRemote } = pair()
  t.alike(await phoneRemote.query('whois', 'ana'), { ok: false, reason: 'OFFLINE' })
  t.is(phone.outbox.length, 0)
})

test('a question never answered times out', async (t) => {
  const c = clock()
  const history = new FakeLog<Record>()
  const outbox = new FakeLog<Ask>()
  const remote = new RemoteCarrier('irc via pi', 'irc', history, outbox, {
    self: 'phone',
    caps: new IrcCarrier().caps,
    now: c.now,
    timeout: 20
  })
  await history.append({
    type: 'carrier',
    at: 1000,
    via: 'irc',
    state: 'on',
    caps: remote.caps,
    peers: []
  })
  await remote.update()
  t.alike(await remote.query('whois', 'ana'), { ok: false, reason: 'TIMEOUT' })
})

test('a record of a kind it doesn’t know is passed over', async (t) => {
  const { pi, phoneRemote, piRecorder } = pair()
  pi.irc.welcome()
  await piRecorder.flushed()
  await pi.history.append({ type: 'later', at: 1 } as any)
  await phoneRemote.update()
  t.is(phoneRemote.state, 'on')
  t.is(phoneRemote.read, pi.history.length)
})

test('a question whose carrier fails is answered as failed, and asks go on', async (t) => {
  const { pi, phone, piRecorder } = pair()
  pi.irc.welcome()
  pi.carrier.query = () => {
    throw new Error('boom')
  }
  await phone.outbox.append({
    from: 'phone',
    id: 1,
    at: 1000,
    via: 'irc',
    query: 'whois',
    arg: 'ana'
  } as any)
  await settle()
  pi.carrier.query = () => Promise.reject(new Error('later boom'))
  await phone.outbox.append({
    from: 'phone',
    id: 2,
    at: 1000,
    via: 'irc',
    query: 'whois',
    arg: 'ana'
  } as any)
  await settle()
  await piRecorder.flushed()
  const answers = (await records(pi.history)).filter((r) => r.type === 'answer') as any[]
  t.alike(
    answers.map((r) => r.answer),
    [
      { ok: false, reason: 'FAILED' },
      { ok: false, reason: 'FAILED' }
    ]
  )
})

test('a question asked long ago is skipped: nobody waits for its answer', async (t) => {
  const { c, pi, phone, piRecorder } = pair()
  pi.irc.welcome()
  const at = c.now()
  c.tick(10 * 60_000)
  await phone.outbox.append({
    from: 'phone',
    id: 1,
    at,
    via: 'irc',
    query: 'whois',
    arg: 'ana'
  } as any)
  await settle()
  await piRecorder.flushed()
  t.alike(
    pi.irc.lines.filter((l) => l.startsWith('WHOIS')),
    [],
    'not asked'
  )
  const answers = (await records(pi.history)).filter((r) => r.type === 'answer')
  t.is(answers.length, 0, 'and nothing written for good')
})

test('replies and reactions through another device’s radio go as text, as an ask can’t say what they answer', async (t) => {
  const { c, phone, pi } = pair()
  const { caps } = new LoraCarrier(new FakeHeard({ window: 60_000, now: c.now }))
  t.is(caps.reactions, 'native')
  const remote = new RemoteCarrier('lora via pi', 'lora', pi.history, phone.outbox, {
    self: 'phone',
    caps,
    now: c.now
  })
  await pi.history.append({ type: 'carrier', at: 1000, via: 'lora', state: 'on', caps, peers: [] })
  await remote.update()
  t.is(remote.caps.reactions, 'text')
  t.is(remote.caps.replies, 'text')
})

test('a bad record from the other device is passed over, and the rest is read', async (t) => {
  const { pi, phonePaths, phoneRemote } = pair()
  const heard: string[] = []
  phonePaths.on('message', (msg: any) => heard.push(msg.text))
  const caps = pi.carrier.caps
  const carrier = { type: 'carrier', at: 1, via: 'irc', state: 'on', caps, peers: [] }
  const message = { type: 'message', at: 1 }
  const bad = [
    null,
    5,
    { type: 'message', at: 1, message: null },
    { ...message, message: { via: 'irc', from: 'ana', text: null } },
    { ...message, message: { via: 'irc', from: 'ana', text: 'x'.repeat(100_000) } },
    { ...message, message: { via: 'irc', from: 'ana', text: 'x', link: 5 } },
    { ...carrier, peers: null },
    { ...carrier, peers: [null] },
    { ...carrier, peers: [{ address: 'ana', name: null, since: 0, detail: { channels: 5 } }] },
    { ...carrier, caps: null },
    { ...carrier, state: 'sideways' },
    { type: 'sent', at: 1, sent: null, ask: null },
    { type: 'answer', at: 1, ask: null, answer: null }
  ]
  for (const record of bad) await pi.history.append(record as never)
  await pi.history.append({ ...message, message: { via: 'irc', from: 'ana', text: 'hi' } } as never)
  await phoneRemote.update()
  await settle()

  t.alike(heard, ['hi'])
  t.is(phoneRemote.read, pi.history.length)
  t.not(phoneRemote.state, 'on')
  t.alike(phonePaths.peers(), [])
})

test('closed, it reads nothing more of the other device’s history', async (t) => {
  const { pi, phonePaths, phoneRemote, piRecorder } = pair()
  const heard: string[] = []
  phonePaths.on('message', (msg: any) => heard.push(msg.text))
  pi.irc.welcome()
  pi.irc.emit('message', { from: 'ana', to: 'kai', text: 'one', direct: true })
  await piRecorder.flushed()
  await settle()
  phoneRemote.close()
  pi.irc.emit('message', { from: 'ana', to: 'kai', text: 'two', direct: true })
  await piRecorder.flushed()
  await phoneRemote.update()

  t.alike(heard, ['one'])
})

test('a device no longer yours is not listened to', async (t) => {
  const { pi, piRecorder } = pair()
  const lost = new FakeLog<Ask>()
  const done: number[] = []
  piRecorder.on('done', (device, n) => {
    if (device === 'lost') done.push(n as number)
  })
  const stop = piRecorder.follow(lost, 'lost')
  pi.irc.welcome()
  const ask = { type: 'ask', to: { irc: ['ana'] }, text: 'hi', via: 'irc', from: 'lost' }
  await lost.append({ ...ask, id: 1, at: 1 } as never)
  await settle()
  t.alike(done, [1])

  stop()
  await lost.append({ ...ask, id: 2, at: 2 } as never)
  await settle()
  t.alike(done, [1], 'the later ask is not read')
})

test('a block that isn’t JSON is passed over in history and in an outbox', async (t) => {
  const { c, pi, phonePaths, phoneRemote } = pair()
  const store = new Corestore(await t.tmp())
  t.teardown(() => store.close())
  const history = store.get({ name: 'history', valueEncoding: 'json' })
  const outbox = store.get({ name: 'outbox', valueEncoding: 'json' })
  await history.ready()
  await outbox.ready()
  const raw = (name: string) => store.get({ name, valueEncoding: 'binary' })
  await raw('history').append(b4a.from('{no'))
  await raw('outbox').append(b4a.from('{no'))
  await history.append({ type: 'message', at: 1, message: { via: 'irc', from: 'ana', text: 'hi' } })
  await outbox.append({
    from: 'phone',
    id: 1,
    via: 'irc',
    address: 'ana',
    channel: false,
    text: 'yes'
  })

  const heard: string[] = []
  const remote = new RemoteCarrier('irc via mac', 'irc', history, outbox, {
    self: 'phone',
    caps: phoneRemote.caps,
    now: c.now
  })
  phonePaths.add(remote)
  phonePaths.on('message', (msg: any) => heard.push(msg.text))
  await remote.update()
  t.alike(heard, ['hi'])

  pi.irc.welcome()
  const recorder = new Recorder(new AnyPath([pi.carrier], { now: c.now }), pi.history)
  t.teardown(() => recorder.close())
  const done = new Promise((resolve) => recorder.on('done', (_, at) => at === 2 && resolve(at)))
  recorder.follow(outbox, 'phone')
  t.is(await done, 2)
})

test('closed, a send whose fate it hadn’t heard is failed, and a question answered', async (t) => {
  const { pi, phonePaths, phoneRemote, piRecorder } = pair()
  pi.irc.welcome()
  await piRecorder.flushed()
  await settle()
  piRecorder.close()
  const sent: string[] = []
  phonePaths.on('sent', (s: any) => sent.push(s.state + ' ' + s.reason))
  phoneRemote.send(peer({ irc: ['ana'] }), { text: 'hello' })
  const answer = phoneRemote.query('whois', 'ana')
  phoneRemote.close()

  t.alike(sent, ['failed INTERRUPTED'])
  t.alike(await answer, { ok: false, reason: 'OFFLINE' })
})
