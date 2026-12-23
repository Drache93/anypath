import test from 'brittle'
import { ask } from '../lib/asking.ts'
import { choose } from '../lib/link.ts'
import Listener from '../lib/listener.ts'
import Machine from '../lib/machine.ts'
import { line, read } from '../lib/reading.ts'
import { parseWords } from '../lib/words.ts'
import { Phone, SERVER, setup, settle, until } from './fake.ts'
import type { ReadOptions } from '../lib/reading.ts'

async function start(t: any) {
  const all = await setup(t)
  const { home, net, now } = all
  // What one read printed, and whether there was anything.
  const reads = async (opts: ReadOptions = {}) => {
    const got: string[] = []
    const some = await read(
      home,
      net,
      (messages) => {
        for (const m of messages) got.push(m.from + ': ' + m.text)
      },
      { now, quiet: 20, ...opts }
    )
    t.is(some, got.length > 0)
    return got
  }
  return { ...all, reads }
}

test('read: what came since the last one, once', async (t) => {
  const { server, phone, reads } = await start(t)
  phone.say('before the first read')
  await settle()
  server.time += 60
  t.alike(await reads(), ['phone: before the first read'])
  t.alike(await reads(), [])
  server.time += 60
  phone.say('one')
  phone.say('two')
  await settle()
  server.time += 3600
  t.alike(await reads(), ['phone: one', 'phone: two'])
  t.alike(await reads(), [])
})

test('read: waits for the next one, or until its time is up', async (t) => {
  const { server, phone, reads } = await start(t)
  t.alike(await reads({ wait: true, timeout: 50 }), [])
  const waiting = reads({ wait: true })
  await until(() => server.sockets.length > 1)
  await new Promise((resolve) => setTimeout(resolve, 60))
  phone.say('go on')
  t.alike(await waiting, ['phone: go on'])
  t.alike(await reads(), [])
  // Something new already: no waiting.
  phone.say('and this')
  await settle()
  t.alike(await reads({ wait: true }), ['phone: and this'])
})

test('read: stopped before it printed, the same comes again', async (t) => {
  const { home, net, now, phone, reads } = await start(t)
  phone.say('hold on')
  await settle()
  const fails = () => {
    throw new Error('closed')
  }
  await t.exception(read(home, net, fails, { now, quiet: 20 }), /closed/)
  t.alike(await reads(), ['phone: hold on'])
})

test('read: one at a time', async (t) => {
  const { reads } = await start(t)
  const first = reads({ wait: true, timeout: 100 })
  await t.exception(reads(), /Already reading/)
  await first
  t.alike(await reads(), [])
})

test('read: only from people it is linked with', async (t) => {
  const { server, key, inbox, reads } = await start(t)
  new Phone(server, key, inbox, 'upstranger').say('hello')
  await settle()
  t.alike(await reads(), [])
})

test('read: follows someone to a new address', async (t) => {
  const { server, home, phone, reads } = await start(t)
  server.time += 5
  phone.hello('someone else', SERVER + '/upnew')
  await settle()
  t.alike(await reads(), [])
  const [person] = home.config()!.people
  t.alike(person.way, { topic: SERVER + '/upnew' })
  t.is(person.name, 'phone')
})

test('read: leaves out answers, however many, but not what only came near', async (t) => {
  const { server, home, net, now, phone, reads } = await start(t)
  phone.say('do not deploy')
  await settle()
  server.time += 60
  const machine = new Machine(home, net, { now, follow: true })
  const person = choose(home, undefined)
  const asking = ask(machine, person, 'What next?', { timeout: 5000 })
  await until(() => phone.got.length > 0)
  t.alike(await reads(), [], 'it might be the answer')
  // Someone waiting hears it once the question is over.
  const waiting = reads({ wait: true, timeout: 5000 })
  server.time += 5
  phone.say('test it')
  t.is(await asking, 'test it')
  t.alike(await waiting, ['phone: do not deploy'])

  for (let i = 0; i < 25; i++) {
    const before = phone.got.length
    const next = ask(machine, person, 'Go?', { choices: ['yes'], timeout: 5000 })
    await until(() => phone.got.length > before)
    server.time += 5
    phone.say('yes')
    t.is(await next, 'yes')
  }
  machine.close()
  t.alike(await reads(), [])
})

test('read: a word goes to listen while it runs, and is printed otherwise', async (t) => {
  const { home, phone, reads } = await start(t)
  const listening = home.lock('listen')
  listening.take()
  listening.write(['status'])
  phone.say('Status')
  await settle()
  t.alike(await reads(), [])
  listening.release()
  phone.say('status')
  await settle()
  t.alike(await reads(), ['phone: status'])
})

test('read: a clock that was wrong the first time loses nothing', async (t) => {
  const { server, now, phone, reads } = await start(t)
  phone.say('early')
  await settle()
  server.time += 60
  t.alike(await reads({ now: () => now() + 48 * 3600_000 }), ['phone: early'])
  server.time += 60
  phone.say('later')
  await settle()
  t.alike(await reads(), ['phone: later'])
})

test('read: nothing from someone forgotten while it was held back', async (t) => {
  const { home, phone, reads } = await start(t)
  const asking = home.lock('ask')
  asking.take()
  asking.write({ to: phone.key, choices: [], answers: [] })
  phone.say('hm')
  await settle()
  t.alike(await reads(), [])
  asking.release()
  home.forget(phone.key)
  t.alike(await reads(), [])
})

test('read: still waiting after the connection dropped', async (t) => {
  const { server, phone, reads } = await start(t)
  const before = server.sockets.length
  const waiting = reads({ wait: true })
  await until(() => server.sockets.length > before)
  await new Promise((resolve) => setTimeout(resolve, 50))
  server.sockets.at(-1)!.destroy()
  phone.say('while it was away')
  t.alike(await waiting, ['phone: while it was away'])
})

test('listen says nothing about what it does not know once someone reads', async (t) => {
  const { home, net, now, phone, reads } = await start(t)
  await reads()
  const machine = new Machine(home, net, { now, follow: true })
  const listener = new Listener(machine, parseWords({ status: ['echo', 'fine'] }, 'commands.json'))
  await machine.open()
  phone.say('try the other one')
  phone.say('status')
  await until(() => phone.got.length > 0)
  await listener.idle
  await settle()
  t.alike(phone.got, ['fine'])
  t.ok((await reads()).includes('phone: try the other one'))
  machine.close()
})

test('a message prints as a line, with the rest of it set in', (t) => {
  const at = Date.UTC(2026, 0, 5, 9, 12)
  t.is(line({ from: 'ana', text: 'one\ntwo ', at }), '2026-01-05T09:12:00.000Z ana: one\n  two')
})
