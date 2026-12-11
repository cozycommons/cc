# Adding a Third-Party Connector

Before writing code on the shared FastAPI backend (`projects/commons/backend/`),
ask one question:

> **Does this need shared Postgres, cross-user queries, or Commons Account
> credential linking?**

- **No** (standalone user-facing app with per-user or per-resource state): build
  a **Cozy App** (`projects/<slug>/` on Cloudflare Workers + SQLite Durable
  Objects; see [Cozy Apps architecture](apps/COZY-APP.md)). Keeping isolated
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
   - Add the next sequential `NNNN_beli_<description>.sql` migration with RLS
     enabled, `revoke all ... from public, anon, authenticated`, explicit
     `service_role` grants, and a partial unique index on `owner_user_id`.
   - Update `beli_schema_contract.sql` and bump `BELI_SCHEMA_CONTRACT_VERSION`
     to `NNNN` (`test_beli_schema_contract_version_matches_latest_migration`
     verifies alignment; other projects' tests read the version file rather than
     hardcoding it).

## Reference implementation

- **OAuth read-only connector:** `projects/commons/backend/spotify/`
  (`accounts.py`, `routes.py`, `agent_tools.py`, `spotify_client.py`).
- **Password/session connector:** `projects/commons/backend/partiful/` and
  `projects/commons/backend/espn/`.
