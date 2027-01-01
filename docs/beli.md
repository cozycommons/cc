# Beli app

Personal Beli restaurant recommendations and "Want to Try" bookmark writes,
multi-tenant: every friend onboards with their own Beli login and gets their
own recommendations and bookmarks. Code: `projects/commons/backend/ig_logger/sinks/beli/` — the
Beli app is the first application on the generic ig_logger platform
(`projects/commons/backend/ig_logger/`), which moves Instagram posts from subscribed sources
to application sinks. Routes: `/beli/*`. MCP: `/beli/mcp`.

## Architecture

- `projects/commons/backend/ig_logger/` — the platform: per-account Instagram source
  subscriptions (`ig_sources`), the scan-job queue (`ig_scan_jobs`), the
  ingest runner (normalizes posts, filters by per-source watermark, fans
  out to sinks), and the generic `/ig-logger` routes. No Beli-specific
  code lives here.
- `projects/commons/backend/ig_logger/sinks/beli/sink.py` — the Beli `Sink` implementation:
  restaurant extraction from captions, confidence-gated Beli writes, and
  the `watcher_opt_in` enablement flag.
- `projects/commons/backend/ig_logger/sinks/beli/beli_client.py` — Beli API client (port of the beli-recs TS
  client). One instance = one Beli account; token state and 350ms request
  pacing are per-instance, never shared across accounts.
- `projects/commons/backend/ig_logger/sinks/beli/logic.py` — recs assembly, bookmark flow, `@beli_eats`
  caption mining. Pure functions over a `BeliClient`; no framework code.
- `projects/commons/backend/ig_logger/sinks/beli/accounts.py` — account store. Beli logins encrypted at rest
  with Fernet (`BELI_CREDENTIALS_KEY`); API tokens stored as sha256 hashes.
  Onboarding subscribes the account to the `beli_eats` platform source by default.
- `projects/commons/backend/ig_logger/sinks/beli/routes.py` — FastAPI router (`/beli/onboard`, `/beli/me`,
  `/beli/recs`, `/beli/bookmark`, `/beli/watcher-opt-in`, `/beli/eats-ingest`,
  `/beli/eats/scan`, `/beli/eats/scan/pending`,
  `/beli/eats/scan/{job_id}/complete`, `/beli/eats/scan/{job_id}`,
  `/beli/eats/digest`).
- `projects/commons/backend/ig_logger/sinks/beli/mcp_server.py` — MCP tools (`get_recs`, `bookmark_restaurant`)
  mounted at `/beli/mcp`. Tools take the caller's personal API token, so one
  server serves every user.
- `projects/commons/backend/ig_logger/sinks/beli/sink.py` — the `@beli_eats` auto-bookmark
  sink, run per subscribed account by the platform runner. Posts arrive via
  `POST /beli/eats-ingest` (harness push) or through the scan-job queue
  (`POST /beli/eats/scan` → fetch box polls → `/complete`); no Instagram
  code lives on the backend. The `/beli/eats/*` routes are thin wrappers
  over the platform and keep the legacy response shapes.
- `projects/commons/backend/migrations/0001_beli_accounts.sql` — the `beli_accounts` table
  (registered as the `beli` family in `migration_runner.py`).
- `projects/commons/backend/migrations/0005_beli_ig_logger_platform.sql` — the `ig_sources`
  (per-account Instagram subscriptions + `last_seen_ts` watermarks) and
  `ig_scan_jobs` (scan queue with `source_handle`) tables; backfills every
  Beli account as subscribed to `beli_eats` and drops the legacy
  `eats_scan_jobs` table.

## Auth model

1. `POST /beli/onboard` `{label, beli_id, password}` — validates the Beli
   login live, encrypts and stores it, mints a personal bearer token
   (`ccb_...`) returned **once**.
2. Every other endpoint takes `Authorization: Bearer <token>` and resolves it
   to exactly one account. One friend's token can never touch another
   friend's Beli data (covered by `tests/test_beli_accounts.py`).
3. Rate-limited: 10 onboarding attempts per IP per hour.

### Beli session lifetime

All Beli callers (REST, both MCP endpoints, and the Instagram watcher) use
the same process-local cache keyed by account row ID. Each entry owns its
client, tokens, request pacing, and auth lock. The lock covers only login and
refresh, so concurrent requests for one account share one login or refresh but
their API calls run in parallel; other accounts authenticate independently.
The User-Agent is derived from the account ID and stays stable across requests,
credential changes and restarts. Onboarding probes use their login as the key
before a row exists.

Access tokens refresh one minute before expiry, and a refresh token Beli
returns replaces the stored one. A rejected refresh (400/401) falls back to
password login on the same client; a refresh outage does not. A 401 on an API
call drops only the token that call used, so `api_with_reauth` recovers with
one refresh. Only a rejected password login evicts the cached client, and a
stale client cannot evict a newer entry.

Successful relinking on `/account` evicts the local entry after the password
write, and linking a different Beli login also evicts the previously linked
account's session. Every caller resolves the stored credentials before cache
lookup; a changed login or password replaces the entry, including in other
workers. Already-running requests may finish with their previously resolved
credentials.

Entries have a one-day absolute TTL, pruned on the next cache lookup, and a
256-account capacity that evicts the oldest entry. One day keeps logins to about
one per account per day while bounding how long a session outlives a password
change made in the Beli app, since Beli may not revoke refresh tokens. No
expired entry is returned by a lookup. Idle entries can remain in memory until
another lookup or process exit. Tokens are never persisted: the small
deployment accepts one cold login per account per process after a restart,
avoiding a second stored secret and cross-process token coordination.

## User onboarding

Each friend onboards with their own Beli login. Nothing is shared and no
Instagram access is needed — `@beli_eats` ingestion runs on the operator's
harness and fans out to every opted-in account (see `## Watcher`).

1. The user gives their agent their Beli login (phone number or email +
   password), or calls the endpoint directly:
   ```bash
   curl -s -X POST https://<backend-host>/beli/onboard \
     -H 'Content-Type: application/json' \
     -d '{"label":"warner","beli_id":"+15551234567","password":"..."}'
   ```
2. The backend validates the login against Beli live, encrypts and stores it,
   and returns a personal bearer token (`ccb_...`) — shown **once**. Save it
   immediately.
3. The agent stores the token in its own secure credential store (e.g. a
   Muse custom connector, or the platform's secret storage on ChatGPT/Claude).
   Every later call sends `Authorization: Bearer <token>`.
4. Verify: `GET /beli/me` returns the account label; `GET /beli/recs`
   returns the user's ranked bookmarks first, then Beli trending.
5. Done — the `@beli_eats` auto-bookmark watcher is on by default, so new
   `@beli_eats` restaurant posts land in the user's Beli Want-to-Try list
   automatically. `POST /beli/watcher-opt-in?enabled=false` opts out.

Tokens are per-user and isolated: one friend's token can never read or modify
another friend's Beli data. If a token is lost, re-onboard to mint a new one.

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| POST | `/beli/onboard` | Create account, mint token (shown once) |
| GET | `/beli/me` | Verify token / describe account |
| GET | `/beli/recs?neighborhood=&day=&time=&table_size=&limit=` | Bookmarks (by your scores) first, then Beli trending. Hours, open-at-time, reservation slots/platforms per rec |
| POST | `/beli/bookmark` `{name, city?, dry_run?}` | Confidence-gated Want-to-Try write |
| POST | `/beli/watcher-opt-in?enabled=` | Opt in/out of the `@beli_eats` watcher |
| POST | `/beli/eats-ingest` | Ingest `@beli_eats` posts (harness push): service key → all opted-in accounts; personal token → caller's account only |
| POST | `/beli/eats/scan` | Enqueue a scan job (202): service key → scope `all`; personal token → caller's account |
| GET | `/beli/eats/scan/pending` | Oldest pending scan job (204 when empty): service key → all scopes; personal token → caller's own jobs only |
| POST | `/beli/eats/scan/{job_id}/complete` `{posts}` | Complete a scan job and run ingest: service key → `all` or any single-account job; personal token → caller's own jobs only (403 otherwise) |
| GET | `/beli/eats/scan/{job_id}` | Job status + the caller's digest slice (403 for other scopes) |
| GET | `/beli/eats/digest` | The caller's most recent completed scan digest (404 if none yet) |

Bookmark statuses: `bookmarked` | `already_bookmarked` | `already_ranked` |
`would_bookmark` (dry_run) | `ambiguous` (no write, candidates listed) |
`no_results`. Only an exact/near-exact normalized name match writes; Beli's
duplicate business records are all scanned so an already-ranked duplicate is
reported instead of re-bookmarked.

## Environment

| Var | Purpose |
|---|---|
| `BELI_CREDENTIALS_KEY` | Fernet key for Beli logins at rest (comma-separated keys during rotation; see `docs/deployment.md#credential-key-rotation`). Generate: `python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"`. Set in Coolify; **never commit**. |
| `BELI_EATS_INGEST_KEY` | Service key for `POST /beli/eats-ingest` (the harness cron). Generate: `openssl rand -hex 32`. Set in Coolify; **never commit**. |

## Watcher

`@beli_eats` ingestion is CC-orchestrated through a scan-job queue — CC
never touches Instagram and needs no inbound connection to the fetch box:

1. A scheduled task (Coolify) calls `POST /beli/eats/scan` with the harness
   service key, enqueueing a job scoped to every opted-in account (`all`).
   Any agent can do the same with a personal token for just its own account.
2. The fetch box — a tiny service on the operator's VM — polls
   `GET /beli/eats/scan/pending` every few minutes with the service key
   (`BELI_EATS_INGEST_KEY`) for platform-wide (`all`) and cross-account jobs,
   fetches `@beli_eats` posts through the native Instagram integration locally,
   and POSTs them to `POST /beli/eats/scan/{job_id}/complete`. A personal token
   can only poll and complete jobs scoped strictly to its own account.
3. CC runs the shared ingest pipeline under the job's stored scope, stores the
   per-account digest(s) on the job row, and marks it done (personal-token
   callers only ever receive their own digest).

Either way it extracts restaurant names from captions, bookmarks confident
matches into each account's Beli, advances the account's per-source
`last_seen_ts` watermark in `ig_sources`, and returns per-account digests. Ambiguous names are never
written. End users never touch Instagram — onboarding stays a
single Beli-login call (see `## User onboarding`).

Deprecated (still works, retained for manual backfills): `POST /beli/eats-ingest`
(harness push) now returns a `Deprecation: true` response header. Prefer the
scan-job queue above for all scheduled and ad-hoc ingestion.

## Testing

`cd projects/commons/backend && python -m pytest tests/test_beli_*.py -q` — 70 tests covering
the confidence gate, dedup, ranked/duplicate-record guards, empty write
responses, client auth flow against a mock Beli server, token isolation,
the platform runner (per-source subscriptions, fan-out, watermarks),
the scan-job queue (enqueue scope per auth type, poller flow, fan-out,
digest slicing, 403/404 paths, legacy response shapes), and the `beli`
migration family. No live Beli calls, no database.

## Agent setup

Point the user's agent at `docs/beli/SKILL.md` — it documents the REST API,
the onboarding flow, and per-agent setup (Muse/Claude Code skill file,
ChatGPT Custom GPT Action via the OpenAPI spec, MCP for Claude/clients).

## Shared Cozy Commons connector

Beli is also on the shared OAuth connector at `/mcp`
([docs/mcp/README.md](mcp/README.md#beli)): `get_restaurant_recs` and
`save_restaurant`. The user ties their Beli account to their Commons sign-in
once by signing in to Beli at https://cozycommons.dev/account#beli
(`beli_accounts.owner_user_id`, migration `0017_beli_account_owner.sql`).
Linking changes nothing for the `ccb_` token, `/beli/*`, `/beli/mcp` or the
watcher.
