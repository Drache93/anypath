import test from 'brittle'
import path from 'bare-path'
import { ask, readSource } from '../lib/asking.ts'
import { choose } from '../lib/link.ts'
import Machine from '../lib/machine.ts'
import write from '../lib/write.ts'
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
  t.ok(machine.over.fits(person.key, cut))
  t.ok(/^(😀)+…$/u.test(cut))
  t.is(machine.cut(person, 'short'), 'short')
})

test('ask: a yes written while the question was still going out does not count', async (t) => {
  const { server, phone, net, machine, person } = await start(t)
  await machine.open()
  const publish = net.publish.bind(net)
  let go = () => {}
  net.publish = async (url, text) => {
    await new Promise<void>((resolve) => (go = resolve))
    return publish(url, text)
  }
  const asking = ask(machine, person, 'Second?', { choices: ['yes'], timeout: 5000 })
  await settle()
  server.time += 3
  phone.say('yes')
  await settle()
  net.publish = publish
  go()
  await until(() => phone.got.length > 1)
  t.ok(phone.got.some((text) => /before my question/.test(text)))
  server.time += 5
  phone.say('yes')
  t.is(await asking, 'yes')
})

test('ask: an answer sent again, or dated far ahead, does not answer the next', async (t) => {
  const { server, phone, inbox, home, net, now, machine, person } = await start(t)
  const first = ask(machine, person, 'Install?', { choices: ['yes'], timeout: 5000 })
  await until(() => phone.got.length > 0)
  server.time += 100
  phone.say('yes')
  server.time -= 100
  t.is(await first, 'yes')
  const old = server.messages.filter((m) => inbox.endsWith(m.topic)).at(-1)!.message

  // Another run of the command, which has seen nothing itself.
  const next = new Machine(home, net, { now, follow: true })
  const second = ask(next, person, 'Wipe it?', { choices: ['yes'], timeout: 300 })
  await until(() => phone.got.length > 1)
  server.post('upmachine', old)
  server.time += 1000
  phone.say('yes')
  server.time -= 1000
  t.is(await second, null)
  t.ok(phone.got.some((text) => /clock/.test(text)))
  next.close()
})

test('ask: a word that listen runs cannot be a choice', async (t) => {
  const { home, machine, person } = await start(t)
  write(path.join(home.dir, 'commands.json'), '{ "Restart": ["reboot"] }')
  const asking = ask(machine, person, 'Now?', { choices: ['restart'], timeout: 50 })
  await t.exception(asking, /commands\.json/)
})

test('ask: with the clock here wrong, it does not ask', async (t) => {
  const { server, home, net, phone, person } = await start(t)
  const machine = new Machine(home, net, { now: () => (server.time - 3600) * 1000, follow: true })
  await t.exception(ask(machine, person, 'Go?', { timeout: 50 }), /clock is wrong/)
  t.is(phone.got.length, 0)
  machine.close()
})

test('ask: the choices go beside the text, and a tap on one names the question', async (t) => {
  const { server, phone, machine, person } = await start(t)
  const asking = ask(machine, person, 'Restart?', { choices: ['yes', 'no'], timeout: 5000 })
  await until(() => phone.got.length > 0)
  t.alike(phone.messages[0].choices, ['yes', 'no'])
  // Tapped at once, and by a phone whose clock is behind: it names the
  // question, so it can't be from before it.
  server.time -= 600
  phone.say('yes', undefined, phone.messages[0].id)
  server.time += 600
  t.is(await asking, 'yes')
})

test('ask: a tap on an earlier question does not answer this one', async (t) => {
  const { server, phone, machine, person } = await start(t)
  t.is(await ask(machine, person, 'Restart?', { choices: ['yes'], timeout: 50 }), null)
  await until(() => phone.got.length > 1)
  t.is(phone.messages[1].answering, phone.messages[0].id, 'too late, and for which')

  const asking = ask(machine, person, 'Wipe it?', { choices: ['yes'], timeout: 5000 })
  await until(() => phone.got.length > 2)
  server.time += 5
  phone.say('yes', undefined, phone.messages[0].id)
  await until(() => phone.got.length > 3)
  t.ok(/earlier question/.test(phone.got[3]))
  // Naming what it said since, or anything else, is judged by its date.
  phone.say('yes', undefined, phone.messages[3].id)
  t.is(await asking, 'yes')
})

test('ask: a reply that quotes the question answers it', async (t) => {
  const { server, phone, machine, person } = await start(t)
  const asking = ask(machine, person, 'Restart?', { choices: ['yes', 'no'], timeout: 5000 })
  await until(() => phone.got.length > 0)
  server.time += 5
  phone.say('↩️ "server: Restart?…": Yes', undefined, phone.messages[0].id)
  t.is(await asking, 'yes')

  const open = ask(machine, person, 'Name?', { timeout: 5000 })
  await until(() => phone.got.length > 1)
  phone.say('↩️ "server: Name?": Blue one', undefined, phone.messages[1].id)
  t.is(await open, 'Blue one')
})

test('ask: a question too long to carry its choices twice still goes, as text', async (t) => {
  const { server, phone, machine, person } = await start(t)
  const choices = ['a', 'b', 'c', 'd'].map((c) => c.repeat(40))
  const asking = ask(machine, person, 'x'.repeat(1000), { choices, timeout: 5000 })
  await until(() => phone.got.length > 0)
  t.absent('choices' in phone.messages[0])
  server.time += 5
  phone.say(choices[1])
  t.is(await asking, choices[1])
})

test('ask: a reply to an earlier question, or to it being too late, is not for this one', async (t) => {
  const { server, phone, machine, person } = await start(t)
  await ask(machine, person, 'Restart?', { choices: ['yes'], timeout: 50 })
  await until(() => phone.got.length > 1)
  const asking = ask(machine, person, 'Wipe it?', { choices: ['yes'], timeout: 5000 })
  await until(() => phone.got.length > 2)
  server.time += 5
  phone.say('yes', undefined, phone.messages[1].id)
  await until(() => phone.got.length > 3)
  t.ok(/earlier question/.test(phone.got[3]))
  phone.say('↩️ "server: Restart?…": yes')
  await until(() => phone.got.length > 4)
  t.is(phone.got[4], 'Please answer one of: yes')
  phone.say('yes', undefined, phone.messages[2].id)
  t.is(await asking, 'yes')
})

test('ask: asked again at once after it could not be sent, a tap still answers', async (t) => {
  const { server, phone, machine, person } = await start(t)
  await machine.open()
  server.status = 500
  await t.exception(ask(machine, person, 'Go?', { choices: ['yes'], timeout: 5000 }), /Not sent/)
  server.status = 200
  const asking = ask(machine, person, 'Go?', { choices: ['yes'], timeout: 5000 })
  await until(() => phone.got.length > 0)
  phone.say('yes', undefined, phone.messages[0].id)
  t.is(await asking, 'yes')
})

test('send and ask: say what on this machine it is from', async (t) => {
  const { server, phone, machine, person } = await start(t)
  t.is(await machine.send(person, 'All tests pass', readSource(' build  status ')), null)
  const opts = { choices: ['yes', 'no'], source: 'backup', timeout: 5000 }
  const asking = ask(machine, person, 'Again?', opts)
  await until(() => phone.got.length > 1)
  t.alike(phone.got, ['build status: All tests pass', 'backup: Again?\n\nAnswer: yes / no'])
  t.alike(
    phone.messages.map((m: any) => [m.source, m.choices]),
    [
      ['build status', undefined],
      ['backup', ['yes', 'no']]
    ]
  )
  server.time += 5
  phone.say('what?')
  await until(() => phone.got.length > 2)
  t.is(phone.got[2], 'backup: Please answer one of: yes / no')
  phone.say('yes')
  t.is(await asking, 'yes')
  t.is(readSource(undefined), undefined)
  t.exception(() => readSource('x'.repeat(41)), /up to 40/)
  t.exception(() => readSource(' '), /few words/)
})

test('ask: a reply to what was said of an earlier question is not for this one', async (t) => {
  const { server, phone, machine, person } = await start(t)
  const first = ask(machine, person, 'Restart?', { choices: ['yes'], timeout: 500 })
  await until(() => phone.got.length > 0)
  server.time += 5
  phone.say('what?')
  t.is(await first, null)
  await until(() => phone.got.length > 2)
  t.is(phone.got[1], 'Please answer one of: yes')

  const second = ask(machine, person, 'Wipe it?', { choices: ['yes'], timeout: 500 })
  await until(() => phone.got.length > 3)
  server.time += 5
  phone.say('yes', undefined, phone.messages[1].id)
  t.is(await second, null)
  t.ok(phone.got.some((text) => /earlier question/.test(text)))
})

test('send: with no room to say what it is from beside the text, only the text does', async (t) => {
  const { phone, machine, person } = await start(t)
  const prefix = 'backup: '
  const fits = machine.cut(person, prefix + 'x'.repeat(3000))
  t.is(await machine.send(person, fits.slice(prefix.length), 'backup'), null)
  await until(() => phone.got.length > 0)
  t.is(phone.got[0], fits)
  t.absent('source' in phone.messages[0])
})
