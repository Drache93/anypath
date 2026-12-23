import test from 'brittle'
import { sourceOf, withSource, withoutSource } from '../lib/source.ts'

test('a message says what it is from in the text, and is read back alone', (t) => {
  const text = withSource('All tests pass', 'build status')
  t.is(text, 'build status: All tests pass')
  t.is(withoutSource(text, 'build status'), 'All tests pass')
  t.is(withoutSource(text, 'backup'), text, 'left whole where it says something else')
  t.is(withoutSource('All tests pass', 'build status'), 'All tests pass')
})

test('a source is a few words an app can show', (t) => {
  t.is(sourceOf('build status'), 'build status')
  for (const bad of ['', ' x', 'x'.repeat(41), 'a\nb', 'a\u202eb', 7, null, undefined, ['a']]) {
    t.is(sourceOf(bad), null, JSON.stringify(bad))
  }
})
