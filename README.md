<p align="center">
  <img src="assets/logo.svg" width="112" alt="anypath">
</p>

<h1 align="center">anypath</h1>

<p align="center">
  Message people, not networks.<br>
  Reach someone by LoRa, Bluetooth, the internet, Nostr, IRC, ntfy or sound, through one library.
</p>

<p align="center">
  <a href="https://github.com/Drache93/anypath/actions/workflows/integrate.yml"><img src="https://github.com/Drache93/anypath/actions/workflows/integrate.yml/badge.svg" alt="Integrate"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="Apache-2.0"></a>
  <img src="https://img.shields.io/badge/runs%20on-Bare-0f172a" alt="Runs on Bare">
</p>

anypath is a library for messaging apps. A phone can often reach a friend in several ways: a LoRa radio, Bluetooth, a chat server, a direct connection. anypath holds them all, tells your app which can reach that friend right now, and sends each message by the best one or the one you name.

```js
import AnyPath from 'anypath'
import LoraCarrier from 'anypath/lora'
import NostrCarrier from 'anypath/nostr'

const lora = new LoraCarrier(heard) // your app's record of when each radio was last heard
const nostr = new NostrCarrier(secret) // your 32-byte Nostr key
const paths = new AnyPath([lora, nostr]) // in the order you prefer

lora.attach(radio) // a connected Meshtastic radio
nostr.attach('wss://relay.example.org', socket) // a WebSocket to a Nostr relay

const ana = { channel: false, addresses: { lora: ['!a7c3e91f'], nostr: [anaKey] } }
const sent = paths.send(ana, { text: 'on the ridge, back by six' })

sent.via // 'lora' while Ana's radio can be reached, else 'nostr'
sent.next // ['nostr']: what else could take it, if this fails
paths.on('sent', (sent) => {}) // it changed: 'delivered', say, or 'failed'
paths.on('message', (msg) => {}) // one came in: msg.from, msg.text
```

Your app opens the connections (the radio, the sockets) and keeps the contacts. For now, messages that come in over LoRa come from the radio's own client rather than `paths`.

## What it means for the people using your app

- **They pick a person, not a network.** Your app can keep one chat for each person, however each message travels.
- **They know what became of a message**: on its way, delivered or failed, as far as that network can say.
- **Nothing happens behind their back.** A message goes one way only. If it fails, anypath lists the other ways and your app lets them choose.
- **They can see who could read it before they send it.** anypath says which ways are private.
- **Their friends can often keep the apps they have.** LoRa, IRC, Nostr, ntfy topics and Bitchat, close by and in places, work with the usual apps for each. Private ntfy, Bluetooth, sound, direct connections and shared logs need an app built on anypath at both ends.

<p align="center">
  <img src="assets/diagram.svg" width="820" alt="Your app talks to anypath, which talks to LoRa, Bluetooth, sound, Hyperswarm, Nostr, IRC, Bitchat places and ntfy">
</p>

## The ways to reach someone

LoRa, Bluetooth, sound and Bitchat close by work with no internet.

| Way                                | Who it reaches                                                                   | What it needs                                                     | Private                                | What you know after sending                                         | Longest text              |
| ---------------------------------- | -------------------------------------------------------------------------------- | ----------------------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------- | ------------------------- |
| **LoRa**                           | People with a Meshtastic radio, passed on from radio to radio                    | A Meshtastic radio                                                | Not counted on (below)                 | To one person: it arrived. To a channel: another radio passed it on | 200 bytes                 |
| **Bluetooth**                      | People close by                                                                  | [ble-swarm](https://github.com/holepunchto/ble-swarm)             | Yes                                    | It arrived                                                          | 4 KB                      |
| **Sound**                          | Anyone in earshot                                                                | [wave-replicator](https://github.com/holepunchto/wave-replicator) | No                                     | It was played                                                       | 1,000 bytes, 64 as Morse  |
| **Direct connection** (Hyperswarm) | People online at the same time as you                                            | [Hyperswarm](https://github.com/holepunchto/hyperswarm)           | Yes                                    | It arrived                                                          | 64 KB                     |
| **Nostr**                          | Anyone with a Nostr key who reads one of your relays, also while they're offline | A Nostr relay, a server that holds messages                       | Yes                                    | A relay has it                                                      | 16 KB                     |
| **IRC**                            | Anyone on the same server, and mesh users where it has a bridge                  | An IRC connection                                                 | No                                     | It was sent                                                         | 400 bytes                 |
| **ntfy topic**                     | Everyone following the topic                                                     | An [ntfy](https://ntfy.sh) server                                 | No                                     | The server has it                                                   | 4 KB                      |
| **Private ntfy**                   | Someone whose key you have, even with their app closed                           | An ntfy server, or their phone's push app                         | Yes                                    | The server has it                                                   | About 2 KB, 1 KB by topic |
| **Bitchat place**                  | Everyone in an area on the map                                                   | Nostr relays near it                                              | No                                     | A relay has it                                                      | 2,000 bytes               |
| **Bitchat close by**               | Everyone with Bitchat or your app near you, passed on from phone to phone        | Bluetooth connections to those phones, from the app               | One to one, yes. The chat near you, no | To one person: it arrived. To everyone near: it was sent            | 4,000 bytes               |
| **Shared log**                     | People and devices you swapped keys with, whenever they next meet                | Bluetooth or a direct connection now and then                     | Yes                                    | It arrived, however it got there                                    | 4 KB                      |

**Private** means only the person it's for can read it, not the servers or radios in between. A LoRa channel can be read by anyone with its key. A direct LoRa message can be locked between two recent radios, but anypath isn't told whether it was, so it doesn't call LoRa private.

A **shared log** is a conversation that every device in it keeps a copy of. When any two of them connect, each gives the other what it's missing, so a message written with nobody around goes when someone is.

The limits for Bluetooth and sound are estimates until they're measured between two phones. [How each one works, and its options](docs/carriers.md).

## More than text

- **Replies, reactions, mentions and buttons**, in the form each network understands: [docs/messages.md](docs/messages.md).
- **Things a group shares**, such as its picture and everyone's name. Whoever has the group's secret sees the newest, even if they're never online together: [docs/rooms.md](docs/rooms.md).
- **What you missed.** A device of yours that stayed on, a Raspberry Pi say, keeps what it heard and gives it to the others: [docs/history.md](docs/history.md).
- **Messages from a server or a script** to your phone, and your answers back, with the `anypath` command: [cli](cli/README.md).
- **A message when Claude needs you**, with a plugin for it: [claude](claude/README.md).

## Install

```
npm install github:Drache93/anypath
```

It runs on [Bare](https://github.com/holepunchto/bare), on phones and desktops. It's written in TypeScript with no build step, and Node won't load that from `node_modules`, so apps on Node can't use it yet. It isn't on npm, and it's early: expect changes.

## Docs

- [API](docs/api.md): everything `AnyPath` does, delivery states, adding a way of your own
- [The ways to reach someone](docs/carriers.md): each one, its options and limits
- [Messages](docs/messages.md): what one can carry besides its text
- [Privacy and trust](docs/trust.md): who can read a message, and what proves who sent it
- [Rooms](docs/rooms.md) and [history](docs/history.md)

[ekho](https://github.com/Casaide/ekho), a messenger for phones and desktops, is built on anypath.

## Tests

```
npm test            # on Bare
npm run test:node   # on Node 22.18+
npm run lint
npm run typecheck
```

## License

Apache-2.0
