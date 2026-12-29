# Privacy and trust

## Who can read a message

| Way                               | Who can read it                                                             | Who else sees something                                                                        |
| --------------------------------- | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Direct connection, Bluetooth, log | Only the people in the conversation                                         |                                                                                                |
| Nostr                             | Only the person it's for                                                    | The message names only who it's for, but a relay you're connected to can tell it came from you |
| Private ntfy                      | Only the person it's for                                                    | The server sees that something was sent                                                        |
| LoRa channel                      | Anyone with the channel's key                                               |                                                                                                |
| LoRa, to one person               | Only them, where both radios have each other's key (firmware 2.5 and later) | anypath isn't told whether it was locked, so `caps.private` is false                           |
| IRC                               | The server, any bridge, and everyone in the channel                         |                                                                                                |
| ntfy topic                        | The server, and everyone following it                                       |                                                                                                |
| Bitchat place                     | Everyone                                                                    |                                                                                                |
| Bitchat close by, to one person   | Only them                                                                   | The phones that pass it on see that something was sent, and to whom                            |
| Bitchat close by, to everyone     | Everyone near, and whoever they pass it on to                               |                                                                                                |
| Sound                             | Everyone in earshot                                                         |                                                                                                |

`caps.private` says it for each carrier, so an app can show it beside the send button.

## Who sent it

Being private says who can read a message, not who wrote it. A message carries `proof` when something proved its sender:

- `{ kind: 'key', key }`: it's signed by a key only they hold (Nostr, private ntfy, Bitchat close by), came over an encrypted connection from that key (direct, Bluetooth), or sits in a log only their device can write.
- `{ kind: 'server', key }`: an IRC server named the account. An account is only unique on its server, and a bridge's nicks may all share one, so keep the server with it.

With no `proof`, the name is only a claim: an IRC nick, a radio's name, anything a bridge passes on, anything in a Bitchat place or an ntfy topic. `caps.proves` says which kind a carrier can give.

Matching a key to a person is the app's job. It should trust a key it got from them in person, not one a message brought.

- On Bluetooth the key may be new each session, rather than anyone's identity.
- A log's proof is that log's key, to match against the ones you were handed. Your own devices' logs carry none.

## What anypath checks

- **Size, before reading.** Direct, Bluetooth, sound, ntfy and log messages over the limit are refused. Nostr and Bitchat places refuse only what's over 64 KB, and IRC nothing, so cap what you show. A peer that sends too much over a direct or Bluetooth connection is disconnected, as is one that sends what can't be read.
- **Signatures.** Nostr and private ntfy messages must be signed by the author they name.
- **How many.** On Nostr and private ntfy, strangers get ten messages a minute between them, or none if you say so. In a Bitchat place each key gets ten and the place 300. All of these can be changed.
- **Silence.** A direct or Bluetooth message nobody answers in 30 seconds fails with `TIMEOUT`.

## What the app should do

- Give Bluetooth a key pair of its own, never the one used on the internet, so being near someone doesn't tie you to your internet identity.
- Attach more than one Nostr relay, so one going down doesn't cut anyone off.
- Keep public channels for finding people and local news, and private talk on private ways.
