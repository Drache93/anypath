import '#nostr-globals'
import test from 'brittle'
import b4a from 'b4a'
import * as pure from 'nostr-tools/pure'
import * as letters from '../lib/bitchat/letters.ts'
import android from './bitchat/envelope-android.json' with { type: 'json' }
import ios from './bitchat/envelope-ios.json' with { type: 'json' }

// The keys these were made for, published beside them in Bitchat's repo.
const IOS = '8355a5c110cdfef2e644f4ad5d51c39f253b2c2c80ebb6856379fb16531dc1fa'
const ANDROID = '2'.padStart(64, '0')

test("opens Bitchat's own examples, from an iPhone and from Android", (t) => {
  const one = letters.open(b4a.from(IOS, 'hex'), ios as any)
  t.is(one.content, 'legacy fixture from 733098bb')
  t.is(one.pubkey, '2e3d79df7047204f02b726c574e256f8de1dd80510f7dcb8b0d12df13acb87e6')

  const two = letters.open(b4a.from(ANDROID, 'hex'), android as any)
  t.is(two.content, 'legacy fixture from Android b7f0b33d')
  t.is(two.pubkey, '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798')
})

test('a letter opens for whoever it is for, whichever keys the two have', (t) => {
  for (let i = 0; i < 8; i++) {
    const ana = pure.generateSecretKey()
    const ivan = pure.generateSecretKey()
    const to = pure.getPublicKey(ivan)
    const wrap = letters.seal(ana, to, letters.writeText('ID-1', 'on the ridge', 5000), 5)

    t.ok(letters.isLocked(wrap) && pure.verifyEvent(wrap))
    t.alike(wrap.tags, [['p', to]])
    const rumor = letters.open(ivan, wrap)
    t.is(rumor.pubkey, pure.getPublicKey(ana))
    t.is(rumor.created_at, 5)
    t.alike(rumor.tags, [['p', to]])
    t.is(rumor.id, pure.getEventHash(rumor))
    t.alike(letters.read(rumor.content), { type: 'text', id: 'ID-1', text: 'on the ridge' })
    t.exception(() => letters.open(ana, wrap), 'and for nobody else')
  }
})

test('word that one arrived', (t) => {
  t.alike(letters.read(letters.writeArrived('ID-1', 5000)), {
    type: 'arrived',
    id: 'ID-1',
    text: ''
  })
})

test('what is no letter says nothing', (t) => {
  t.is(letters.read('bitchat1:'), null)
  t.is(letters.read('bitchat1:AAAA'), null)
  t.is(letters.isLetter('hello'), false)
  for (const bad of ['!', '=', 'A', 'A B C D', 'AAAA====AAAA']) {
    t.is(letters.read('bitchat1:' + bad), null, bad)
  }
})
