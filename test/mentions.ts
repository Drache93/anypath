import test from 'brittle'
import { read, write } from '../lib/mentions.ts'

const plain = (text: string) => ({ text, name: null, node: null })

test('someone is mentioned the way each path has it', (t) => {
  const root = { node: '!0e8666a6', nick: 'Root_Node|mt', name: 'Root Node' }
  t.is(write(root, 'lora'), '@!0e8666a6')
  t.is(write(root, 'irc'), '@Root_Node|mt')
  t.is(write(root, 'nostr'), '@[Root Node]')
  t.is(write({ nick: 'lena' }, 'irc'), '@lena')
  t.is(write({ nick: 'lena' }, 'lora'), '@lena', 'through a bridge, by what they answer to')
  t.is(write({ nick: 'kuku#cc3e' }, 'geo'), '@kuku#cc3e')
  t.is(write({ node: '!0e8666a6', name: 'Root' }, 'irc'), '@[Root]', 'no nick known')
  t.is(write({ node: '!0e8666a6' }, 'irc'), '@!0e8666a6', 'nor a name')
  t.is(write({}, 'irc'), '')
})

test('someone a bridge brings from MeshCore is mentioned as MeshCore does', (t) => {
  t.is(write({ nick: 'Hill|mc' }, 'irc'), '@[Hill]')
  t.is(write({ nick: 'Hill|mc' }, 'lora'), '@[Hill]')
})

test('a name that would break its own mention is made to fit', (t) => {
  t.is(write({ name: 'a ] b\nc' }, 'nostr'), '@[a b c]')
  t.is(write({ name: ' [] ' }, 'nostr'), '')
  t.is(write({ nick: 'two words' }, 'geo'), '@[two words]')
  t.is(write({ nick: '[ana]' }, 'irc'), '[ana]', 'as IRC has it')
  const long = write({ name: 'x'.repeat(39) + '👾' }, 'nostr')
  t.is(long, '@[' + 'x'.repeat(39) + ']')
  t.is(read(long)[0].name, 'x'.repeat(39))
})

test('mentions are read back from the text', (t) => {
  t.alike(read('@[Root 👾👾]: hello'), [
    { text: '@[Root 👾👾]', name: 'Root 👾👾', node: null },
    plain(': hello')
  ])
  t.alike(read('hi @!0E8666A6, see you'), [
    plain('hi '),
    { text: '@!0E8666A6', name: null, node: '!0e8666a6' },
    plain(', see you')
  ])
})

test('a bare nick is a mention only when the app knows it', (t) => {
  const known = (name: string) => ['lena', 'dot.', 'kuku#cc3e', 'Root|mt'].includes(name)
  t.alike(read('@lena: up?', known), [{ text: '@lena', name: 'lena', node: null }, plain(': up?')])
  t.is(read('(@lena)', known)[1].name, 'lena')
  t.is(read('@dot.', known)[0].name, 'dot.', 'the longest known')
  t.is(read('and @kuku#cc3e!', known)[1].name, 'kuku#cc3e')
  t.is(read('@Root|mt ok', known)[0].name, 'Root|mt')
  t.alike(read('@lena', undefined), [plain('@lena')])
  t.alike(read('@lenaa and ana@lena', known), [plain('@lenaa and ana@lena')])
})

test('what only looks like a mention is text', (t) => {
  t.alike(read('mail me@x.bg, @[] or @!0e8666a6ff'), [plain('mail me@x.bg, @[] or @!0e8666a6ff')])
  t.alike(read(''), [])
})

test('a long line of @ is read quickly', (t) => {
  const start = Date.now()
  read('@[@!'.repeat(50000), () => false)
  read((' @' + '.'.repeat(63)).repeat(2000), () => false)
  t.ok(Date.now() - start < 1000)
})
