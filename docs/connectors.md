# Adding a Third-Party Connector

Before writing code on the shared FastAPI backend (`projects/commons/backend/`),
ask one question:

> **Does this need shared Postgres, cross-user queries, or Commons Account
> credential linking?**

- **No** (standalone user-facing app with app-scoped state): build
  a **Cozy App** (`projects/<slug>/` on Cloudflare Workers + SQLite Durable
  Objects, singleton DO by default; see [Cozy Apps architecture](apps/COZY-APP.md)). Keeping isolated
  projects out of the shared API process keeps their dependencies and bugs out
  of the same credential blast radius as `SUPABASE_SERVICE_KEY` and everyone's
  `*_CREDENTIALS_KEY`.
- **Yes** (connects a third-party account like Beli, Resy, Partiful, ESPN, or
  Spotify for a signed-in Commons user): follow the paved road below. Most
  invariants are enforced by fast unit tests so you find out in seconds during
  development, not in a post-merge sweep.

## Paved-road checklist

1. **Shared auth helpers (`projects/commons/backend/connector_auth.py`):**
   - Use `OAuthStateStore` for OAuth flows so state is single-use, TTL-bounded,
     and carries the signed-in Commons user's `owner_user_id`.
   - Use `resolve_row_by_token` for any personal bearer token lookup (unique
     `token_hash` lookup + constant-time compare, over an uncached Supabase
     client).
   - Use `explicit_mock_enabled("<SVC>_USE_MOCK")` for fixture clients so
     missing credentials return `503` instead of silently minting mock tokens.
2. **Encryption & key rotation (`credential_keys.py`):**
   - Encrypt third-party secrets with `credentials_fernet("<SVC>_CREDENTIALS_KEY", ...)`.
   - Register the table, env var, and encrypted columns in
     `projects/commons/backend/scripts/rotate_credentials.py` (`PROJECTS`).
     `test_rotation_covers_every_credentials_key` enforces this automatically.
3. **Account connection on `/account` (`commons_account/routes.py` + `Account.jsx`):**
   - Expose status via `GET /account/linked-accounts` (non-secret summary only),
     start/connect via `POST /account/linked-accounts/<svc>`, and disconnect via
     `DELETE /account/linked-accounts/<svc>`.
   - Add a row in `projects/commons/web/src/account/Account.jsx` (`id="<svc>"`)
     so agents can point users to `https://cozycommons.dev/account#<svc>`.
   - Require `Depends(current_user)` on any new `/<svc>/onboard` route
     (`test_onboard_routes_require_commons_auth_or_legacy_allowlist` enforces
     this).
4. **Agent tools on `/mcp` (`cc_mcp/registry.py`):**
   - Add `<svc>/agent_tools.py` exporting a `ToolProvider` with `AccountLink`
     pointing to `https://cozycommons.dev/account#<svc>`.
   - Never mount a new `/<svc>/mcp` token-per-call server in `main.py`
     (`test_no_new_legacy_token_mcp_mounts` enforces this).
   - Register the provider in `projects/commons/backend/cc_mcp/registry.py` and
     add its fixture to `projects/commons/backend/tests/test_cc_mcp_tool_safety.py`.
5. **Migration & schema contract (`projects/commons/backend/migrations/`):**
   - Add `NNNN_beli_<description>.sql`, numbered by `scripts/migrations.py next beli`,
     with RLS enabled, `revoke all ... from public, anon, authenticated`, explicit
     `service_role` grants, and a partial unique index on `owner_user_id`.
   - Update `beli_schema_contract.sql` for the new tables, columns and grants.
     The contract version comes from the newest filename. `scripts/migrations.py check
     --base origin/main` fails a table the contract does not attest, a reused or
     out-of-order number, and an edit to a shipped file.

## Reference implementation

- **OAuth read-only connector:** `projects/commons/backend/spotify/`
  (`accounts.py`, `routes.py`, `agent_tools.py`, `spotify_client.py`).
- **Password/session connector:** `projects/commons/backend/partiful/` and
  `projects/commons/backend/espn/`.

## Migrating legacy surfaces

Several pre-`/mcp` surfaces remain grandfathered in
`projects/commons/backend/tests/test_connector_guardrails.py` so existing
scripts keep working while new code follows the paved road. Sunset them in
order without breaking active users:

1. **Legacy token-per-call MCP mounts (`/beli/mcp`, `/resy/mcp`, `/partiful/mcp`,
   `/espn/mcp`, `/telemetry/mcp`):**
   - Beli, Resy, Partiful, and ESPN already have full OAuth `/mcp` equivalents.
     Log route hits (path + status only, never token values), confirm zero
     active callers (or migrate any remaining client to `/mcp`), delete the
     mount, and remove it from `LEGACY_TOKEN_MCP_MOUNTS`.
   - Maple telemetry has a standalone Cozy App ([`projects/maple/`](../projects/maple/README.md)).
     Cut over to it, and move its tools onto OAuth `/mcp`, before removing `/telemetry/mcp`.
2. **Legacy unauthenticated `/onboard` routes (`beli`, `resy`, `partiful`,
   `espn`, `maple`):**
   - Beli, Resy, Partiful, and ESPN are already on `/account#<svc>`. Confirm no
     external script or browser extension (`projects/espn-connector/`) still
     calls the bare `/onboard` route, then require `Depends(current_user)` or
     remove the legacy route and shrink `LEGACY_UNAUTH_ONBOARD_ROUTES`.
3. **Two-step credential refresh on Beli, Resy, and Partiful:**
   - Fold secret refresh into the project's `*_link_account` RPC (matching
     ESPN's `espn_claim_account_proven`) when next touching each connector.
4. **Move isolated apps out of the shared FastAPI process into Cozy Apps:**
   - Candidates that do not need shared Postgres coupling or Commons Account
     credential linking (such as standalone trackers, planners, or telemetry)
     can move to Cloudflare Workers + SQLite Durable Objects (singleton DO by
     default; see `docs/apps/COZY-APP.md`), shrinking the set of secrets held
     inside the shared API process.

