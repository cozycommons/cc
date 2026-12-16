# Cozy Fridge keys and edge decryption (draft)

Status: design draft for review. It extends `TECH.md` phase 3 and does not
change the archive format.

Goals:

1. No long-lived secret sits in a plain file where the OS offers a keychain.
2. Browsers decrypt and decompress, so the VPS hot cache holds only sealed
   blocks and the server does no per-byte work beyond copying.
3. Adding a browser takes no copied codes, the same bar as adding a machine.

Non-goals: protecting keys from malware running as the signed-in user, and
retroactive revocation of a data key a browser has already used.

## Key inventory

| Key | What it is | Where it lives today | Who needs it |
| --- | --- | --- | --- |
| Machine key | age X25519, one per machine, its enrollment key | `~/.fridge/machine.txt` | that machine |
| Owner identity | age X25519, shared by all of one owner's machines; unwraps every data key and catalog segment | `~/.fridge/identity.txt` | the owner's machines |
| Data key | random 32-byte ChaCha20-Poly1305 key per archive, age-wrapped to the owner identity in the `COLDKEY1` header and in `meta.fridge.wrapped_key` | Drive, catalog | whoever decrypts that archive |
| Drive credential | OAuth client id, secret and token, freezer root | `~/.fridge/drive.json` | machines with Drive |
| Node token | `fnode_` bearer for Commons | `~/.fridge/node.json` | that machine |

## 1. Machine keychain

`internal/keystore` gets one interface, `Get(name)`, `Set(name, bytes)` and
`Delete(name)`, with two backends:

- `os`: Windows Credential Manager (DPAPI, per user), macOS Keychain and Linux
  Secret Service, through `github.com/zalando/go-keyring` (no CGO). Service
  `cozy-fridge`, accounts `machine`, `owner-identity`, `drive-token`,
  `drive-client` and `node-token`.
- `file`: today's mode-0600 files, for headless Linux without Secret Service,
  for tests, and when `FRIDGE_KEYSTORE=file`.

Selection: `FRIDGE_KEYSTORE` if set, else `os` when a probe write and read
succeeds, else `file`. `fridge doctor` reports the backend in use.
`fridge keys migrate` copies each file into the keychain, reads it back and
compares, and only then deletes the file. Non-secret config (server URL, node
id, freezer root) stays in `node.json` and `drive.json`.

Constraints to respect:

- Windows Credential Manager caps a blob at 2560 bytes, so the Drive token and
  the client are separate entries. A token over the cap falls back to `file`
  with a doctor warning.
- macOS Keychain ties item access to the binary's code signature. An unsigned
  `fridge`, replaced on every update, prompts "allow access" after each
  update. The release must sign and notarize the darwin binaries (Developer ID)
  for this to be quiet.
- `fridge serve` runs as the logged-in user (LaunchAgent, logon task, systemd
  user unit), so the keychain is unlocked when it runs. A Linux box without a
  session keyring stays on `file`.

What it buys: secrets stop riding along with backup, sync and dotfile tools
that copy `~/.fridge`, other local users cannot read them, and Windows and
macOS encrypt them at rest. What it does not buy: anything against code running
as the same user.

## 2. Browser recipients

A browser that should decrypt becomes another recipient, like a read grant.

**Key.** The page generates an X25519 key pair with WebCrypto
(`generateKey({name: "X25519"}, false, ["deriveBits"])`), with a
non-extractable private key stored in IndexedDB. The public key goes to
`POST /fridge/browsers` with a label, giving a `pending` row in
`fridge_browsers` (owner, public key, fingerprint, label, state, created_at,
last_used_at).

**Approval without copying codes.** A Commons session alone must not be
enough, because a stolen session or a compromised Commons would then mint a
decrypt key. Ways to approve, in order of preference:

1. **Same machine.** The page calls `fridge serve` on
   `http://127.0.0.1:7787/v1/browser` with the browser's public key and the
   browser key id. The node confirms with Commons that the row is pending for
   its own owner and the key matches, then approves it. Chrome's Local Network
   Access asks the user once to allow the site to reach this device. The
   loopback listener answers only the Commons origins and requires the
   preflight.
2. **Any enrolled machine.** `fridge browsers` lists pending browsers with
   fingerprints; `fridge browsers approve <fingerprint prefix>` approves one.
   This is the path for phones.
3. **Later: passkey.** Derive the browser key's seed from a passkey with the
   WebAuthn PRF extension, so every device that syncs that passkey has the same
   key and needs approving once. The private key then exists in page memory
   while it is derived, unlike option 1.

**Wrapping.** On approval, and on every later publish, the approving or
publishing node unwraps each published object's data key with the owner
identity and re-wraps it to each approved browser key as an age X25519 stanza.
The results go into `fridge_key_grants` (`object sha256`, `browser_id`,
`wrapped_data_key`). The browser fetches its grants for a library item,
unwraps with `deriveBits` plus HKDF, and holds the data key in page memory.
Unwrapping needs age's ChaCha20-Poly1305 in JS, since WebCrypto has none.

**Revocation.** Revoking a browser deletes its row and its grants. Data keys
are per archive and immutable, so a revoked browser that kept a key can still
decrypt that archive's blocks if it gets them. Real revocation means
re-freezing under a new data key. Ticket and cache access stop at once, because
the cache refuses revoked browsers.

## 3. Sealed streaming

**What gets cached.** A cache item becomes the member's sealed byte range
`[offset, offset + packed)` copied from the archive. The node does no
decryption or decompression and checks the range's sha256, which `fridge
publish` records per member. The server checks that hash on the final chunk
instead of the plaintext hash.

**Block offset table.** Sealed blocks are length-prefixed and sequential, and
the archive index has no per-block offsets, so seeking to block *n* means
walking *n* prefixes. `fridge publish` already reads the member; it records
each block's offset within the member (`u32` deltas, about 4 bytes per 8 MiB)
in the library member row. That gives the browser a direct range for any
plaintext position.

**Decrypting in the browser.** A service worker on the API origin, scoped to
`/fridge/v/`, answers the `<video>`, `<audio>`, `<img>` and PDF viewer's
`Range` requests for `/fridge/v/<item>/<path>`. It maps the range to blocks,
fetches the sealed blocks through the ticket URL, opens each with
ChaCha20-Poly1305 (nonce `u64le(member offset) u32le(block)`, AAD `COLDAR02`
plus the final-block flag), decompresses the zstd frame, and answers with
plaintext bytes. Media elements see an ordinary ranged file, so every codec
and container works, with no MediaSource repackaging.

**Sites and games.** The service worker and the browser key live on the API
origin, which runs only Commons code. HTML courses and web games run their
own scripts; on the content origin they could read any key stored there. So
`site` and `game` entries stay on the plaintext path in `TECH.md` until we pick
one of these:

- per-item sandboxed origins with a key scoped to that item, or
- a decrypting service worker on the content origin that holds only the data
  key of the item being viewed, handed over per ticket.

**Cost.** Each 8 MiB block is one zstd level 9 frame. zstd stores
incompressible data (already-compressed video) as raw blocks, so decoding those
costs about a memory copy. Decryption runs at hundreds of MB/s in JS or wasm,
against 5 to 10 MB/s for a 4K stream; these browser figures are estimates and
not yet measured. The real cost is seek latency: a seek fetches a whole 8 MiB
sealed block before the first frame (about 1.3 s at 50 Mbit/s). Smaller blocks
for media would cut that, but block size is fixed when an archive is frozen.

**Later: straight from Drive.** With browser decryption in place, the browser
could read sealed ranges from Drive directly with the owner's Drive token and
bypass the VPS. That needs a browser-side Drive token, which `drive.file` makes
awkward, so it is not planned.

## 4. Plain-era objects

The 11 `COLDAR01` objects are unencrypted, and each member is one zstd frame,
so a seek decompresses from the member's start. They stay on the plaintext
cache path. Re-freezing them as `COLDAR02` (block-seekable) is a separate job.

## Phasing

- **A. Machine keychain.** Go only: `internal/keystore`, migrate, doctor, the
  release signing question for darwin.
- **B. Browser recipients and sealed media.** `fridge_browsers`, the approval
  routes, key grants, `fridge serve` re-wrapping, per-member block offsets and
  sealed hashes in publish, the service worker, the JS cipher and zstd decoder.
- **C. Sites and games sealed.** After the origin question.

## Questions for review

1. Is loopback approval (Local Network Access prompt plus a preflight-checked
   listener on 127.0.0.1) sound against a malicious page in another tab or a
   DNS-rebinding attempt?
2. Service worker versus a JS player for sealed media: is a service worker
   answering `Range` for `<video>` reliable across Chrome, Safari (iOS
   included) and Firefox?
3. JS versus wasm for ChaCha20-Poly1305 and zstd decode: which libraries,
   bundle size, and measured throughput on a phone.
4. Block size: keep 8 MiB, or freeze media with smaller blocks, given seek
   latency against per-block overhead and Drive request counts?
5. Does any step here make the VPS do per-byte work it does not do today?
