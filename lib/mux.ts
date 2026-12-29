import Protomux from 'protomux'

// As Hypercore sets on a connection it's first to put a Protomux on.
const KEEP_ALIVE = 5000

// Protomux, but an error while reading what a peer sent costs that peer its
// connection and no more, whatever the error. The connection is destroyed with
// an Error whose `cause` is the one thrown, so a bug can still be found.
//
// It covers what Protomux catches, not what Hypercore does by itself: for
// that, an app replaces safety-catch (docs/api.md, Staying up).
class Mux extends Protomux {
  _safeDestroy(err: unknown): void {
    this.destroy(refused(err))
  }

  _warn(err: unknown): void {
    this.stream.emit('warning', refused(err))
  }
}

// A connection's Protomux, made the first time. Whatever asks for it after,
// as Hypercore does, gets the same one, so this goes first on any connection: one
// that has a plain Protomux already keeps it.
export default function muxer(conn: any): any {
  if (conn.userData?.isProtomux) return conn.userData
  if (conn.keepAlive === 0) conn.setKeepAlive(KEEP_ALIVE)
  return Mux.from(conn)
}

// Never the error itself: some listen for a connection's errors with
// safety-catch, which would end the process over it after all.
function refused(err: unknown): Error {
  return new Error('Peer dropped: ' + (err as Error)?.message, { cause: err })
}
