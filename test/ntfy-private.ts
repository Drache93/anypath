import test from 'brittle'
import b4a from 'b4a'
import { keys } from '../lib/keys.ts'
import AnyPath from '../index.ts'
import PrivateNtfyCarrier from '../lib/ntfy-private.ts'
import { decrypt, deviceKeys, vapidKeys } from '../lib/push.ts'
import { seal } from '../lib/seal.ts'
import FakeNtfy from './ntfy/fake-server.ts'
import type { PrivateNtfyOptions } from '../lib/ntfy-private.ts'
import type { NtfyWay } from '../lib/ways.ts'

const SERVER = 'https://ntfy.example.org'

async function settle() {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

function person(topic: string) {
  return { ...keys(), inbox: SERVER + '/' + topic }
}

function start(
  server: FakeNtfy,
  me: ReturnType<typeof person>,
  ways: Record<string, NtfyWay>,
  opts: PrivateNtfyOptions & { post?: any } = {}
) {
  const carrier = new PrivateNtfyCarrier(
    me.secret,
    { open: (url) => server.open(url), publish: (url, text) => server.publish(url, text) },
    opts.post ?? (() => Promise.reject(new Error('no push here'))),
    {
      inbox: me.inbox,
      now: () => server.time * 1000,
      way: (key) => ways[key] ?? null,
      ...opts
    }
  )
  const got: any[] = []
  const sent: any[] = []
  carrier.on('message', (m) => got.push(m))
  carrier.on('sent', (s) => sent.push(s))
  return { carrier, got, sent }
}

function to(key: string) {
  return { channel: false, addresses: { 'ntfy-private': [key] } }
}

// Two ends that know each other.
function pair() {
  const server = new FakeNtfy(SERVER)
  const [a, b] = [person('upa'), person('upb')]
  const ways = { [a.key]: { topic: a.inbox }, [b.key]: { topic: b.inbox } }
  return { server, a, b, ways, A: start(server, a, ways), B: start(server, b, ways) }
}

test('a message arrives once, proven, with when it was signed', async (t) => {
  const { server, a, b, A, B } = pair()
  await settle()
  const sent = A.carrier.send(to(b.key), { text: 'disk full' })
  t.is(sent.state, 'sending')
  await settle()
  t.is(sent.state, 'sent')
  t.alike(A.sent, [sent])
  t.is(B.got.length, 1)
  t.is(B.got[0].text, 'disk full')
  t.is(B.got[0].from, a.key)
  t.alike(B.got[0].proof, { kind: 'key', key: a.key })
  t.is(B.got[0].at, server.time * 1000)
  t.ok(B.got[0].direct)
  t.is(A.got.length, 0, 'nothing back to its writer')
})

test('the server sees neither the words nor either key', async (t) => {
  const { server, a, b, A } = pair()
  await settle()
  A.carrier.send(to(b.key), { text: 'disk full' })
  await settle()
  const kept = JSON.stringify(server.messages)
  for (const secret of ['disk full', a.key, b.key]) t.absent(kept.includes(secret))
})

test('answers come back the same way', async (t) => {
  const { a, b, A, B } = pair()
  await settle()
  B.carrier.send(to(a.key), { text: 'on it' })
  await settle()
  t.is(A.got[0].text, 'on it')
  t.is(A.got[0].proof.key, b.key)
})

test('data for the app is carried apart from messages', async (t) => {
  const { b, A, B } = pair()
  await settle()
  A.carrier.send(to(b.key), { text: '', data: { type: 'app/x', body: 'y' } })
  await settle()
  t.alike(B.got[0].data, { type: 'app/x', body: 'y' })
  t.is(B.got[0].text, '')
})

test('a push goes to the endpoint as Web Push, and its seal opens the same', async (t) => {
  const server = new FakeNtfy(SERVER)
  const [a, b] = [person('upa'), person('upb')]
  const device = deviceKeys()
  const endpoint = SERVER + '/upphone?up=1'
  const posts: any[] = []
  const post = async (url: string, init: any) => {
    posts.push({ url, ...init })
    return { status: 200, headers: { get: () => null } }
  }
  const push = { endpoint, p256dh: device.publicKey, auth: device.auth }
  const A = start(server, a, { [b.key]: { push, vapid: vapidKeys() } }, { post })
  // The phone's app is open now, and was handed what its receiver kept.
  const B = start(server, b, { [a.key]: { topic: a.inbox } }, { inbox: undefined })
  const sent = A.carrier.send(to(b.key), { text: 'disk full' })
  await settle()
  t.is(sent.state, 'sent')
  t.is(posts[0].url, endpoint)
  t.is(posts[0].headers.urgency, 'high')
  t.is(server.messages.length, 0, 'not on a topic as well')

  const sealed = JSON.parse(b4a.toString(decrypt(device, posts[0].body)!))
  B.carrier.take(sealed)
  B.carrier.take(sealed)
  t.is(B.got.length, 1, 'once, however often it is handed over')
  t.is(B.got[0].text, 'disk full')
  t.is(B.got[0].proof.key, a.key)
})

test('a refused, failed or gone delivery says why', async (t) => {
  const { server, b, A } = pair()
  await settle()
  server.status = 429
  const busy = A.carrier.send(to(b.key), { text: 'x' })
  await settle()
  t.is(busy.state, 'failed')
  t.is(busy.reason, 'NTFY_429')

  const device = deviceKeys()
  const push = { endpoint: SERVER + '/up', p256dh: device.publicKey, auth: device.auth }
  const way = { push, vapid: vapidKeys() }
  const gone = async () => ({ status: 410, headers: { get: () => null } })
  for (const [post, reason] of [
    [gone, 'PUSH_GONE'],
    [undefined, 'NTFY_UNREACHABLE']
  ] as const) {
    const { carrier } = start(server, person('upc'), { [b.key]: way }, { post })
    const sent = carrier.send(to(b.key), { text: 'x' })
    await settle()
    t.is(sent.reason, reason)
  }
})

test('nobody to send to, or no way there, fails at once', (t) => {
  const { A } = pair()
  const stranger = 'cd'.repeat(32)
  t.is(A.carrier.send(to(stranger), { text: 'x' }).reason, 'NO_WAY')
  t.is(A.carrier.send({ channel: false, addresses: {} }, { text: 'x' }).reason, 'NO_KEY')
  t.is(A.carrier.reaches(to(stranger)), 'no')
})

test('what does not fit once sealed is refused, and the longest that does arrives', async (t) => {
  const { server, b, A, B } = pair()
  await settle()
  t.is(A.carrier.reaches(to(b.key)), 'now')
  t.ok(A.carrier.fits(b.key, 'x'.repeat(1258)))
  t.absent(A.carrier.fits(b.key, 'x'.repeat(1259)))
  t.is(A.carrier.send(to(b.key), { text: 'x'.repeat(1259) }).reason, 'TOO_LONG')
  A.carrier.send(to(b.key), { text: 'x'.repeat(1258) })
  await settle()
  t.is(B.got[0].text.length, 1258)
  t.ok(server.messages[0].message.length <= 4096)
})

test('what came while closed arrives next run, and nothing twice', async (t) => {
  const { server, b, ways, A, B } = pair()
  await settle()
  A.carrier.send(to(b.key), { text: 'one' })
  await settle()
  const state = JSON.parse(JSON.stringify(B.carrier))
  B.carrier.close()

  server.time += 60
  A.carrier.send(to(b.key), { text: 'two' })
  await settle()
  const signed = server.time * 1000
  server.time += 600
  const next = start(server, b, ways, { state })
  await settle()
  t.alike(
    next.got.map((m) => [m.text, m.at]),
    [['two', signed]]
  )

  // Even if the server sends an old one again as if it were new.
  server.post('upb', server.messages[0].message)
  await settle()
  t.is(next.got.length, 1)
})

test('after a drop it follows the inbox again', async (t) => {
  const { server, b, A, B } = pair()
  await settle()
  for (const s of [...server.sockets]) if (s.topics.includes('upb')) s.destroy()
  await settle()
  t.is(B.carrier.state, 'off')
  A.carrier.send(to(b.key), { text: 'x' })
  await settle()
  B.carrier.reconnect(SERVER)
  await settle()
  t.is(B.got.length, 1)
})

test('strangers get a few a minute; people you know are never held back', async (t) => {
  const { server, a, b, ways, A } = pair()
  const c = person('upc')
  const B = start(server, b, { [a.key]: ways[a.key] }, { strangerLimit: 2 })
  const C = start(server, c, ways)
  await settle()
  for (let i = 0; i < 4; i++) {
    C.carrier.send(to(b.key), { text: 'spam ' + i })
    A.carrier.send(to(b.key), { text: 'real ' + i })
  }
  await settle()
  t.is(B.got.filter((m) => m.from === c.key).length, 2)
  t.is(B.got.filter((m) => m.from === a.key).length, 4)
})

test('junk on the topic is passed over', async (t) => {
  const { server, a, B } = pair()
  await settle()
  for (const junk of ['hello', '{}', 'null', '{"kind":1059}']) server.post('upb', junk)
  B.carrier.take(seal(a.secret, person('x').key, { text: 'for another' }, 1))
  await settle()
  t.is(B.got.length, 0)
})

test('a message dated later than now says so, for the app to judge', (t) => {
  const { server, a, b, B } = pair()
  B.carrier.take(seal(a.secret, b.key, { text: 'x' }, server.time + 5000))
  t.is(B.got[0].at, (server.time + 5000) * 1000)
})

test('in AnyPath the same words said twice both arrive', async (t) => {
  const { server, b, A, B } = pair()
  const paths = new AnyPath([B.carrier], { now: () => server.time * 1000 })
  const got: any[] = []
  paths.on('message', (m) => got.push(m))
  await settle()
  A.carrier.send(to(b.key), { text: 'yes' })
  server.time += 5
  A.carrier.send(to(b.key), { text: 'yes' })
  await settle()
  t.is(got.length, 2)
})

test('the server says how far off our clock is, and again as time goes on', async (t) => {
  const server = new FakeNtfy(SERVER)
  const me = person('upa')
  let behind = 7200
  const { carrier } = start(server, me, {}, { now: () => (server.time - behind) * 1000 })
  t.is(carrier.skew(SERVER), 0)
  await settle()
  t.is(carrier.skew(SERVER), 7200_000)
  behind = 0
  server.sockets[0].send({ event: 'keepalive', time: server.time })
  await settle()
  t.is(carrier.skew(SERVER), 0)
})

test('a question goes with its answers, and one comes back naming it', async (t) => {
  const { a, b, A, B } = pair()
  await settle()
  const asked = A.carrier.send(to(b.key), { text: 'Restart?', choices: ['yes', 'no'] })
  await settle()
  t.alike(B.got[0].choices, ['yes', 'no'])
  t.is(B.got[0].id, asked.ref, 'the same name at both ends')
  t.absent('answering' in B.got[0])
  B.carrier.send(to(a.key), { text: 'yes', answering: B.got[0].id })
  await settle()
  t.is(A.got[0].text, 'yes')
  t.is(A.got[0].answering, asked.ref)
  t.absent('choices' in A.got[0])
})

test('a message says what it is from, beside its answers', async (t) => {
  const { b, A, B } = pair()
  await settle()
  const beside = { choices: ['yes', 'no'], source: 'backup' }
  A.carrier.send(to(b.key), { text: 'Again?', ...beside })
  A.carrier.send(to(b.key), { text: 'Done', source: 'two\nlines' })
  await settle()
  t.alike(B.got[0].choices, ['yes', 'no'])
  t.is(B.got[0].source, 'backup')
  t.absent('source' in B.got[1])
  t.ok(A.carrier.fits(b.key, 'x'.repeat(1258)))
  t.absent(A.carrier.fits(b.key, 'x'.repeat(1258), beside), 'which takes room')
})
