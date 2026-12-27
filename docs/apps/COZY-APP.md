# Cozy Apps Architecture

For a new signed-in personal or singleton app, start with the [Cozy App SDK](SDK.md). The CLI scaffolds the Worker, typed client, tests and optional Remote MCP registration.

**Cozy Apps** are standalone Cozy Commons apps that run as private TypeScript Cloudflare Workers with Workers Static Assets (Vite + React) and SQLite Durable Objects (DOs) behind the shared edge ingress Worker ([`infra/apps/edge`](../../infra/apps/edge/README.md)).

[`projects/workout`](../../projects/workout/README.md) (`https://workout.cozycommons.dev`) is the live reference Cozy App.

## Why build a Cozy App

- **Managed runtime:** Cloudflare runs the app Worker, serves its assets, and hosts its Durable Objects. The [Apps manager](HOSTING.md) provides shared sign-in and access policy.
- **No shared Postgres migration coordination:** Each app owns its own SQLite schema inside its Durable Objects, with synchronous ACID transactions (`transactionSync`) and Cloudflare Point-in-Time Recovery bookmarks (`storage.getCurrentBookmark()`).
- **Strong natural isolation:** Each user, shared resource, or singleton dashboard gets an isolated SQLite database colocated with its compute.
- **Built-in edge primitives:** Global static asset serving, WebSocket Hibernation for realtime rooms, and DO Alarms for scheduled polling/rollups.
- **Shared Commons identity & membership:** `cc-app-edge` delegates session, route-visibility, and membership checks to `apps.cozycommons.dev` without duplicating auth logic in each app.
- **Automatic CI/CD:** Merging to `main` runs typecheck, unit/Miniflare tests, frontend build, and `wrangler deploy` via [`.github/workflows/deploy-workers.yml`](../../.github/workflows/deploy-workers.yml).
- **First-class agent access:** Apps support both in-browser **WebMCP** (`@ui-sdk/react/agent`) and headless **Remote MCP** through `https://api.cozycommons.dev/mcp` without adding new secrets.
- **Generous Free plan:** Small friend-group apps fit comfortably inside Cloudflare Workers Free-plan quotas (see [Free-plan budgets](#free-plan-budgets-and-gotchas)).

## When to use it

Choose the runtime that matches the app's data model and workload (see also [Project placement policy](../deployment.md#project-placement-policy)):

| App characteristics | Recommended architecture | Examples |
| --- | --- | --- |
| Standalone TS/JS + React app with isolated state (per-user, per-resource, or singleton), ≤10 ms CPU/request, ≤3 MiB gzipped Worker bundle | **Cozy App (`projects/<slug>/`)** — Cloudflare Worker + SQLite DO | Workout (`1 DO/user`), VITAL (`1 singleton DO`), Trips (`1 DO/trip`), Floor Planner documents (`1 DO/plan`), Arcade live rooms (`1 DO/room`) |
| Cross-user relational queries across all users (global leaderboards, atomic ELO/ratings), or Commons Account credential linking / OAuth fan-out | **Shared Commons (`projects/commons/`)** | Dice, Beli/IG Logger, Partiful, Resy, Spotify, Venmo |
| >10 ms CPU compute, Python ML/scientific libraries, large media/native binaries (FFmpeg/GPU), or an upstream non-Worker server | **Separate VPS / Compute (`projects/<slug>/` on Coolify or GPU)** | Crowdset + Compute, [Courtside](../cozy-courtside.md) (standalone repository), Sous Vide thermal solver, Cozy Chat |

### Choosing a Durable Object sharding key

Pick the smallest boundary that keeps transactions local to one DO:

1. **1 DO per user (`user:<commons-uuid>`):** Best for personal apps (trackers, logs, preferences, saved cooks). Every query and write stays inside one user's database. Reference: [`projects/workout/src/worker.ts`](../../projects/workout/src/worker.ts).
2. **1 DO per shared resource (`<resource>:<id>`):** Best for collaborative apps (a trip, a floor plan, a game room). The resource DO is the source of truth for membership, invites, revisions, and atomic writes. Pair it with a thin, repairable user→resource index for "my items" listing and MCP discovery; never let a stale index entry authorize a read.
3. **1 singleton or regional DO (`singleton` / `region:<id>`):** Best for public dashboards, shared upstream API caches, and bounded time-series with Alarm polling (for example, all VITAL gyms keyed by `gym_id` inside one DO). Keeps cross-item views in a single hop and minimizes Alarm wakeups.

## Request and auth flow

```text
Browser / Remote MCP
  │  https://<slug>.cozycommons.dev
  ▼
cc-app-edge (infra/apps/edge)
  ├── /_admin/*  ──► 404 (always blocked at edge)
  ├── /_commons/* ─► relayed to apps.cozycommons.dev (login/callback)
  └── all other paths:
        1. POST https://apps.cozycommons.dev/api/internal/edge/authorize
           (authenticates with APPS_EDGE_AUTH_SECRET; validates session cookie
            or Commons MCP bearer + APPS_MANAGER_CALLER_SECRET, membership,
            maintenance state, and Origin rules)
        2. Strips all inbound X-Commons-* and auth headers
        3. Injects trusted headers from the manager decision:
           - X-Commons-App-User:   <uuid> (verified browser sessions and Remote MCP callers)
           - X-Commons-App-Role:   owner | contributor | member | public
           - X-Commons-App-Caller: mcp    (only when manager returns caller="mcp")
        4. Dispatches over a private Cloudflare Service Binding to the app Worker
  ▼
Private App Worker (projects/<slug>/)
  ├── workers_dev: false, preview_urls: false (unreachable except via binding)
  ├── Serves Vite SPA via env.ASSETS
  └── Routes API requests to the target SQLite Durable Object
```

## How to build and ship a new Cozy App

Use [`projects/workout`](../../projects/workout/) as the template.

### 1. Scaffold `projects/<slug>/`

- **`wrangler.jsonc`:**
  - Set `"workers_dev": false` and `"preview_urls": false` so the Worker is private and reachable only through `cc-app-edge`'s Service Binding.
  - Configure `assets` pointing at `frontend/dist` with `not_found_handling: "single-page-application"`, plus `durable_objects.bindings` and `migrations` using `new_sqlite_classes`.
- **`src/`:**
  - Validate `X-Commons-App-User` (UUID) for private routes and fail closed (`401`) if missing or malformed.
  - Allow members to use the app and save their own data. Keep builder features gated to contributors or owners and role management gated to owners.
  - Keep `/_admin/import` and `/_admin/export` gated behind a Worker secret (`MIGRATION_TOKEN`) and returning `404` when unset or invalid; they are only used locally or over a temporary private entry point during migrations.
  - Use `crypto.randomUUID()` (never `Math.random()`) for IDs so CodeQL stays green.
- **`frontend/`:**
  - Standard Vite + React app following the [design guide](../../.agents/skills/cozy-wabi-design/SKILL.md) (new apps use its Quiet style) and [`@ui-sdk/react`](../../.agents/skills/ui-sdk/SKILL.md).
  - Scope any browser `localStorage` / cached state by the signed-in user ID returned from a lightweight `/api/<slug>/health` (or `/<slug>/health`) check so switching accounts on a shared browser cannot leak or overwrite data.
- **Tests:**
  - Worker & DO integration tests in Vitest + Miniflare (`tests/`), covering auth headers, member writes, DO isolation, and rollback.
  - Browser regressions in Playwright (`frontend/tests/browser/`).

### 2. Declare the app and its Cloudflare route

1. Add an entry to [`infra/apps/edge/apps.json`](../../infra/apps/edge/apps.json) with `slug`, `host` (`<slug>.cozycommons.dev`), `binding` (an uppercase Worker binding), `project_dir` (`projects/<slug>`), `owner` (the Commons user UUID), and `visibility`.
2. In [`infra/apps/edge/wrangler.jsonc`](../../infra/apps/edge/wrangler.jsonc), add a service binding such as `{ "binding": "MY_APP", "service": "my-app" }` and a route such as `{ "pattern": "my-app.cozycommons.dev", "custom_domain": true }`. Cloudflare provisions DNS and TLS on deployment. Workout retains its existing zone route.

| Visibility | Access |
| --- | --- |
| `private` | Explicitly assigned owners, contributors, and members. Signed-in users without an assignment receive 403. |
| `public` | Anonymous visitors can view. Verified signed-in Commons users are automatically members unless explicitly assigned a higher role. |

Members can use the app and save their own data. Contributors are trusted app
builders and editors. Owners have full access and manage roles. Commons admins
can manage explicit assignments in `/admin` → **Cozy Apps**. The manifest owner
retains ownership.

Public routes accept anonymous browser requests, including POST. With a live
session, the manager verifies the user and enforces the same-app check, including for mutations and WebSockets. An
invalid or revoked session falls back to anonymous access while the route stays
public. The Worker receives `X-Commons-App-User` for verified users and
`X-Commons-App-Role` for every request. Anonymous visitors receive role `public` and no user ID. Verified Remote MCP callers receive the same default member role and explicit role overrides as signed-in browser users.
Authenticated responses are private, non-cacheable, and isolated to the app
origin. Anonymous responses retain the app's cache policy.

Content-hashed build files (`/assets/<name>-<hash>.<ext>`) of a public app are the
same for everyone, so the edge requests them without the sign-in cookie and lets
browsers keep them for a year. Never put per-user content under such a name. If an
owner has made the app private in the portal, the edge asks again with the cookie.

### 3. Wire agent access (WebMCP + Remote MCP)

- **In-browser WebMCP:** Register `snapshot`, `act`, and `query` via `@ui-sdk/react/agent` (`createAgent` + `registerTools`) when `document.modelContext` is available, gating destructive controls (`step.confirm`) with `window.confirm`. Reference: [`projects/workout/frontend/src/workout/webmcp.js`](../../projects/workout/frontend/src/workout/webmcp.js) and [`webmcp.spec.js`](../../projects/workout/frontend/tests/browser/webmcp.spec.js).
- **Headless Remote MCP:**
  - Add a provider in `projects/commons/backend/<slug>_mcp/agent_tools.py` that calls `https://<slug>.cozycommons.dev` with the signed-in user's Supabase bearer token and `X-Commons-Apps-Caller` (`APPS_MANAGER_CALLER_SECRET`) — no new secrets required.
  - Register the provider in [`projects/commons/backend/cc_mcp/registry.py`](../../projects/commons/backend/cc_mcp/registry.py), update the project inventory in [`projects/commons/backend/tests/test_commons_agent_tools.py`](../../projects/commons/backend/tests/test_commons_agent_tools.py), and add the exact hostname `<slug>.cozycommons.dev` to [`infra/api-egress/hosts.txt`](../../infra/api-egress/hosts.txt) and [`docs/api-egress.md`](../api-egress.md).
  - **Direct DO SQL (`POST /api/<slug>/sql`):** Only expose direct SQL on **1-DO-per-user** personal apps (gated strictly on `X-Commons-App-Caller: mcp`), with parameterized queries, row and byte caps (500 rows / 256 KiB), `transactionSync` rollback on error, write-mode defaulting to preview in MCP, and pre-write `storage.getCurrentBookmark()` PITR bookmarks. For **multi-user shared-resource** DOs (where correctness depends on membership, revisions, or receipts), expose domain commands instead of raw SQL writes. Reference: [`projects/workout/src/direct-sql.ts`](../../projects/workout/src/direct-sql.ts).

### 4. Build and deploy

1. In the app's `package.json`, provide `build:frontend` and `deploy:check`. The latter runs typecheck, app tests, and `npm run build:frontend`.
2. The [PR CI workflow](../../.github/workflows/ci.yml) reads the manifest and runs `deploy:check` and a credential-free Wrangler dry run in the `cozy-apps` job. Workout has a dedicated job with Playwright checks.
3. Merge to `main`. The [Worker deployment workflow](../../.github/workflows/deploy-workers.yml) discovers apps from the manifest, verifies and deploys selected app Workers, then deploys `cc-app-edge` when its configuration changes. To redeploy manually from Actions, dispatch with `all`, `edge`, or an app slug.
4. Deploy `Cozy Commons Apps Pilot` in Coolify from the same revision. On startup, `apps.cozycommons.dev` loads the bundled manifest and registers the app with its specified owner and visibility. Subsequent startups preserve invited members and reconcile the default route. See [Apps hosting](HOSTING.md) for the control-plane release checks and default route visibility behavior.

## Local verification & WebMCP review

Run `node scripts/verify-cozy-app.mjs <slug>` from the repository root to launch an isolated local Worker with synthetic identity and fresh SQLite Durable Object state. Use `--state seeded` with the app's optional `scripts/verify.mjs` seed hook, or `--interactive` to drive WebMCP and capture evidence via JSON lines. Runner-only Durable Object SQL is available as `sql` in the hooks and as an `--interactive` command for state setup and database assertions. Apps with a direct SQL endpoint support writes through that endpoint. Other apps support read-only inspection once the local database exists and use domain APIs for setup. The harness saves PNGs and diagnostics under the ignored `.cozy-verification/` directory. Open the screenshots and check the WebMCP snapshot and confirmation flow using the [Verify Cozy App skill](../../.agents/skills/verify-cozy-app/SKILL.md). [Harness source](../../scripts/verify-cozy-app.mjs)

## Free-plan budgets and gotchas

Keep these limits in mind before choosing Workers Free:

- **10 ms CPU time per request:** Network I/O wait does not count, but JS/Wasm CPU work does. Avoid heavy solvers, large decompression, or image rendering on the Worker (run light solvers in the browser or keep heavy jobs on VPS/compute).
- **3 MiB gzipped Worker bundle:** Check `npx wrangler deploy --dry-run` in CI; static frontend assets in `env.ASSETS` do not count toward the Worker script bundle limit.
- **100,000 requests/day and 5 GB account SQLite storage:** Plentiful for personal and friend-group apps, but watch high-frequency WebSocket message rates (e.g., 60 msg/s multiplayer games) and unbounded log tables.
- **One active Alarm slot per DO:** Calling `storage.setAlarm(ts)` overwrites any existing pending alarm on that DO. If one DO needs multiple schedules, store `next_run_at` rows in SQLite, set the alarm to `MIN(next_run_at)`, and reschedule inside `alarm()`.
