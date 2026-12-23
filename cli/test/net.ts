import test from 'brittle'
import http from 'bare-http1'
import ws from 'bare-ws'
import Internet from '../lib/net.ts'

async function serve(t: any, handler: (req: any, res: any) => void) {
  const server = http.createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  t.teardown(() => server.close())
  return 'http://127.0.0.1:' + server.address()!.port
}

test('publishing never sends the access token, as anyone may write', async (t) => {
  let headers: any = null
  const url = await serve(t, (req, res) => {
    headers = req.headers
    res.end('{"id":"m1","time":5}')
  })
  const answer = await new Internet(url, 'secret').publish(url + '/up', 'x')
  t.alike(answer, { status: 200, id: 'm1', time: 5 })
  t.absent(headers.authorization)
})

test('a server that stops halfway through its answer is let go', async (t) => {
  const url = await serve(t, (req, res) => {
    res.writeHead(200)
    res.write('{')
  })
  const net = new Internet(url, null, { timeout: 200 })
  await t.exception(net.publish(url + '/up', 'x'), /no answer/)
  const init = { method: 'POST' as const, headers: {}, body: new Uint8Array(1) }
  await t.exception(net.post(url + '/up', init), /no answer/)
})

test('a connection gone silent is let go, one that talks is not', async (t) => {
  const server = new ws.Server({ port: 0, host: '127.0.0.1' }, (socket: any) => {
    let left = 6
    const timer = setInterval(() => {
      if (left-- > 0) socket.write('{"event":"keepalive"}')
      else clearInterval(timer)
    }, 50)
    socket.on('error', () => {})
    socket.on('close', () => clearInterval(timer))
  })
  await new Promise<void>((resolve) => server.on('listening', () => resolve()))
  t.teardown(() => server.close())
  const url = 'http://127.0.0.1:' + server.address().port
  const net = new Internet(url, null, { silent: 200 })
  let problem = null
  net.on('problem', (text) => (problem = text))
  const socket = net.open(url.replace('http', 'ws') + '/up/ws')
  let heard = 0
  socket.on('data', () => heard++)
  await new Promise<void>((resolve) => socket.on('close', () => resolve()))
  t.is(heard, 6)
  t.is(problem, 'the server went silent')
})
