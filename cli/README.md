# anypath command

Messages from a server, a script or anything with no screen to your phone, and your answers back. They go through Nostr relays or an [ntfy](https://ntfy.sh) server, whichever you choose and best one of your own, sealed so that it can't read them and signed so that your phone knows which machine wrote.

The other end is an app built on anypath that takes this machine's address, such as [ekho](https://github.com/Casaide/ekho/wiki/Machines) on Android.

## Installation

With [npm](https://docs.npmjs.com/downloading-and-installing-node-js-and-npm) on the machine:

```
npm install --global --allow-remote=all bare https://github.com/Drache93/anypath/releases/latest/download/anypath.tgz
```

npm 12 takes packages from GitHub only when told to, as here; older ones don't mind being told. It runs on [Bare](https://github.com/holepunchto/bare), which comes with it here. The same line updates it: this machine's key and who it's linked with stay as they are.

## Usage

```
anypath link                                     # once: shows a code to scan
anypath send "Backup finished"
anypath ask "Restart the server?" -c yes -c no   # prints the answer
anypath read                                     # prints what you wrote since last time
anypath listen                                   # answers the words you allow
```

### `anypath link`

Asks where messages should go through, then shows this machine's address as a code and a link, waits for your phone, and shows the key that answered: say yes only if it's the one your phone shows. Run it again to link another person.

- **Nostr relays**: type one, like `wss://relay.example.org`, or up to five with spaces between. Your phone uses the same ones for this machine, so it must reach them too: a relay only your own network reaches works if both are on it, as long as it has an address starting `wss://` with a certificate both trust. Each machine has its own, so one at home can use your relay and one elsewhere a public one.
- **An ntfy server**: type its address, like `https://ntfy.example.org`, and an access token if reading from it needs one.

To change it later, run `anypath forget <name>` for whoever is linked, then `anypath link`: it asks for the address only while nobody is.

If your ntfy server lets nobody in by default, others must be able to write to topics starting `up`, which push notifications on phones need too:

```
ntfy access '*' 'up*' write-only
```

`anypath me` shows the address again and who is linked; `anypath forget <name>` removes someone.

### `anypath send <text>`

Exits with 0 once the server or a relay has the message, 2 with the reason if not. Put `--` before a text that may start with a dash: `anypath send -- "-5 degrees"`. `--to <name>` says who, if more than one person is linked.

A machine that sends for several things can say which with `--from`, here and with `ask`: a few words, up to 40 letters. An app that knows how shows it over the message; the message starts with it too, so any other app says it as well.

```sh
anypath send --from "build status" "All tests pass"
```

### `anypath picture <file>`

Sends a picture (JPEG, PNG or WebP, at most 352 KB) over Nostr, in parts that are each sealed for them and signed like a message. ekho shows it in the machine's chat.

It's off until they turn it on in ekho, on this machine's page, by picking the relay for it. Pictures go through that relay and no other, even if this machine is on several or not on that one. Until then nothing is sent, and the command says so. `--to <name>` as for `send`.

### `anypath ask <text>`

Prints the answer and exits with 0, or with 1 if none came in `--timeout` seconds (600). Give the answers you accept with `-c`, once for each; without any, whatever they write is the answer. An app that knows how shows them as buttons, up to 8 of them if each is at most 40 characters and the message has room; the message lists them too, so any other app works by typing one.

```sh
if [ "$(anypath ask 'Install the updates?' -c yes -c no)" = yes ]; then
  apt-get upgrade -y
fi
```

One question waits at a time on a machine; the next takes its turn, and its time starts once it's asked. Only a message written after the question can answer it, going by the clocks on both ends, unless it names the question itself, as a button or a reply does. A button left from an earlier question never answers a newer one. A word that `listen` runs can't be a choice too.

### `anypath read`

Prints what you were written since the last `read`, a line each with when and who, and exits with 0. If nothing came it prints nothing.

```
$ anypath read
2026-01-05T09:12:44.000Z ana: use the second one, and leave the rest
```

- `--wait` waits for the next message if there's nothing new, and prints it as soon as it comes. With `--timeout` seconds it gives up then, and exits with 1.
- `--json` prints each as a line of JSON, with `from`, `text` and `at`, for a script.

The first time, it prints all that the server still has. After that nothing is missed between two reads for as long as the server keeps messages: 12 hours on ntfy unless it's set up otherwise, and usually much longer on a relay. Someone else could fill a relay with messages for this machine, and past 10,000 or so the oldest aren't read: it says so then. Each message is printed once, unless the command is stopped while printing. Answers to `ask` are left out, and so are the words in `commands.json` while `listen` is there to run them. While a question waits, what could answer it is kept for the first read after. Once you've used `read`, `listen` no longer says which words it knows when you write anything else. One `read` runs at a time.

### `anypath listen`

Runs a program when you send its word, and sends back what it said. The words are in `commands.json`, in `~/.anypath`:

```json
{
  "status": ["uptime"],
  "backup": { "run": ["/usr/local/bin/backup", "--now"], "timeout": 600 }
}
```

Each word runs exactly what's listed, never through a shell, and nothing else from your message reaches it. One runs at a time, for up to `timeout` seconds (60). A message more than five minutes old isn't run, nor one dated in the future, and nothing is if this machine's clock is more than two minutes off the server's: there'd be no telling. Most relays say the time too; with one that doesn't, keep this machine's clock right. None is ever run twice. Out of time, the program itself is stopped, but not others it started.

To keep it running on Linux, as a user of its own rather than root:

```ini
[Unit]
Description=Answers to messages
Wants=network-online.target
After=network-online.target

[Service]
User=anypath
ExecStart=anypath listen
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
```

## What to know

- Everything is kept in `~/.anypath`, or the folder in `--home` or `ANYPATH_HOME`, in files readable only by their user. Whoever can read it can write to you as this machine and read what you send it: if a machine is stolen, remove it in your app.
- Show this machine's address only to people you'd link. Whoever has it can write to the machine: they're never listened to, but could get in the way of linking.
- The ntfy server sees that something was sent, when, how long it roughly is and from which IP address. It never sees the words or the keys. It could hold a message back.
- A Nostr relay also sees whose key each message is for, and can tell that this machine and your phone write to each other. Many relays show anyone who asks which keys get messages, and when. Never who wrote them, or what they say.
- On Nostr a message can be 16,000 plain letters. On ntfy about 2,200 fit in one to a phone, or half that in Cyrillic. Longer output from `listen` is cut.

## Tests

```
npm test
```

## License

Apache-2.0
