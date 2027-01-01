# Cozy Fridge keys and edge decryption (draft)

Status: design draft, revised after one review. It extends `TECH.md` phase 3
and keeps the `COLDAR02` format; new archives may choose a smaller block size,
which the format already records.

Goals:

1. No long-lived secret sits in a plain file where the OS offers a keychain.
2. Browsers decrypt and decompress media, so the VPS cache holds sealed bytes
   and the server does no per-byte work beyond what it does today (copy and
   sha256).
3. Adding a browser takes no copied codes on a desktop.

Threat model. Browser decryption trusts the JavaScript that
`cozycommons.dev` serves, because the decrypted data key lives in that page.
A compromised Commons frontend therefore reads anything an approved browser
can read, and no approval step changes that. The approval steps below stop a
stolen Commons session or a remote attacker from adding a decrypt key. They do
not stop malware running as the user. Revocation is not retroactive for data
keys a browser already used.

## Key inventory

| Key | What it is | Where it lives today | Who needs it |
| --- | --- | --- | --- |
| Machine key | age X25519, one per machine, its enrollment key | `~/.fridge/machine.txt` | that machine |
| Owner identity | age X25519, shared by the owner's machines; unwraps every data key and catalog segment | `~/.fridge/identity.txt` | the owner's machines |
| Data key | random 32-byte ChaCha20-Poly1305 key per archive, age-wrapped to the owner identity in `COLDKEY1` and `meta.fridge.wrapped_key` | Drive, catalog | whoever decrypts that archive |
| Drive credential | OAuth client id and secret, token | `~/.fridge/drive.json` | machines with Drive |
| Node token | `fnode_` bearer for Commons | `~/.fridge/node.json` | that machine |

## 1. Machine keychain

`internal/keystore` has `Get(name)`, `Set(name, bytes)` and `Delete(name)`
with two backends:

- `os`: Windows Credential Manager, macOS Keychain, Linux Secret Service, via
  `github.com/zalando/go-keyring` (no CGO). Service `cozy-fridge`, accounts
  `machine`, `owner-identity`, `drive-token`, `drive-client`, `node-token`.
- `file`: today's mode-0600 files.

Selection: `FRIDGE_KEYSTORE` if set. Otherwise `file` whenever `FRIDGE_HOME`
is set to anything but the default, so tests and alternate homes never touch
the real keychain entries. Otherwise `os` when a probe write and read
succeeds, else `file`. `fridge doctor` reports the backend.
A secret still found in its file wins over the keychain, and writes go back
to that file until it is migrated, so an upgraded binary keeps working before
`fridge keys migrate` runs. Migrate copies each secret into the keychain,
reads it back and compares. Only then does it remove the secret: it deletes
`machine.txt` and `identity.txt`, and removes just the token fields from
`drive.json` and `node.json`. Re-running it is safe after an interruption.
With `FRIDGE_IDENTITY` set, the owner identity stays in that file.

Secrets and config split: `drive.json` keeps the freezer root and folder id;
the token and client move to their own entries. With the `os` backend, the
refreshing token source writes only `drive-token`. With `file`, the token is a
field of `drive.json`, so a refresh still rewrites that file.

Constraints:

- Windows Credential Manager caps a blob at 2560 bytes. A token over the cap
  stays in `file` with a doctor warning.
- On macOS, cgo-free `go-keyring` shells out to `/usr/bin/security`, so the
  item's access list names `security`, not `fridge`; replacing an unsigned
  `fridge` should not re-prompt. Inferred from the library; check on a Mac
  before relying on it.
- `fridge serve` runs as the logged-in user, so the keychain is unlocked. A
  Linux box without a session keyring stays on `file`.

## 2. Browser recipients

**Key.** On the UI origin (`cozycommons.dev`), the page generates an X25519
key pair with WebCrypto, private key non-extractable, stored in IndexedDB. The
public key goes to `POST /fridge/browsers` with a label: a `pending` row in
`fridge_browsers` (owner, public key, fingerprint, label, state, created_at,
expires_at, last_used_at). A pending row expires after an hour; at most 5
pending per owner.

**Approval.**

1. **Desktop, no codes.** The page posts the browser id and public key to
   `http://127.0.0.1:7787/v1/browser`. `fridge serve` runs this listener on a
   loopback-only socket, separate from its tailnet listener. It accepts only
   `Host: 127.0.0.1:7787`, `Origin: https://cozycommons.dev`,
   `Content-Type: application/json` and an `X-Fridge-Browser: 1` header, so
   every browser sends a preflight. Chrome also asks once for local network
   access. The node checks with Commons that the row is pending for its own
   owner with that key, approves it, and shows a desktop notification naming
   the browser label.
2. **Phone or any machine.** `fridge browsers` lists pending rows;
   `fridge browsers approve <fingerprint prefix>` takes at least 8 hex digits
   and must match exactly one row.
3. **Later: passkey PRF.** Derive the X25519 seed from a passkey's PRF output
   and import it non-extractable, so devices sharing the passkey share the
   key. Phones then need no CLI step.

**Wrapping.** A key grant is X25519 (ephemeral to browser key), HKDF-SHA256
(salt = ephemeral public key, info `cozy-fridge grant v1`), then AES-256-GCM
over the 32-byte data key: 80 bytes, opened entirely with native WebCrypto.
Nodes write grants for every approved browser on approval and on each
publish, into `fridge_key_grants` (`object sha256`, `browser_id`,
`wrapped_data_key`).

**Revocation.** Revoking deletes the row and its grants. Sealed tickets carry
`browser_id` and live 30 minutes, and minting one checks the browser is
approved, so a revoked browser loses cache access within 30 minutes. Data keys
it already unwrapped stay usable on bytes it already has; full revocation
means re-freezing.

## 3. Sealed streaming

**What the browser needs per member.** Its archive offset (`m.Offset`, which
is in every block nonce), the archive block size (`idx.Block`), its mode (no
`sealed-dict` on this path at first), the sealed length of each block, and
the sha256 of its sealed byte range. `fridge freeze` already writes these, so
it records them in the catalog when it freezes. `fridge publish` sends them,
and scans Drive only for older archives that lack them.

**What gets cached.** The member's sealed byte range
`[offset, offset + packed)`, copied from the archive with no decrypt or
decompress. The server checks the sealed sha256 on the final chunk.

**Opening one block.** Block *n* starts at the sum of earlier block lengths.
Drop its 4-byte length prefix, then open with ChaCha20-Poly1305: nonce
`u64le(m.Offset) || u32le(n)`, AAD `COLDAR02` plus the final flag (set only on
the last block). Decompress the zstd frame. A zero-length member still has
one block. Opening the last block detects truncation; a seek into the middle
does not until playback reaches the end. The sealed index, which binds
members to the archive, is not checked on this path; the member's sealed
sha256 from the owner's catalog stands in for it.

**Where it runs.** A service worker on `cozycommons.dev`, scope `/fridge/`,
holds the IndexedDB key. Requests from the `/fridge` page for
`/fridge/v/<item>/<path>` go through it. It fetches sealed ranges from the
ticket URL on the API or content origin over CORS, opens and decompresses the
needed blocks, and answers `206` with exact `Content-Range`, `Content-Length`
and `Accept-Ranges: bytes`. Open-ended ranges are clamped to one block. Two
recent blocks are kept. The worker re-reads the key after the browser stops
it when idle. Images and PDFs skip the worker: the page decrypts them whole
into a `Blob` URL.

**Libraries.** Start in pure JS: `@noble/ciphers` and `fzstd`, about 15 KB
gzipped, no CSP relaxation beyond `worker-src 'self'` on `/fridge`. Expected
throughput, from published benchmarks and not yet measured here: decrypt about
50 to 120 MB/s on desktop and 15 to 40 MB/s on a phone. A 4K stream needs 5 to
10 MB/s. Move to wasm (needs `'wasm-unsafe-eval'`) only if phone seeks
measure slow.

**Block size.** Reading stays compatible with 8 MiB. New `media` freezes use
2 MiB blocks: seek fetches drop about 4x (about 0.3 s instead of 1.3 s at 50
Mbit/s), Drive request count is unchanged for contiguous reads, and the length
table is about 2 KB per GiB. Check that Python `cold` reads non-default
`idx.Block` before shipping.

**CSP.** The `/fridge` document needs `worker-src 'self'`, `connect-src` for the
ticket origin and `http://127.0.0.1:7787`, and `media-src 'self' blob:`.

## 4. Not on the sealed path

- **Sites and games** stay on the plaintext path in `TECH.md`. A shared content
  origin would expose one game's key to another; this waits for per-item
  origins.
- **The 11 plain-era `COLDAR01` objects** stay plaintext. Each member is one
  zstd frame, so seeking decompresses from the start. Re-freezing them is a
  separate job.

## Phasing

- **A. Machine keychain.** `internal/keystore`, the secret/config split,
  `keys migrate`, doctor.
- **B. Sealed media.** Freeze-time block metadata and 2 MiB media blocks,
  `fridge_browsers` with the loopback and CLI approvals, WebCrypto grants,
  browser-bound sealed tickets, the service worker with `@noble/ciphers` and
  `fzstd`, CSP. Done when a sealed video plays and seeks in Chrome, Firefox,
  and Safari on iOS, measured, with the VPS holding only sealed bytes.
- **C. Sites and games sealed**, when per-item origins exist.
