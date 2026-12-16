# Cozy Cache implementation

## Components and placement

| Component | Where | Holds | Placement reason |
| --- | --- | --- | --- |
| Control plane | `projects/commons/backend/cozy_cache/` in the shared API | Catalog mirror, grants, intents, node registry, leases, Drive budget | Cross-member grants and Commons accounts need shared Postgres |
| Data plane | `cozy-cache` VPS service with its own fixed-size volume | Hot tier files, relay spool | Persistent host storage; keeps bulk I/O out of the API process |
| Node agent | `cold` on each enrolled machine | Drive refresh token, owner age identity | Only place plaintext and Drive credentials exist |
| Cold tier | Each member's Google Drive | Sealed `COLDAR02` archives, sealed catalog segments | Cheap permanent storage |

The data plane holds no Drive token and no age identity. It stores and serves
ciphertext for transfers, and plaintext only for the owner's own hot copies.

## Why not the shared compute queue

`compute/queue.py` allows one running job across every project and worker, and
`compute/api.py` accepts one shared worker token while trusting the job types a
worker reports. Long transfers would block Crowdset, and any worker could claim
any member's jobs. Cozy Cache keeps its own lease table with the same lease and
at-least-once rules, and authenticates each node with its own token.

## Data model (Postgres, service role only)

| Table | Columns |
| --- | --- |
| `cache_nodes` | id, owner_user_id, name, token_hash, age_public_key, drive_account_id, approved_at, revoked_at, last_seen_at |
| `cache_drive_accounts` | id, owner_user_id, label, upload_bytes_24h, cooldown_until |
| `cache_objects` | sha256 (archive), owner_user_id, kind, label, size, packed, durable_at, hot_until, pinned, drive_account_id |
| `cache_grants` | id, object_or_collection, owner_user_id, grantee_user_id, mode (`read` or `copy`), byte_budget, expires_at, created_by_session, revoked_at |
| `cache_key_grants` | grant_id, object sha256, grantee node or member key, wrapped_data_key |
| `cache_intents` | id, owner_user_id, action (`warm`, `pin`, `grant`), target, proposed_by (`agent` or `browser`), state, decided_at |
| `cache_tasks` | id, kind (`thaw`, `freeze`, `send`, `receive`), object, owner, eligible_node_ids, lease_node, lease_until, attempts, state |
| `cache_transfers` | grant_id, sha256, chunk_count, chunks_acked, state |

`kind` is an enum. `label` matches `[a-z0-9-]{1,48}` and is set by the member,
never taken from a file. The node's `cold` catalog stays the owner's full
catalog, sealed on Drive; the control plane mirrors only these fields.

## Call paths

- **Hot hit.** Browser calls `GET /cache/objects/{sha}`. The API checks the
  owner or a live read grant and answers with an internal redirect that the
  data plane's web server serves from disk. No bytes pass through Python.
- **Thaw.** On a miss the API reserves hot-tier space, then creates a `thaw`
  task eligible only for the owner's nodes. A node claims it, runs `cold get`,
  and uploads the bytes to the data plane over the tailnet. The data plane
  admits the upload only if the sha256 matches and the reservation covers it.
- **Freeze.** A browser upload lands in the hot tier. A `freeze` task on one of
  the owner's nodes runs `cold put`, verifies the Drive copy, and reports it
  durable. Only durable objects can be evicted.
- **Copy grant.** The owner's node fetches the object, encrypts it to the
  grantee's public key, and PUTs chunks to the relay spool. The grantee's node
  pulls chunks, decrypts, verifies the sha256, runs `cold put` into its own
  Drive and acknowledges each chunk. The relay deletes acknowledged chunks and
  blocks the sender when the spool is full.
- **Read grant (zero-copy).** The owner's node wraps the archive's data key to
  the grantee's public key (`cache_key_grants`) and shares the Drive file with
  the grantee's Google account. The grantee's node reads ciphertext directly
  and decrypts locally. Revoking deletes the key grant and the Drive share.

## Invariants

1. The control plane is the source of truth; every tier holds copies. Nothing
   is evicted from the hot tier until `durable_at` is set by a verified Drive
   hash.
2. Objects are immutable and named by sha256. Two nodes fetching the same
   object produce identical bytes; the second admission is a no-op.
3. A task is claimable only by a node whose token maps server-side to an
   eligible owner. Nodes cannot widen their own eligibility.
4. No agent action has an effect without a browser approval. MCP tools return
   only enum, integer, timestamp, sha256 and validated label fields; a test
   feeds hostile names through every tool and asserts they never appear.
5. Hard size limits: per-object maximum, per-owner reservation before any
   write, LRU eviction of expired unpinned durable objects, and refusal with
   507 when that is not enough. The hot tier and spool live on their own
   fixed-size volume, so a bug fills only that volume.
6. Disc images and saves are rejected as grant targets by the server.
7. Hot files are served from a separate origin with
   `Content-Disposition: attachment` and `X-Content-Type-Options: nosniff`.

## Open questions to verify before building the matching phase

- Zero-copy reads: a grantee node with the `drive.file` scope may not be able
  to open a file another account shared with it. If not, the choices are a
  restricted Drive scope on grantee nodes, or the owner's node serving the read
  through the relay, which keeps one stored copy but uses the owner's bandwidth.
- Whether server-side Drive copies count toward the 750 GiB daily upload limit.
- VPS disk size and monthly egress, which set the hot-tier and spool caps.
- Whether `cold` moves into this repository as the node agent, so the sealed
  format has one implementation next to the control plane.

## Phases

1. **Nodes and keys.** `cache_nodes`, enrollment by approved short code, per-node
   tokens, `/account#cache`. Done when a machine enrolls, appears with its
   public key, and a revoked token gets 401.
2. **Owner's own objects.** Catalog mirror, data plane with capped volume,
   thaw and freeze tasks, Drive budget ledger. Done when a browser opens a
   cold object, a second request is a hot hit, and quota refusals are exact.
3. **Copy grants.** Relay spool, send and receive tasks, chunk acknowledgments.
   Done when a multi-GiB object reaches the grantee's Drive while either side
   restarts mid-transfer.
4. **Read grants.** Key grants and Drive sharing, after the scope question is
   answered.
5. **Agent proposals.** MCP tools and the approval queue on `/account#cache`.
