import test from 'brittle'
import http from 'bare-http1'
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
