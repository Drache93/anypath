// Spike: can a Nostr carrier be built on Bare with nostr-tools? These tests
// pin what the carrier relies on: keys, NIP-17 gift wraps and the checks on
// them, and a relay conversation (NIP-01 with NIP-42 auth) over bare-ws.
import '#nostr-globals'
import test from 'brittle'
import * as pure from 'nostr-tools/pure'
import * as nip17 from 'nostr-tools/nip17'
import * as nip42 from 'nostr-tools/nip42'
import * as nip44 from 'nostr-tools/nip44'
import * as nip59 from 'nostr-tools/nip59'

const onBare = typeof (globalThis as any).Bare !== 'undefined'

function keys() {
  const secret = pure.generateSecretKey()
  return { secret, pub: pure.getPublicKey(secret) }
}

test('keys: a secret key and its public key', (t) => {
  const { secret, pub } = keys()
  t.is(secret.byteLength, 32)
  t.is(pub.length, 64)
})

test('NIP-17: a direct message wraps and unwraps', (t) => {
  const ana = keys()
  const ivan = keys()

  const wrap = nip17.wrapEvent(ana.secret, { publicKey: ivan.pub }, 'on the ridge')
  t.is(wrap.kind, 1059)
  t.ok(pure.verifyEvent(wrap), 'the wrap is signed')
  t.unlike(wrap.pubkey, ana.pub, 'by a one-time key, not the sender')
  t.alike(wrap.tags, [['p', ivan.pub]], 'only the recipient shows')

  const rumor = nip17.unwrapEvent(wrap, ivan.secret)
  t.is(rumor.kind, 14)
  t.is(rumor.content, 'on the ridge')
  t.is(rumor.pubkey, ana.pub)
})

test('NIP-17: only the recipient can open it', (t) => {
  const ana = keys()
  const ivan = keys()
  const eve = keys()

  const wrap = nip17.wrapEvent(ana.secret, { publicKey: ivan.pub }, 'secret')
  t.exception(() => nip17.unwrapEvent(wrap, eve.secret))
})

test('a seal whose rumor claims someone else is refused', (t) => {
  const ana = keys()
  const ivan = keys()
  const eve = keys()

  // Eve seals a rumor that says it's from Ana.
  const rumor = nip59.createRumor({ kind: 14, content: 'trust me', tags: [] }, ana.secret)
  const seal = pure.finalizeEvent(
    {
      kind: 13,
      content: nip44.encrypt(JSON.stringify(rumor), nip44.getConversationKey(eve.secret, ivan.pub)),
      created_at: rumor.created_at,
      tags: []
    },
    eve.secret
  )
  const wrap = nip59.createWrap(seal, ivan.pub)

  t.exception(() => nip17.unwrapEvent(wrap, ivan.secret), /does not match/)
})

test('a seal with a broken signature is refused', (t) => {
  const ana = keys()
  const ivan = keys()

  const rumor = nip59.createRumor({ kind: 14, content: 'hi', tags: [] }, ana.secret)
  const seal = nip59.createSeal(rumor, ana.secret, ivan.pub)
  const forged = { ...seal, sig: seal.sig.replace(/^./, (c) => (c === '0' ? '1' : '0')) }
  const wrap = nip59.createWrap(forged, ivan.pub)

  t.exception(() => nip17.unwrapEvent(wrap, ivan.secret), /signature/)
})

test('unwrapping does not check the outer wrap: the carrier must', (t) => {
  const ana = keys()
  const ivan = keys()

  const wrap = nip17.wrapEvent(ana.secret, { publicKey: ivan.pub }, 'hi')
  const tampered = { ...wrap, created_at: wrap.created_at + 1 }

  t.absent(pure.verifyEvent(tampered), 'verifyEvent catches it')
  t.execution(() => nip17.unwrapEvent(tampered, ivan.secret), 'unwrapEvent alone does not')
})

test('NIP-42: an auth event answers the relay challenge', (t) => {
  const ivan = keys()
  const auth = pure.finalizeEvent(
    nip42.makeAuthEvent('wss://relay.example', 'challenge-1'),
    ivan.secret
  )

  t.is(auth.kind, 22242)
  t.ok(pure.verifyEvent(auth))
  t.alike(auth.tags, [
    ['relay', 'wss://relay.example'],
    ['challenge', 'challenge-1']
  ])
})

// bare-ws runs on Bare only.
const onBareTest = onBare ? test : test.skip

onBareTest('a relay round trip over bare-ws: auth, publish, subscribe', async (t) => {
  const { default: Relay } = await import('./nostr/relay.ts')
  const { default: ws } = await import('bare-ws')

  const relay = new Relay()
  await relay.listen()
  t.teardown(() => relay.close())

  const ana = keys()
  const ivan = keys()
  const wrap = nip17.wrapEvent(ana.secret, { publicKey: ivan.pub }, 'on the ridge')

  const socket = new ws.Socket({ port: relay.port })
  t.teardown(() => new Promise<void>((resolve) => socket.end().once('close', () => resolve())))

  const got: any[] = []
  const next = () =>
    new Promise<any>((resolve) => {
      const take = () => (got.length ? resolve(got.shift()) : socket.once('data', take))
      take()
    })
  socket.on('data', (data: any) => got.push(JSON.parse(new TextDecoder().decode(data))))
  const send = (msg: unknown) => socket.write(JSON.stringify(msg))

  const [kind, challenge] = await next()
  t.is(kind, 'AUTH', 'the relay asks for auth first')

  // Gift wraps are only read by their recipient, once authenticated.
  send(['REQ', 'dm', { kinds: [1059], '#p': [ivan.pub] }])
  t.alike((await next()).slice(0, 2), ['CLOSED', 'dm'], 'refused before auth')

  const auth = pure.finalizeEvent(nip42.makeAuthEvent(relay.url, challenge), ivan.secret)
  send(['AUTH', auth])
  t.alike(await next(), ['OK', auth.id, true, ''], 'auth accepted')

  send(['EVENT', wrap])
  t.alike(await next(), ['OK', wrap.id, true, ''], 'the wrap is stored')

  send(['REQ', 'dm', { kinds: [1059], '#p': [ivan.pub] }])
  const [type, sub, event] = await next()
  t.is(type, 'EVENT')
  t.is(sub, 'dm')
  t.ok(pure.verifyEvent(event))
  t.is(nip17.unwrapEvent(event, ivan.secret).content, 'on the ridge')
  t.alike(await next(), ['EOSE', 'dm'])
})
