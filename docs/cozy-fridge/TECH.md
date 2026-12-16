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
  8 MiB plaintext blocks; each block is one zstd level 9 frame sealed as
  `u32le(len) ciphertext` with nonce `u64le(member offset) u32le(block)` and AAD
  `COLDAR02` plus a final-block flag. The index is sealed with nonce
  `(index_offset, 0)`.
- Catalog segments, snapshots and dictionaries are whole-file age envelopes.

New in Fridge: each catalog record also carries the archive's wrapped data key,
so a damaged key header does not lose the archive and grants can re-wrap the
key without reading the archive. It lives in `meta.fridge.wrapped_key`
(base64 age ciphertext) next to `meta.fridge.class`, because `cold` keeps only
its own top-level record fields and would drop new ones in a snapshot.

## Catalog and tables

The CLI writes the record shapes `cold` writes, so one freezer serves both
tools. `cold` reads a Go-written freezer (`sync`, full and member `get`,
`verify --full`), and Go reads `projects/fridge/testdata/coldfreezer`, a
freezer `cold` wrote.

- Segments: `_catalog/segments/<stamp>-<host>-<hex8>.jsonl`, one JSON record
  per line (`op` `object` or `item`), sealed as one age envelope. Plain-era
  segments are read as they are.
- Snapshots: `_catalog/snapshot-<stamp>-<host>.sqlite.zst`, a zstd SQLite
  database in `cold`'s schema, sealed. `fridge sync` loads the newest one, then
  applies segments it does not cover. The CLI reads snapshots but does not
  write them yet.
- Local index: `$FRIDGE_HOME/catalog.sqlite` in `cold`'s schema with FTS5,
  through the cgo-free `modernc.org/sqlite`.
- Payloads: `_sealed/<sha[:2]>/<sha>.cold`, named by the archive's sha256 and
  checked for size and sha256 after upload. Freezing hashes the source first
  and returns the existing object when its content digest is already frozen.
  Plain-era `<namespace>/<yyyy>/<mm>/<name>.cold` objects and
  `_sealed/dicts/<sha>.zdict` dictionaries are read, never written.
- Member thaw reads the footer, key header and index, then only the member's
  byte range.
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

Compression uses klauspost's pure-Go zstd at `SpeedBestCompression`. On Python's
standard library (32.9 MB, 2026-12-16) it packed to 37.8% against 37.6% for C
zstd level 9 through `cold`, in 9.3 s against 3.8 s on one core; the faster
`SpeedBetterCompression` level packed to 39.4%. Sealed blocks are compressed one
at a time today; spreading blocks across cores is the speed fix, not a lower
level.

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
| `fridge_nodes` | id, owner_user_id, name, platform, fingerprint, token_hash, age_public_key, drive_account_id, has_drive, version, approved_at, revoked_at, last_seen_at |
| `fridge_handoffs` | node_id, sealed_payload, created_at, picked_up_at, expires_at |
| `fridge_drive_accounts` | id, owner_user_id, label, upload_bytes_24h, cooldown_until |
| `fridge_objects` | sha256, owner_user_id, kind, class, label, size, packed, wrapped_key, archive_sha256, replicas_required, replicas_verified, durable_at, hot_until, pinned, revision |
| `fridge_object_replicas` | owner_user_id, sha256, drive_account_id, verified_at |
| `fridge_grants` | id, object_or_collection, owner_user_id, grantee_user_id, mode (`read` or `copy`), byte_budget, expires_at, created_by_session, revoked_at |
| `fridge_key_grants` | grant_id, object sha256, grantee key, wrapped_data_key |
| `fridge_intents` | id, owner_user_id, action (`thaw`, `pin`, `grant`), target, proposed_by (`agent` or `browser`), state, decided_at |
| `fridge_tasks` | id, kind (`thaw`, `freeze`, `send`, `receive`, `replicate`, `handoff`), sha256, owner, params, eligible_node_ids, lease_node, lease_until, attempts, max_attempts, state (`queued`, `running`, `done`, `failed`), result, code |
| `fridge_transfers` | grant_id, sha256, chunk_count, chunks_acked, state |

`kind` (`archive`, `table`) and `class` are enums. `label` matches
`[a-z0-9-]{1,48}` and is set by the member, never taken from a file. The tables
are their own migration family in `projects/commons/backend/fridge/migrations`;
the API reaches them only with the service role.

## Why not the shared compute queue

`compute/queue.py` allows one running job across every project and worker, and
`compute/api.py` accepts one shared worker token while trusting the job types a
worker reports. Long transfers would block Crowdset, and any worker could claim
any member's jobs. Fridge keeps its own lease table with the same lease and
at-least-once rules, and authenticates each node with its own token.

## Call paths

- **Hot hit.** Browser calls `GET /fridge/objects/{sha}`. The API checks the
  owner or a live read grant and answers with an internal redirect that the
  data plane's web server serves from disk.
- **Thaw.** On a miss the API reserves fridge space and creates a `thaw` task
  eligible only for the owner's nodes. A node claims it, reads the archive from
  Drive, and uploads it to the data plane over the tailnet. The data plane
  admits it only if the sha256 matches and the reservation covers it.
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
session. Errors are `{"error": {"code": <enum>}}` with no free text.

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
- A claim leases a task for 300 seconds and a heartbeat extends it. `fail`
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
6. The CLI has no delete command for frozen objects.
7. Disc images and saves are rejected as grant targets by the server.
8. Hot files are served from a separate origin with
   `Content-Disposition: attachment` and `X-Content-Type-Options: nosniff`.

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
