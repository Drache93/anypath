import test from 'brittle'
import b4a from 'b4a'
import {
  authorization,
  b64,
  decrypt,
  deviceKeys,
  encrypt,
  MAX_PLAINTEXT,
  send,
  topic,
  unb64,
  vapidKeys
} from '../lib/push.ts'
import type { Post } from '../lib/push.ts'
import { p256 } from '@noble/curves/nist.js'

// RFC 8291, appendix A.
const rfc = {
  plaintext: 'When I grow up, I want to be a watermelon',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  asPublic:
    'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  uaPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  uaPublic:
    'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  ciphertext: '8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ'
}

const sub = { endpoint: 'https://push.example.net/up/abc', p256dh: rfc.uaPublic, auth: rfc.auth }

test('encrypts as RFC 8291 says, to the byte', (t) => {
  const body = encrypt(sub, b4a.from(rfc.plaintext), {
    salt: unb64(rfc.salt),
    key: unb64(rfc.asPrivate)
  })
  t.is(b64(body.subarray(0, 16)), rfc.salt, 'salt')
  t.is(new DataView(body.buffer, body.byteOffset).getUint32(16), 4096, 'record size')
  t.is(body[20], 65, 'key id length')
  t.is(b64(body.subarray(21, 86)), rfc.asPublic, 'the sender key')
  t.is(b64(body.subarray(86)), rfc.ciphertext, 'ciphertext')
})

test('only the device it is for can read it, padding and all', (t) => {
  const keys = deviceKeys()
  const other = deviceKeys()
  const to = { endpoint: sub.endpoint, p256dh: keys.publicKey, auth: keys.auth }
  const body = encrypt(to, b4a.from('hi'), { pad: 512 })
  t.is(body.byteLength, 512 + 1 + 16 + 86, 'padded to a fixed size')
  t.is(b4a.toString(decrypt(keys, body)!), 'hi')
  t.is(decrypt(other, body), null, 'another key reads nothing')
  t.is(decrypt({ ...keys, auth: other.auth }, body), null, 'nor the wrong secret')
  t.is(decrypt(keys, b4a.alloc(40)), null, 'nor junk')
})

test('the RFC message decrypts with the receiver keys', (t) => {
  const body = encrypt(sub, b4a.from(rfc.plaintext))
  const keys = { privateKey: rfc.uaPrivate, publicKey: rfc.uaPublic, auth: rfc.auth }
  t.is(b4a.toString(decrypt(keys, body)!), rfc.plaintext)
})

test('refuses what does not fit in one push message', (t) => {
  const keys = deviceKeys()
  const to = { endpoint: sub.endpoint, p256dh: keys.publicKey, auth: keys.auth }
  t.is(encrypt(to, b4a.alloc(MAX_PLAINTEXT)).byteLength, 4096, 'the largest is 4096 bytes')
  t.exception(() => encrypt(to, b4a.alloc(MAX_PLAINTEXT + 1)))
})

test('VAPID: a token for the push server, signed with our key', (t) => {
  const vapid = vapidKeys()
  const header = authorization('https://push.example.net:8443/up/abc?x=1', vapid, 1_700_000_000_000)
  const match = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header)!
  t.ok(match, 'vapid t=…, k=…')
  t.alike(JSON.parse(b4a.toString(unb64(match[1]))), { typ: 'JWT', alg: 'ES256' })
  t.alike(JSON.parse(b4a.toString(unb64(match[2]))), {
    aud: 'https://push.example.net:8443',
    exp: 1_700_000_000
  })
  t.is(match[4], vapid.publicKey)
  const signed = b4a.from(match[1] + '.' + match[2])
  t.ok(p256.verify(unb64(match[3]), signed, unb64(vapid.publicKey)), 'signature checks')
})

function poster(status: number, headers: Record<string, string> = {}) {
  const calls: { url: string; headers: Record<string, string>; body: Uint8Array }[] = []
  const post: Post = async (url, init) => {
    calls.push({ url, headers: init.headers, body: init.body })
    return { status, headers: { get: (name) => headers[name] ?? null } }
  }
  return { post, calls }
}

test('send: posts the encrypted message with its headers', async (t) => {
  const keys = deviceKeys()
  const to = { endpoint: sub.endpoint, p256dh: keys.publicKey, auth: keys.auth }
  const { post, calls } = poster(201)
  const outcome = await send(post, to, vapidKeys(), b4a.from('wake'), {
    now: Date.now(),
    ttl: 12 * 60 * 60 * 1000,
    urgency: 'high',
    topic: 'abc'
  })
  t.alike(outcome, { result: 'sent' })
  t.is(calls[0].url, sub.endpoint)
  t.is(calls[0].headers['content-encoding'], 'aes128gcm')
  t.is(calls[0].headers.ttl, '43200')
  t.is(calls[0].headers.urgency, 'high')
  t.is(calls[0].headers.topic, 'abc')
  t.ok(calls[0].headers.authorization.startsWith('vapid t='))
  t.is(b4a.toString(decrypt(keys, calls[0].body)!), 'wake')
})

test('send: gone, or try again later', async (t) => {
  const vapid = vapidKeys()
  const opts = { now: Date.now(), ttl: 60_000 }
  t.alike(await send(poster(410).post, sub, vapid, b4a.from('x'), opts), {
    result: 'gone',
    status: 410
  })
  t.alike(await send(poster(404).post, sub, vapid, b4a.from('x'), opts), {
    result: 'gone',
    status: 404
  })
  t.alike(await send(poster(429, { 'retry-after': '30' }).post, sub, vapid, b4a.from('x'), opts), {
    result: 'retry',
    after: 30_000,
    status: 429
  })
  t.alike(await send(poster(503).post, sub, vapid, b4a.from('x'), opts), {
    result: 'retry',
    after: null,
    status: 503
  })
})

test('topic: the same per conversation, saying nothing of it', (t) => {
  const a = topic('irc:#chan', 'secret-one')
  t.is(a, topic('irc:#chan', 'secret-one'))
  t.not(a, topic('irc:#other', 'secret-one'))
  t.not(a, topic('irc:#chan', 'secret-two'), 'differs per device')
  t.ok(/^[A-Za-z0-9_-]{32}$/.test(a))
})
