import '#nostr-globals'
import test from 'brittle'
import * as pure from 'nostr-tools/pure'
import * as nip17 from 'nostr-tools/nip17'
import * as nip44 from 'nostr-tools/nip44'
import * as nip59 from 'nostr-tools/nip59'
import * as letters from '../lib/bitchat/letters.ts'
import NostrCarrier from '../lib/nostr.ts'
import FakeRelay from './nostr/fake-relay.ts'
import { clock, peer } from './fake.ts'

function keys() {
  const secret = pure.generateSecretKey()
  return { secret, pub: pure.getPublicKey(secret) }
}

// Let queued frames go both ways until nothing moves.
async function settle() {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

async function setup(opts: { known?: (pub: string) => boolean } = {}) {
  const c = clock(1_700_000_000_000)
  const me = keys()
  const relay = new FakeRelay()
  const carrier = new NostrCarrier(me.secret, { now: c.now, known: opts.known })
  carrier.attach(relay.url, relay.connect())
  await settle()
  return { c, me, relay, carrier }
}

test('off with no relay, connecting until a relay serves us, then on', async (t) => {
  const me = keys()
  const relay = new FakeRelay()
  const carrier = new NostrCarrier(me.secret)

  t.is(carrier.name, 'nostr')
  t.is(carrier.state, 'off')
  t.is(carrier.live(), false)

  carrier.attach(relay.url, relay.connect())
  t.is(carrier.state, 'connecting')

  await settle()
  t.is(carrier.state, 'on', 'after auth and the end of stored events')
  t.is(carrier.live(), true)
})

test('caps: proves the sender by their key', (t) => {
  const carrier = new NostrCarrier(keys().secret)
  t.is(carrier.caps.proves, 'key')
})

test('caps: private, direct, internet, no replication', (t) => {
  const carrier = new NostrCarrier(keys().secret)
  t.is(carrier.caps.private, true)
  t.is(carrier.caps.direct, true)
  t.is(carrier.caps.replicate, false)
  t.is(carrier.caps.range, 'internet')
  t.is(carrier.caps.receipts, null)
})

test('answers the relay auth challenge with our key, for that relay', async (t) => {
  const { relay, me } = await setup()

  const [[, auth]] = relay.frames('AUTH') as [string, any][]
  t.is(auth.kind, 22242)
  t.is(auth.pubkey, me.pub)
  t.ok(auth.tags.some((tag: string[]) => tag[0] === 'relay' && tag[1] === relay.url))
  t.is(relay.sockets[0].authed, me.pub)
})

test('subscribes to gift wraps for us only, after auth', async (t) => {
  const { relay, me } = await setup()

  const reqs = relay.frames('REQ') as [string, string, any][]
  const last = reqs.at(-1)!
  t.alike(last[2].kinds, [1059])
  t.alike(last[2]['#p'], [me.pub])
})

test('reaches anyone with a Nostr key while a relay is on', async (t) => {
  const { carrier } = await setup()
  const ivan = keys()

  t.is(carrier.reaches(peer({ nostr: [ivan.pub] })), 'now')
  t.is(carrier.reaches(peer({ irc: ['ivan'] })), 'no')
})

test('reaches only maybe while no relay is on', (t) => {
  const carrier = new NostrCarrier(keys().secret)
  t.is(carrier.reaches(peer({ nostr: [keys().pub] })), 'maybe')
})

test('a message goes out as a NIP-17 gift wrap the recipient can open', async (t) => {
  const { relay, carrier, me } = await setup()
  const ivan = keys()

  const sent = carrier.send(peer({ nostr: [ivan.pub] }), { text: 'on the ridge' })
  t.is(sent.via, 'nostr')
  t.is(sent.state, 'sending')
  t.is(sent.address, ivan.pub)

  await settle()
  const wraps = relay.events.filter((e) => e.kind === 1059)
  t.is(wraps.length, 1)
  t.unlike(wraps[0].pubkey, me.pub, 'signed by a one-time key')

  const rumor = nip17.unwrapEvent(wraps[0], ivan.secret)
  t.is(rumor.content, 'on the ridge')
  t.is(rumor.pubkey, me.pub)
})

test('a message names its rumor, the id the recipient gets', async (t) => {
  const { relay, carrier } = await setup()
  const ana = keys()
  const sent = carrier.send(peer({ nostr: [ana.pub] }), { text: 'hi' })
  await settle()
  const wrap = relay.events.at(-1)!
  const rumor = nip17.unwrapEvent(wrap, ana.secret)
  t.is(sent.ref, rumor.id)
  t.is(rumor.content, 'hi')
  t.alike(rumor.tags, [['p', ana.pub]])

  const theirs = new NostrCarrier(ana.secret, { now: () => 1_700_000_000_000 })
  const got: any[] = []
  theirs.on('message', (m) => got.push(m))
  theirs.attach(relay.url, relay.connect())
  await settle()
  t.is(got[0]?.id, sent.ref)
})

test('sent once a relay accepts it', async (t) => {
  t.plan(2)
  const { carrier } = await setup()

  carrier.on('sent', (sent: any) => {
    t.is(sent.state, 'sent')
    t.is(sent.reason, null)
  })
  carrier.send(peer({ nostr: [keys().pub] }), { text: 'hi' })
  await settle()
})

test('failed, with the relay reason, when every relay refuses it', async (t) => {
  const { relay, carrier } = await setup()
  relay.refuse = 'rate-limited: slow down'

  const sent = carrier.send(peer({ nostr: [keys().pub] }), { text: 'hi' })
  await settle()
  t.is(sent.state, 'failed')
  t.is(sent.reason, 'rate-limited: slow down')
})

test('sent if any one of several relays accepts it', async (t) => {
  const { relay, carrier } = await setup()
  const other = new FakeRelay('wss://other.test')
  carrier.attach(other.url, other.connect())
  await settle()
  relay.refuse = 'blocked'

  const sent = carrier.send(peer({ nostr: [keys().pub] }), { text: 'hi' })
  await settle()
  t.is(sent.state, 'sent')
  t.is(other.events.filter((e) => e.kind === 1059).length, 1)
})

test('fails at once offline, without a key, or too long', async (t) => {
  const offline = new NostrCarrier(keys().secret)
  t.is(offline.send(peer({ nostr: [keys().pub] }), { text: 'hi' }).reason, 'NOSTR_OFFLINE')

  const { carrier } = await setup()
  t.is(carrier.send(peer({ irc: ['ivan'] }), { text: 'hi' }).reason, 'NO_KEY')

  const long = 'x'.repeat(carrier.caps.text + 1)
  t.is(carrier.send(peer({ nostr: [keys().pub] }), { text: long }).reason, 'TOO_LONG')
})

test('a message to us comes in, from its sender', async (t) => {
  const { relay, carrier, me } = await setup()
  const ana = keys()

  const got: any[] = []
  carrier.on('message', (m) => got.push(m))
  relay.inject(nip17.wrapEvent(ana.secret, { publicKey: me.pub }, 'meet at the hut'))
  await settle()

  t.alike(got, [
    {
      via: 'nostr',
      from: ana.pub,
      relay: relay.url,
      text: 'meet at the hut',
      proof: { kind: 'key', key: ana.pub },
      written: 1_700_000_000_000,
      signed: got[0].signed,
      id: got[0]?.id
    }
  ])
  t.is(got[0]?.id.length, 64, 'its rumor id')
})

test('a message held by a relay comes in dated when its sender wrote it', async (t) => {
  const { relay, carrier, me } = await setup()
  const ana = keys()
  const written = 1_700_000_000 - 600

  const got: any[] = []
  carrier.on('message', (m) => got.push(m))
  const rumor = { kind: 14, content: 'are you home?', tags: [['p', me.pub]], created_at: written }
  relay.inject(nip59.wrapEvent(rumor, ana.secret, me.pub))
  await settle()

  t.is(got.length, 1)
  t.is(got[0].text, 'are you home?')
  t.is(got[0].written, written * 1000, 'ten minutes ago, not when it arrived')
})

test('a message dated ahead, or with no date, comes in as now; never before 1970', async (t) => {
  const { relay, carrier, me } = await setup()
  const ana = keys()

  const got: any[] = []
  carrier.on('message', (m) => got.push(m))
  for (const created_at of [1_700_000_000 + 3600, 'soon', -5]) {
    // Sealed by hand: nostr-tools won't make a rumor with no date.
    const rumor = { kind: 14, content: 'x', tags: [], created_at, pubkey: ana.pub, id: 'x' }
    relay.inject(nip59.createWrap(nip59.createSeal(rumor as any, ana.secret, me.pub), me.pub))
  }
  await settle()

  t.alike(
    got.map((m) => m.written),
    [1_700_000_000_000, 1_700_000_000_000, 0]
  )
})

test('the same wrap from two relays comes in once', async (t) => {
  const { relay, carrier, me } = await setup()
  const other = new FakeRelay('wss://other.test')
  carrier.attach(other.url, other.connect())
  await settle()

  const got: any[] = []
  carrier.on('message', (m) => got.push(m))
  const wrap = nip17.wrapEvent(keys().secret, { publicKey: me.pub }, 'once')
  relay.inject(wrap)
  other.inject(wrap)
  await settle()

  t.is(got.length, 1)
})

test('a wrap with a broken signature is dropped unread', async (t) => {
  const { relay, carrier, me } = await setup()
  const got: any[] = []
  carrier.on('message', (m) => got.push(m))

  const wrap = nip17.wrapEvent(keys().secret, { publicKey: me.pub }, 'forged')
  relay.sockets[0]._push(['EVENT', 'x', { ...wrap, created_at: wrap.created_at + 1 }])
  await settle()

  t.is(got.length, 0)
})

test('a seal claiming someone else is dropped', async (t) => {
  const { relay, carrier, me } = await setup()
  const ana = keys()
  const eve = keys()
  const got: any[] = []
  carrier.on('message', (m) => got.push(m))

  const rumor = nip59.createRumor({ kind: 14, content: 'trust me', tags: [] }, ana.secret)
  const seal = nip59.createSeal({ ...rumor }, eve.secret, me.pub)
  relay.inject(nip59.createWrap(seal, me.pub))
  await settle()

  t.is(got.length, 0)
})

test('frames that are too big or not JSON are refused unread', async (t) => {
  const { relay, carrier } = await setup()
  const got: any[] = []
  carrier.on('message', (m) => got.push(m))

  relay.sockets[0].raw('not json')
  relay.sockets[0].raw('["EVENT","x",' + '"'.padEnd(200_000, 'x') + '"]')
  await settle()

  t.is(got.length, 0)
  t.is(carrier.state, 'on', 'and the carrier carries on')
})

test('strangers are rate limited, contacts are not', async (t) => {
  const ana = keys()
  const { relay, carrier, me } = await setup({ known: (pub) => pub === ana.pub })
  const got: any[] = []
  carrier.on('message', (m: any) => got.push(m.from))

  const stranger = keys()
  for (let i = 0; i < 20; i++) {
    relay.inject(nip17.wrapEvent(stranger.secret, { publicKey: me.pub }, 'buy ' + i))
    relay.inject(nip17.wrapEvent(ana.secret, { publicKey: me.pub }, 'hi ' + i))
  }
  await settle()

  t.is(got.filter((f) => f === ana.pub).length, 20)
  t.ok(got.filter((f) => f === stranger.pub).length <= carrier.strangerLimit)
})

test('who wrote to us shows in peers', async (t) => {
  const { relay, carrier, me, c } = await setup()
  const ana = keys()

  relay.inject(nip17.wrapEvent(ana.secret, { publicKey: me.pub }, 'hi'))
  await settle()
  c.tick(5000)

  const [seen] = carrier.peers()
  t.is(seen.carrier, 'nostr')
  t.is(seen.address, ana.pub)
  t.is(seen.since, 5000)
  t.is(seen.reach, 'now')
})

test('a relay closing is let go; the last one going turns the carrier off', async (t) => {
  const { relay, carrier } = await setup()

  relay.sockets[0].destroy()
  await settle()
  t.is(carrier.state, 'off')
})

test('detach hangs up on a relay', async (t) => {
  const { relay, carrier } = await setup()

  carrier.detach(relay.url)
  await settle()
  t.is(relay.sockets.length, 0)
  t.is(carrier.state, 'off')
})

test('resubscribes from the newest message seen, less two days for backdated wraps', async (t) => {
  const { c, relay, carrier, me } = await setup()
  relay.inject(nip17.wrapEvent(keys().secret, { publicKey: me.pub }, 'hi'))
  await settle()
  // Never later than now, whatever the wrap says.
  const newest = Math.min(
    Math.max(...relay.events.map((e) => e.created_at)),
    Math.floor(c.now() / 1000)
  )

  carrier.detach(relay.url)
  carrier.attach(relay.url, relay.connect())
  await settle()

  const last = (relay.frames('REQ') as [string, string, any][]).at(-1)!
  t.is(last[2].since, newest - 2 * 24 * 60 * 60)
})

test('a wrap taken last run comes in once, though relays send it again', async (t) => {
  const { c, relay, carrier, me } = await setup()
  relay.inject(nip17.wrapEvent(keys().secret, { publicKey: me.pub }, 'once only'))
  await settle()
  const saved = JSON.parse(JSON.stringify(carrier.toJSON()))
  t.is(saved.seen.length, 1)

  // The next run: a new carrier, from what the last one saved.
  const next = new NostrCarrier(me.secret, { now: c.now, state: saved })
  const got: any[] = []
  next.on('message', (m) => got.push(m))
  next.attach(relay.url, relay.connect())
  relay.inject(nip17.wrapEvent(keys().secret, { publicKey: me.pub }, 'new'))
  await settle()

  t.alike(
    got.map((m) => m.text),
    ['new']
  )
  const req = (relay.frames('REQ') as [string, string, any][]).at(-1)!
  t.is(req[2].since, saved.since, 'and asks from where the last run got to')
})

test("a wrap dated ahead can't make the next run ask from the future", async (t) => {
  const { c, relay, carrier, me } = await setup()
  const ana = keys()
  const year = 365 * 24 * 60 * 60
  const now = Math.floor(c.now() / 1000)
  const ahead = nip59.wrapEvent(
    nip59.createRumor({ kind: 14, content: 'from the future', tags: [] }, ana.secret),
    ana.secret,
    me.pub
  )
  // Re-signed with a date a year ahead, as any sender may.
  const wrapKey = pure.generateSecretKey()
  const forged = pure.finalizeEvent(
    { kind: 1059, created_at: now + year, tags: ahead.tags, content: ahead.content },
    wrapKey
  )
  relay.inject(forged)
  await settle()

  const saved = carrier.toJSON()
  t.ok(saved.since! <= now - 2 * 24 * 60 * 60, 'never later than now, less two days')
  const next = new NostrCarrier(me.secret, { now: c.now, state: { since: now + year, seen: [] } })
  next.attach(relay.url, relay.connect())
  await settle()
  const req = (relay.frames('REQ') as [string, string, any][]).at(-1)!
  t.ok(req[2].since <= now - 2 * 24 * 60 * 60, 'nor does a saved one from the future')
})

test("a stranger's message over the limit comes in next run, once they're saved", async (t) => {
  const c = clock(1_700_000_000_000)
  const me = keys()
  const relay = new FakeRelay()
  const first = new NostrCarrier(me.secret, { now: c.now, strangerLimit: 0 })
  first.attach(relay.url, relay.connect())
  await settle()
  const ana = keys()
  relay.inject(nip17.wrapEvent(ana.secret, { publicKey: me.pub }, 'remember me'))
  await settle()

  const saved = JSON.parse(JSON.stringify(first.toJSON()))
  const next = new NostrCarrier(me.secret, {
    now: c.now,
    known: (pub) => pub === ana.pub,
    state: saved
  })
  const got: any[] = []
  next.on('message', (m: any) => got.push(m.text))
  next.attach(relay.url, relay.connect())
  await settle()
  t.alike(got, ['remember me'])
})

test('kept for next run: the wraps of the last month, newest first', async (t) => {
  const c = clock(1_700_000_000_000)
  const me = keys()
  const now = Math.floor(c.now() / 1000)
  const carrier = new NostrCarrier(me.secret, {
    now: c.now,
    state: {
      since: now - 200_000,
      seen: [
        ['old', now - 31 * 24 * 60 * 60],
        ['b', now - 10],
        ['a', now - 500]
      ]
    }
  })
  t.alike(carrier.toJSON().seen, [
    ['b', now - 10],
    ['a', now - 500]
  ])
})

// A message wrapped at a given time (seconds): nostr-tools picks one itself.
function wrapAt(from: ReturnType<typeof keys>, to: string, text: string, at: number) {
  const draft = { kind: 14, created_at: at, content: text, tags: [['p', to]] }
  const rumor = nip59.createRumor(draft, from.secret)
  const seal = nip59.createSeal(rumor, from.secret, to)
  const secret = pure.generateSecretKey()
  const content = nip44.encrypt(JSON.stringify(seal), nip44.getConversationKey(secret, to))
  return pure.finalizeEvent({ kind: 1059, created_at: at, tags: [['p', to]], content }, secret)
}

const DAY = 24 * 60 * 60

test('a relay out of reach for days brings what it held, whatever others brought', async (t) => {
  const c = clock(1_700_000_000_000)
  const me = keys()
  const ana = keys()
  const home = new FakeRelay('wss://home.test')
  const open = new FakeRelay('wss://open.test')
  const first = new NostrCarrier(me.secret, { now: c.now, known: () => true })
  const got: string[] = []
  first.on('message', (m: any) => got.push(m.text))
  first.attach(home.url, home.connect())
  first.attach(open.url, open.connect())
  await settle()
  const start = Math.floor(c.now() / 1000)
  home.inject(wrapAt(ana, me.pub, 'before', start))
  await settle()

  // Away from home, where a message waits; the other relay goes on.
  first.detach(home.url)
  home.inject(wrapAt(ana, me.pub, 'held', start + DAY))
  c.tick(6 * DAY * 1000)
  open.inject(wrapAt(ana, me.pub, 'later', start + 6 * DAY))
  await settle()
  t.alike(got, ['before', 'later'])

  const state = JSON.parse(JSON.stringify(first.toJSON()))
  const next = new NostrCarrier(me.secret, { now: c.now, known: () => true, state })
  next.on('message', (m: any) => got.push(m.text))
  next.attach(home.url, home.connect())
  next.attach(open.url, open.connect())
  await settle()
  t.alike(got, ['before', 'later', 'held'], 'once each')
})

test('a relay cut off before it served everything is asked for the rest', async (t) => {
  const c = clock(1_700_000_000_000)
  const me = keys()
  const now = Math.floor(c.now() / 1000)
  const carrier = new NostrCarrier(me.secret, { now: c.now, known: () => true })
  const relay = new FakeRelay()
  // Newest first, and gone before the older one.
  const socket = relay.connect()
  carrier.attach(relay.url, socket)
  socket.emit('data', JSON.stringify(['EVENT', 'dm', wrapAt(keys(), me.pub, 'newer', now)]))
  carrier.detach(relay.url)

  const got: string[] = []
  carrier.on('message', (m: any) => got.push(m.text))
  relay.inject(wrapAt(keys(), me.pub, 'old', now - 5 * DAY))
  carrier.attach(relay.url, relay.connect())
  await settle()
  t.alike(got, ['old'])
})

test('a relay that only repeats what others brought is asked from there on', async (t) => {
  const c = clock(1_700_000_000_000)
  const me = keys()
  const now = Math.floor(c.now() / 1000)
  const [a, b] = [new FakeRelay('wss://a.test'), new FakeRelay('wss://b.test')]
  const carrier = new NostrCarrier(me.secret, { now: c.now })
  carrier.attach(a.url, a.connect())
  carrier.attach(b.url, b.connect())
  await settle()
  const wrap = wrapAt(keys(), me.pub, 'hi', now)
  a.inject(wrap)
  await settle()
  t.is(carrier.toJSON().relays![b.url], null)
  b.inject(wrap)
  await settle()
  t.is(carrier.toJSON().relays![b.url], now - 2 * DAY)
})

test('state saved before each relay had its own place still loads', async (t) => {
  const c = clock(1_700_000_000_000)
  const now = Math.floor(c.now() / 1000)
  const carrier = new NostrCarrier(keys().secret, {
    now: c.now,
    state: { since: now - 3 * DAY, seen: [] }
  })
  const relay = new FakeRelay()
  carrier.attach(relay.url, relay.connect())
  await settle()
  const [req] = relay.frames('REQ') as [string, string, any][]
  t.is(req[2].since, now - 3 * DAY)
})

test('a relay kept aside takes only what is meant for it, and still brings messages', async (t) => {
  const me = keys()
  const [ana, ivan] = [keys(), keys()]
  const home = new FakeRelay('wss://home.test')
  const open = new FakeRelay('wss://open.test')
  const carrier = new NostrCarrier(me.secret, {
    only: (pub) => (pub === ana.pub ? [home.url] : null),
    aside: (url) => url === home.url
  })
  const got: string[] = []
  carrier.on('message', (m: any) => got.push(m.text))
  carrier.attach(home.url, home.connect())
  await settle()

  // Alone, it's a way to one person and no one else.
  t.is(carrier.live(), false)
  t.is(carrier.state, 'on')
  t.is(carrier.reaches(peer({ nostr: [ivan.pub] })), 'maybe')
  t.is(carrier.send(peer({ nostr: [ivan.pub] }), { text: 'hi' }).reason, 'NOSTR_OFFLINE')
  t.is(carrier.reaches(peer({ nostr: [ana.pub] })), 'now')
  t.is(carrier.send(peer({ nostr: [ana.pub] }), { text: 'hi' }).state, 'sending')

  carrier.attach(open.url, open.connect())
  await settle()
  carrier.send(peer({ nostr: [ivan.pub] }), { text: 'hi' })
  await settle()
  t.is(home.events.length, 1, 'only what was for ana')
  t.is(open.events.length, 1)

  home.inject(nip17.wrapEvent(ivan.secret, { publicKey: me.pub }, 'hello'))
  await settle()
  t.alike(got, ['hello'])
})

test('caps: carries data for the app', (t) => {
  const carrier = new NostrCarrier(keys().secret)
  t.is(carrier.caps.data, true)
})

test('data goes out as its own sealed kind, which chat clients pass over', async (t) => {
  const { relay, carrier, me } = await setup()
  const ivan = keys()

  const sent = carrier.send(peer({ nostr: [ivan.pub] }), {
    text: '',
    data: { type: 'ekho/keys', body: '{"seq":1}' }
  })
  t.is(sent.state, 'sending')
  await settle()
  const wraps = relay.events.filter((e) => e.kind === 1059)
  const rumor = nip59.unwrapEvent(wraps[0], ivan.secret)
  t.is(rumor.kind, 30078)
  t.is(rumor.pubkey, me.pub)
  t.alike(rumor.tags, [['d', 'ekho/keys']])
  t.is(rumor.content, '{"seq":1}')
})

test('a data wrap looks like a message from outside: only its p tag', async (t) => {
  const { relay, carrier } = await setup()
  const ivan = keys()
  carrier.send(peer({ nostr: [ivan.pub] }), { text: 'hi' })
  carrier.send(peer({ nostr: [ivan.pub] }), {
    text: '',
    data: { type: 'ekho/keys', body: '{"seq":1}' }
  })
  await settle()
  const [message, data] = relay.events.filter((e) => e.kind === 1059)
  t.alike(message.tags, [['p', ivan.pub]])
  t.alike(data.tags, [['p', ivan.pub]])
})

test('data to us comes in, proven by its sender key', async (t) => {
  const { relay, carrier, me } = await setup()
  const ana = keys()
  const got: any[] = []
  carrier.on('message', (m) => got.push(m))
  relay.inject(
    nip59.wrapEvent(
      { kind: 30078, content: '{"seq":1}', tags: [['d', 'ekho/keys']] },
      ana.secret,
      me.pub
    )
  )
  // No type: not data for anyone.
  relay.inject(nip59.wrapEvent({ kind: 30078, content: 'x', tags: [] }, ana.secret, me.pub))
  await settle()
  t.alike(got, [
    {
      via: 'nostr',
      from: ana.pub,
      relay: relay.url,
      text: '',
      data: { type: 'ekho/keys', body: '{"seq":1}' },
      proof: { kind: 'key', key: ana.pub },
      written: 1_700_000_000_000,
      signed: got[0].signed,
      id: got[0]?.id
    }
  ])
  t.is(got[0]?.id.length, 64, 'its rumor id')
})

test('data longer than a message carries fails at once', async (t) => {
  const { carrier } = await setup()
  const sent = carrier.send(peer({ nostr: [keys().pub] }), {
    text: '',
    data: { type: 't', body: 'x'.repeat(carrier.caps.text + 1) }
  })
  t.is(sent.reason, 'TOO_LONG')
})

test('data with tags that are not a list, or an empty type, is passed over', async (t) => {
  const { relay, carrier, me } = await setup()
  const ana = keys()
  const got: any[] = []
  carrier.on('message', (m) => got.push(m))
  // Sealed by hand: nostr-tools won't make a rumor with such tags.
  const crafted = (tags: unknown) => {
    const rumor = { kind: 30078, content: 'x', tags, created_at: 1, pubkey: ana.pub, id: 'x' }
    return nip59.createWrap(nip59.createSeal(rumor as any, ana.secret, me.pub), me.pub)
  }
  relay.inject(crafted('nope'))
  relay.inject(crafted([null]))
  relay.inject(crafted([['d', '']]))
  await settle()
  t.is(got.length, 0)
})

test('a relay answering with a reason that is not text is ignored', async (t) => {
  const { relay, carrier } = await setup()
  relay.sockets[0].raw('["OK","x",false,{"toString":1,"valueOf":1}]')
  await settle()
  t.ok(carrier.live())
})

async function two() {
  const all = await setup()
  const ours = new FakeRelay('wss://ours.test')
  all.carrier.attach(ours.url, ours.connect())
  await settle()
  return { ...all, ours }
}

const wraps = (relay: FakeRelay) => relay.events.filter((e) => e.kind === 1059).length

test('someone with relays of their own: only those get it, messages and data', async (t) => {
  const { carrier, relay, ours } = await two()
  const ana = keys().pub
  const ivan = keys().pub
  carrier.only = (pub) => (pub === ana ? [ours.url] : null)

  carrier.send(peer({ nostr: [ana] }), { text: 'hi' })
  carrier.send(peer({ nostr: [ana] }), { text: '', data: { type: 'a/b', body: '{}' } })
  await settle()
  t.is(wraps(ours), 2)
  t.is(wraps(relay), 0)

  carrier.send(peer({ nostr: [ivan] }), { text: 'hi' })
  await settle()
  t.is(wraps(ours), 3)
  t.is(wraps(relay), 1, 'everyone else as before')
})

test('while none of their relays is on, not reached and never sent elsewhere', async (t) => {
  const { carrier, relay, ours } = await two()
  const to = peer({ nostr: [keys().pub] })
  carrier.only = () => [ours.url]
  t.is(carrier.reaches(to), 'now')
  t.ok(carrier.up(ours.url))

  carrier.detach(ours.url)
  t.absent(carrier.up(ours.url))
  t.is(carrier.reaches(to), 'maybe')
  t.is(carrier.send(to, { text: 'hi' }).reason, 'RELAY_OFFLINE')
  await settle()
  t.is(wraps(relay), 0)
})

test('one message to the relays named, whatever else is said for them', async (t) => {
  const { carrier, relay, ours } = await two()
  const sent = carrier.send(peer({ nostr: [keys().pub] }), { text: 'hi' }, { relays: [ours.url] })
  await settle()
  t.is(sent.state, 'sent')
  t.is(wraps(ours), 1)
  t.is(wraps(relay), 0)
})

test('a message says which relay it came from', async (t) => {
  const { carrier, ours, me } = await two()
  const got: any[] = []
  carrier.on('message', (m) => got.push(m))
  const ana = keys()

  ours.inject(nip17.wrapEvent(ana.secret, { publicKey: me.pub }, 'hi') as any)
  await settle()
  t.is(got[0].relay, ours.url)
})

test('its id is known before it is sent, with no relay on', async (t) => {
  const { c, relay, carrier } = await setup()
  const to = peer({ nostr: [keys().pub] })
  const written = c.now() - 60_000
  const apart = { text: 'hi', written }
  const waves = { text: '* me waves', action: 'waves', written }
  carrier.detach(relay.url)
  const refs = [carrier.ref(to, apart), carrier.ref(to, waves)]
  t.is(carrier.send(to, apart).state, 'failed')

  carrier.attach(relay.url, relay.connect())
  await settle()
  t.alike([carrier.send(to, apart).ref, carrier.send(to, waves).ref], refs)
})

test('sent again as written then, it is the same message to whoever gets both', async (t) => {
  const { c, relay, carrier } = await setup()
  const ivan = keys()
  const out = { text: 'on my way', written: c.now() - 60_000 }
  const one = carrier.send(peer({ nostr: [ivan.pub] }), out)
  c.tick(5000)
  const two = carrier.send(peer({ nostr: [ivan.pub] }), out)
  t.is(one.ref, two.ref)

  const his = new NostrCarrier(ivan.secret, { now: c.now })
  const got: any[] = []
  his.on('message', (m) => got.push(m))
  his.attach(relay.url, relay.connect())
  await settle()
  t.alike(
    got.map((m) => [m.id, m.written]),
    [
      [one.ref, out.written],
      [one.ref, out.written]
    ]
  )
})

test('a copy to a relay they may not read reaches them there, and never counts as sent', async (t) => {
  const me = keys()
  const ivan = keys()
  const home = new FakeRelay('wss://home.test')
  const open = new FakeRelay('wss://open.test')
  const carrier = new NostrCarrier(me.secret, {
    only: () => [open.url],
    too: () => [home.url]
  })
  carrier.attach(home.url, home.connect())
  await settle()
  t.is(carrier.reaches(peer({ nostr: [ivan.pub] })), 'maybe')
  const alone = carrier.send(peer({ nostr: [ivan.pub] }), { text: 'hi' })
  await settle()
  t.is(alone.state, 'failed')
  t.is(alone.reason, 'RELAY_OFFLINE')
  t.is(home.events.length, 1)

  carrier.attach(open.url, open.connect())
  await settle()
  const both = carrier.send(peer({ nostr: [ivan.pub] }), { text: 'hi' })
  await settle()
  t.is(both.state, 'sent')
  t.is(home.events[1].id, open.events[0].id, 'the same wrap, so it comes in once')

  // Named for one message: no copy but those named with it.
  carrier.send(peer({ nostr: [ivan.pub] }), { text: 'hi' }, { relays: [open.url] })
  await settle()
  t.is(home.events.length, 2)
})

test('a message names the one it answers, as chat clients do', async (t) => {
  const { c, me, relay, carrier } = await setup()
  const ana = keys()
  const to = peer({ nostr: [ana.pub] })
  const got: any[] = []
  carrier.on('message', (m) => got.push(m))
  relay.inject(nip17.wrapEvent(ana.secret, { publicKey: me.pub }, 'coming?') as any)
  await settle()
  t.absent('answering' in got[0])

  const out = { text: 'yes', answering: got[0].id, written: c.now() }
  const sent = carrier.send(to, out)
  t.is(sent.ref, carrier.ref(to, out), 'the same id, said before it is sent')
  const [, wrap] = relay.frames('EVENT').at(-1) as [string, any]
  const rumor = nip17.unwrapEvent(wrap, ana.secret)
  t.is(rumor.content, 'yes')
  t.alike(rumor.tags, [
    ['p', ana.pub],
    ['e', got[0].id]
  ])

  carrier.send(to, { text: 'yes', answering: 'a log:3' })
  const [, other] = relay.frames('EVENT').at(-1) as [string, any]
  t.alike(nip17.unwrapEvent(other, ana.secret).tags, [['p', ana.pub]], 'only an event is named')
})

test('what a message says it answers is read, whatever its tags hold', async (t) => {
  const { me, relay, carrier } = await setup()
  const ana = keys()
  const id = 'a'.repeat(64)
  const got: any[] = []
  carrier.on('message', (m) => got.push(m))
  for (const tags of [
    [
      ['e', 'b'.repeat(64), '', 'root'],
      ['e', id, 'wss://relay', 'reply'],
      ['e', 'c'.repeat(64), '', 'mention']
    ],
    [
      ['e', 'b'.repeat(64)],
      ['e', id]
    ],
    [null, 'e', ['e'], ['e', 7]],
    'e'
  ]) {
    const rumor = { ...nip59.createRumor({ kind: 14, content: 'hi', tags: [] }, ana.secret), tags }
    const seal = nip59.createSeal(rumor as any, ana.secret, me.pub)
    relay.inject(nip59.createWrap(seal, me.pub) as any)
  }
  await settle()
  t.alike(
    got.map((m) => [m.text, m.answering]),
    [
      ['hi', id],
      ['hi', id],
      ['hi', undefined],
      ['hi', undefined]
    ]
  )
})

test('says when a message was signed, uncut, and that it was held for us', async (t) => {
  const { c, me, relay, carrier } = await setup({ known: () => true })
  const got: any[] = []
  carrier.on('message', (m: any) => got.push(m))
  const them = new NostrCarrier(keys().secret, { now: c.now })
  them.attach(relay.url, relay.connect())
  await settle()

  const ahead = c.now() + 3_600_000
  them.send(peer({ nostr: [me.pub] }), { text: 'from a fast clock', written: ahead })
  await settle()
  t.is(got[0].written, c.now(), 'never later than now, to show')
  t.is(got[0].signed, ahead)
  t.absent(got[0].old, 'said while we listened')

  const next = new NostrCarrier(me.secret, { now: c.now, known: () => true })
  next.on('message', (m: any) => got.push(m))
  next.attach(relay.url, relay.connect())
  await settle()
  t.is(got[1].id, got[0].id)
  t.is(got[1].old, true)
})

// Wraps for `to` from nobody, that verify and don't open, dated one a second
// back from `from` (seconds).
function junk(to: string, count: number, from: number) {
  return Array.from({ length: count }, (_, i) =>
    pure.finalizeEvent(
      { kind: 1059, content: 'x', created_at: from - i, tags: [['p', to]] },
      pure.generateSecretKey()
    )
  )
}

test('a relay that answers with only its newest is asked for the older ones', async (t) => {
  const c = clock(Date.now())
  const me = keys()
  const relay = new FakeRelay()
  relay.most = 60
  const them = new NostrCarrier(keys().secret, { now: c.now })
  them.attach(relay.url, relay.connect())
  await settle()
  them.send(peer({ nostr: [me.pub] }), { text: 'under it all' })
  await settle()
  for (const event of junk(me.pub, 130, Math.floor(c.now() / 1000))) relay.inject(event)

  const read = async (pages?: number) => {
    const got: string[] = []
    const carrier = new NostrCarrier(me.secret, { now: c.now, known: () => true, pages })
    carrier.on('message', (m: any) => got.push(m.text))
    carrier.attach(relay.url, relay.connect())
    await settle()
    await settle()
    t.is(carrier.state, 'on')
    return got
  }
  t.alike(await read(2), [], 'not past the pages it may ask for')
  t.alike(await read(5000), ['under it all'])
  // Many at the same second don't stop it.
  const same = Math.floor(c.now() / 1000)
  for (let i = 0; i < 70; i++) relay.inject(junk(me.pub, 1, same)[0])
  t.alike(await read(5000), ['under it all'])
})

test('with no strangers let in, what someone sent comes once they are known', async (t) => {
  const c = clock(1_700_000_000_000)
  const me = keys()
  const [ana, oto] = [keys(), keys()]
  const relay = new FakeRelay()
  relay.most = 60
  const added = new Set<string>()
  const known = (pub: string) => added.has(pub)
  const opts = { now: c.now, known, strangerLimit: 0, pages: 5000 }
  const carrier = new NostrCarrier(me.secret, opts)
  const got: any[] = []
  carrier.on('message', (m: any) => got.push(m))
  carrier.attach(relay.url, relay.connect())
  await settle()

  const now = Math.floor(c.now() / 1000)
  relay.inject(wrapAt(ana, me.pub, 'long ago', now - 40 * DAY))
  relay.inject(wrapAt(ana, me.pub, 'weeks ago', now - 20 * DAY))
  for (const event of junk(me.pub, 100, now)) relay.inject(event)
  relay.inject(wrapAt(oto, me.pub, 'buy now', now - DAY))
  relay.inject(wrapAt(ana, me.pub, 'just now', now - 10))
  await settle()
  t.alike(got, [], 'nothing from either')
  t.alike(carrier.toJSON().seen, [], 'nor kept as taken')

  added.add(ana.pub)
  carrier.again([ana.pub])
  await settle()
  await settle()
  t.alike(
    got.map((m) => [m.from, m.text, m.old]),
    [
      [ana.pub, 'just now', true],
      [ana.pub, 'weeks ago', true]
    ],
    'hers, up to a month back'
  )
  t.alike(carrier.toJSON().again, {}, 'asked once')
  t.is(relay.sockets[0]._subs.size, 1, 'and no longer listening for it')

  carrier.again([ana.pub])
  await settle()
  t.is(got.length, 2, 'each once')
  relay.inject(wrapAt(ana, me.pub, 'and now', now))
  await settle()
  t.is(got.at(-1).text, 'and now')
})

test('a relay that was away is asked when it is next on, after a restart too', async (t) => {
  const c = clock(1_700_000_000_000)
  const me = keys()
  const ana = keys()
  const relay = new FakeRelay()
  const first = new NostrCarrier(me.secret, { now: c.now, strangerLimit: 0 })
  first.attach(relay.url, relay.connect())
  await settle()
  const now = Math.floor(c.now() / 1000)
  relay.inject(wrapAt(ana, me.pub, 'remember me', now - 9 * DAY))
  await settle()
  first.detach(relay.url)
  first.again([ana.pub])

  const state = JSON.parse(JSON.stringify(first.toJSON()))
  t.alike(state.again, { [relay.url]: [{ keys: [ana.pub], until: null, at: c.now() }] })
  state.relays[relay.url] = now - 2 * DAY
  const next = new NostrCarrier(me.secret, { now: c.now, state, known: (pub) => pub === ana.pub })
  const got: string[] = []
  next.on('message', (m: any) => got.push(m.text))
  const socket = relay.connect()
  const write = socket.write.bind(socket)
  let busy = true
  socket.write = (data) => {
    if (!busy || !data.startsWith('["REQ","dm-again-')) return write(data)
    socket.raw(JSON.stringify(['CLOSED', JSON.parse(data)[1], 'rate-limited: slow down']))
    return true
  }
  next.attach(relay.url, socket)
  await settle()
  t.alike(got, [], 'it would not')
  t.is(next.state, 'on', 'but still serves us')
  busy = false
  next.attach(relay.url, relay.connect())
  await settle()
  t.alike(got, ['remember me'])
})

test('someone added while a relay looks back for another is looked for next', async (t) => {
  const { c, me, relay, carrier } = await setup({ known: () => true })
  carrier.known = () => false
  carrier.strangerLimit = 0
  const [ana, oto] = [keys(), keys()]
  const now = Math.floor(c.now() / 1000)
  relay.inject(wrapAt(ana, me.pub, 'ana', now - 5))
  relay.inject(wrapAt(oto, me.pub, 'oto', now - 5))
  await settle()
  const got: string[] = []
  carrier.on('message', (m: any) => got.push(m.text))
  carrier.known = () => true
  carrier.again([ana.pub])
  carrier.again([oto.pub])
  await settle()
  t.alike(got, ['ana', 'oto'])
  t.alike(carrier.toJSON().again, {})
})

test('looking back for one person loses nobody else', async (t) => {
  const c = clock(1_700_000_000_000)
  const me = keys()
  const [ana, oto] = [keys(), keys()]
  const [a, b] = [new FakeRelay('wss://a.test'), new FakeRelay('wss://b.test')]
  const now = Math.floor(c.now() / 1000)
  // One relay was read past it already, the other not.
  const theirs = wrapAt(oto, me.pub, 'only b was not asked', now - 5 * DAY)
  a.inject(theirs)
  b.inject(theirs)
  const relays = { [a.url]: now - 2 * DAY, [b.url]: now - 9 * DAY }
  const state = { since: now - 2 * DAY, relays, seen: [] }
  const carrier = new NostrCarrier(me.secret, { now: c.now, state, known: () => true })
  const got: any[] = []
  carrier.on('message', (m: any) => got.push(m))
  const socket = a.connect()
  carrier.attach(a.url, socket)
  await settle()

  // It never ends its answer, and has what comes next in that first.
  const write = socket.write.bind(socket)
  let id = ''
  socket.write = (data) => {
    if (!data.startsWith('["REQ","dm-again-')) return write(data)
    id = JSON.parse(data)[1]
    return true
  }
  carrier.again([ana.pub])
  socket.raw(JSON.stringify(['EVENT', id, theirs]))
  const live = wrapAt(oto, me.pub, 'just now', now)
  const hers = wrapAt(ana, me.pub, 'me too', now)
  socket.raw(JSON.stringify(['EVENT', id, live]))
  socket.raw(JSON.stringify(['EVENT', id, hers]))
  a.inject(live)
  await settle()
  carrier.attach(b.url, b.connect())
  await settle()
  t.alike(got.map((m) => m.text).sort(), ['just now', 'me too', 'only b was not asked'])
  t.absent(got.find((m) => m.text === 'me too').old, 'written since, so new')
  carrier.detach(a.url)
  carrier.detach(b.url)
})

test('under more than is read at once, or refused, it goes on from there', async (t) => {
  const c = clock(1_700_000_000_000)
  const me = keys()
  const ana = keys()
  const relay = new FakeRelay()
  relay.most = 60
  const now = Math.floor(c.now() / 1000)
  relay.inject(wrapAt(ana, me.pub, 'under it all', now - 20 * DAY))
  for (const event of junk(me.pub, 300, now)) relay.inject(event)
  const opts = { now: c.now, known: (pub: string) => pub === ana.pub, strangerLimit: 0 }
  const carrier = new NostrCarrier(me.secret, { ...opts, pages: 2, pause: 1, since: now })
  const got: any[] = []
  carrier.on('message', (m: any) => got.push(m.text))
  const socket = relay.connect()
  const write = socket.write.bind(socket)
  let asked = 0
  socket.write = (data) => {
    if (!data.startsWith('["REQ","dm-again-') || ++asked !== 2) return write(data)
    socket.raw(JSON.stringify(['CLOSED', JSON.parse(data)[1], 'rate-limited: slow down']))
    return true
  }
  carrier.attach(relay.url, socket)
  await settle()
  carrier.again([ana.pub])
  for (let i = 0; i < 20 && got.length === 0; i++) await settle()
  t.alike(got, ['under it all'])
  await settle()
  t.alike(carrier.toJSON().again, {})
})

test('nothing passed on while looking back has it skip what is between', async (t) => {
  const c = clock(1_700_000_000_000)
  const me = keys()
  const ana = keys()
  const relay = new FakeRelay()
  relay.most = 60
  const now = Math.floor(c.now() / 1000)
  relay.inject(wrapAt(ana, me.pub, 'between', now - 5 * DAY))
  for (const event of junk(me.pub, 150, now)) relay.inject(event)
  const known = (pub: string) => pub === ana.pub
  const carrier = new NostrCarrier(me.secret, { now: c.now, known, strangerLimit: 0, since: now })
  const got: any[] = []
  carrier.on('message', (m: any) => got.push(m.text))
  const socket = relay.connect()
  const write = socket.write.bind(socket)
  const [stray] = junk(me.pub, 1, now - 20 * DAY)
  let last = ''
  socket.write = (data) => {
    if (data.startsWith('["REQ","dm-again-')) {
      // Late words of the answer before, and one in the middle of this one.
      if (last !== '') {
        socket.raw(JSON.stringify(['EVENT', last, stray]))
        socket.raw(JSON.stringify(['EOSE', last]))
      }
      last = JSON.parse(data)[1]
      socket.raw(JSON.stringify(['EVENT', last, stray]))
    }
    return write(data)
  }
  carrier.attach(relay.url, socket)
  await settle()
  carrier.again([ana.pub])
  for (let i = 0; i < 10 && got.length === 0; i++) await settle()
  t.alike(got, ['between'])
})

test('a stray before a refusal, or an answer the oldest first, loses nothing', async (t) => {
  const c = clock(1_700_000_000_000)
  const me = keys()
  const ana = keys()
  const relay = new FakeRelay()
  const now = Math.floor(c.now() / 1000)
  relay.inject(wrapAt(ana, me.pub, 'between', now - 5 * DAY))
  for (let i = 0; i < 100; i++) relay.inject(junk(me.pub, 1, now - 4 * DAY + i)[0])
  const known = (pub: string) => pub === ana.pub
  const opts = { now: c.now, known, strangerLimit: 0, since: now, pause: 1 }
  const carrier = new NostrCarrier(me.secret, opts)
  const got: any[] = []
  carrier.on('message', (m: any) => got.push(m.text))
  const socket = relay.connect()
  const write = socket.write.bind(socket)
  let asked = 0
  socket.write = (data) => {
    if (!data.startsWith('["REQ","dm-again-') || ++asked !== 1) return write(data)
    const id = JSON.parse(data)[1]
    socket.raw(JSON.stringify(['EVENT', id, junk(me.pub, 1, now - 20 * DAY)[0]]))
    socket.raw(JSON.stringify(['CLOSED', id, 'error: busy']))
    return true
  }
  carrier.attach(relay.url, socket)
  await settle()
  carrier.again([ana.pub])
  for (let i = 0; i < 10 && Object.keys(carrier.toJSON().again!).length > 0; i++) await settle()
  t.alike(got, ['between'])
  t.ok(asked <= 4, 'in ' + asked)
})

test('a relay that never comes back is not kept for', async (t) => {
  const c = clock(1_700_000_000_000)
  const state = { since: null, relays: { 'wss://gone.test': null }, seen: [] }
  const carrier = new NostrCarrier(keys().secret, { now: c.now, state })
  carrier.again([keys().pub])
  t.is(Object.keys(carrier.toJSON().again!).length, 1)
  c.tick(31 * DAY * 1000)
  t.alike(carrier.toJSON().again, {})
})

test('who is let in can go by what the message has beside it', async (t) => {
  const { me, relay, carrier } = await setup()
  carrier.strangerLimit = 0
  carrier.known = (_, { data, bitchat }) => data?.body === 'code' || bitchat !== undefined
  const got: any[] = []
  carrier.on('message', (m: any) => got.push(m.data?.body ?? m.text))
  const them = new NostrCarrier(keys().secret)
  them.attach(relay.url, relay.connect())
  await settle()
  const to = peer({ nostr: [me.pub] })
  them.send(to, { text: 'code' })
  them.send(to, { text: '', data: { type: 'app/yes', body: 'guess' } })
  them.send(to, { text: '', data: { type: 'app/yes', body: 'code' } })
  bitchat(relay, me.pub).say('ID-1', 'from the mesh')
  await settle()
  t.alike(got, ['code', 'from the mesh'])
})

test('a relay that stops serving us is off, and says why', async (t) => {
  const { relay, carrier } = await setup()
  const refused: any[] = []
  carrier.on('refused', (...said: any[]) => refused.push(said))
  relay.sockets[0].raw(JSON.stringify(['CLOSED', 'dm', 'error: shutting down']))
  await settle()
  t.alike(refused, [[relay.url, 'error: shutting down', true]])
  t.is(carrier.state, 'connecting', 'until the app attaches it again')
})

test('wraps that do not open never push out what was taken', async (t) => {
  const { c, me, relay, carrier } = await setup({ known: () => true })
  const them = new NostrCarrier(keys().secret, { now: c.now })
  them.attach(relay.url, relay.connect())
  await settle()
  them.send(peer({ nostr: [me.pub] }), { text: 'hi' })
  await settle()
  const before = carrier.toJSON().seen
  t.is(before.length, 1)
  for (const event of junk(me.pub, 50, Math.floor(c.now() / 1000))) relay.inject(event)
  await settle()
  t.alike(carrier.toJSON().seen, before)
})

test('a text that grows past what a relay takes once sealed fails at once', async (t) => {
  const { me, carrier } = await setup()
  const quotes = '"'.repeat(16_000)
  t.is(carrier.fits(me.pub, 'x'.repeat(16_000)), true)
  t.is(carrier.fits(me.pub, quotes), false)
  const sent = carrier.send(peer({ nostr: [me.pub] }), { text: quotes })
  t.alike([sent.state, sent.reason], ['failed', 'TOO_LONG'])
})

test('a message that is not text, or dated past any calendar, breaks nothing', async (t) => {
  const { me, relay, carrier } = await setup({ known: () => true })
  const got: any[] = []
  carrier.on('message', (m: any) => got.push(m))
  const them = pure.generateSecretKey()
  const inject = (rumor: any) => {
    const made = { ...nip59.createRumor({ ...rumor, content: '' }, them), ...rumor }
    relay.inject(nip59.createWrap(nip59.createSeal(made, them, me.pub), me.pub))
  }
  inject({ kind: 14, content: 5, tags: [] })
  inject({ kind: 14, content: 'when?', tags: [], created_at: 1e300 })
  await settle()
  t.alike(
    got.map((m) => m.text),
    ['when?']
  )
  t.absent('signed' in got[0])
})

test('a relay that will not go further back serves us, and is asked again next time', async (t) => {
  const c = clock(Date.now())
  const me = keys()
  const relay = new FakeRelay()
  relay.most = 60
  for (const event of junk(me.pub, 130, Math.floor(c.now() / 1000))) relay.inject(event)
  const carrier = new NostrCarrier(me.secret, { now: c.now, known: () => true })
  const socket = relay.connect()
  const write = socket.write.bind(socket)
  socket.write = (data) => {
    if (!data.startsWith('["REQ","dm-older"')) return write(data)
    socket.raw(JSON.stringify(['CLOSED', 'dm-older', 'rate-limited: slow down']))
    return true
  }
  carrier.attach(relay.url, socket)
  await settle()
  t.is(carrier.state, 'on')
  const them = new NostrCarrier(keys().secret, { now: c.now })
  them.attach(relay.url, relay.connect())
  await settle()
  them.send(peer({ nostr: [me.pub] }), { text: 'hi' })
  await settle()
  t.is(carrier.toJSON().relays![relay.url], null, 'for all of it')
})

test('more than we ask for is said, and what is newest still comes', async (t) => {
  const c = clock(Date.now())
  const me = keys()
  const relay = new FakeRelay()
  relay.most = 60
  for (const event of junk(me.pub, 130, Math.floor(c.now() / 1000))) relay.inject(event)
  const carrier = new NostrCarrier(me.secret, { now: c.now, pages: 2 })
  const skipped: any[] = []
  carrier.on('skipped', (url: any) => skipped.push(url))
  carrier.attach(relay.url, relay.connect())
  await settle()
  t.alike(skipped, [relay.url])
  t.is(carrier.state, 'on')
})

test('refused while it takes our auth in, whatever it says, is asked again after', async (t) => {
  const { me, relay, carrier } = await setup()
  const refused: any[] = []
  carrier.on('refused', (...said: any[]) => refused.push(said))
  const socket = relay.connect()
  const write = socket.write.bind(socket)
  let first = true
  socket.write = (data) => {
    if (!data.startsWith('["REQ"') || !first) return write(data)
    first = false
    // After the challenge, before our auth is taken.
    queueMicrotask(() => socket.raw('["CLOSED","dm","restricted: log in to read these"]'))
    return true
  }
  carrier.attach(relay.url, socket)
  await settle()
  t.alike(refused, [])
  t.is(carrier.state, 'on')
  t.is(socket.authed, me.pub)
})

test('one that refused us stays off, whatever else it says', async (t) => {
  const { relay, carrier } = await setup()
  const [socket] = relay.sockets
  socket.raw('["CLOSED","dm","error: no"]')
  socket.raw('["EOSE","dm"]')
  await settle()
  t.is(carrier.up(relay.url), false)
})

test('a question goes with the answers it takes, and only ones fit for buttons', async (t) => {
  const { me, relay, carrier } = await setup()
  const ana = keys()
  carrier.send(peer({ nostr: [ana.pub] }), { text: 'Restart?', choices: ['yes', 'no'] })
  const [, wrap] = relay.frames('EVENT').at(-1) as [string, any]
  const tags = [
    ['p', ana.pub],
    ['choices', 'yes', 'no']
  ]
  t.alike(nip17.unwrapEvent(wrap, ana.secret).tags, tags)
  carrier.send(peer({ nostr: [ana.pub] }), { text: 'x', choices: ['a\nb'] })
  const [, plain] = relay.frames('EVENT').at(-1) as [string, any]
  t.alike(nip17.unwrapEvent(plain, ana.secret).tags, [['p', ana.pub]])

  const got: any[] = []
  carrier.on('message', (m) => got.push(m))
  for (const beside of [tags, [['choices', 'a', 7]], [['choices']]]) {
    const rumor = { ...nip59.createRumor({ kind: 14, content: 'hi', tags: [] }, ana.secret) }
    const seal = nip59.createSeal({ ...rumor, tags: beside } as any, ana.secret, me.pub)
    relay.inject(nip59.createWrap(seal, me.pub) as any)
  }
  await settle()
  t.alike(
    got.map((m) => m.choices),
    [['yes', 'no'], undefined, undefined]
  )
})

test('a message says what it is from, and only words fit to show', async (t) => {
  const { me, relay, carrier } = await setup()
  const ana = keys()
  carrier.send(peer({ nostr: [ana.pub] }), { text: 'build: ok', source: 'build' })
  const [, wrap] = relay.frames('EVENT').at(-1) as [string, any]
  const tags = [
    ['p', ana.pub],
    ['source', 'build']
  ]
  t.alike(nip17.unwrapEvent(wrap, ana.secret).tags, tags)

  const got: any[] = []
  carrier.on('message', (m) => got.push(m))
  for (const beside of [tags, [['source', 7]], [['source']]]) {
    const rumor = { ...nip59.createRumor({ kind: 14, content: 'hi', tags: [] }, ana.secret) }
    const seal = nip59.createSeal({ ...rumor, tags: beside } as any, ana.secret, me.pub)
    relay.inject(nip59.createWrap(seal, me.pub) as any)
  }
  await settle()
  t.alike(
    got.map((m) => m.source),
    ['build', undefined, undefined]
  )
})

// Someone's Bitchat, at the other end of the relay.
function bitchat(relay: FakeRelay, to: string) {
  const { secret, pub } = keys()
  const now = () => Math.floor(Date.now() / 1000)
  const put = (content: string) => relay.inject(letters.seal(secret, to, content, now()))
  return {
    pub,
    say: (id: string, text: string) => put(letters.writeText(id, text, Date.now())),
    arrived: (id: string) => put(letters.writeArrived(id, Date.now())),
    // What we've sent it.
    got: () =>
      relay.events
        .filter((e) => e.tags[0][1] === pub)
        .map((e) => letters.read(letters.open(secret, e).content)!)
        .map(({ mesh: _made, ...said }) => said)
  }
}

test('someone on Bitchat is written to its own way, and says it arrived', async (t) => {
  const { relay, carrier, me } = await setup()
  const lena = bitchat(relay, me.pub)
  carrier.bitchat = (pub) => pub === lena.pub
  const states: string[] = []
  carrier.on('sent', (sent: any) => states.push(sent.state))

  const sent = carrier.send(peer({ nostr: [lena.pub] }), { text: 'on the ridge' })
  await settle()
  t.is(sent.state, 'sent')
  const [letter] = lena.got()
  t.alike(letter, { type: 'text', id: sent.ref, text: 'on the ridge' })

  bitchat(relay, me.pub).arrived(letter.id)
  await settle()
  t.is(sent.state, 'sent', "nobody else's word counts")
  lena.arrived(letter.id)
  await settle()
  t.is(sent.state, 'delivered')
  t.alike(states, ['sent', 'delivered'])
})

test('a long one goes to Bitchat in parts, and arrived once they all did', async (t) => {
  const { relay, carrier, me } = await setup()
  const lena = bitchat(relay, me.pub)
  carrier.bitchat = () => true

  const text = 'one two three '.repeat(40).trim()
  const sent = carrier.send(peer({ nostr: [lena.pub] }), { text })
  await settle()
  const parts = lena.got()
  t.is(parts.length, 3)
  t.is(parts.map((p) => p.text).join(' '), text)
  t.is(sent.state, 'sent')

  for (const part of parts.slice(1)) lena.arrived(part.id)
  await settle()
  t.is(sent.state, 'sent')
  lena.arrived(parts[0].id)
  await settle()
  t.is(sent.state, 'delivered')
})

test('failed when the relay refuses what goes to Bitchat', async (t) => {
  const { relay, carrier, me } = await setup()
  carrier.bitchat = () => true
  relay.refuse = 'blocked'
  const lena = bitchat(relay, me.pub)
  const sent = carrier.send(peer({ nostr: [lena.pub] }), { text: 'x '.repeat(300) })
  await settle()
  t.is(sent.state, 'failed')
  t.is(sent.reason, 'blocked')
})

test('a message from Bitchat comes in once, and those we know are told so', async (t) => {
  const { relay, carrier, me } = await setup()
  const lena = bitchat(relay, me.pub)
  const oto = bitchat(relay, me.pub)
  carrier.known = (pub) => pub === lena.pub
  const got: any[] = []
  carrier.on('message', (m: any) => got.push(m))

  lena.say('ID-1', 'hello')
  oto.say('ID-1', 'and me')
  await settle()
  t.alike(
    got.map((m) => [m.from, m.text, m.id]),
    [
      [lena.pub, 'hello', 'ID-1'],
      [oto.pub, 'and me', 'ID-1']
    ]
  )
  t.alike(got[0].proof, { kind: 'key', key: lena.pub })
  t.alike(lena.got(), [{ type: 'arrived', id: 'ID-1', text: '' }])
  t.alike(oto.got(), [], 'a stranger is told nothing')

  lena.say('ID-1', 'hello')
  await settle()
  t.is(got.length, 2, 'sent again, it is the same one')
  t.is(lena.got().length, 2, 'and told again, as they missed it')

  const again = new NostrCarrier(me.secret, { state: carrier.toJSON() })
  const later: any[] = []
  again.on('message', (m: any) => later.push(m))
  again.attach(relay.url, relay.connect())
  lena.say('ID-1', 'hello')
  await settle()
  t.is(later.length, 0, 'nor in the next run')
})

test('one that arrived after a restart is told by its id, once all of it did', async (t) => {
  const { c, relay, carrier, me } = await setup()
  const lena = bitchat(relay, me.pub)
  carrier.bitchat = () => true
  const sent = carrier.send(peer({ nostr: [lena.pub] }), { text: 'x '.repeat(200) })
  await settle()

  const again = new NostrCarrier(me.secret, { now: c.now, state: carrier.toJSON() })
  const arrived: any[] = []
  again.on('arrived', (from: any, ref: any) => arrived.push([from, ref]))
  again.attach(relay.url, relay.connect())
  const [first, last] = lena.got()
  t.is(last.id, sent.ref)
  lena.arrived(last.id)
  lena.arrived(last.id)
  bitchat(relay, me.pub).arrived(first.id)
  await settle()
  t.is(arrived.length, 0)
  lena.arrived(first.id)
  await settle()
  t.alike(arrived, [[lena.pub, sent.ref]])
})

test('sent again as written then, it goes to Bitchat under the same ids', async (t) => {
  const { c, relay, carrier, me } = await setup()
  const lena = bitchat(relay, me.pub)
  carrier.bitchat = () => true
  const to = peer({ nostr: [lena.pub] })
  const out = { text: 'x '.repeat(200), written: c.now() - 60_000 }
  t.is(carrier.send(to, out).ref, carrier.ref(to, out))
  carrier.send(to, out)
  await settle()
  const ids = lena.got().map((l) => l.id)
  t.alike(ids.slice(0, 2), ids.slice(2))
  t.unlike(carrier.send(to, { text: 'hi' }).ref, carrier.send(to, { text: 'hi' }).ref)
})

test('what goes to Bitchat is dated in order, within the day iPhones take', async (t) => {
  const { c, relay, carrier } = await setup()
  const { secret, pub } = keys()
  carrier.bitchat = () => true
  const send = async (text: string, ago = 0) => {
    carrier.send(peer({ nostr: [pub] }), { text, written: c.now() - ago })
    await settle()
    const all = relay.events.splice(0).map((e) => letters.open(secret, e).created_at)
    return all.map((at) => at - c.now() / 1000)
  }
  t.alike(await send('long ago', 3 * DAY * 1000), [-12 * 3600])
  t.alike(await send('and then', 2 * DAY * 1000), [-12 * 3600 + 1])
  t.alike(await send('look at this:'), [0])
  t.alike(await send('x '.repeat(300)), [1, 2, 3])
})

test('sent to Bitchat again, only what had not arrived is waited for', async (t) => {
  const { c, relay, carrier, me } = await setup()
  const lena = bitchat(relay, me.pub)
  carrier.bitchat = () => true
  const out = { text: 'x '.repeat(200), written: c.now() }
  carrier.send(peer({ nostr: [lena.pub] }), out)
  await settle()
  const [first, last] = lena.got()
  lena.arrived(first.id)
  await settle()
  const again = carrier.send(peer({ nostr: [lena.pub] }), out)
  await settle()
  lena.arrived(last.id)
  await settle()
  t.is(again.state, 'delivered')
})

test('Bitchat gets no blank part, and nothing far too long', async (t) => {
  const { relay, carrier, me } = await setup()
  const lena = bitchat(relay, me.pub)
  carrier.bitchat = () => true
  const to = peer({ nostr: [lena.pub] })
  carrier.send(to, { text: 'a' + '\n'.repeat(700) + 'b' })
  await settle()
  t.is(lena.got().filter((l) => l.text.trim() === '').length, 0)
  t.is(carrier.send(to, { text: ' ' }).reason, 'EMPTY')
  t.is(carrier.send(to, { text: 'x'.repeat(16000) }).reason, 'TOO_LONG')
  t.is(carrier.fits(lena.pub, 'x'.repeat(16000)), false)
  t.is(carrier.fits(lena.pub, 'x'.repeat(4000)), true)
})

test("a stranger's word that things arrived never pushes out what was taken", async (t) => {
  const { relay, carrier, me } = await setup()
  const lena = bitchat(relay, me.pub)
  const oto = bitchat(relay, me.pub)
  carrier.known = (pub) => pub === lena.pub
  lena.say('ID-1', 'hello')
  oto.say('ID-2', 'hello')
  await settle()
  const before = carrier.toJSON().seen.length
  oto.arrived('ID-3')
  oto.say('ID-2', 'hello')
  await settle()
  t.is(carrier.toJSON().seen.length, before)
})

test('a letter that is not one is passed over', async (t) => {
  const { relay, carrier, me } = await setup()
  carrier.on('message', () => t.fail('shown'))
  relay.inject(nip17.wrapEvent(keys().secret, { publicKey: me.pub }, 'bitchat1:!'))
  await settle()
  t.is(carrier.state, 'on')
})

test('being made a favourite on Bitchat shows as nothing', async (t) => {
  const { relay, carrier, me } = await setup({ known: () => true })
  const lena = bitchat(relay, me.pub)
  carrier.on('message', () => t.fail('shown'))
  lena.say('ID-1', '[FAVORITED]:npub1xyz')
  lena.say('ID-2', '[UNFAVORITED]:npub1xyz')
  await settle()
  t.is(lena.got().length, 2, 'but was told it came')
})

test("newer Bitchats' letters in a standard wrap are read too", async (t) => {
  const { relay, carrier, me } = await setup()
  const lena = keys()
  const got: any[] = []
  carrier.on('message', (m: any) => got.push(m))
  const text = letters.writeText('ID-1', 'hello', Date.now())
  relay.inject(nip17.wrapEvent(lena.secret, { publicKey: me.pub }, text))
  await settle()
  t.alike([got[0].text, got[0].id], ['hello', 'ID-1'])
  t.ok(/^[0-9a-f]{16}$/.test(got[0].bitchat))
})
