# Security

Cozy Commons stores other services' passwords, cookies and session tokens
(Beli, Resy, ESPN, Partiful, Spotify) and acts as its users there. Treat every change
that touches that path as security-critical. For the paved-road checklist when
adding a new connector (or deciding whether to build a standalone Cozy App
instead), see [Adding a third-party connector](connectors.md).

Read this before changing credential storage or entry, account linking, auth or
OAuth, agent tools, SQL functions, grants or migrations, dependencies or
lockfiles, CI workflows, the frontend CSP, background jobs, or any outbound
network call.

## What we defend against

- **A rogue dependency in the API process.** It can read every environment
  variable (the `*_CREDENTIALS_KEY`s, `SUPABASE_SERVICE_KEY`) and patch any
  module. Today the only defense is keeping it out (hash locks, the seven-day
  cooldown); there is no outbound allowlist yet, so it could reach any host.
- **One Commons user acting as another on a third-party service**, through
  account matching, a race, or a partial write.
- **Secrets leaking** into responses, error bodies, logs, agent transcripts or
  exception text.
- **Agents as a leak path.** Agent chats are stored and replayed; a secret typed
  there is a secret disclosed.

Accepted for now: the API holds both the database and the keys, one key per
service covers every user, and rate limits live in one worker's memory. Revisit
a separate credential broker before Commons serves users beyond friends, or
before a provider holds payment methods. Standalone user-facing apps with
isolated state belong on the [Cozy App](apps/COZY-APP.md) runtime (Cloudflare
Workers + per-user SQLite Durable Objects) rather than the shared API process,
so their dependencies and bugs never share a process with `SUPABASE_SERVICE_KEY`
and every `*_CREDENTIALS_KEY`.

## Credentials

- Users enter third-party credentials only on `/account`, which loads as its
  own document under the strict CSP (`projects/commons/web/csp.js` `documentKind`,
  `docs/frontend-csp.md`). Credential forms call only `${api}/account/...`.
  Agents send users to `cozycommons.dev/account#<service>` and never ask for a
  password, cookie, code or token.
- New agent capabilities go on `/mcp` (`projects/commons/backend/cc_mcp`), where the user is the
  OAuth session. Never add a tool that takes a token as a parameter. The
  `/<project>/mcp` servers take `api_token` per call and are legacy; a token
  that reaches an agent transcript counts as leaked and gets retired.
  The rule covers new projects as much as old ones: `/spotify/mcp` shipped
  with `api_token` on every tool and was replaced by OAuth tools on `/mcp`
  (`projects/commons/backend/spotify/agent_tools.py`), because the same token
  also authorized `DELETE /spotify/account`. `test_no_new_legacy_token_mcp_mounts`
  rejects any new `/<project>/mcp` mount in `main.py`.
- An agent holds its own revocable credential (a `ccb_` key on Cozy Chat),
  never a person's Commons Supabase access token. That token acts as the person
  on every Commons service until it expires, and nothing can retire it from an
  agent's environment or transcript.
- On `/mcp`, a tool is callable only if `ProjectAccessMiddleware` registers it
  and `check_access` passes on every call. Hiding a tool from the list is not
  authorization; write tools need `commons:edit` and a linked account.
- Encrypt every stored secret with the project's key through
  `projects/commons/backend/credential_keys.py`. Agent OAuth state stays encrypted under
  `CC_MCP_STORAGE_ENCRYPTION_KEY`. Never log, return or embed a secret in an
  exception message, and never present the agent-supplied `client_name` as
  verified (show `redirect_host` beside it).
- The Apps manager seals its own sign-ins
  (`projects/commons/backend/app_runtime/sessions.py`) with `credential_keys.derived_fernet`,
  keyed from `APPS_MANAGER_CALLER_SECRET`. It stores a hash of the browser's key, never the key.
- Prove ownership with the third-party login itself. Identifiers are printable
  ASCII and only ASCII is case-folded (see `login_key`). Match phone numbers by
  digits.
- Insert a new row unowned, link it through the project's `*_link_account`
  RPC, and refresh an existing row's secrets only after the link, filtered by
  `.eq("owner_user_id", caller)`. When a link also rewrites credentials, tokens
  or settings, do all of it in one RPC, as ESPN's `espn_claim_account_proven`
  does. Beli, Resy and Partiful still refresh in a second write; fold that into
  their RPC when next touched.
- A third-party OAuth connect starts from a signed-in Commons user. The browser
  that finishes it must be the browser that started it. Bind the user's id and
  an independent nonce to single-use state in `connector_auth.OAuthStateStore`.
  Send the nonce only in a short-lived, host-only, Secure, HttpOnly, SameSite=Lax
  cookie. Consume the state and check the cookie in constant time before
  exchanging the code, and send the state's PKCE (S256) verifier with the
  exchange, so a code from a refused callback cannot be redeemed under another
  state. Refused callbacks redirect to `/account` rather than showing the code.
  The provider redirects back without a Commons bearer,
  so a forwarded authorization URL alone must never link an account. See
  Spotify (`projects/commons/backend/spotify/routes.py`, from `/account#spotify`).
  `test_onboard_routes_require_commons_auth_or_legacy_allowlist` enforces
  sign-in on new `/onboard` routes. Stored history belongs to the provider login.
  Reconnecting a different login starts a new row. Rows created before an
  owner was required are not polled.
- Fixture or mock clients run only behind an explicit opt-in
  (`connector_auth.explicit_mock_enabled`, such as `SPOTIFY_USE_MOCK=1`), never
  as the fallback for missing credentials. A deployment that lost its provider
  config would otherwise mint real tokens for anonymous callers against fixture
  data.
- Resolve a token by its unique hash (`connector_auth.resolve_row_by_token`,
  `.eq("token_hash", hash)`), then compare in constant time. Scanning every row
  costs work per account on each request and stops finding tokens past
  PostgREST's row cap.
- A write to an existing row must be conditional on the state the request
  read. Never acquire an unowned row as a side effect of refreshing one.
- A weaker proof never displaces a stronger one; a proven claim can take over
  an unproven one. Takeover retires the old token and expires everything the
  previous holder left pending.
- One-time codes are bound to the Commons user and the normalized phone,
  expire, and are consumed the moment the provider accepts them; the lock is
  never held across the provider call (`reserve_partiful_challenge`).
- Rate-limit credential and token attempts per Commons user and per
  third-party identifier.
- Request validation errors never echo input: `projects/commons/backend/request_validation.py`
  is installed app-wide. Check secret lengths in the route rather than with
  pydantic constraints.
- Never read a credential or token through `CachedSupabaseClient`
  (`app.state.supabase`); a retired token must stop working on the next
  request. `supabase_cache.py` also bypasses the TTL cache automatically for
  `*_accounts`, `*_tokens`, `*_credentials`, `*_secrets`, and `*_oauth*` tables
  so legacy callers cannot serve stale tokens (`test_cached_supabase_never_caches_credential_tables`).
- Rotate a `*_CREDENTIALS_KEY` only by prepending the new key, deploying,
  running `python -m scripts.rotate_credentials`, then removing the old key
  (`docs/deployment.md#credential-key-rotation`).
  Every `*_CREDENTIALS_KEY` must appear in that script's `PROJECTS`
  (`test_rotation_covers_every_credentials_key`): a project it skips stays on
  the old key and locks out every user when that key is removed.

## Session checks

- Check a Supabase session only through `projects/commons/backend/session_auth.py`
  (`test_only_session_auth_calls_supabase_auth_for_a_token`).
- Use `local_user` for a person's own data. It verifies the JWT against cached
  public keys, so requests keep working while Supabase Auth is down. A signed-out
  session keeps working until its token expires, one hour by default. Read roles
  from the database on every request, never from the token.
- Use `live_user` or `confirm_live`, which ask Supabase Auth, where a revoked session
  must stop at once (credentials, device approvals, `/admin`, changing someone else's account)
  or the email must be confirmed. `email_confirmed_at` is not in the JWT.
- Answer 401 only when the token was refused, and 503 when it could not be checked.
- Build backend Supabase clients only with `create_resilient_supabase_client`, or
  `shared_service_client` where `app.state` is out of reach. They use HTTP/1.1 and retry
  a read once when a connection drops (`test_only_supabase_http_builds_raw_clients`).

## Data access, logging and background jobs

- Every backend Supabase client uses the service role, so row-level security
  does not protect anything from the API. Every query returning a user's data
  filters by the caller's id in the API. A new table still gets `enable row
  level security` and `revoke all ... from public, anon, authenticated`, so the
  anon key the frontend ships cannot read it.
- Log identifiers (row ids, HTTP status, hostnames), never request bodies,
  cookies, `Authorization` headers or third-party error bodies; a provider's
  error text can contain the credential that was sent.
- Background jobs (the Instagram watcher, ESPN lineup automation) load only the
  rows they are about to act on, never log decrypted values, and stop acting for
  a row once its owner changes or its token is retired.
- Rows that every user's automation reads, such as the ESPN scoreboard slate
  behind each account's lineup runs, are written only with a dedicated service
  credential (`ESPN_SCOREBOARD_RELAY_TOKEN`), never with a user's account
  token. Otherwise one account holder steers actions taken for everyone else.
  Bound the body, and refuse a timestamp that drives freshness if it is in
  the future: a forged row would otherwise never go stale.
- Public CPU-bound endpoints take a concurrency slot (`fit_slot` in
  `projects/commons/backend/sousvide/routes.py`, shared by the sous vide and roast fits) and
  answer 503 with `Retry-After` when it is taken, so a burst cannot hold every
  API worker.
- The admin SQL tool runs as `commons_analytics_reader` over `analytics.*`
  views (`projects/commons/backend/admin/query.py`). Exposing a new view, function, type or
  operator there is a security change and must not reach a table holding
  `*_enc`, `token_hash` or OAuth state.
- `CORS_EXTRA_ORIGINS` is combined with credentialed CORS: add only Commons
  frontends, never a wildcard. `/revoke` allowing any origin is the one
  deliberate exception (RFC 7009 public clients).

## SQL

- Functions are `security invoker`, `set search_path = ''`, revoked from
  `public, anon, authenticated`, and executable by `service_role` only.
- Grant explicitly every privilege a function relies on, and check it in the
  project's `projects/commons/backend/migrations/*_schema_contract.sql`; do not rely on Supabase
  default privileges.
- Lock every row a function will change in one id-ordered `for update` before
  branching. Validate parameters (no NULL user ids, no empty secrets).
- Never edit a migration that has been applied anywhere, including the shared
  local stack; add the next number. Page credential and token tables by id,
  never by offset.

## Supply chain and CI

- Every Python install uses a hash-locked file with
  `--require-hashes --only-binary=:all:`. Change dependencies in the `.in`
  file, regenerate with `scripts/lock-backend-requirements.sh`, and read the
  lockfile diff for unfamiliar package names.
- Bump `uv-exclude-newer` only to a date at least seven days old. Take a
  younger release only as a reviewed security exception.
- Pin actions by commit SHA.
- Dependabot, secret scanning with push protection, and CodeQL (extended suite)
  are enabled on the repository. CodeQL runs after merge, not on PRs: each push to
  `main` scans the languages it changed, and a weekly run scans them all. Fix
  their findings; never dismiss one without a written reason.
- Dependabot alerts stay on, but its automatic security-fix PRs are off: they
  open as soon as a fix is published, and Dependabot's `cooldown` setting does
  not apply to them, so every one failed the seven-day age check. Instead a
  daily maintainer task opens one `dep-fix-<date>` PR with every fix whose
  patched version is at least seven days old, carries a dated
  `osv-scanner.toml` entry for fixes still waiting, and auto-merges once
  checks pass. It leaves the PR for a human when the lockfile gains a package
  name it did not have. The weekly security sweep reports any fix left open
  more than two days past its cooldown.

## Review before merge

For changes in the scope above, an adversarial review before merge is
recommended, best effort, not a merge requirement. When you do one:

1. Use a reviewer other than the author, a person or a separate agent session
   on any model, and ask them to try to break the change.
2. Give the reviewer the diff, what earlier passes already found, and the
   attack surfaces to probe. Ask for blocking versus hardening findings.
3. Verify a disputed finding by reproducing it before acting, and fix blocking
   findings as new commits.
4. **Migrate, don't amputate:** when a security fix changes or removes another
   contributor's workflow (such as gating an onboarding route or removing a
   legacy endpoint), ship the replacement path in the same PR (for example
   `/account#<service>` and `/mcp` tools) or coordinate with the owner in Cozy
   Chat before merging, unless it is an active emergency.
4. Note the review and its fixes in the PR description. A finding in merged
   code ships as its own fix PR.

Contributors may hold their own work to a stricter personal bar, such as
multiple reviewers or a specific model; that bar is theirs, not the repository's.
