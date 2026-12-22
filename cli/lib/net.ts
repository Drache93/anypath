import EventEmitter from 'bare-events'
import fetch from 'bare-fetch'
import ws from 'bare-ws'
import type { Post } from 'anypath/push'
import type { Net } from './types.ts'

const TIMEOUT = 30_000

// ntfy over the network. The access token goes to the machine's own server
// and nowhere else, and only to read: people's topics take anyone's messages.
export default class Internet extends EventEmitter implements Net {
  server: string
  token: string | null

  constructor(server: string, token: string | null) {
    super()
    this.server = server
    this.token = token
  }

  open(url: string): any {
    const { protocol, host } = new URL(this.server)
    const own = url.startsWith(protocol.replace('http', 'ws') + '//' + host + '/')
    const headers: Record<string, string> = {}
    if (own && this.token !== null) headers.authorization = 'Bearer ' + this.token
    const socket = new ws.Socket(url, { maxPayload: 65536, headers })
    socket.on('error', (err: Error) => this.emit('problem', err.message))
    return socket
  }

  async publish(url: string, text: string) {
    const res = await this._fetch(url, { method: 'POST', body: text })
    const answer = await res.json().catch(() => null)
    return { status: res.status, id: answer?.id ?? null, time: answer?.time ?? null }
  }

  post: Post = async (url, init) => {
    const res = await this._fetch(url, init)
    await res.arrayBuffer()
    return res
  }

  // Never waits forever on a server that doesn't answer.
  _fetch(url: string, init: object): Promise<any> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no answer')), TIMEOUT)
      fetch(url, init)
        .then(resolve, reject)
        .finally(() => clearTimeout(timer))
    })
  }
}
