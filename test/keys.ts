import test from 'brittle'
import { keys, shortKey } from '../lib/keys.ts'

test('a new pair each time, and the same key from the same secret', (t) => {
  const made = keys()
  t.not(made.key, keys().key)
  t.is(keys(made.secret).key, made.key)
})

test('a key shortened keeps its start and end', (t) => {
  const key = '3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d'
  t.is(shortKey(key), 'npub180cvv07…yjh6w6')
})
