# The ways to reach someone

Each way is a **carrier**. The app opens the connection and hands it over, and the carrier does the rest. The name in brackets is what it's called in `addresses` and `via`, unless `name` in its options says otherwise.

- [LoRa](#lora), [IRC](#irc)
- [Direct connections](#direct-connections), [Bluetooth](#bluetooth), [Sound](#sound)
- [Nostr](#nostr), [Bitchat places](#bitchat-places), [Bitchat close by](#bitchat-close-by)
- [ntfy topics](#ntfy-topics), [Private ntfy](#private-ntfy)
- [Shared logs](#shared-logs)

Several of them have a `toJSON()`. Save what it gives, and pass it as `state` on the next run, or old messages come in again.

## LoRa

`LoraCarrier(heard)` from `anypath/lora` (`lora`), over a [bare-meshtastic](https://github.com/holepunchto/bare-meshtastic) `Client` given to `attach(radio)`. An address is a node ID (`!a7c3e91f`), or for a channel its number on the radio.

- `heard` is the app's record of when each node was last heard: `since(node)`, `any()` and `toJSON()`.
- It reaches someone while the radio knows their node and any node at all was heard lately. `any()` decides how lately.
- Incoming messages come from the radio client, not from this carrier. It takes only their signal and hops, for `peers()`.
- It doesn't check a message's length. The radio takes about 200 bytes.

## IRC

`IrcCarrier({ timeout })` from `anypath/irc` (`irc`), over any client with the `Irc` shape in [lib/types.ts](../lib/types.ts), given to `attach(client)`. An address is a nick, or a channel (`#trail`).

- It reaches anyone with a nick while logged in. Nobody can see every nick, so one that isn't online fails on the server, not here.
- Some servers have a bridge to a mesh, and show its users as `name|mt` (Meshtastic), `name|mc` (MeshCore) or `name|bc` (Bitchat). `peers()` says which in `detail.network`. Writing to that nick writes to them.
- It doesn't check a message's length or split it: that's the client's. A bridge may take less than 400 bytes.
- `query('whois', nick)` asks the server about someone, and `query('list', '')` for its channels: the 200 busiest, each `{ name, users, topic }`. They give up after `timeout` (15 s, 25 s for a list).

## Direct connections

`HyperswarmCarrier(swarm, { modes })` from `anypath/hyperswarm` (`swarm`), over a [Hyperswarm](https://github.com/holepunchto/hyperswarm) the app made. An address is a public key, in hex. It reaches whoever is connected now, and each message is answered when it arrives.

Every connection also comes out as a `connection` event, for the app to replicate over. `modes` is `['text', 'replicate']`: leave one out to use a carrier only for messages, or only for replication.

## Bluetooth

`BleCarrier(bt, { modes, pipe, maxReplicate })` from `anypath/ble` (`ble`), over [ble-swarm](https://github.com/holepunchto/ble-swarm). The same as a direct connection, with people close by.

- `pipe`: `l2cap`, or the slower `gatt`, whichever ble-swarm was given. It sets the speed the carrier reports, which is a guess until it's measured.
- `maxReplicate` (1 MB): the largest thing worth replicating over it.

## Sound

`WaveCarrier({ broadcast, morse, replicator }, { prefer })` from `anypath/wave` (`wave`), over [wave-replicator](https://github.com/holepunchto/wave-replicator)'s `Broadcast`, `MorseBroadcast` and `WaveReplicator`, each optional.

It reaches whoever is listening, and nobody knows who that is, so it's only for a channel, and only `maybe`. Text goes as a broadcast, or as Morse that people can hear with `prefer: 'morse'` or no broadcast. The replicator's connections take only small things, 4 KB at most.

## Nostr

`NostrCarrier(secret, opts)` from `anypath/nostr` (`nostr`) sends standard private messages (NIP-17), so any Nostr app that has those can read them. `secret` is a 32-byte key: `keys()` in `anypath/keys` makes one. An address is a public key, in hex.

`attach(url, socket)` and `detach(url)` add and drop relays. A socket is anything that writes text frames and emits `data` and `close`, such as [bare-ws](https://github.com/holepunchto/bare-ws). A message goes to every relay that's on, and each is asked for what it holds for you.

Options:

- `known(pub, { data, bitchat })`: whether someone is let in: a contact, or anyone by what the message has beside it. Everyone else shares `strangerLimit` (10) messages a minute. With 0, nothing of theirs comes in, and `again` brings it once you know them.
- `state`: how far each relay was read, and the messages already taken, so one you couldn't reach for days still brings what it held.
- `since` (seconds): ask relays only for what's newer.
- `pages` (4): how many answers to ask a relay for when it holds more for you than it gives at once. `pause` (1 minute): how long until `again` reads on past those.
- `only(pub)`: the only relays that what you send someone may go to, or `null` for any. While none of those is on, `reaches` says `maybe` and `send` fails with `RELAY_OFFLINE`. Two people can keep to a relay of their own this way.
- `too(pub)`: relays that get a copy besides. One taking it doesn't make a message `sent`.
- `bitchat(pub)`: whether someone reads with Bitchat, as someone met on its mesh does. They're written to in Bitchat's own way, which every version of it reads: a long text in up to 20 parts, with nothing beside it. It says what arrived, so those get as far as `delivered`.
- `aside(url)`: keep a relay for those `only` names it for. It brings in what it holds for you, and nothing you send anyone else goes there.

Besides `send`:

- `send(peer, out, { relays, too })` sends one message to those relays, whatever `only` says.
- `up(url)`: whether a relay is on.
- `again(keys)`: these are known now. What they sent before, and was dropped, comes in from every relay that still has it, up to a month back; a relay that has more than it gives at once, or won't answer, is asked for the rest later. Past the 2000 newest kept as taken, or from before this version, one may come twice: its `id` is the same.
- `fits(key, text, { choices, source })`: whether a text fits in one message.
- `ref(peer, out)`: the `id` a message with a `written` date has, before it's sent or when it couldn't be.

A message that waited, or is sent again, should go with `written` (ms), when it was first written: it keeps its date and its `id`, so whoever gets it twice can tell. Incoming messages carry `written`, never later than now, to show; `signed`, the same date as its writer signed it, for an app that acts on messages and should refuse old and future ones; `relay`, where the first copy came from; and `old`, if a relay was holding it from before it was connected.

What people send from Bitchat is read like any other message, with `bitchat` set to who they say they are on its mesh, its `id` the one Bitchat gave it, the same if it also came close by. Those `known` says yes to are told it arrived.

Events besides a carrier's own: `arrived (from, ref)` when something sent to Bitchat before a restart all arrived, by the `ref` it was sent with; `refused (url, reason, was)` when a relay won't serve you, `skipped (url)` when it holds more than was asked for, and `reading (url)` when it's asked for older messages.

## Bitchat places

`GeoCarrier(seed, { nick, limit, each })` from `anypath/geo` (`geo`): [Bitchat](https://github.com/permissionlesstech/bitchat)'s public chat for an area on the map, over Nostr relays, so your users and Bitchat's talk in one channel. An address is the area's geohash (`sx8dc` is about a town).

- `seed` is 32 secret bytes the app keeps. Each place gets a key of its own from it, so others there can't tie what you say in one to another, or to your Nostr key. A relay can tell which places one connection follows.
- `nick` goes on each message.
- `each` (10) and `limit` (300) are the messages a minute let in from one key, and in one place. Keys cost nothing, so `limit` is what holds back a flood.
- `follow(cell)`, `unfollow(cell)`, and `attach(url, socket)` and `detach(url)` as for Nostr.
- `announce()` says you're there. Call it every minute or so. It goes only to places the size of a city or larger, as a smaller one would say where you are.
- `here(cell)` counts the others seen in the last five minutes.

Bitchat's apps listen on the five relays nearest a place. `anypath/geohash` picks the same ones from Bitchat's published list: `closest(georelays(csv), cell)`. It also has `encode(lat, lon, length)`, the area holding a position, and `neighbours(cell)`, those around it.

Relays pass these messages on without keeping them, so there's no history. Some keep them anyway: what one replays from the last hour comes in marked `old`.

**Watching** shows how busy places are without joining them. `watch(cells)` brings in no messages and doesn't say you're there. `activity(cell)` says how many people are there, how many messages came in the last hour, and when the last one was. It still tells each relay which places you asked about, so watch only a handful, of city size or larger. `aside(urls)` names relays used only for watching, which never learn the places you follow. Anyone can make keys, so the counts say how busy a place looks, not who is there.

## Bitchat close by

`BitchatCarrier(seed, { nick, state, limit, each })` from `anypath/bitchat` (`bitchat`): what [Bitchat](https://github.com/permissionlesstech/bitchat)'s apps speak over Bluetooth, so someone who has only Bitchat can talk with your users. There's one public chat with everyone near (addressed `nearby`), private messages, and photos, recordings and files either way, about 110 KB at most. An address is someone's Bitchat key.

- `seed` is 32 secret bytes the app keeps, used for nothing else: Bitchat says its user's name and key to anyone near.
- The app finds the phones and hands each connection over: `add(link)` and `remove(link)`. A link takes `send(bytes)`, `max` bytes at a time, and emits `data` and `close`. Look for `SERVICE`, and its `CHARACTERISTIC`.
- Where the system doesn't say which phone wrote, one link with `shared` stands for all of them: added once the first can receive, closed when the last goes, and emitting `joined` as each of the others comes.
- `start()`, `stop()`, which says goodbye, and `tick()` every second.
- Each phone passes on what it hears, so a message reaches people no single link does. What was said while you were away, up to six hours back, comes from whoever you meet next, marked `old`.
- `limit` (300) and `each` (30) are the public lines a minute let in by one link, and from one person.
- `keep(addresses)` names the people the app knows. They're asked to prove who they are when near, and aren't limited.
- `whose(link)` says who seems to be at a link's other end: a hint, as anyone can play back what another said.
- `share(address, secret)` tells someone the Nostr key you read, and `route ({ from, nostr, signed })` says theirs, so you can go on writing once apart, over [Nostr](#nostr) with `bitchat`. `signed` says the key signed that it's theirs, as on an iPhone. Bitchat on Android gives no proof, so an unsigned one is only their word: never join it with someone you know by that key. What they then write over Nostr says who they are on the mesh (`bitchat`): the same as `meshId(address)`, and both keys have named each other. `nostr` is null once they take it back.

A private message is `delivered` once their app says so. A public one ends `sent`. What someone says in private is proven theirs by their key (`proof`); what they say to everyone is only once they've shown, in private, which key they sign with.

## ntfy topics

`NtfyCarrier({ open, publish }, { state })` from `anypath/ntfy` (`ntfy`) follows topics on any [ntfy](https://ntfy.sh) server. A topic is a channel, addressed by its URL.

- `open(url)` returns a WebSocket that emits `data` and `close`. `publish(url, text)` posts over HTTPS and resolves to `{ status, id, time }`, the last two from the server's answer. The app adds a login if the server wants one.
- `follow(url)` and `unfollow(url)`. One connection serves all the topics on a server.
- `send` needs a connection: with no topic followed, or none of the servers connected, it fails with `NTFY_OFFLINE`.
- `reconnect(server)` after a connection drops. It asks for what came meanwhile.
- `skew(server)`: how far the server's clock is ahead of yours, in ms.

With `state`, what was sent while the app was closed comes in at the next start, with `at` saying when, for as long as the server keeps it (12 hours by default). Nothing comes in from before you followed a topic, nor what you sent yourself. An alert's title, priority, tags, link, file and number of buttons come as `alert`; `text` holds its title and words together.

## Private ntfy

`PrivateNtfyCarrier(secret, { open, publish }, post, opts)` from `anypath/ntfy/private` (`ntfy-private`) carries messages between two ends that hold each other's keys, through any ntfy server, which can read none of it. A message goes to a topic the reader follows, or to their phone's push app, which can wake it while the app is closed.

`secret` is a 32-byte key (`keys()` in `anypath/keys`), `open` and `publish` are as for topics, and `post(url, init)` is a `fetch` for pushes. An address is a public key, in hex. Options:

- `inbox`: the topic you follow, if any.
- `way(key)`: how to reach someone, `{ topic }` or `{ push, vapid }` (a push subscription and the keys it was made for), or `null` for a stranger. Strangers share `strangerLimit` (10) messages a minute.
- `state`.

Besides `send`:

- `take(sealed)` hands over a message that came some other way, such as what the phone's push receiver was given while the app was closed. Each comes in once, whichever ways it came.
- `fits(key, text, { choices, source })`: whether a text fits in one message to them.
- `reconnect(server)`, `skew(server)`, `close()`.

Incoming messages carry `at`, when their writer signed them by the writer's own clock, even if that's later than now. A server can hold a message back or send it again, so an app that acts on messages should refuse old ones, and future ones too.

`anypath/ways` has what two ends show each other to begin: `invite` and `parseInvite` for a link with a key and where it reads, and `hello` and `parseHello` for the sealed answer saying how to reach the other. A hello may name one relay for `pictures`; without it, none are to be sent.

## Shared logs

`LogCarrier(store, secret, opts)` from `anypath/log` (`log`) keeps a conversation as a set of logs, one written by each device in it: two people, someone's several devices, or a group. Every device follows all of them. Whenever two connect, each gives the other what it's missing, including what it got from others. So messages spread through a group, and between your devices, with nobody outside it needed. `delivered` comes back the same way.

A log is a [Hypercore](https://github.com/holepunchto/hypercore), a list only its owner can add to and anyone following it can check. Each is encrypted with a key of its own, which you hand to the others privately, in person say.

```js
import AnyPath from 'anypath'
import LogCarrier from 'anypath/log'

const log = new LogCarrier(store, secret, { state }) // store: the app's Corestore
log.follow('ana', { logs: [], devices: [anaDevice] }) // 'ana' is the app's name for it
const paths = new AnyPath([log])
await log.mine('ana') // { key, encryption }: hand this to Ana
log.follow('ana', { logs: [anaLog], devices: [anaDevice] }) // once you have Ana's

paths.on('connection', (conn, { via }) => log.add(conn, conn.remotePublicKey, { link: via }))
```

An address is the conversation's name: `{ channel: false, addresses: { log: ['ana'] } }`. Add the carrier the connections come from, Bluetooth say, to `paths` too.

- `follow(id, { logs, devices, own })` starts a conversation, or changes it: new `logs` are added, while `devices` and `own` replace what was there, so pass all of them each time. `devices` are the keys the others' devices connect with. `own` are your other devices in it: they carry it, but one of them having a message doesn't make it `delivered`. Mark their logs `own: true`. Up to 64 logs in all.
- `add(conn, key, { link })` takes a connection to the device known as `key`, the connection's own key unless the app proved another. Only the conversations that device is in go over it. `link` is your name for that kind of connection: messages say in `link` which one brought them, where it's known.
- `unfollow(id, { purge })` ends a conversation, and with `purge` deletes its logs. `prune(keep)` deletes every conversation you wrote to that isn't in `keep`.
- `trim(id, before)` clears entries from before a time (ms) from this device: theirs once read, yours once one of the others' devices has them. Save `toJSON()` first, as a message read and not saved can't be read again. A device in the conversation that was away for longer than anyone keeps misses those.
- `close()`, before closing the store.

Options: `max` (4 KB, the longest text), `maxEntries` (100,000) and `maxBytes` (64 MB) for one log, past which it's read no further and `full (id, key)` is emitted; `timeout` (10 s), how long to wait for an entry before trying again later; `answer` (3 s), how long an answer waits, so that one covers everything read meanwhile.

Save `toJSON()` on each `update`. `secret` is 32 bytes that never change. A store that comes back shorter than saved, from an old backup say, refuses to write (`STALE_LOG`), as writing on would split the log in two.

Each message has an `id`, the same however often it's read.
