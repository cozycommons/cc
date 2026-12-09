---
name: cloudflare-app
description: Design, build, migrate, or review standalone Cozy Commons apps on Cloudflare Workers, Workers Static Assets, SQLite Durable Objects, and cc-app-edge.
---

# Cloudflare Workers + Durable Objects apps

Read [the Cloudflare apps architecture guide](../../../docs/apps/CLOUDFLARE.md) before designing or wiring a standalone Cozy Commons app, and use [`projects/workout`](../../../projects/workout/README.md) as the reference implementation.

## Placement and sharding

- Prefer a private Cloudflare Worker + SQLite Durable Object (`projects/<slug>/`) for new standalone TS/JS + React apps that fit the Workers Free plan (10 ms CPU/req, 3 MiB gzip bundle, 100k req/day) and have an isolated data boundary.
- Pick the smallest DO boundary that keeps writes atomic:
  - **1 DO per user (`user:<uuid>`):** personal trackers, logs, settings.
  - **1 DO per shared resource (`<resource>:<id>`):** collaborative documents, trips, rooms (with a thin, repairable user→resource index; the resource DO remains the auth source of truth).
  - **1 singleton / regional DO:** public dashboards, shared caches, and bounded Alarm polling.
- Keep cross-user relational apps (global leaderboards/ratings, Commons Account credential connectors) in `projects/commons/`, and heavy CPU/Python/media workloads on VPS/compute.

## Security and ingress invariants

- Keep `"workers_dev": false` and `"preview_urls": false` in `wrangler.jsonc`. Reach the app only via a Service Binding from [`infra/apps/edge`](../../../infra/apps/edge/README.md).
- Trust `X-Commons-App-User`, `X-Commons-App-Role`, and `X-Commons-App-Caller` only behind `cc-app-edge` (which strips inbound `X-Commons-*` and auth headers). Fail closed on missing/invalid user UUIDs for private routes.
- Enforce `X-Commons-App-Role === "viewer"` as strictly read-only on mutations and write SQL (explicitly allowlist any read-only `POST` query routes).
- Gate `/_admin/import` and `/_admin/export` on `MIGRATION_TOKEN` (return `404` when unset/invalid) and rely on `cc-app-edge` blocking `/_admin/*` before auth.
- Use `crypto.randomUUID()`, never `Math.random()`, for IDs.

## Agent access and CI/CD

- Wire in-browser **WebMCP** via `@ui-sdk/react/agent` (`createAgent` + `registerTools`) with `window.confirm` on destructive controls, following [`projects/workout/frontend/src/workout/webmcp.js`](../../../projects/workout/frontend/src/workout/webmcp.js).
- Wire headless **Remote MCP** under `projects/commons/backend/<slug>_mcp/`, register it in `cc_mcp/registry.py`, update `test_commons_agent_tools.py`, and add `<slug>.cozycommons.dev` to `infra/api-egress/hosts.txt` and `docs/api-egress.md`. Reuse `APPS_MANAGER_CALLER_SECRET`.
- Expose direct DO SQL (`POST /api/<slug>/sql`) only on 1-DO-per-user personal apps, gated on `X-Commons-App-Caller: mcp`, with parameterized queries, row + byte caps, `transactionSync`, preview-by-default writes, and pre-write `storage.getCurrentBookmark()` PITR bookmarks. Use domain commands instead of raw SQL writes on multi-user shared DOs.
- Wire CI in `scripts/ci-selection.py`, `.github/workflows/ci.yml` (`ubuntu-24.04` for Playwright), and auto-deploy in `.github/workflows/deploy-workers.yml`. Verify with `npm run typecheck`, Vitest/Miniflare tests, frontend build, and `env -u CLOUDFLARE_API_TOKEN -u CLOUDFLARE_ACCOUNT_ID npx wrangler deploy --dry-run`.
