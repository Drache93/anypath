import test from 'brittle'
import { choicesOf, question, withChoices } from '../lib/choices.ts'

test('a question says its answers in the text, and is read back alone', (t) => {
  const text = withChoices('Restart?', ['yes', 'no'])
  t.is(text, 'Restart?\n\nAnswer: yes / no')
  t.is(question(text, ['yes', 'no']), 'Restart?')
  t.is(question(text, ['yes']), text, 'left whole where it says something else')
  t.is(question('Restart?', ['yes']), 'Restart?')
})

test('answers a button can show are taken, all or none', (t) => {
  t.alike(choicesOf(['yes', 'no']), ['yes', 'no'])
  t.alike(choicesOf(['да', '👨‍👩‍👧 all of us', 'x'.repeat(40)])?.length, 3)
  t.is(choicesOf('123456789'.split('')), null, 'too many')
  for (const bad of ['', ' yes', 'x'.repeat(41), 'a\nb', 'a\u202eb', 'a\u200bb', 7, null]) {
    t.is(choicesOf(['yes', bad]), null, JSON.stringify(bad))
  }
  t.is(choicesOf(['yes', 'Yes']), null, 'the same twice')
  for (const bad of [undefined, null, 'yes', {}, []]) t.is(choicesOf(bad), null)
})
