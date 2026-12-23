import test from 'brittle'
import NtfyCarrier from '../lib/ntfy.ts'
import type { NtfyState } from '../lib/ntfy.ts'
import FakeNtfy from './ntfy/fake-server.ts'
import { peer } from './fake.ts'

const SERVER = 'https://ntfy.example.org'
const ALERTS = SERVER + '/alerts'
const PI = SERVER + '/pi'

async function settle() {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

function setup(topics = [ALERTS, PI]) {
  const server = new FakeNtfy(SERVER)
  return { server, carrier: start(server, topics) }
}

// A carrier on that server, as the app makes one each run, handing back what
// the last one said to save.
function start(
  server: FakeNtfy,
  topics: string[],
  state?: NtfyState,
  { now = () => server.time * 1000 } = {}
) {
  const carrier = new NtfyCarrier(
    {
      open: (url) => server.open(url),
      publish: (url, text) => server.publish(url, text)
    },
    { now, state }
  )
  for (const topic of topics) carrier.follow(topic)
  return carrier
}

test('off until a topic is followed, then on once the server answers', async (t) => {
  const server = new FakeNtfy(SERVER)
  const carrier = new NtfyCarrier({
    open: (url) => server.open(url),
    publish: (url, text) => server.publish(url, text)
  })
  t.is(carrier.name, 'ntfy')
  t.is(carrier.state, 'off')

  carrier.follow(ALERTS)
  t.is(carrier.state, 'connecting')
  await settle()
  t.is(carrier.state, 'on')
  t.is(carrier.live(), true)
})

test('one subscription per server, for all its topics', async (t) => {
  const { server } = setup()
  await settle()
  t.is(server.sockets.length, 1)
  t.alike(server.sockets[0].topics.sort(), ['alerts', 'pi'])
})

test('caps: topics only, not private, 4 KB', (t) => {
  const { carrier } = setup()
  t.is(carrier.caps.direct, false)
  t.is(carrier.caps.broadcast, true)
  t.is(carrier.caps.private, false)
  t.is(carrier.caps.text, 4096)
  t.is(carrier.caps.range, 'internet')
})

test('a message on a followed topic comes in, from that topic', async (t) => {
  const { server, carrier } = setup()
  const got: any[] = []
  carrier.on('message', (m: any) => got.push(m))
  await settle()

  server.post('alerts', 'door opened', { title: 'front door' })
  server.post('other', 'not ours')
  await settle()

  t.alike(got, [
    {
      via: 'ntfy',
      from: ALERTS,
      to: ALERTS,
      text: 'front door: door opened',
      alert: { title: 'front door', body: 'door opened' }
    }
  ])
})

test('an alert comes with what its sender laid out', async (t) => {
  const { server, carrier } = setup()
  const got: any[] = []
  carrier.on('message', (m: any) => got.push(m))
  await settle()

  const url = SERVER + '/file/abc.jpg'
  server.post('alerts', 'someone is there', {
    title: 'front door',
    priority: 5,
    tags: ['warning', 'porch'],
    click: 'https://cam.example.org/front',
    attachment: { name: 'front.jpg', url, type: 'image/jpeg', size: 1234 },
    actions: [{ action: 'http', label: 'open', url: 'http://192.168.1.1/open' }]
  })
  server.post('alerts', 'plain', { priority: 3, tags: [] })
  await settle()

  t.alike(got[0].alert, {
    title: 'front door',
    body: 'someone is there',
    priority: 5,
    tags: ['warning', 'porch'],
    click: 'https://cam.example.org/front',
    file: { name: 'front.jpg', url, type: 'image/jpeg' },
    buttons: 1
  })
  t.alike(got[1].alert, { body: 'plain' }, 'nothing said, nothing there')
})

test("an alert's parts that make no sense are left out, its words kept", async (t) => {
  const { server, carrier } = setup()
  const got: any[] = []
  carrier.on('message', (m: any) => got.push(m))
  await settle()

  server.post('alerts', 'still here', {
    title: '😀'.repeat(300),
    priority: 9,
    tags: [1, '', 'ok', null],
    click: { url: 'x' },
    attachment: { name: 'x' },
    actions: 'none'
  })
  server.post('alerts', 'and here', { tags: 'warning', click: 'x'.repeat(5000), attachment: null })
  // A line break or a mark that turns text round would hide where it goes.
  server.post('alerts', 'hid', { click: 'https://evil.example/\na.bank.example' })
  server.post('alerts', 'hid too', { click: 'https://evil.example/\u202emoc' })
  await settle()

  t.alike(got[0].alert, { title: '😀'.repeat(250), body: 'still here', tags: ['ok'] })
  t.alike(got[1].alert, { body: 'and here' })
  t.alike(got[2].alert, { body: 'hid' })
  t.alike(got[3].alert, { body: 'hid too' })
})

test('the same message twice comes in once', async (t) => {
  const { server, carrier } = setup()
  const got: any[] = []
  carrier.on('message', (m: any) => got.push(m))
  await settle()

  const m = server.post('alerts', 'once')
  server.sockets[0].send(m)
  await settle()
  t.is(got.length, 1)
})

test('frames that are too big or not JSON are refused unread', async (t) => {
  const { server, carrier } = setup()
  const got: any[] = []
  carrier.on('message', (m: any) => got.push(m))
  await settle()

  server.sockets[0].raw('not json')
  server.sockets[0].raw(
    JSON.stringify({ id: 'x', event: 'message', topic: 'alerts', message: 'x'.repeat(70_000) })
  )
  await settle()
  t.is(got.length, 0)
  t.is(carrier.state, 'on')
})

test('reaches a followed topic now, others maybe, and nobody without a topic', async (t) => {
  const { carrier } = setup([ALERTS])
  await settle()
  t.is(carrier.reaches(peer({ ntfy: [ALERTS] }, true)), 'now')
  t.is(carrier.reaches(peer({ ntfy: [SERVER + '/elsewhere'] }, true)), 'maybe')
  t.is(carrier.reaches(peer({ irc: ['#alerts'] }, true)), 'no')
})

test('a message to a topic is published there, and sent once the server takes it', async (t) => {
  const { server, carrier } = setup()
  await settle()
  const changes: string[] = []
  carrier.on('sent', (s: any) => changes.push(s.state))

  const sent = carrier.send(peer({ ntfy: [PI] }, true), { text: 'reboot done' })
  t.is(sent.via, 'ntfy')
  t.is(sent.state, 'sending')
  t.is(sent.address, PI)
  await settle()

  t.is(sent.state, 'sent')
  t.alike(changes, ['sent'])
  t.is(server.messages.at(-1)!.message, 'reboot done')
})

test('our own message is not heard back, even when the echo beats the answer', async (t) => {
  const { server, carrier } = setup()
  const got: any[] = []
  carrier.on('message', (m: any) => got.push(m))
  await settle()

  carrier.send(peer({ ntfy: [PI] }, true), { text: 'mine' })
  await settle()
  server.echoFirst = true
  carrier.send(peer({ ntfy: [PI] }, true), { text: 'mine too' })
  await settle()

  t.is(got.length, 0)
})

test('failed with the server status when it refuses', async (t) => {
  const { server, carrier } = setup()
  await settle()
  server.status = 403
  const sent = carrier.send(peer({ ntfy: [PI] }, true), { text: 'hi' })
  await settle()
  t.is(sent.state, 'failed')
  t.is(sent.reason, 'NTFY_403')
})

test('fails at once offline, with no topic, or too long', async (t) => {
  const server = new FakeNtfy(SERVER)
  const offline = new NtfyCarrier({
    open: (url) => server.open(url),
    publish: (url, text) => server.publish(url, text)
  })
  t.is(offline.send(peer({ ntfy: [PI] }, true), { text: 'hi' }).reason, 'NTFY_OFFLINE')

  const { carrier } = setup()
  await settle()
  t.is(carrier.send(peer({ irc: ['#x'] }, true), { text: 'hi' }).reason, 'NO_TOPIC')
  t.is(carrier.send(peer({ ntfy: [PI] }, true), { text: 'x'.repeat(4097) }).reason, 'TOO_LONG')
})

test('resubscribing asks for what came since the last message seen', async (t) => {
  const { server, carrier } = setup([ALERTS])
  const got: string[] = []
  carrier.on('message', (m: any) => got.push(m.text))
  await settle()
  server.post('alerts', 'one')
  await settle()

  server.sockets[0].destroy()
  await settle()
  t.is(carrier.state, 'off', 'the app reopens it, as for any link')
  server.post('alerts', 'missed')

  carrier.reconnect(SERVER)
  await settle()
  t.alike(got, ['one', 'missed'])
})

test('a first subscription asks for nothing old', async (t) => {
  const { server } = setup([ALERTS])
  await settle()
  t.is(server.sockets[0].since, null)
})

test('unfollowing the last topic of a server hangs up on it', async (t) => {
  const { server, carrier } = setup()
  await settle()
  carrier.unfollow(ALERTS)
  await settle()
  t.alike(server.sockets[0].topics, ['pi'], 'the rest resubscribed')
  carrier.unfollow(PI)
  await settle()
  t.is(server.sockets.length, 0)
  t.is(carrier.state, 'off')
})

test('followed topics show in peers', async (t) => {
  const { carrier } = setup([ALERTS])
  await settle()
  const [seen] = carrier.peers()
  t.is(seen.address, ALERTS)
  t.is(seen.reach, 'now')
})

test('works where URL has no origin, as on some Bare runtimes', async (t) => {
  const Real = globalThis.URL
  class NoOrigin extends Real {
    get origin(): string {
      return undefined as unknown as string
    }
  }
  globalThis.URL = NoOrigin as typeof URL
  t.teardown(() => {
    globalThis.URL = Real
  })

  const { server, carrier } = setup([ALERTS])
  await settle()
  t.is(server.sockets.length, 1)
  t.alike(server.sockets[0].topics, ['alerts'])
  carrier.reconnect(SERVER)
  carrier.unfollow(ALERTS)
  await settle()
  t.is(server.sockets.length, 0)
})

test('unfollowing something that is not a topic URL does nothing', async (t) => {
  const { server, carrier } = setup([ALERTS])
  await settle()
  carrier.unfollow('undefined/alerts')
  await settle()
  t.is(server.sockets.length, 1)
})

// Closed and opened again: the state goes through JSON, as the app saves it.
async function restart(server: FakeNtfy, carrier: NtfyCarrier, topics: string[], away: () => void) {
  const state = JSON.parse(JSON.stringify(carrier.toJSON()))
  for (const socket of [...server.sockets]) socket.destroy()
  await settle()
  away()
  const next = start(server, topics, state)
  const got: any[] = []
  next.on('message', (m: any) => got.push(m))
  await settle()
  return { carrier: next, got }
}

test('what came while the app was closed comes in on the next start, once', async (t) => {
  const { server, carrier } = setup([ALERTS])
  await settle()
  server.post('alerts', 'before')
  await settle()

  const again = await restart(server, carrier, [ALERTS], () => {
    server.time += 3600
    server.post('alerts', 'reminder')
    server.time += 3600
  })
  t.alike(
    again.got.map((m) => m.text),
    ['reminder']
  )
  t.is(again.got[0].at, (server.time - 3600) * 1000, 'and says when it was sent')

  const third = await restart(server, again.carrier, [ALERTS], () => {})
  t.alike(third.got, [], 'not again')
})

test('a topic with nothing on it yet catches up too', async (t) => {
  const { server, carrier } = setup([ALERTS])
  await settle()

  const { got } = await restart(server, carrier, [ALERTS], () => {
    server.time += 7 * 86400
    server.post('alerts', 'weekly')
  })
  t.alike(
    got.map((m) => m.text),
    ['weekly']
  )
})

test('a message scheduled before the last one seen, but sent after it, comes in', async (t) => {
  const { server, carrier } = setup([ALERTS])
  await settle()
  const due = server.time + 3600
  const scheduled = server.post('alerts', 'scheduled', { silent: true, time: due })
  server.post('alerts', 'now')
  await settle()

  const { got } = await restart(server, carrier, [ALERTS], () => {
    server.time = due + 10
  })
  t.is(scheduled.id, 'm1', 'published first')
  t.alike(
    got.map((m) => m.text),
    ['scheduled']
  )
})

test('one sent a few seconds late, after a newer one, comes in', async (t) => {
  const { server, carrier } = setup([ALERTS])
  await settle()
  server.time += 100
  server.post('alerts', 'newer')
  await settle()

  const { got } = await restart(server, carrier, [ALERTS], () => {
    server.post('alerts', 'due just before', { time: server.time - 8 })
  })
  t.alike(
    got.map((m) => m.text),
    ['due just before']
  )
})

test('a topic followed later brings nothing from before it was followed', async (t) => {
  const { server, carrier } = setup([ALERTS])
  const got: string[] = []
  carrier.on('message', (m: any) => got.push(m.text))
  await settle()
  server.post('pi', 'old')
  server.time += 100

  carrier.follow(PI)
  await settle()
  t.alike(got, [])

  const again = await restart(server, carrier, [ALERTS, PI], () => {
    server.time += 100
    server.post('pi', 'new')
  })
  t.alike(
    again.got.map((m) => m.text),
    ['new']
  )
})

test('our own message is not news after a restart, even if its echo never came', async (t) => {
  const { server, carrier } = setup([ALERTS])
  await settle()
  const publish = server.publish.bind(server)
  server.publish = async (url, text) => {
    for (const socket of [...server.sockets]) socket.destroy()
    return publish(url, text)
  }
  carrier.send(peer({ ntfy: [ALERTS] }, true), { text: 'mine' })
  await settle()

  const { got } = await restart(server, carrier, [ALERTS], () => {})
  t.alike(got, [])
})

test('a live message has no time of its own', async (t) => {
  const { server, carrier } = setup([ALERTS])
  const got: any[] = []
  carrier.on('message', (m: any) => got.push(m))
  await settle()
  server.post('alerts', 'now')
  await settle()
  t.is(got[0].at, undefined)
})

test('an unfollowed topic is forgotten in what is saved', async (t) => {
  const { carrier } = setup([ALERTS])
  await settle()
  carrier.unfollow(ALERTS)
  t.alike(carrier.toJSON(), {})
})

test('a connection dropped while catching up loses nothing, even after a live message', async (t) => {
  const { server, carrier } = setup([ALERTS])
  await settle()
  const state = carrier.toJSON()
  for (const socket of [...server.sockets]) socket.destroy()
  await settle()

  server.time += 1000
  const missed = server.post('alerts', 'missed')
  server.messages.pop() // not sent yet
  server.time += 1000
  const next = start(server, [ALERTS], state)
  const got: string[] = []
  next.on('message', (m: any) => got.push(m.text))
  await settle()
  server.post('alerts', 'live')
  await settle()
  t.alike(got, ['live'])

  server.sockets[0].destroy()
  await settle()
  server.messages.unshift(missed)
  next.reconnect(SERVER)
  await settle()
  t.alike(got, ['live', 'missed'], 'and the live one is not said twice')
})

test("our own message stays ours after a restart when the server's clock is ahead", async (t) => {
  const server = new FakeNtfy(SERVER)
  const ahead = { now: () => (server.time - 120) * 1000 }
  const carrier = start(server, [ALERTS], undefined, ahead)
  await settle()
  const socket = server.sockets[0]
  server.time += 200
  socket.wants = () => false // the echo never came
  carrier.send(peer({ ntfy: [ALERTS] }, true), { text: 'mine' })
  await settle()
  socket.wants = () => true
  server.time += 90
  server.post('alerts', 'theirs')
  await settle()

  const again = start(server, [ALERTS], carrier.toJSON(), ahead)
  const got: string[] = []
  again.on('message', (m: any) => got.push(m.text))
  await settle()
  t.alike(got, [])
})

test("messages keep coming after the server's clock is put back", async (t) => {
  const { server, carrier } = setup([ALERTS])
  await settle()
  const { got } = await restart(server, carrier, [ALERTS], () => {
    server.time -= 3600
  })
  server.post('alerts', 'still here')
  await settle()
  t.alike(
    got.map((m) => m.text),
    ['still here']
  )
})

test('a topic with a name objects have too starts from when it was followed', async (t) => {
  const { server, carrier } = setup([ALERTS])
  await settle()
  server.post('constructor', 'old')
  const { got } = await restart(server, carrier, [ALERTS, SERVER + '/constructor'], () => {
    server.time += 100
  })
  t.alike(got, [])
})

test("a server's clock put back, then right again, repeats nothing after a restart", async (t) => {
  const { server, carrier } = setup([ALERTS])
  await settle()
  for (const text of ['one', 'two', 'three']) {
    server.time += 1000
    server.post('alerts', text)
  }
  await settle()
  const { carrier: next, got } = await restart(server, carrier, [ALERTS], () => {
    server.time -= 2500
  })
  server.time += 2600
  server.sockets[0].destroy()
  await settle()
  next.reconnect(SERVER)
  await settle()
  t.alike(got, [])
})

test('a live message ahead of the server saying it is open loses nothing missed', async (t) => {
  const { server, carrier } = setup([ALERTS])
  await settle()
  const state = carrier.toJSON()
  for (const socket of [...server.sockets]) socket.destroy()
  await settle()
  server.time += 1000
  const missed = server.post('alerts', 'missed')
  server.messages.pop() // not sent yet
  server.time += 1000

  const next = start(server, [ALERTS], state)
  const got: string[] = []
  next.on('message', (m: any) => got.push(m.text))
  const live = server.post('alerts', 'live', { silent: true })
  server.sockets[0].emit('data', JSON.stringify(live))
  server.sockets[0].destroy()
  await settle()

  server.messages.unshift(missed)
  next.reconnect(SERVER)
  await settle()
  t.alike(got, ['live', 'missed'])
})
