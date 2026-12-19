# anypath

Every way a device can reach someone: which carriers are up, what each can carry, who each can reach now, and which to use for a message.

```
npm install anypath
```

## Usage

```js
import AnyPath from 'anypath'
import LoraCarrier from 'anypath/lora'
import IrcCarrier from 'anypath/irc'

const lora = new LoraCarrier(heard)
const irc = new IrcCarrier()
const paths = new AnyPath([lora, irc], { prefer: ['lora', 'irc'] })

lora.attach(radio) // a bare-meshtastic Client, once connected
irc.attach(client) // an Irc, once connecting

const ivan = { channel: false, addresses: { lora: ['!a7c3e91f'], irc: ['ivanp'] } }

paths.options(ivan) // [{ carrier: 'lora', reach: 'now', caps }, { carrier: 'irc', ... }]
const sent = paths.send(ivan, { text: 'on the ridge' })
sent.via // 'lora'
sent.next // ['irc']: what the user can choose if it fails

paths.on('sent', (sent) => {}) // a LoRa ack came: delivered, relayed or failed
paths.peers() // everyone any carrier sees, one entry per someone
```

## API

#### `const paths = new AnyPath(carriers, opts = {})`

- `prefer`: carrier names, in the order to try them. Others come after, as passed.
- `disabled`: carriers to start turned off.
- `identify(carrier, address)`: which someone an address belongs to, or `null`. Groups `peers()`.

#### `paths.list()`

Every carrier: `{ name, state, live, enabled, caps, peers }`.

#### `paths.options(peer, { size })`

The carriers that could take a message of `size` bytes to `peer`, those reaching them `now` before those that `maybe` could, each in preferred order.

#### `paths.route()`

The first enabled carrier that is live, else the last enabled one, else `null`.

#### `paths.send(peer, { text, action }, { via })`

Over `via`, or the best option, or the route. Returns a `Sent`: `{ id, via, state, reason, address, as, next }`. It never falls back by itself; `next` names the other options.

#### `paths.enable(name, on)`, `paths.enabled(name)`

Turn a carrier on or off without removing it.

#### `paths.peers()`

Everyone any carrier sees: `{ id, name, best, reach, since, via }`, most recently heard first. `via` holds each carrier's view, with its `detail` (signal and hops on LoRa, channels and network on IRC).

#### Events

- `update`: any carrier's state or peers changed.
- `sent`: a send changed state.
- `message`: a message came in, `{ via, from, text, action }`.
- `connection (conn, { via, caps })`: a connection to replicate over, from every enabled carrier that replicates. What goes over it is the app's choice (`store.replicate(conn)`, an Autobase, a drive); `caps` says how fast it is.

## Carriers

A carrier implements `Carrier` in `lib/types.ts`: `name`, `state`, `caps`, `live()`, `reaches(peer)`, `send(peer, out)`, `peers()`, and the `update` and `sent` events.

- `LoraCarrier(heard)`: Meshtastic, through a bare-meshtastic `Client` (the `Radio` slice in `lib/types.ts`). `heard` says when each node was last heard (`since`, `any`, `toJSON`). Reaches a node the radio knows while any node is heard in the window. Direct messages end `delivered`, channel ones `relayed`.
- `IrcCarrier()`: IRC, through any client with the `Irc` shape in `lib/types.ts` (`ready`, `nick`, `privmsg`, `action` and its events). Nicks a mesh bridge names `name|mt`, `name|mc` or `name|bc` show their network in `detail`. Reaches anyone with a nick while logged in; sends end `sent`.
- `HyperswarmCarrier(swarm, { modes })`: a Hyperswarm. Reaches whoever is connected, by public key (hex); carries anything.
- `BleCarrier(bt, { modes, pipe, maxReplicate })`: a ble-swarm. The same, in the room. `pipe` sets the throughput it reports (gatt is slower), `maxReplicate` (1 MB) the largest thing worth replicating.

- `WaveCarrier({ broadcast, morse, replicator }, { prefer })`: sound, through wave-replicator's `Broadcast`, `MorseBroadcast` and `WaveReplicator` on one `Air`, each optional. It reaches only a room (a channel), and only `maybe`: nobody knows who is listening. Text goes as a broadcast (about 1 KB, inaudible) or, with `prefer: 'morse'` or no broadcast, as Morse people can hear; it's `sent` once played. The replicator's connections take small cores (`conn.replicate(store)`), 4 KB at most.

Both stream carriers are `StreamCarrier` (`anypath/stream`) with their own caps, and take `timeout` (30 s): a message nobody answers in that time has `failed` with `TIMEOUT`. `modes` is `['text', 'replicate']` by default: messages go on their own protomux channel (`anypath/text`), each answered once it arrives (`delivered`), and every connection is also handed out for replication. Take `'text'` or `'replicate'` away to use a carrier for only one.

What a peer sends is checked before it's read. A message longer than the carrier carries (`caps.text`, in bytes) fails at once with `TOO_LONG`, and one coming in is refused unread: the stream carriers hang up on that peer, as they do on anything that doesn't decode, and sound drops it. Hyperswarm and Bluetooth should each have their own key pair, so the one Bluetooth advertises is never the DHT's.

## Tests

`npm test` runs them with brittle on Bare; `npm run test:node` on Node 22.18+, which strips the types itself. `npm run lint` checks formatting and lint, `npm run typecheck` the types.

Each module is TypeScript with erasable syntax only, imported as is: Bare strips the types, so there's no build step. Node strips them in this repo but not from `node_modules`, so as a dependency anypath is for Bare apps.

## License

Apache-2.0
