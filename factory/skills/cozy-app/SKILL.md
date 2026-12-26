---
name: cozy-app
description: Design, build, migrate, or review standalone Cozy Apps (Cloudflare Workers, Workers Static Assets, SQLite Durable Objects, and cc-app-edge).
---

# Cozy Apps

Read [the Cozy Apps architecture guide](../../../docs/apps/COZY-APP.md) before designing or wiring a standalone Cozy App, and use [`projects/workout`](../../../projects/workout/README.md) as the reference implementation.

## SDK workflow

For new signed-in user and singleton apps, follow the [SDK guide](../../../docs/apps/SDK.md). Run `npm run cozy:create -- <slug> --scope user` or use `--scope singleton`. Omit the owner for a local project. Keep the generated Worker entry, edit the app definition, frontend and tests, then run the project's `npm run deploy:check` and the local verification harness.

For registration, use the confirmed Commons owner UUID with `--owner` during creation or `--register --owner` afterwards. Declare Remote MCP actions with a description and valid synthetic example. Run `npm run cozy:sync -- <slug>` after changing those actions. Commit the generated catalog and egress updates. The CLI handles the edge and provider wiring described below. Keep bespoke providers and custom Workers for existing apps and unsupported patterns.

## Placement and sharding

- Prefer a **Cozy App** (`projects/<slug>/`, private Cloudflare Worker + SQLite Durable Object) for new standalone TS/JS + React apps that fit the Workers Free plan (10 ms CPU/req, 3 MiB gzip bundle, 100k req/day) and have an isolated data boundary.
- Pick the smallest DO boundary that keeps writes atomic:
  - **1 DO per user (`user:<uuid>`):** personal trackers, logs, settings.
  - **1 DO per shared resource (`<resource>:<id>`):** collaborative documents, trips, rooms (with a thin, repairable user→resource index; the resource DO remains the auth source of truth).
  - **1 singleton / regional DO:** public dashboards, shared caches, and bounded Alarm polling.
- Keep cross-user relational apps (global leaderboards/ratings, Commons Account credential connectors) in `projects/commons/`, and heavy CPU/Python/media workloads on VPS/compute.
- Follow [VPS & container resource defaults](../../../docs/vps-resource-defaults.md) for every design: prefer zero-VPS Workers/DOs first, keep containers minimal (`alpine`/`slim`/`scratch`, stripped tests/caches), lazy-import heavy optional dependencies, scale sporadic servers to zero, and cap local disk/storage with TTL+LRU or cold offload.

## Security and ingress invariants

- Keep `"workers_dev": false` and `"preview_urls": false` in `wrangler.jsonc`. Reach the app only via a Service Binding from [`infra/apps/edge`](../../../infra/apps/edge/README.md).
- Trust `X-Commons-App-User`, `X-Commons-App-Role`, and `X-Commons-App-Caller` only behind `cc-app-edge` (which strips inbound `X-Commons-*` and auth headers). Fail closed on missing/invalid user UUIDs for private routes.
- Use `private` for explicitly assigned owners, contributors, and members. Use `public` for anonymous viewing and automatic `member` access for verified signed-in Commons users, including Remote MCP callers. Anonymous requests have role `public` and no user ID. Authenticated responses get private, no-store caching, same-origin isolation, and same-app browser protection on mutations and WebSockets.
- Members can use the app and save their own data. Contributors are trusted builders and editors. Owners have full access and manage roles. Commons admins manage explicit assignments in `/admin` → **Cozy Apps**. The manifest owner retains ownership.
- Gate `/_admin/import` and `/_admin/export` on `MIGRATION_TOKEN` (return `404` when unset/invalid) and rely on `cc-app-edge` blocking `/_admin/*` before auth.
- When a standalone Cozy App needs public compute/data from `api.cozycommons.dev`, prefer browser-direct exact-origin CORS (following `ChefsComputeCors` in `projects/commons/backend/sousvide/cors.py`) over unverified Cloudflare Worker-to-origin subrequests, which can fail with `503` in production.
- Use `crypto.randomUUID()`, never `Math.random()`, for IDs.

## Agent access and CI/CD

Use [Verify Cozy App](../verify-cozy-app/SKILL.md) to exercise changed flows locally, review WebMCP coverage, and inspect screenshot evidence before shipping.

- Wire in-browser **WebMCP** via `@ui-sdk/react/agent` (`createAgent` + `registerTools`) with `window.confirm` on destructive controls, following [`projects/workout/frontend/src/workout/webmcp.js`](../../../projects/workout/frontend/src/workout/webmcp.js).
- Wire headless **Remote MCP** under `projects/commons/backend/<slug>_mcp/`, register it in `cc_mcp/registry.py`, update `test_commons_agent_tools.py`, and add `<slug>.cozycommons.dev` to `infra/api-egress/hosts.txt` and `docs/api-egress.md`. Reuse `APPS_MANAGER_CALLER_SECRET`.
- Expose direct DO SQL (`POST /api/<slug>/sql`) only on 1-DO-per-user personal apps, gated on `X-Commons-App-Caller: mcp`, with parameterized queries, row + byte caps, `transactionSync`, preview-by-default writes, and pre-write `storage.getCurrentBookmark()` PITR bookmarks. Use domain commands instead of raw SQL writes on multi-user shared DOs.
- Add `build:frontend` and `deploy:check` scripts. Have `deploy:check` run typecheck, app tests, and the frontend build. Verify the app with `npm run deploy:check` and `env -u CLOUDFLARE_API_TOKEN -u CLOUDFLARE_ACCOUNT_ID npx wrangler deploy --dry-run`.
- Declare the slug, host, binding, project directory, owner UUID, and visibility (`private` or `public`) in [`apps.json`](../../../infra/apps/edge/apps.json). Add the matching service binding and `custom_domain: true` route in [`wrangler.jsonc`](../../../infra/apps/edge/wrangler.jsonc).
- [PR CI](../../../.github/workflows/ci.yml) discovers non-Workout apps from the manifest and runs `deploy:check` and a credential-free Wrangler dry run in `cozy-apps`. Workout runs its own Playwright job.
- Merge to `main` for [automatic Worker deployment](../../../.github/workflows/deploy-workers.yml) and Cloudflare DNS/TLS provisioning. Configure `Cozy Commons Apps Pilot` in Coolify to auto-deploy from `main` and reconcile the app at `apps.cozycommons.dev` on startup.
