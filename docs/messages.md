# Messages

`paths.send(peer, out)` takes `{ text }`, and these besides. A carrier leaves out what it has no place for, so your app should say it in the text too, for people on other apps. There are helpers for that below.

| Field       | What it is                                    | Carried by               |
| ----------- | --------------------------------------------- | ------------------------ |
| `action`    | What was done, as `/me` does; give `text` too | All but LoRa and sound   |
| `answers`   | The LoRa packet it answers                    | LoRa                     |
| `answering` | The message it answers                        | Nostr, private ntfy, log |
| `choices`   | The answers a question takes                  | Nostr, private ntfy      |
| `source`    | What on your end it's from                    | Nostr, private ntfy      |
| `written`   | When it was written, if not now (ms)          | Nostr                    |
| `data`      | Something for the app rather than a person    | Nostr, private ntfy, log |

## Replies and reactions

- **LoRa** has its own: `answers: { id, reaction }`, `id` being the packet's. With `reaction`, `text` is the emoji. The radio client's `send` must take `reply`; one that doesn't sends the text alone.
- **Nostr, private ntfy and the log** name the message in `answering`: the `id` it came in with, or the `ref` yours was sent with. On Nostr and private ntfy only an id of theirs goes, and it's the `e` tag chat clients use.
- **IRC and the rest** have only the text.

`anypath/replies` writes the text form, `↩️ "ana: on the…": 👍`, and reads it back:

```js
import { prefix, read } from 'anypath/replies'

const text = prefix('ana', 'on the ridge, back by six') + '👍'
read(text) // { name: 'ana', words: 'on the…', answer: '👍' }
```

`answer(text)` gives the answer alone, `unquoted(text)` the reply without the words it quotes, and `words(text)` the words a quote would use. Write the text form beside `answering` too, for apps that read only the text. What a message says it answers is its sender's word, and may be a message you never saw.

`answers` means nothing to another carrier, so before a retry through `next`, write what's answered into the text.

## Questions with buttons

`choices: ['yes', 'no']` comes in as `choices`, for an app to show as buttons. The answer goes back as plain text, with `answering` naming the question. Up to 8, each one line of at most 40 characters and no two alike, or none are sent.

`withChoices(text, choices)` in `anypath/choices` writes them into the text as well, and `question(text, choices)` takes that line off again.

## What it's from

Where one end sends for several things, such as a computer with a build and a backup, `source: 'build'` says which: one line of at most 40 characters, or it isn't sent. `withSource(text, source)` in `anypath/source` writes it into the text as well, and `withoutSource(text, source)` takes it off.

## Mentions

A mention is only text, written as each network has it. `write({ node, nick, name }, carrier)` in `anypath/mentions` gives:

- `@!0e8666a6` over LoRa, as Meshtastic's app does.
- `@nick` on IRC and in Bitchat places.
- `@[name]` for someone from MeshCore, or where only a name is known.

`read(text, known)` splits a text into plain runs and mentions. A bare `@nick` counts only when `known(name)` says it's someone, as anything can follow an `@`.

## Data for the app

`send(peer, { text: '', data: { type, body } })` carries something the app says to itself on another device, such as a person's new keys. It needs a carrier with `caps.data`, and people's chat apps pass over it. The type can't be empty.

- Act on it only when its `proof` is a key you already trust for that person.
- Relays can deliver an old one again, or out of order. A body that replaces an earlier one should carry a rising number, and the app should ignore anything not newer than what it has.
- In a log, `delivered` means their device has it, not that their app understood it.
