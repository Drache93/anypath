import test from 'brittle'
import { hello, invite, parseHello, parseInvite } from '../lib/ways.ts'
import { deviceKeys, vapidKeys } from '../lib/push.ts'
import type { Way } from '../lib/ways.ts'

const key = 'ab'.repeat(32)
const inbox = 'https://ntfy.example.org/upabc'

function pushWay(endpoint = 'https://ntfy.example.org/upphone?up=1'): Way {
  const { publicKey, auth } = deviceKeys()
  return { push: { endpoint, p256dh: publicKey, auth }, vapid: vapidKeys() }
}

test('an invite reads back as it was made', (t) => {
  const made = { key, inbox, name: 'home server & co = 50%' }
  t.alike(parseInvite(invite(made)), made)
})

test('an invite may name Nostr relays in place of a topic', (t) => {
  const made = { key, relays: ['wss://a.example.org', 'wss://b.example.org/x'], name: 'server' }
  t.alike(parseInvite(invite(made)), made)
  const link = invite(made)
  t.is(parseInvite(link + '&inbox=' + encodeURIComponent(inbox)), null, 'never both')
  t.is(parseInvite(invite({ ...made, relays: [] })), null, 'none')
  t.is(parseInvite(invite({ ...made, relays: ['https://a.example.org'] })), null, 'not a relay')
  t.is(parseInvite(invite({ ...made, relays: Array(6).fill('wss://a.test') })), null, 'too many')
})

test('what is not an invite is null', (t) => {
  const link = invite({ key, inbox, name: 'x' })
  t.is(parseInvite('https://example.org'), null)
  t.is(parseInvite(link.replace(key, 'nope')), null, 'no key')
  t.is(parseInvite(link.replace('https', 'file')), null, 'not a web address')
  t.is(parseInvite(link.replace('name=x', 'name=%zz')), null, 'badly written')
  t.is(parseInvite(invite({ key, inbox, name: 'x'.repeat(5000) })), null, 'far too long')
})

test('a hello says how to reach someone, by push, topic or relays', (t) => {
  for (const way of [pushWay(), { topic: inbox }, { relays: ['wss://a.example.org'] }]) {
    t.alike(parseHello(hello({ name: 'phone', way })), { name: 'phone', way })
  }
})

test('a hello may name the one relay pictures go through', (t) => {
  const way = { relays: ['wss://a.example.org'] }
  const said = { name: 'phone', way, pictures: 'wss://b.example.org' }
  t.alike(parseHello(hello(said)), said)
  for (const pictures of ['https://b.example.org', '', 5, ['wss://b.example.org'], null]) {
    t.alike(parseHello(hello({ ...said, pictures: pictures as any })), { name: 'phone', way })
  }
})

test('a hello with anything missing or wrong is null', (t) => {
  const way: any = pushWay()
  const bad = [
    null,
    {},
    { topic: 'file:///etc/passwd' },
    { topic: 'https://' },
    { relays: [] },
    { relays: ['wss://a.example.org', 5] },
    { ...way, vapid: undefined },
    { ...way, push: { ...way.push, p256dh: 'short' } },
    { ...way, push: { ...way.push, auth: 5 } }
  ]
  for (const w of bad) t.is(parseHello(hello({ name: 'x', way: w as any })), null)
  t.is(parseHello({ type: 'other', body: '{}' }), null)
  t.is(parseHello({ ...hello({ name: 'x', way }), body: '{' }), null)
})

test('a name cannot write over the screen it is shown on', (t) => {
  const name = '\u001b[2Jphone\n\u202e'
  t.is(parseHello(hello({ name, way: { topic: inbox } }))!.name, '[2Jphone')
})

test('a long name is cut between letters', (t) => {
  const name = 'x'.repeat(39) + '😀😀'
  const link = invite({ key, inbox, name })
  t.is(parseInvite(link)!.name, 'x'.repeat(39) + '😀')
})
