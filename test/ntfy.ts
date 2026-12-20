import test from 'brittle'
import NtfyCarrier from '../lib/ntfy.ts'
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
  const carrier = new NtfyCarrier({
    open: (url) => server.open(url),
    publish: (url, text) => server.publish(url, text)
  })
  for (const topic of topics) carrier.follow(topic)
  return { server, carrier }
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

  t.alike(got, [{ via: 'ntfy', from: ALERTS, to: ALERTS, text: 'front door: door opened' }])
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
  t.is(server.sockets[0].since, 'm1')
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
