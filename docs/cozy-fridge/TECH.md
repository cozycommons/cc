# Cozy Fridge implementation

## Components and placement

| Component | Where | Holds | Placement reason |
| --- | --- | --- | --- |
| `fridge` CLI and node daemon | `projects/fridge/` (Go), one binary per platform on each enrolled machine | Drive token, owner age identity, local catalog | Only place plaintext and Drive credentials exist |
| Control plane | `projects/commons/backend/fridge/` in the shared API | Catalog mirror, grants, intents, node registry, leases, Drive budget | Cross-member grants and Commons accounts need shared Postgres |
| Data plane | `fridge` VPS service with its own fixed-size volume | Hot tier files, relay spool | Persistent host storage; keeps bulk I/O out of the API process |
| Freezer | Each member's Google Drive | Sealed archives, sealed catalog segments | Cheap permanent storage |

The data plane holds no Drive token and no age identity. It stores and serves
ciphertext for transfers, and plaintext only for the owner's own hot copies.

## Why Go for the CLI

- The Drive backend (`projects/fridge/internal/drive`) speaks the Drive v3 REST
  API directly with `golang.org/x/oauth2`: path-addressed folders under the
  freezer root like rclone, ranged reads, resumable uploads, Drive's
  `sha256Checksum` (md5 when absent), and about 8 requests per second. There is
  no rclone install; `fridge drive adopt --rclone-remote gdrive` imports an
  existing rclone remote's client and token once.
- `filippo.io/age`, `github.com/klauspost/compress/zstd` and
  `golang.org/x/crypto/chacha20poly1305` cover the format without cgo.
- One static binary per OS and architecture. The Python `cold` tool broke on
  every machine when one dependency was added; a binary swap cannot.
- A resident transfer daemon costs tens of MB, so every enrolled machine can
  contribute upload and download capacity.

Every command prints one JSON document (or JSON lines for progress), never
prompts, and exits with a fixed code. Error messages are enum codes plus fixed
text; provider error text is logged locally, never printed to agents.

## Archive format

The CLI reads and writes the format `cold` defined, so the existing freezer
contents stay readable:

- `COLDAR01`: plaintext archives, one zstd frame per member, JSON index frame,
  24-byte footer.
- `COLDAR02`: sealed archives. `"COLDKEY1" u32le(len) age(data_key)` header, a
  random 32-byte ChaCha20-Poly1305 key per archive. Each member is split into
  plaintext blocks ([sizes](#block-sizes)); each block is one zstd frame sealed as
  `u32le(len) ciphertext` with nonce `u64le(member offset) u32le(block)` and AAD
  `COLDAR02` plus a final-block flag. The index is sealed with nonce
  `(index_offset, 0)`.
- Catalog segments, snapshots and dictionaries are whole-file age envelopes.

New in Fridge: each catalog record also carries the archive's wrapped data key,
so a damaged key header does not lose the archive and grants can re-wrap the
key without reading the archive. It lives in `meta.fridge.wrapped_key`
(base64 age ciphertext) next to `meta.fridge.class`, because `cold` keeps only
its own top-level record fields and would drop new ones in a snapshot.

Each Fridge freeze also records the sealed block layout the browser needs:
`meta.fridge.blocks` is `{"block": <idx.Block>, "members": {<path>: {"sha256":
<sha256 of the member's sealed byte range>, "lens": <base64 u32le list of each
block's length prefix>}}}`. Sync copies it into the local `member_blocks`
table, also after loading a `cold` snapshot.
Archives frozen without the layout get it by one pass over the member's range.

#### Block sizes

`--chunk-profile` picks the block sizes of each member. `auto` is the default.

| Profile | `auto` uses it for | Blocks |
| --- | --- | --- |
| `video` | video; audio, images, PDF and JSON over 64 MiB | 256 KiB twice, 512 KiB, 1 MiB, 2 MiB, then 4 MiB. From 8 MiB up, the last 2 MiB are 1 MiB, 512 KiB and 256 KiB twice, for an MP4 whose index is at the end |
| `small` | audio, images, subtitles, PDF, JSON; anything unknown up to 2 MiB | one block up to 512 KiB; otherwise 256 KiB twice, then 512 KiB |
| `archive` | archives, game packs, Parquet; everything else | 8 MiB |
| `fixed` | never | one size for the whole archive: 8 MiB, or 2 MiB when audio and video make up at least half the bytes |

`--block-size` (a power of two from 64 KiB to 8 MiB) implies `fixed`, and any
other profile with it is `bad_chunk_profile`. 8 MiB is the ceiling because
released clients refuse a sealed block over 9 MiB. A larger one would save no
Drive requests: a member is one ranged download whatever its block count.

A member whose blocks all have the archive's `block` size, except a shorter last
one, is recorded as before. Any other member lists its sizes as runs of
`[bytes, count]`, the last block included, in two places:

- The archive index has a top-level `schedules` map of path to runs. It is not a
  member field because `cold` rejects fields it does not know.
- `meta.fridge.blocks` has a `variable` map with `sha256`, `lens` and `runs`.
  It is not in `members` because older clients reject a whole segment when a
  layout there does not match `block`. Locally it is the `member_runs` table.
  Opening the catalog fills in rows that an older client skipped. It leaves out a
  bad layout, and that member's layout is derived from the archive.

`cold` and older `fridge` binaries sync, thaw and verify these archives: they
decode blocks in order and need no sizes. They only skip the check of the sealed
range against `meta.fridge.blocks`, which they do not see for these members.

The browser never sees blocks. It plays plaintext from the hot cache with
`Range`. A thaw fills that cache in order from byte 0, so a small first block
shortens the wait for playback. Small tail blocks help only readers that
fetch single blocks (`archive.ReadRange`).

A member read checks, in order: the remote size against the catalog, the key
header against the catalog's `wrapped_key`, the authenticated index entry
against the catalog's member row, each block's tag, the plaintext sha256, and
the sealed range against `meta.fridge.blocks`.

## Catalog and tables

The CLI keeps the `cold` archive and object formats. `cold` reads a Go-written
freezer (`sync`, full and member `get`, `verify --full`), and Go reads
`projects/fridge/testdata/coldfreezer`, a freezer `cold` wrote.

- Segments: `_catalog/segments/<stamp>-<host>-<hex8>.jsonl`, one JSON record
  per line, sealed as one age envelope. Plain-era `object` and `item` records
  remain readable. TTL pruning adds a sealed `delete` record with the object
  ID, archive hash, path, size, namespace, expiry, deletion time and earliest
  collection time. Use a TTL-aware client on freezers with these records.
- Access logs: `_catalog/access/<hour>-<host>.jsonl`, sealed. Each `thaw`,
  `query` and served thaw appends time, host, T3 thread, object, member and
  bytes to the machine's log for that hour. `fridge sync` uploads an hour once
  it has ended and downloads the other machines' logs. A log failure never fails
  a retrieval or a sync. `verify` is not a retrieval.
- Snapshots: `_catalog/snapshot-<stamp>-<host>.sqlite.zst`, a zstd SQLite
  database in `cold`'s schema, sealed. `fridge sync` loads the newest one, then
  applies segments it does not cover. The CLI reads snapshots but does not
  write them yet.
- Local index: `$FRIDGE_HOME/catalog.sqlite` uses FTS5 and the cgo-free
  `modernc.org/sqlite`. Schema v3 preserves tombstones and scoped pending
  deletions across snapshot replacement. Tombstoned IDs stay deleted even
  when their original segment arrives later. `fridge verify --sync` runs sync
  before resolving a reference or listing objects.
- Payloads: `_sealed/<sha[:2]>/<sha>.cold`, named by the archive's sha256 and
  checked for size and sha256 after upload. Freezing hashes the source first
  and reuses content only for the same class and retention type. An expiring
  match must cover the full requested duration from now. An incompatible
  same-name request fails with a conflict.
  Plain-era `<namespace>/<yyyy>/<mm>/<name>.cold` objects and
  `_sealed/dicts/<sha>.zdict` dictionaries are read, never written.
- Member thaw reads the footer, key header and index, then only the member's
  byte range. Over streaming remotes like Drive, a sealed member whose offset
  and wrapped key are already in the local catalog streams its byte range
  directly, reusing the locally cached Drive file ID across restarts and
  falling back to a fresh path lookup if a cached ID is stale.
- Table parts: zstd Parquet written by `parquet-go`, recorded as
  `kind=table_part`, `namespace=<table>`, `name=<partition>__<part>`, with
  `cold`'s meta (`table`, `partition`, `part_name`, `rows`, `row_groups`,
  `columns`, `compression`, `input_kind`). `cold` writes plain parts to
  `_tables/<table>/<partition>/<part>.parquet` and refuses tables on sealed
  hosts. Fridge seals every part as one age envelope of the Parquet file at
  `_sealed/tables/<sha[:2]>/<sha>.parquet`, where `sha256` is the sealed file's
  hash and `content_sha256` the Parquet file's, so table names stay out of
  Drive paths. `cold` lists these parts but cannot query them until it opens
  the envelope before DuckDB.
- `fridge query SQL` accepts read-only SQL, thaws the needed parts into
  `$FRIDGE_HOME/tables/<content_sha256>.parquet` (checked against
  `content_sha256`), and runs the external `duckdb` CLI with one view per table
  and its `_` alias (`rl/steps` and `rl_steps`). Without `duckdb` on `PATH` or
  in `FRIDGE_DUCKDB` it fails with `duckdb_missing`. The binary stays
  `CGO_ENABLED=0`; DuckDB is never linked in.

Freezing uses klauspost's pure-Go zstd. `--compression fast|default|better|best`
selects the encoder level. Omitting it keeps `SpeedBestCompression`. All four
levels use the same archive format.

Blocks are a layout inside one Drive file, not separate objects. A full thaw is
one streamed download; a member read is two ranged reads (key header and the
member's contiguous range) whatever its block count. Position is bound into
each block's nonce and the last block is flagged, so reordering, duplication and
truncation fail authentication. Integrity has three layers: archive sha256
checked against Drive after upload and after download, a Poly1305 tag per
block, and a sha256 per member's plaintext. A bad block fails only that block.

## Onboarding

1. `/account#fridge` shows one install line per OS. It downloads the binary and
   runs `fridge enroll`. Binaries are GitHub release assets with a `SHA256SUMS`
   file, built by `.github/workflows/fridge-release.yml` on `fridge-v*` tags.
2. `fridge enroll` creates the machine's age keypair, registers it, and opens the
   browser to an approval page showing the machine name and key fingerprint.
   Approval issues a node token stored hashed in `fridge_nodes`.
3. First machine of a member: the CLI runs Google's installed-app OAuth flow
   with PKCE and a loopback redirect, using the Cozy Fridge OAuth client with the
   `drive.file` scope, published to production. It creates the owner identity
   and a recovery kit, and stores the refresh token locally.
4. Later machines: an enrolled online machine of the same owner seals the
   refresh token and owner identity to the new machine's public key and posts
   them through the control plane, which stores only ciphertext until pickup.
   Without an online enrolled machine, the new machine falls back to step 3.
5. `fridge doctor` must pass: Drive reachable, identity loaded, catalog synced.

`drive.file` only sees files created by the same OAuth client, so every machine
of a member must use the same client and token family. Freezers created by
`cold` with another client are read through that client's existing token on the
machine that holds it, then re-frozen.

## Replicas

| Class | Frozen copies | Examples |
| --- | --- | --- |
| `regenerable` | 1 | match videos, runner output |
| `cited` | 1, or 2 by choice | pro demos, training archives |
| `irreplaceable` | 2, the second in another Google account the member owns | photo decisions, game saves, owned disc images |

The second copy is a copy grant to the member's own second account, so it uses
the relay path. `durable_at` is set only when every required replica is
verified.

## Data model (Postgres, service role only)

| Table | Columns |
| --- | --- |
| `fridge_enrollments` | id, name, platform, age_public_key, fingerprint, poll_token_hash, state (`pending`, `approved`, `denied`), owner_user_id and node_id once approved, expires_at, token_issued_at |
| `fridge_nodes` | id, owner_user_id, name, platform, fingerprint, token_hash, age_public_key, drive_account_id, has_drive, version, approved_at, approved_by_node_id, approval_witness, revoked_at, last_seen_at |
| `fridge_handoffs` | node_id, sealed_payload, created_at, picked_up_at, expires_at |
| `fridge_drive_accounts` | id, owner_user_id, label, upload_bytes_24h, cooldown_until |
| `fridge_objects` | sha256, owner_user_id, kind, class, label, size, packed, wrapped_key, archive_sha256, replicas_required, replicas_verified, durable_at, hot_until, pinned, revision |
| `fridge_object_replicas` | owner_user_id, sha256, drive_account_id, verified_at |
| `fridge_grants` | id, object_or_collection, owner_user_id, grantee_user_id, mode (`read` or `copy`), byte_budget, expires_at, created_by_session, revoked_at |
| `fridge_key_grants` | grant_id, object sha256, grantee key, wrapped_data_key |
| `fridge_intents` | id, owner_user_id, action (`thaw`, `pin`, `grant`), target, proposed_by (`agent` or `browser`), state, decided_at |
| `fridge_tasks` | id, kind (`thaw`, `freeze`, `send`, `receive`, `replicate`, `handoff`), sha256, owner, params, eligible_node_ids, lease_node, lease_until, attempts, max_attempts, state (`queued`, `running`, `done`, `failed`), result, code |
| `fridge_transfers` | grant_id, sha256, chunk_count, chunks_acked, state |
| `fridge_owner_settings` | owner_user_id, auto_approve_tailnet, cache_ttl_hours |
| `fridge_library` | id, owner_user_id, object_sha256, label, kind, entry, member_count, bytes, published_at |
| `fridge_library_members` | library_id, path, size, sha256, content_type |
| `fridge_cache_items` | item_id, owner_user_id, library_id, path, size, sha256, state, bytes_ready, pinned, task_id, last_access_at, expires_at |

`kind` (`archive`, `table`) and `class` are enums. `label` matches
`[a-z0-9-]{1,48}` and is set by the member, never taken from a file. The tables
are their own migration family in `projects/commons/backend/fridge/migrations`;
the API reaches them only with the service role.

## Why not the shared compute queue

`compute/queue.py` gives each worker one job at a time by default, and
`compute/api.py` accepts one shared worker token while trusting the job types a
worker reports. Long transfers would block Crowdset, and any worker could claim
any member's jobs. Fridge keeps its own lease table with the same lease and
at-least-once rules, and authenticates each node with its own token.

## Call paths

- **Hot hit.** Browser opens a library member through a content ticket. The API
  checks the ticket and streams the member from the hot cache volume, honoring
  `Range`.
- **Thaw.** On a miss the API reserves cache space and creates a `thaw` task
  eligible only for the owner's nodes. A node claims it, reads only the
  member's blocks from Drive, and uploads the plaintext to the API over HTTPS
  with its node token. The API admits bytes only within the reservation and
  marks the item hot only when the member's sha256 matches the catalog.
- **Freeze.** A browser upload lands in the fridge. A `freeze` task on an owner
  node seals and uploads it, verifies Drive's hash, and reports it. Only
  durable objects are evicted.
- **Copy grant.** The owner's node streams the archive's blocks re-encrypted to
  the grantee into the relay spool in transfer chunks of up to 64 MiB. The
  grantee's node pulls, verifies, freezes into its own Drive and acknowledges
  each chunk. The relay deletes acknowledged chunks, expires abandoned transfers
  and blocks the sender when the spool is full.
- **Read grant (zero-copy).** The owner's node re-wraps the data key to the
  grantee (`fridge_key_grants`) and shares the Drive file with the grantee's
  Google account. Revoking deletes the key grant and the Drive share.

## CLI and control-plane contract

Every route is under `/fridge`, JSON in and out, on the Commons API. Node
routes take `Authorization: Bearer fnode_<token>`; the server stores only its
sha256 and maps it to one node and owner. Browser routes use the Commons
session. Errors are `{"error": {"code": <enum>}}` with no free text; a resumable upload conflict adds an integer `detail`.

| Route | Caller | Body | Answer |
| --- | --- | --- | --- |
| `POST /fridge/enroll` | new machine, no auth, rate limited | `name` (label), `age_public_key`, `platform` (`windows`, `darwin`, `linux`) | `enrollment_id`, `poll_token`, `approve_url`, `fingerprint` |
| `POST /fridge/enroll/{id}/poll` | new machine | `poll_token` | `state` (`pending`, `approved`, `denied`, `expired`); on the first approved poll only, `node_id` and `node_token` |
| `GET /fridge/enrollments/{id}` | browser | | `name`, `platform`, `fingerprint`, `state` |
| `POST /fridge/enrollments/{id}/approve` and `/deny` | browser | | `state` |
| `GET /fridge/node/me` | node | | `node_id`, `owner_drive_ready` (bool), `peers` (`node_id`, `name`, `age_public_key`, `has_drive`, `last_seen_at`) |
| `POST /fridge/node/heartbeat` | node | `has_drive`, `version` | `server_time` |
| `POST /fridge/node/handoffs` | node holding Drive | `to_node_id`, `sealed_payload` (base64 age ciphertext to the target's key) | `handoff_id` |
| `GET /fridge/node/handoffs` | target node | | list of `handoff_id`, `from_node_id`, `sealed_payload` |
| `POST /fridge/node/handoffs/{id}/ack` | target node | | deletes the payload |
| `POST /fridge/node/objects` | node | `sha256`, `kind`, `class`, `label`, `size`, `packed`, `wrapped_key` (base64 key header), `replica` (`drive_account_label`, `verified_sha256`) | `durable` (bool); idempotent on `sha256` |
| `GET /fridge/node/objects?since=<cursor>` | node | | catalog mirror page and next cursor |
| `POST /fridge/node/tasks/claim` | node | `kinds` | one task (`task_id`, `kind`, `sha256`, `lease_until`, `params`) or 204 |
| `POST /fridge/node/tasks/{id}/heartbeat`, `/complete`, `/fail` | lease holder | `result` or `code` | 409 when the lease is lost |

| `GET /fridge/nodes` | browser | | `nodes` (`node_id`, `name`, `platform`, `fingerprint`, `has_drive`, `approved_at`, `last_seen_at`) |
| `POST /fridge/nodes/{id}/revoke` | browser | | 204; clears the token, requeues its leases, drops its handoffs |
| `GET /fridge/grants` | browser | | `grants`: every live read grant this owner has given |
| `POST /fridge/grants/person` | browser | `grantee` (email, username or id), rate limited | `grantee_user_id`, `grantee_name` |
| `POST /fridge/grants/search` | browser | `username` (2 characters or more, any part), rate limited | `people` (`user_id`, `username`, `name`), up to 6; never an email, and accounts whose username came from their email are left out |
| `PUT /fridge/grants` | browser | `grantee_user_id`, `shared`, `library_ids` (up to 100; leave out with `shared` false to remove everything) | `grants`, as above |

Error codes and statuses: `invalid_request` 422, `unauthenticated` 401,
`forbidden` 403, `not_found` 404, `conflict` 409, `lease_lost` 409,
`replica_mismatch` 409, `expired` 410, `rate_limited` 429. Rules the routes
enforce:

- `fingerprint` is the first 16 hex digits of sha256 of the `age1...` public key
  string, in groups of four joined by `-` (`ab12-cd34-ef56-7890`). The CLI
  prints the same value so the member can compare it with the approval page.
- An enrollment expires an hour after `POST /fridge/enroll`; the CLI waits 65 minutes. Enroll allows 10
  requests an hour per client address and 500 pending enrollments in all.
  `approve_url` is `https://cozycommons.dev/account?enrollment=<id>#fridge`.
- Approving an enrollment makes the approving member its owner. Approving it
  again as that member answers `approved`; anyone else gets `conflict`.
- Handoff payloads are at most 16384 base64 characters, at most 8 wait per
  target node, and expire after 24 hours.
- An object's first verified replica fixes its archive sha256; a later replica
  with another hash is `replica_mismatch`. `irreplaceable` needs 2 replicas in
  distinct Drive accounts, the other classes 1. `durable` turns true once.
- The catalog mirror answers `objects` and `next` (a revision number to pass as
  `since`), 200 objects a page.
- A claim takes an optional `?wait_seconds=` (0 to 20). With it, the server
  holds an empty answer until a thaw is queued for that owner or the time is
  up, and the lease starts at 30 seconds. `fridge serve` holds 20 seconds, so it
  starts a thaw as soon as a reader opens a cold member. After a failed claim it
  waits 5 seconds. A thaw requeued by `fail` or by an expired lease wakes nobody
  and is found by the next claim, within about 20 seconds.
- Without `wait_seconds` a claim leases a task for 300 seconds. A heartbeat resets the lease to its
  optional `lease_seconds` (15 to 300, default 300). `fridge serve` beats a
  thaw on claim and every 5 seconds with 30, so a thaw whose machine stops is
  claimable by another within about 30 seconds. `fail`
  requeues it until its fifth attempt, then marks it failed; an expired lease
  counts as an attempt. `complete` takes `result`, an object of at most 16
  integer fields. Answers are `state` and `lease_until`.

Approving an enrollment of a member who already has a node with Drive creates
a `handoff` task eligible for that member's Drive nodes. The sealed handoff
payload is an age envelope of JSON `{"drive_token": <oauth2 token>,
"drive_client": {"id", "secret"}, "owner_identity": <age identity>}` and
never reaches the server in plaintext. The `handoff` task's `params` is
`{"to_node_id"}`; the sending node reads the target's key from `peers` in
`GET /fridge/node/me`. The payload may also carry `drive_root` and
`drive_root_folder_id` when the freezer is not the default `coldstore` folder.
`GET /fridge/node/handoffs` answers a JSON list (a `{"handoffs": [...]}` object
is also accepted).

Node files live in `$FRIDGE_HOME` (default `~/.fridge`), all mode 0600:
`machine.txt` (this machine's age key, the enrollment key), `identity.txt` (the
owner identity), `drive.json` (OAuth client, token, freezer root) and
`node.json` (server, node id, node token; created once, never rewritten).

Node-side storage is a `remote.Remote` (`projects/fridge/internal/remote`):
`Put`, `Open` (ranged `io.ReaderAt`), `Stat` (size and sha256), `List` by
prefix. The Drive backend and a local directory backend for tests both satisfy
it. The freezer layout matches `cold`: `_catalog/segments`, `_sealed/...`,
`_tables/...`.

## Library, hot cache and auto-approve contract (phase 3)

The owner publishes an object to the **library**. Publishing sends the
object's member list (paths, sizes, member sha256, content types) to Commons
in plaintext; unpublished objects stay invisible to the server beyond the
existing object row. A browser opens a published member; Commons serves it
from the **hot cache** or asks one of the owner's nodes to thaw it. The cache
holds plaintext.

### Library and cache routes

| Route | Caller | Body | Answer |
| --- | --- | --- | --- |
| `POST /fridge/node/library` | node | `object_sha256`, `label`, `kind` (`media`, `site`, `game`), `entry` (member path or empty), `members` (`path`, `size`, `sha256`, `content_type`; at most 20000), optional `app` and `share_like` (a `library_id` this owner published for the same `app`) | `library_id`; idempotent on `object_sha256` per owner, a repeat replaces label, kind and entry. `share_like` copies that library's live read grants, end dates included; it never adds anyone else or changes a grant the new library already has |
| `GET /fridge/node/shares` | node | | `people` (`username`, `name`, `until`, `opens_everything` for the owner's own test account, `can_open` by grants), `things` (`name`, `title`, `group`, `shareable`, optional `note`), `recent` (`at`, `username`, `shared`, `thing`, `machine`; `machine` is null for the browser). Never an email |
| `PUT /fridge/node/shares` | node | `username`, `shared`, `things` (names or groups, up to 50) or `everything` when unsharing, `dry_run` | `changed`, `unchanged`, `can_open`, `until`, `opens_everything`, `notes`; 403 `person_not_added`, also for unknown usernames; 404 `unknown_thing`; 409 `own_copy_only` |
| `DELETE /fridge/node/library/{library_id}` | node | | 204; evicts its cache items |
| `GET /fridge/library` | browser | | `items` (`library_id`, `label`, `kind`, `entry`, `member_count`, `bytes`, `published_at`) |
| `GET /fridge/library/{library_id}/members?cursor=` | browser | | `members` (`path`, `size`, `content_type`, `state`: `cold`, `queued`, `filling`, `hot`, `pinned` bool) and `next`, 500 a page |
| `GET /fridge/library/{library_id}/sidecar?path=` | browser | | `path`, `text` for UTF-8 `vod.json`/`.vtt` (up to 256 KiB) or `screening.json`/`catalog.json` (up to 2 MiB); emits `ETag` (member sha256) with `If-None-Match` -> `304`, `Cache-Control: private, no-cache`, `Vary: Authorization, Accept-Encoding`, and gzip compression when `Accept-Encoding: gzip` is sent; returns 503 `thawing` immediately while cold |
| `POST /fridge/library/{library_id}/ticket` | browser | | `base_url` (`<content origin>/fridge/c/<ticket>/`), `expires_at` |
| `POST /fridge/library/{library_id}/warm` | browser | `paths` (at most 200) | `items` (`path`, `state`, `bytes_ready`, `size`, and `queue_position` for an unfinished thaw: 0 while a node works on it, 1 when it is next in the owner's line); reserves and queues thaws without opening |
| `GET /fridge/cache` | browser | | `used_bytes`, `small_hot_bytes` and `bulk_bytes` (hot items up to and over 4 MiB), `reserved_bytes`, `cap_bytes`, `pinned_bytes`, `items` (`item_id`, `library_id`, `path`, `size`, `state`, `pinned`, `last_access_at`, `expires_at`) |
| `POST /fridge/cache/{item_id}/pin`, `/unpin` | browser | | `pinned` |
| `DELETE /fridge/cache/{item_id}` | browser | | 204 |
| `GET`, `HEAD /fridge/c/{ticket}/{path}` | anyone holding the ticket | | the member's bytes (or headers only on `HEAD`); see serving rules |
| `PUT /fridge/node/cache/{item_id}` | lease holder of the item's thaw task | raw bytes, `Content-Range: bytes a-b/total` | `bytes_ready`, `state` |
| `GET /fridge/settings`, `PUT /fridge/settings` | browser | `auto_approve_tailnet` (bool, default true), `cache_ttl_hours` (1..720, default 168) | the settings |

Rules:

- An item is one member of one library entry. `item_id` is the first 32 hex
  digits of sha256 of `library_id`, a NUL byte and the member path.
- **Reservation before write.** Opening or warming a `cold` member reserves its
  full size inside a transaction serialized on the cache (Postgres advisory
  lock). If used plus reserved bytes would exceed `FRIDGE_CACHE_MAX_BYTES`
  (default 8 GiB to leave filesystem headroom on the 10 GiB volume), the server evicts unpinned `hot` items in least recently
  accessed order until it fits; if pinned, filling and queued items still do
  not fit, it answers 507 `cache_full`. A member larger than
  `FRIDGE_CACHE_MAX_ITEM_BYTES` (default 4 GiB) is 413 `too_large`. Pinned
  items may hold at most half the cap; a pin past that is 507 `pin_limit`.
- **Small files stay hot.** The most recently used unpinned items of 4 MiB or
  less, up to a fifth of the cap in all, are evicted only after everything else.
  Reading a large library cannot push out posters, subtitles and manifests.
  They still give way before a thaw is refused, and the TTL still applies. The
  unit is a whole file, so the start of a long video has no protection of its own.
- **Member share.** Queued, filling and pinned items cannot be evicted, so
  each member may hold at most half the cap in them. A reservation past that
  is 507 `cache_full` and a pin past it is 507 `pin_limit`, so one member's
  stalled thaws or pins always leave the other half for everyone else. Hot
  unpinned items do not count: one member may still fill the whole cap with
  them while nobody else needs the room.
- **TTL.** Each access sets `expires_at` to now plus `cache_ttl_hours`. A sweep
  at most every 5 minutes, and every reservation, deletes expired unpinned
  items. Pinned items never expire.
- **Thaw task.** A reservation creates a `thaw` task with `sha256` = the
  object and `params` `{"item_id", "path", "size", "offset"}`, eligible only
  for the owner's nodes with `has_drive`. One task per item. The node reads only
  the blocks covering the member and uploads in order.
- **Upload.** Chunks are at most 64 MiB and must start at `bytes_ready`.
  `fridge serve` sends 256 KiB first and then as much as is already ready, up to
  16 MiB, so playback starts on the first piece. Anything else is 409
  `conflict` with `bytes_ready` in the error body's
  `detail` integer, so the node resumes there. Writes past the item's size are
  `invalid_request`. The final chunk makes the server compare the member
  sha256 with the library row: a match sets `hot`; a mismatch deletes the bytes,
  returns the item to `cold` and answers 409 `replica_mismatch`. The node then
  completes or fails the task.
- **Serving.** A ticket is an HMAC (`FRIDGE_TICKET_SECRET`) over owner,
  `library_id` and expiry, valid 12 hours, URL-safe base64. `GET` and `HEAD`
  on `/fridge/c/...` answer `hot` members with `Range` support (206) and
  `ETag` = member sha256; `HEAD` returns all normal headers with an empty body
  and does not record `bytes_served`. Non-range requests with a matching
  `If-None-Match` return `304 Not Modified` without opening the cached file.
  For a `filling` member it streams the ready bytes and waits for more, up to
  30 seconds without progress; a `Range` start beyond `bytes_ready` waits the
  same way. A `cold` member requested through a ticket is reserved and queued
  as if warmed, and the request waits the same way. When the wait ends it is
  503 `thawing` with `Retry-After: 5`. Waiting requests hold no worker thread.
  A process holds at most 64; one member may take more than 16 only while more
  than 16 places are free. Past that the answer is the same 503, at once. File and
  database work has its own `FRIDGE_THREAD_LIMIT` threads (12), so a slow disk
  cannot hold up other routes. Passing `?download=1` forces
  `Content-Disposition: attachment` with the UTF-8 encoded filename on both
  origins while preserving `Range` and `ETag` behavior. Owned `200 OK`
  `image/*` responses (without `?download=1`) send
  `Cache-Control: private, max-age=3600`; all other content responses, shared
  libraries, and error responses (`403`/`404`/`410`/`416`/`503`) keep
  `Cache-Control: private, no-store`. Every answer has
  `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`.
- **Thaw timing.** `GET /fridge/metrics` has `thaw_phases`: `samples`, and the
  `p50` and `p95` of `queue_ms` (until a node claims it), `first_byte_ms` and
  `transfer_ms`. They add up to the thaw time and live in memory, so they start
  empty after a restart and cover only this process.
- **Sidecar metadata.** `GET /fridge/library/{library_id}/sidecar?path=`
  checks authorization, member presence, and the size limit before testing
  `If-None-Match` against `ETag: "<sha256>"` so conditional hits return
  `304 Not Modified` with zero cache opens or disk reads. Owned sidecar text
  uses a bounded in-memory cache (15s TTL, 64 entries) invalidated on eviction
  and unpublish. `GET /fridge/library/{library_id}/sidecar` and
  `GET /fridge/library/{library_id}/members` are gzip-compressed when
  `Accept-Encoding: gzip` is sent; `/fridge/c/...` binary streams are never
  compressed.
- **Content origin.** With `FRIDGE_CONTENT_ORIGIN` set, `/fridge/c/` answers
  only on that host, without cookies or bearer tokens in either direction (the
  same guard as `ARCADE_PLAYER_ORIGIN`), and every other route is absent there.
  Without it, `/fridge/c/` answers on the API origin. There, only `video/*`,
  `audio/*`, `image/png|jpeg|gif|webp|avif`, `application/pdf`, `text/plain` and
  `text/vtt` are served inline, with `Content-Security-Policy: sandbox`;
  every other type is `Content-Disposition: attachment`. A `site` or `game`
  entry opens only when the content origin is set; otherwise the library page
  says so.
- **Volume.** Bytes live under `FRIDGE_CACHE_DIR` (default
  `/var/lib/cozy-fridge-cache`) at `items/<item_id[:2]>/<item_id>`. The DB is
  the source of truth; startup deletes files with no row and resets `filling`
  rows whose file is shorter than `bytes_ready`.
- Error codes added: `cache_full` 507, `pin_limit` 507, `too_large` 413,
  `thawing` 503.

Server details the routes pin down:

- Publishing needs the object reported through `POST /fridge/node/objects`
  first (404 otherwise). The first publish fixes the member list; a repeat
  changes only label, kind and entry, and `entry` must be a member path.
  Member paths are relative `/`-separated paths of at most 1024 bytes with no
  empty, `.` or `..` segment, backslash or control character. Content types are
  lowercase `type/subtype` with an optional `; charset=`.
- Thaw `params.offset` is the item's `bytes_ready` when the task is created,
  0 for a fresh reservation. It is not an archive offset; the node finds the
  member's blocks in its own catalog and resumes from a 409's `detail`.
- A reservation when the owner has no node with `has_drive` is 503
  `unavailable`. An empty member is `hot` at once with no task.
- A `replica_mismatch` keeps the item's task linked. When the node fails it,
  the task requeues as usual, and the next open or warm reuses it instead of
  queueing a second one.
- `used_bytes`, `small_hot_bytes`, `bulk_bytes`, `reserved_bytes` and
  `pinned_bytes` in `GET /fridge/cache` count the caller's own items. `cap_bytes`, eviction and the pin limit are
  for the whole volume.
- `GET /fridge/c/` answers a forged ticket with 403 `forbidden`, an expired one
  with 410 `expired`, and an unknown library or member with 404. `Range` takes
  one range; an unsatisfiable one is 416 with `Content-Range: bytes */<size>`.
  Minting a ticket without `FRIDGE_TICKET_SECRET` is 503 `unavailable`.
- `POST /fridge/node/enrollments/{id}/approve` on an enrollment another member
  already approved is 409 `conflict`; on an expired one, 410.
- Startup returns a `filling` row whose file is shorter than `bytes_ready` to
  `queued` with `bytes_ready` 0, and drops a `hot` row whose file has the wrong
  length.

### `fridge serve` and tailnet-owner auto-approve

`fridge serve` is the long-running node agent. It heartbeats, claims `thaw` and
`handoff` tasks, and listens on the machine's tailnet address only, port 7787.

| Route | Caller | Body | Answer |
| --- | --- | --- | --- |
| `POST http://<tailnet ip>:7787/v1/approve` | a new machine on the tailnet | `enrollment_id`, `age_public_key` | `approved` or an error code |
| `POST /fridge/node/enrollments/{id}/approve` | node | `age_public_key`, `witness` (`tailnet_owner`) | `state`; 403 `forbidden` when the owner turned `auto_approve_tailnet` off or the key differs from the enrollment's |

The serving node approves only when all of these hold. It asks its local
tailscaled to identify the caller's address (`WhoIs`). The caller's login
equals this node's own login, and the caller's node has no tags and is not
shared in. The enrollment is `pending`, and its key equals the key the caller
sent over that connection. The server records `approved_by_node_id` and
`approval_witness` on the new node, and `GET /fridge/nodes` shows them.

`fridge enroll` tries it before printing the browser link. It lists online
peers with the same login from `tailscale status --json`, posts the
enrollment to each one's `:7787` and stops at the first `approved`. Without
Tailscale, or when nobody approves within 10 seconds, it falls back to the
browser link. `fridge add <ssh-host>` runs `fridge enroll --name <ssh-host>`
on that host over SSH, installing the release binary first when missing.

The tailnet route answers `{"state": "approved"}` or `{"error": {"code"}}`
(403 `forbidden` for every refused caller, the control plane's 403 included).
A thaw task completes with `result` `{"bytes": <size>}` and a handoff task with
`{"served": 1}`. An empty member is uploaded as one empty `PUT` with
`Content-Range: bytes */0`.

At start, before claiming anything, and every minute after, `fridge serve` reads
its handoffs. It replaces its Drive login
only when the payload opens with its machine key and carries the same owner
identity it already holds, then acknowledges the handoff either way. When the
stored login differs from the one it started with, it finishes running thaws and
reopens Drive. `fridge drive login` and `fridge drive share` post those handoffs
to every other enrolled machine. When Drive rejects its login, the agent reports
`has_drive` false and claims nothing until Drive answers again, so it does not
spend the attempts of thaws another machine can finish.

Fridge treats a Tailscale login as the ownership witness only together with
an already enrolled node of the same Commons owner. Reachability alone never
approves anything.

### Using Fridge from a project

The storage policy is in [AGENTS.md](../../AGENTS.md#storage-cozy-fridge-first).

- Freeze the files into the owner's Fridge with the `fridge` CLI. Publish a
  library when a page or a game has to read them ([Library CLI](#library-cli)).
- A signed-in page reads through a library ticket
  (`POST /fridge/library/{library_id}/ticket`).
- A hosted game server reads through
  `POST /arcade/external/{service_id}/fridge-ticket`, limited to libraries
  published with `--app <service_id>` ([Hosted game servers](#hosted-game-servers)).
  FarmVille is the reference.
- Pack many small files into chunks of a few MiB with an index. Each cold read
  is one thaw from Google Drive, and a library holds at most 20,000 members.
- Keep only a size-capped cache on the VPS.

### Hosted game servers

A self-hosted Arcade game (`ARCADE_EXTERNAL_GAMES_JSON`) can read a library
without a member's browser. `POST /arcade/external/{service_id}/fridge-ticket`
takes `ticket`, `<base64url payload>.<base64url HMAC-SHA256>` signed with the
service's `sso_secret_env`. The payload is `purpose` (`fridge-ticket`),
`library_id` and `exp`, at most 300 seconds ahead. The answer is `base_url` and
`expires_at`, the same as a browser's library ticket.

- The library's `app` must equal `service_id`, so the owner opts in by
  publishing with `--app <service_id>`. Any other library is 404.
- A bad signature, an expired request, a launch ticket or an unknown service is
  403. A missing Fridge store or ticket secret is 503.
- The ticket reads that one library for 12 hours. The server renews it before
  then. Unpublishing the library ends access at once.
- The game's players never receive the ticket. The game server caches what it
  reads under its own size cap and checks each file's hash.

### Library CLI

- `fridge publish <object> [--label] [--kind media|site|game] [--entry PATH]`
  publishes an existing object's members from the local catalog.
  `--share-like REF` (a published object or `library_id`) opens it to the people
  who can open REF now. A node cannot share with anyone new.
- `fridge share PERSON NAME...` and `fridge unshare PERSON NAME...|--all` change
  what one person can open, by username. `--dry-run` only reports. The person
  must have live access, or have lost their last access through a machine;
  removing them in the browser closes them to machines (`person_not_added`). A
  machine's grant ends no later than the person's longest access. Each grant
  records the machine that made or removed it.
- `fridge share list` shows people, the names to use and the last 20 changes.
- `fridge freeze ... --publish` does both. Both commands reject expiring
  objects with `publish_ttl` (exit 64).
- `fridge unpublish <object>` uses the `library_id` recorded locally when this
  machine published it; `fridge unpublish <library_id>` works from any node.
- `object_sha256` is the catalog record's `content_sha256` (the digest of
  member paths, sizes and sha256s), the same identity `POST /fridge/node/objects`
  uses as `sha256`. A `thaw` task's `sha256` may be either it or the archive
  sha256; the node resolves both.

## Invariants

1. The control plane is the source of truth; every tier holds copies. Nothing
   leaves the fridge until `durable_at` is set by verified Drive hashes for all
   required replicas.
2. Objects are immutable and named by sha256. Duplicate admissions are no-ops.
3. A task is claimable only by a node whose token maps server-side to an
   eligible owner. Nodes cannot widen their own eligibility.
4. No agent action has an effect without a browser approval. MCP tools return
   only enum, integer, timestamp, sha256 and validated label fields; a test
   feeds hostile names through every tool and asserts they never appear.
5. Hard size limits: per-object maximum, per-owner reservation before any
   write, LRU eviction of expired unpinned durable objects, and refusal with
   507 when that is not enough. The fridge and spool live on their own
   fixed-size volume.
6. Permanent and `irreplaceable` objects have no CLI delete path. Only
   `regenerable` or `cited` objects frozen with an explicit `--ttl` (recorded as
   `meta.fridge.expires_at`) are eligible for `fridge prune --apply`. It skips
   locally published objects, uploads and verifies a sealed tombstone segment,
   then queues unreferenced payloads in `pending_gc`. Collection defaults to
   immediate. `--gc-grace` sets a durable delay for new tombstones. Each apply
   retries eligible failures, checks canonical paths and counts references
   across all kinds, including dictionaries. Drive deletion requires a unique
   file ID with matching size and SHA-256. Missing files reclaim zero bytes.
   `expired_bytes` counts logical objects, `reclaimed_bytes` counts removed
   blobs and `pending_bytes` counts queued bytes in scope.
7. Any content kind may be granted, disc images and saves included. A grant
   is always the owner's own action in the browser.
8. Hot files carry `X-Content-Type-Options: nosniff`. Members whose content
   type can run script (HTML, SVG, JS, XML) are served only on the content
   origin, which carries no Commons credentials. On the API origin, only
   allowlisted media types are served inline, with
   `Content-Security-Policy: sandbox`; anything else is `attachment`.
9. The hot cache holds plaintext the owner chose to publish. It lives on its
   own fixed-size volume and is readable by VPS administrators.

## Open questions to verify before the matching phase

- Zero-copy reads: a grantee node with the `drive.file` scope may not be able
  to open a file another account shared with it. If not, the choices are a
  restricted Drive scope on grantee nodes, or the owner's node serving the read
  through the relay.
- Whether server-side Drive copies count toward the 750 GiB daily upload limit.
- VPS disk size and monthly egress, which set the fridge and spool caps.

## Phases

1. **CLI core.** Go module with both archive formats, keys, and `pack`,
   `unpack` and `inspect`. Done when Go reads archives `cold` wrote and `cold`
   reads archives Go wrote. Delivered with `projects/fridge/testdata/cold`
   fixtures in the tests; the reverse direction was checked by hand with `cold`.
2. **Catalog, Drive and enrollment.** Sealed catalog segments, `freeze` and
   `thaw`, Drive v3 backend, `fridge enroll`, `fridge_nodes`,
   handoffs, `/account#fridge`, `fridge doctor`, and release binaries. Done when
   a fresh machine reaches a passing doctor with one approval click and reads
   the existing freezer.
3. **Owner's own objects in the browser.** Catalog mirror, data plane, thaw and
   freeze tasks, Drive budget ledger, replicas. Done when a browser opens a
   frozen object, a second request is a hot hit, and quota refusals are exact.
4. **Copy grants.** Relay spool, send and receive tasks. Done when a multi-GiB
   object reaches the grantee's Drive while either side restarts mid-transfer.
5. **Read grants.** Key grants and Drive sharing, after the scope question.
6. **Agent proposals.** MCP tools and the approval queue on `/account#fridge`.
