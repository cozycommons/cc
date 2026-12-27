---
name: add-connector
description: Build or update a third-party credential/OAuth connector on Cozy Commons safely, or decide whether to isolate it as a standalone Cozy App instead. Use when touching OAuth flows, third-party tokens/passwords/cookies, /account linked accounts, or /mcp connector tools.
---

# Add or update a Cozy Commons connector

## 1. First decide: Cozy App vs shared API

Ask whether the feature actually needs shared Postgres, cross-user queries, or
Commons Account credential linking:

- **No** → Build a standalone **Cozy App** (`projects/<slug>/` on Cloudflare
  Workers + SQLite Durable Objects, singleton DO by default; see
  `.agents/skills/cozy-app/SKILL.md` and `docs/apps/COZY-APP.md`). Keeping
  isolated projects out of the shared FastAPI process keeps them outside the
  blast radius of `SUPABASE_SERVICE_KEY` and every `*_CREDENTIALS_KEY`.
- **Yes** → Follow the paved road below.

## 2. Never copy legacy files

Do **not** copy any `*/mcp_server.py` (token-per-call MCP servers) or
unauthenticated `/onboard` routes. Use `projects/commons/backend/spotify/`
(OAuth) or `projects/commons/backend/partiful/` / `espn/` as the reference.

## 3. Paved-road implementation checklist

1. **Shared auth helpers (`projects/commons/backend/connector_auth.py`):**
   - `OAuthStateStore` for OAuth state bound to `owner_user_id` (single-use, TTL, bounded).
   - `resolve_row_by_token` for any personal bearer token lookup (unique `token_hash`, constant-time compare).
   - `explicit_mock_enabled("<SVC>_USE_MOCK")` for fixture clients (return `503` when credentials are missing).
2. **Encryption & key rotation (`credential_keys.py`):**
   - Never call `Fernet(...)` directly; always use `credentials_fernet("<SVC>_CREDENTIALS_KEY", ...)`.
   - Register the table, env var, and encrypted columns in `projects/commons/backend/scripts/rotate_credentials.py` (`PROJECTS`).
3. **Account connection (`/account#<svc>`):**
   - Add status to `GET /account/linked-accounts` (non-secret summary only), plus `POST` / `DELETE /account/linked-accounts/<svc>` in `projects/commons/backend/commons_account/routes.py`.
   - Add a row with `id="<svc>"` in `projects/commons/web/src/account/Account.jsx` (use `data-agent-confirm` on destructive disconnect buttons).
   - Require `Depends(current_user)` on any new `/onboard` route.
4. **Agent tools on `/mcp`:**
   - Export a `ToolProvider` in `<svc>/agent_tools.py` with `AccountLink` pointing to `https://cozycommons.dev/account#<svc>`. Never accept tokens, passwords, or cookies as tool parameters.
   - Register in `projects/commons/backend/cc_mcp/registry.py` and add a fixture in `projects/commons/backend/tests/test_cc_mcp_tool_safety.py`.
   - Update `NON_EGRESS` in `projects/commons/backend/tests/test_api_egress.py` for non-outbound doc/account links, or `infra/api-egress/hosts.txt` for new outbound API hosts.
5. **SQL migrations (`projects/commons/backend/migrations/`):**
   - Enable RLS (`enable row level security`), `revoke all ... from public, anon, authenticated`, add explicit `service_role` grants, and add a partial unique index on `owner_user_id`.
   - Every SQL function must use `security invoker` and `set search_path = ''`.
   - Take the number from `scripts/migrations.py next beli`, update `beli_schema_contract.sql`, and run `scripts/migrations.py check --base origin/main`.

## 4. Verify with fast guardrails

Run from `projects/commons/backend/`:

```bash
python -m pytest \
  tests/test_connector_guardrails.py \
  tests/test_credential_keys.py \
  tests/test_cc_mcp_tool_safety.py \
  tests/test_api_egress.py -v
```
