import test from 'brittle'
import { answer, prefix, read, unquoted, words } from '../lib/replies.ts'

test('a reply as text says who and two words, and is read back', (t) => {
  const line = prefix('mirco', 'and the hut is open') + '👍'
  t.is(line, '↩️ "mirco: and the…": 👍')
  t.alike(read(line), { name: 'mirco', words: 'and the…', answer: '👍' })
  t.is(read(line)!.words, words('and the hut is open'), 'as the message itself is quoted')
  t.is(read('↩ "mirco: ok": yes')!.answer, 'yes', 'written without the emoji mark')
})

test('quote marks in what is quoted do not end it', (t) => {
  const line = prefix('a "b" c', '"old": hut') + 'say "hi": now'
  t.alike(read(line), { name: "a 'b' c", words: "'old': hut", answer: 'say "hi": now' })
})

test('with only who said it, there is nothing to read back', (t) => {
  t.is(prefix('lena', null) + 'yes', '↩️ lena: yes')
  t.is(read('↩️ lena: yes'), null)
  t.is(read('just words'), null)
  t.is(answer('↩️ lena: yes'), 'yes', 'but the answer can be taken alone')
  t.is(answer('↩️ "lena: ok": yes: now'), 'yes: now')
  t.is(answer('just: words'), 'just: words')
})

test('the words quoted are taken out again', (t) => {
  t.is(unquoted('↩️ "lena: codeword swordfish…": got it'), '↩️ lena: got it')
  t.is(unquoted('just words'), 'just words')
})

test('words: two, no longer than twenty characters, marked when cut', (t) => {
  t.is(words('ok'), 'ok')
  t.is(words(' see  you '), 'see you')
  t.is(words('see you there'), 'see you…')
  t.is(words('x'.repeat(30)), 'x'.repeat(20) + '…')
  t.is(words('x'.repeat(19) + '🎉🎉'), 'x'.repeat(19) + '🎉…', 'an emoji is never halved')
})

test('a text made to look like an endless quote is given up on early', (t) => {
  const start = Date.now()
  const text = '↩️ "' + ': '.repeat(16_000)
  for (let i = 0; i < 1000; i++) if (read(text) !== null) t.fail()
  t.ok(Date.now() - start < 1000)
  t.is(read('↩️ "' + 'x'.repeat(300) + ': ok": yes'), null, 'no name is that long')
  t.is(read('↩️ "lena: ok" yes'), null)
  t.is(read('↩️ "lena" says: "ok": yes'), null)
})
