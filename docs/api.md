# API

In the code each way to reach someone is a **carrier**. `AnyPath` holds the carriers and answers for all of them. It opens no sockets and touches no hardware: the app connects the radio, the IRC client or the swarm, and hands it to its carrier. [carriers.md](carriers.md) covers each one.

## People

A `Peer` is someone, or a channel, as each carrier addresses them:

```js
const ana = { channel: false, addresses: { lora: ['!a7c3e91f'], irc: ['ana'] } }
```

The app owns who's who. A carrier reads only its own addresses, so adding one never changes how contacts are kept.

## AnyPath

#### `const paths = new AnyPath(carriers, opts = {})`

- `prefer`: carrier names, in the order to try them. Others come after, as passed.
- `disabled`: carriers to start turned off, such as sound in a meeting.
- `identify(carrier, address)`: which someone an address belongs to, or `null`. Groups `peers()`.
- `window`: how close in time two copies of a message must be to count as one, when it's heard here and found in another device's history. 2 minutes, in ms.

#### `paths.options(peer, { size, data })`

The carriers that could take a message of `size` bytes to `peer`: those that reach them `now`, then those that `maybe` could, each in preferred order. With `data`, only those that carry [data for the app](messages.md#data-for-the-app). Each is `{ carrier, reach, caps }`.

#### `paths.send(peer, out, { via })`

Sends over `via`, or the best option. With no option it goes to `route()`, where it normally fails with a reason. It uses one carrier and never tries another by itself. [messages.md](messages.md) says what `out` can hold besides `text`.

Returns a `Sent`:

- `via`, `address`: the carrier, and the address it went to.
- `state`, `reason`: see [Delivery states](#delivery-states).
- `next`: the other carriers that could take it.
- `id`: the carrier's number for it, or 0.
- `ref`: the network's own name for it, which whoever gets it sees as `id`. Nostr, private ntfy and the log.
- `link`: on the log, the kind of connection it went over first.

Something too long is left out of `options`, and fails with `TOO_LONG` if it's sent anyway, except on LoRa and IRC: those pass it to the radio or the IRC client as it is. Check `options(peer, { size })` or `caps.text` first.

#### `paths.route()`

The first carrier that's turned on and up, else the last one turned on, else `null`.

#### `paths.list()`

Every carrier: `{ name, state, live, enabled, caps, peers }`. `caps` says what it can do: the longest text, whether it's private, whether it has receipts and more. See `Caps` in [lib/types.ts](../lib/types.ts).

#### `paths.peers()`

Everyone any carrier sees, most recently heard first: `{ id, name, best, reach, since, via }`. `via` holds each carrier's view, with its `detail` (signal and hops on LoRa, channels and network on IRC).

#### `paths.enable(name, on)`, `paths.enabled(name)`

Turn a carrier on or off without removing it.

#### `paths.add(carrier)`, `paths.remove(name)`, `paths.get(name)`

Carriers can come and go while it runs. One added goes last, unless `prefer` names it.

## Events

- `update`: a carrier's state or peers changed.
- `sent`: a message sent earlier changed state. What `send` returned is the same object, already updated. One that's `sent` or `failed` by the time `send` returns has no event.
- `message`: one came in. `via`, `from` and `text`, and what else the carrier can tell: `to`, `direct`, `name`, `action`, `data`, `proof`, `id`, `answering`, `choices`, `source`, `at`, `written`, `signed`, `old`, `link`, `relay`, `alert`. `Incoming` in [lib/types.ts](../lib/types.ts) says what each means.
- `connection (conn, { via, caps })`: a connection to replicate over, from a carrier that has them. What goes over it is the app's choice, such as `store.replicate(conn)`.

LoRa messages don't come through `message` yet: listen for `message` on the radio client. Its acks do arrive as `sent`.

## Delivery states

| Way                          | States                                                                                                                          |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| LoRa, to one person          | `sending` → `delivered` or `failed`                                                                                             |
| LoRa, to a channel           | `sending` → `relayed` (another radio repeated it, nothing more) or `failed`                                                     |
| IRC                          | `sent` at once, as IRC has no receipts                                                                                          |
| Direct connection, Bluetooth | `sending` → `delivered` once the other end answers, or `failed`                                                                 |
| Sound                        | `sending` → `sent` once it's played, or `failed`                                                                                |
| Nostr, Bitchat places        | `sending` → `sent` once any relay takes it, or `failed` if every one refuses. To someone's Bitchat, `delivered` once it says so |
| ntfy, private or not         | `sending` → `sent` once the server takes it, or `failed`                                                                        |
| Log                          | `sending` → `relayed` if another device of yours has it → `delivered` once one of theirs does                                   |

Any of them is `failed` at once, with a `reason`, when it can't be tried.

## Writing a carrier

A carrier implements `Carrier` from [lib/types.ts](../lib/types.ts): `name`, `state`, `caps`, `live()`, `reaches(peer)`, `send(peer, out)`, `peers()`, and the `update`, `sent` and `message` events. It takes the few methods it needs of a client (see `Radio`, `Irc` and `Heard`) rather than the client itself, so it works with anything of that shape and tests against a fake.

## Staying up

An app that must stay up should replace [safety-catch](https://github.com/mafintosh/safety-catch) for the libraries it uses, through `overrides` in its own `package.json`. Hypercore and others call it with errors they've caught, and it throws those that look like bugs again where nothing can catch them.

What anypath reads itself costs only that peer's connection when it fails, if anypath is handed the connection before anything else puts a Protomux on it.
