import test from 'brittle'
import '#nostr-globals'
import * as pure from 'nostr-tools/pure'
import * as nip17 from 'nostr-tools/nip17'
import * as nip44 from 'nostr-tools/nip44'
import { open, seal, unwrap, wrap } from '../lib/seal.ts'

const AT = 1700000000

function person() {
  const secret = pure.generateSecretKey()
  return { secret, key: pure.getPublicKey(secret) }
}

test('a sealed message opens for its reader, with who signed it and when', (t) => {
  const [a, b] = [person(), person()]
  const note = open(b.secret, seal(a.secret, b.key, { text: 'disk full' }, AT))!
  t.is(note.from, a.key)
  t.is(note.text, 'disk full')
  t.is(note.at, AT)
  t.ok(/^[0-9a-f]{64}$/.test(note.id))
  t.absent('data' in note)
})

test('nobody else can open it', (t) => {
  const [a, b, c] = [person(), person(), person()]
  t.is(open(c.secret, seal(a.secret, b.key, { text: 'x' }, AT)), null)
})

test('data for the app comes apart from text', (t) => {
  const [a, b] = [person(), person()]
  const data = { type: 'app/thing', body: '{}' }
  const note = open(b.secret, seal(a.secret, b.key, { text: '', data }, AT))!
  t.alike(note.data, data)
  t.is(note.text, '')
})

test('a wrap says neither who wrote it nor who it is for', (t) => {
  const [a, b] = [person(), person()]
  const wrapped = wrap(seal(a.secret, b.key, { text: 'x' }, AT), b.key, AT)
  const out = JSON.stringify(wrapped)
  t.absent(out.includes(a.key))
  t.absent(out.includes(b.key))
  t.is(open(b.secret, unwrap(b.secret, wrapped))!.text, 'x')
})

test('any NIP-17 client could open what was wrapped', (t) => {
  const [a, b] = [person(), person()]
  const wrapped = wrap(seal(a.secret, b.key, { text: 'hello' }, AT), b.key, AT)
  t.is(nip17.unwrapEvent(wrapped, b.secret).content, 'hello')
})

test('a changed seal, one signed by another, or a borrowed name is refused', (t) => {
  const [a, b, c] = [person(), person(), person()]
  const sealed = seal(a.secret, b.key, { text: 'x' }, AT)
  t.is(open(b.secret, JSON.parse(JSON.stringify({ ...sealed, created_at: 1 }))), null, 'changed')
  t.is(open(b.secret, JSON.parse(JSON.stringify({ ...sealed, pubkey: c.key }))), null, 'signer')

  // c signs a message that says inside that a wrote it.
  const rumor = { kind: 14, pubkey: a.key, created_at: AT, tags: [], content: 'x', id: '' }
  const content = nip44.encrypt(JSON.stringify(rumor), nip44.getConversationKey(c.secret, b.key))
  const forged = pure.finalizeEvent({ kind: 13, content, created_at: AT, tags: [] }, c.secret)
  t.is(open(b.secret, forged), null, 'borrowed name')
})

test('the id is worked out, whatever the message claims it is', (t) => {
  const [a, b] = [person(), person()]
  const make = (id: string) => {
    const rumor = { kind: 14, pubkey: a.key, created_at: AT, tags: [], content: 'x', id }
    const content = nip44.encrypt(JSON.stringify(rumor), nip44.getConversationKey(a.secret, b.key))
    return pure.finalizeEvent({ kind: 13, content, created_at: AT, tags: [] }, a.secret)
  }
  t.is(open(b.secret, make('one'))!.id, open(b.secret, make('two'))!.id)
})

test('anything else is null, never a crash', (t) => {
  const { secret } = person()
  for (const junk of [null, 1, 'x', [], {}, { kind: 13 }, { kind: 13, pubkey: 'z', content: '' }]) {
    t.is(open(secret, junk), null)
    t.is(unwrap(secret, junk), null)
  }
})
