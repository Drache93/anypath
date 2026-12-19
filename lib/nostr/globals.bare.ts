// nostr-tools and its @noble dependencies expect the web's TextEncoder,
// TextDecoder and crypto.getRandomValues as globals. Bare has none of them
// until these are loaded.
import 'bare-encoding/global'
import 'bare-crypto/global'
