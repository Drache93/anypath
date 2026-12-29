# Rooms

A room is a group of people who hold the same secret, 32 bytes the app gives them. `anypath/rooms` keeps small things they share, such as the group's picture and each person's name, so everyone ends up with the newest one.

Each thing is a **record** in a named **slot**, up to 16 KB. A new record in a slot replaces the one before. Some slots are shared, for anyone in the room to replace. The others belong to the person who wrote them.

```js
import Rooms from 'anypath/rooms'
import RoomRelays from 'anypath/rooms/nostr'
import RoomLinks from 'anypath/rooms/link'

const rooms = new Rooms(author, { shared: ['picture'], own: ['profile'], state })
rooms.on('record', (id, { slot, data, author, shared, at }) => {})

rooms.follow('home', secret)
rooms.put('home', 'picture', picture, { shared: true }) // anyone in the room may replace it
rooms.put('home', 'profile', profile) // only you may
```

Records are bytes (`Uint8Array`). Putting an empty one takes away what was there.

## How they travel

By either of these, or both. Everyone settles on the same newest record, whichever way it came.

**Nostr relays** hold records for people who are never online together:

```js
const relays = new RoomRelays(rooms, { state })
relays.attach(url, socket) // a relay's WebSocket, which the app closes
setInterval(() => relays.check(), 60_000)
```

**Direct links** need no relay:

```js
const links = new RoomLinks(rooms, (id) => secret)
swarm.on('connection', (conn) => links.add(conn))
swarm.join(rooms.topic(secret))
```

## Options

`new Rooms(author, opts)`, `author` being your 32-byte Nostr secret key:

- `shared`: the shared slots a room has. Others aren't taken.
- `own`: the slots each person may have. Any, if not given.
- `most` (256), `each` (8): how many records a room and one person in it may have. Past either the oldest goes. Everyone in the room must use the same numbers. Raise them for something bigger, such as someone's own notes across their devices.
- `state`: what `toJSON()` gave last run.
- `trusted`: don't check the signatures in `state` again. Only for state your own app wrote. With thousands of records it saves seconds at the start.
- `steady`: your saved records keep their dates even if the clock is behind at the start, so an older copy on a relay never wins over a change not sent yet. One dated ahead by a wrong clock then waits until that date.

Save `RoomRelays`' `toJSON()` together with the rooms' own. Hand it back as `state` once the rooms are followed, or each start asks every relay for everything. `relays.refusal(url)` says why a relay last refused a record, or `null`.

Many records put at once are dated a few seconds ahead, twenty to a second, so that a relay's answers can be read to the end.

## Who can do what

- **Without the secret**, a relay sees sealed records under one key it can't place. Someone you link with directly sees how many rooms you have, not which.
- **In the room**, everyone can read everything. Each record is signed by its author, so nobody else can change it, bring back an old one or pass it off as from another room.
- **Anyone who ever had the secret** can still read what's shared under it, and can push a record off a relay with junk dated later. Its author's device puts it back, and links still carry it. To shut someone out, start a room with a new secret.
