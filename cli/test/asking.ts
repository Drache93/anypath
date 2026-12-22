import test from 'brittle'
import { ask } from '../lib/asking.ts'
import { choose } from '../lib/link.ts'
import Machine from '../lib/machine.ts'
import { setup, settle, until } from './fake.ts'

async function start(t: any) {
  const all = await setup(t)
  const { home, net, now } = all
  const machine = new Machine(home, net, { now, follow: true })
  t.teardown(() => machine.close())
  return { ...all, machine, person: choose(home, undefined) }
}

test('send: arrives, and says why when it does not', async (t) => {
  const { server, phone, machine, person } = await start(t)
  t.is(await machine.send(person, 'disk full'), null)
  await settle()
  t.alike(phone.got, ['disk full'])
  t.ok(/too long/.test((await machine.send(person, 'x'.repeat(3000)))!))
  server.status = 403
  t.ok(/isn't allowed/.test((await machine.send(person, 'x'))!))
})

test('ask: the choice they pick, however they wrote it', async (t) => {
  const { server, phone, machine, person } = await start(t)
  const asking = ask(machine, person, 'Restart?', { choices: ['yes', 'no'], timeout: 5000 })
  await until(() => phone.got.length > 0)
  t.is(phone.got[0], 'Restart?\n\nAnswer: yes / no')
  server.time += 5
  phone.say('maybe')
  await until(() => phone.got.length > 1)
  t.is(phone.got[1], 'Please answer one of: yes / no')
  phone.say(' Yes ')
  t.is(await asking, 'yes')
})

test('ask: anything they write, with no choices', async (t) => {
  const { server, phone, machine, person } = await start(t)
  const asking = ask(machine, person, 'Name?', { timeout: 5000 })
  await until(() => phone.got.length > 0)
  server.time += 5
  phone.say('Blue one')
  t.is(await asking, 'Blue one')
})

test('ask: a yes from before the question does not answer it', async (t) => {
  const { server, phone, machine, person } = await start(t)
  const asking = ask(machine, person, 'Delete it all?', { choices: ['yes'], timeout: 5000 })
  await until(() => phone.got.length > 0)
  server.time -= 10
  phone.say('yes')
  server.time += 10
  await until(() => phone.got.length > 1)
  t.ok(/before my question/.test(phone.got[1]))
  server.time += 5
  phone.say('yes')
  t.is(await asking, 'yes')
})

test('ask: nobody answering is null, and they are told', async (t) => {
  const { phone, machine, person } = await start(t)
  t.is(await ask(machine, person, 'There?', { timeout: 50 }), null)
  await settle()
  t.alike(phone.got, ['There?', 'Too late to answer now: There?'])
})

test('ask: a question that cannot be sent stops at once, and the next can go', async (t) => {
  const { server, phone, machine, person } = await start(t)
  await machine.open()
  server.status = 500
  await t.exception(ask(machine, person, 'x', { timeout: 60_000 }), /Not sent/)
  server.status = 200
  const asking = ask(machine, person, 'again', { timeout: 5000 })
  await until(() => phone.got.length > 0)
  server.time += 5
  phone.say('ok')
  t.is(await asking, 'ok')
})

test('ask: a second question waits for the first', async (t) => {
  const { server, phone, machine, person } = await start(t)
  const first = ask(machine, person, 'one', { timeout: 5000 })
  await until(() => phone.got.length > 0)
  const second = ask(machine, person, 'two', { timeout: 5000 })
  await settle()
  t.alike(phone.got, ['one'])
  server.time += 5
  phone.say('a')
  t.is(await first, 'a')
  await until(() => phone.got.length > 1)
  server.time += 5
  phone.say('b')
  t.is(await second, 'b')
})

test('a long text is cut to what fits, never inside a letter', async (t) => {
  const { machine, person } = await start(t)
  const cut = machine.cut(person, '😀'.repeat(2000))
  t.ok(machine.carrier.fits(person.key, cut))
  t.ok(/^(😀)+…$/u.test(cut))
  t.is(machine.cut(person, 'short'), 'short')
})
