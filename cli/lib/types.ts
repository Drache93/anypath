import type EventEmitter from 'bare-events'
import type { Ntfy } from 'anypath/ntfy'
import type { Post } from 'anypath/push'

// What reaches the network, so tests can stand in for it. Emits problem
// (text) when a subscription fails: its socket only closes.
export interface Net extends EventEmitter, Ntfy {
  post: Post
}
