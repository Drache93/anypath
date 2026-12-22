import test from 'brittle'
import path from 'bare-path'
import { run } from '../lib/run.ts'

// Each entry point loads with nothing loaded before it: on Bare some of what
// they need has to be brought in first.
test('each part of the library loads on its own', async (t) => {
  const file = path.join(import.meta.dirname, 'fixtures', 'alone.ts')
  for (const name of ['ntfy/private', 'ways', 'push', 'keys', 'nostr']) {
    const { code, output } = await run(['bare', file, 'anypath/' + name], 20_000)
    t.is(code, 0, name + ' ' + output)
  }
})
