import test from 'brittle'
import NoiseSecretStream from '@hyperswarm/secret-stream'
import Protomux from 'protomux'
import c from 'compact-encoding'
import muxer from '../lib/mux.ts'

async function pair(): Promise<[NoiseSecretStream, NoiseSecretStream]> {
  const a = new NoiseSecretStream(true)
  const b = new NoiseSecretStream(false)
  a.rawStream.pipe(b.rawStream).pipe(a.rawStream)
  await Promise.all([a.opened, b.opened])
  return [a, b]
}

function channel(mux: any, onmessage: () => void = () => {}) {
  const channel = mux.createChannel({ protocol: 'test' })
  const message = channel.addMessage({ encoding: c.raw, onmessage })
  channel.open()
  return { message, opened: channel.fullyOpened() }
}

test('a fault while reading what a peer sent costs only their connection', async (t) => {
  const [a, b] = await pair()
  const fault = new TypeError('not what was expected')
  const ours = channel(muxer(a), () => {
    throw fault
  })
  const theirs = channel(muxer(b))
  await Promise.all([ours.opened, theirs.opened])

  const dropped = new Promise<Error>((resolve) => a.on('error', resolve))
  const closed = new Promise((resolve) => a.on('close', resolve))
  theirs.message.send(new Uint8Array([1]))

  const err = await dropped
  t.is(err.cause, fault, 'and says why')
  t.absent(err instanceof TypeError)
  await closed
  t.pass('the connection is gone')
})

test('whatever asks for a connection after gets the same one', async (t) => {
  const [a, b] = await pair()
  t.teardown(() => a.destroy())
  t.teardown(() => b.destroy())
  const mux = muxer(a)
  t.is(Protomux.from(a), mux)
  t.is(muxer(a), mux)
  t.is(a.keepAlive, 5000)
})
