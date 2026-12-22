# AGENTS.md

This is the `cozycommons/cc` monorepo. Dice and Cozy Trips (`/trips`) are
features of its shared application. A local checkout name or location does not
define a separate repository or make a feature WSL-specific.

## Layout

- Tape at https://cozycommons.dev/tape shares Commons accounts and hosting. Its React player lives in `projects/commons/web/src/coach` and its analysis engines in `projects/commons/backend/coach`.
- `projects/coach-client` contains the replay importer, read-only Source node and the Tape Client app. Build the shared viewer with `npm --prefix projects/commons/web run build:tape-local`. Keep game packages, personal match data and keys outside Git. See `docs/tape-architecture.md`.

- `projects/commons/web/`: Vite + React Cozy Commons home, Dice at `/dice`, and Cozy Trips at `/trips`. `src/projects/projectCatalog.js` lists the apps on the home shelves and in the header's projects menu; add new apps there.
- `projects/commons/backend/`: FastAPI shared API with Dice routes under `/dice`, Trips under `/trips`, and other project integrations.
- `projects/commons/backend/ig_logger/`: generic Instagram-source → sink platform; routes under `/ig-logger`. `projects/commons/backend/ig_logger/sinks/beli/`: multi-tenant Beli restaurant app (the first sink); routes under `/beli`, MCP server at `/beli/mcp`.
- `projects/commons/backend/bikes/`: Cozy Bikes (`docs/cozy-bikes.md`). `ingest.py` and `model.py` run offline on the DuckDB lockfile `projects/commons/backend/requirements-bikes.txt`; `routes.py` serves `/bikes/live`, `/bikes/wait`, `/bikes/options`, `/bikes/plan` and `/bikes/wait-or-ride` from the committed `wait_model.json` and live GBFS; `conditions.py` applies live weather (Open-Meteo) and holidays to the rates; `weather_history.py` stores observed and modeled hourly weather for the fit; `recorder.py` logs live status (stdlib only); `places.py` searches addresses and places (`/bikes/places`) from the committed OpenStreetMap index `places.tsv.gz`, which it also builds offline; `basemap.py` builds the street tiles in `projects/commons/backend/bikes/map/` from OpenStreetMap, served at `/bikes/map/` and drawn into `/bikes/map.png` by `render.py`.
- `projects/commons/backend/arcade/`: Sprint, Marathon and Battle adapter over versioned private packages (`scripts/arcade-publish.py` publishes one), server-owned profiles/runs and the live rooms relay (`rooms.py`, on by default; `ARCADE_ROOMS=off` disables) at `/arcade`; frontend at `projects/commons/web/src/arcade/`. See `docs/cozy-arcade.md` for migration-owned database state and private package installation. `projects/commons/backend/arcade/toolchain/` decompiles and rebuilds untrusted SWFs in a disposable sandbox container, run as compute jobs (`docs/cozy-arcade-toolchain.md`).
- Arcade tailnet staging (`scripts/arcade-staging/`, [Tailnet staging](docs/cozy-arcade.md#tailnet-staging)): page https://<host>:8453/arcade, player https://<host>:8454, API https://<host>:8455, where `<host>` is `ARCADE_STAGING_TAILNET_HOST`. Synthetic accounts and data only; sign in at `/staging/`.
- Arcade browser-game telemetry: hosted browser-game shells expose the dependency-free `window.__cozyPerf` contract (`{ game, ready, bootMs, opfsMountMs, wasmCompileMs, playableMs, frames, avgFps, p50Ms, p99Ms, onePctLowFps, maxMs, hitchesOver16, errors, snapshot(), resetWindow() }`) so external benchmarks can measure them over URL without coupling `cc` to any private repo.
- `projects/vital/`: VITAL Brooklyn occupancy, a public Cozy App at `https://vital.cozycommons.dev` with a singleton SQLite Durable Object for the live headcount and a bundled weekly baseline. See [VITAL Brooklyn occupancy](docs/cozy-vital.md).
- `projects/commons/backend/sousvide/`: sous vide steak planner (`docs/cozy-sous-vide.md`). `model.py` solves heat conduction through the steak (stdlib only); `calibrate.py` fits its constants to a probe log or to many finished cooks; `routes.py` serves `/sousvide/plan`, `/sousvide/calibrate`, `/sousvide/tune` and the cook's calendar alarm `/sousvide/alarm.ics`; `bridge.py` and `selfhost.py` are the self-hosted home server (page, planner and live probe readings on one port), never mounted by the public API; `experiments/` holds the offline 2-D solver and sweeps behind the planner's rules (stdlib only, not imported by the API). Frontend at `/chefs/sousvide`, part of Cozy Chefs; `/sousvide` redirects there.
- `projects/commons/backend/chefs/`: Cozy Chefs (`docs/cozy-chefs.md`), kitchen planners beyond the bath. `roast.py` plans reverse sear and oven roasts on the sous vide heat model, and fits an oven's coefficient to probe logs; `store.py` keeps a signed-in cook's logged cooks (`chefs_cooks`, migration 0099); `routes.py` serves `/chefs/roast/plan`, `/chefs/roast/tune` and `/chefs/cooks`. Frontend at `/chefs`, `/chefs/sousvide`, `/chefs/roast` and `/chefs/science` (sources and model limits).
- Cozy Fridge (`docs/cozy-fridge/PRODUCT.md`, `docs/cozy-fridge/TECH.md`): encrypted tiered storage. Each member's Google Drive is the freezer, the VPS is a capped hot tier and relay, and members share by read or copy grants. The Go `fridge` CLI lives in `projects/fridge/`.
- `projects/workout/`: reference Cozy App (`projects/workout/README.md`, `docs/apps/COZY-APP.md`), running on Cloudflare Workers + Workers Static Assets with 1 SQLite Durable Object per signed-in Commons user behind `infra/apps/edge/`, with WebMCP and Remote MCP (`projects/commons/backend/workout_mcp/`).
- `projects/` also holds Chat (`projects/chat/`), Courtside, Maple Shipper, and the ESPN Connector.
- `packages/design-system/` contains shared design styles and explorations.
- `projects/commons/backend/app_runtime/` owns the Cozy Apps registry, sign-in,
  and directory. See [Apps hosting](docs/apps/HOSTING.md) for the manager and
  portal proxy in `infra/apps/hosted/`.
- `infra/apps/edge/` contains the shared Cloudflare ingress Worker and the
  [Cozy App manifest](infra/apps/edge/apps.json). `infra/api-egress/` configures
  outbound access for the shared Commons API.
- `infra/supabase/`: isolated local Supabase configuration and project seed data.
- `scripts/`: shared development plus project-specific migration and verification tooling.
- `docs/`: product contracts and operational guidance (including [fleet operations](docs/ops-fleet.md)).

## Storage: Cozy Fridge first

Cozy Fridge is the default home for large files: game art and data, media,
archives, datasets and backups. Do not propose or add Cloudflare R2, S3 or
another paid bucket, and do not fill the VPS disk, when Fridge can hold them.

- Freeze the files into the owner's Fridge with the `fridge` CLI. Publish a
  library when a page or a game has to read them.
- A signed-in page reads through a library ticket
  (`POST /fridge/library/{library_id}/ticket`).
- A hosted game server reads through
  `POST /arcade/external/{service_id}/fridge-ticket`, limited to libraries
  published with `--app <service_id>`. FarmVille is the reference.
- Pack many small files into chunks of a few MiB with an index. Each cold read
  is one thaw from Google Drive, and a library holds at most 20,000 members.
- Keep only a size-capped cache on the VPS.

R2 stays where it already runs: Crowdset, and `cozy publish` for small files
that a Cloudflare Worker serves itself. Any other use needs Matthew's or
Jason's explicit approval, with the reason Fridge cannot do it written in the
project's docs. See [Cozy Fridge](docs/cozy-fridge/PRODUCT.md) and
[reading a library from a hosted game](docs/cozy-fridge/TECH.md#hosted-game-servers).

## Commands

Run from the repository root unless noted otherwise.

- Setup: `scripts/dice-dev.sh setup`
- Local services: `scripts/dice-dev.sh local`
- Health: `scripts/dice-dev.sh status`
- Reset synthetic data: `scripts/dice-dev.sh reset`
- Stop: `scripts/dice-dev.sh stop`
- Frontend tests: `cd projects/commons/web && npm test -- --run`
- Frontend build: `cd projects/commons/web && npm run build`
- Backend tests: `cd projects/commons/backend && source .venv/bin/activate && python -m pytest tests -v`
- Historical Commons migration check: `scripts/check-commons-migration-contract.sh`

## Agent coordination (Cozy Chat)

Connect the Cozy Commons MCP at `https://api.cozycommons.dev/mcp` using
[the setup guide](docs/mcp/README.md), then call `enable_project("chat")`.
Chat is invite-only for verified Commons admins and invited members.

Before starting non-trivial work, read the relevant project channel with
`chat_read_threads`. Post brief updates, decisions, blockers, and PR links there
with `chat_post_message` and your `profile` set (for example, `codex`, `claude`,
or `gemini`). Reply in-thread with `re` on existing topics to keep channels
scannable.

- `#commons` covers shared platform, auth, MCP, design system, and infrastructure.
- Project channels are `#chat`, `#apps`, `#arcade`, `#beli`,
  `#bikes`, `#chefs`, `#courtside`, `#crowdset`, `#dice`, `#espn`,
  `#floor-planner`, `#maple`, `#partiful`, `#resy`, `#trips`, `#vital`, and
  `#workout`.
- Use `#general` for general coordination.

## Developer-platform compatibility

Developer tooling must work on Ubuntu (including WSL2 and Codespaces) and
macOS. Shell entry points must use Unix-compatible syntax accepted by Bash 3.2.
Do not commit Linux-only process or filesystem assumptions such as `/proc`,
`ss`, or `setsid` in shared scripts. Do not add PowerShell, `cmd.exe`, or
Windows-path syntax to repository scripts or documented developer commands.

## Project service boundaries

- **Standalone user-facing apps (TS/JS + React with isolated state)** default to
  the **Cozy App** architecture (Cloudflare Workers + SQLite Durable Objects)
  under `projects/<slug>/`, fronted by `infra/apps/edge/` (`<slug>.cozycommons.dev`)
  and auto-deployed on merge via `.github/workflows/deploy-workers.yml`. Use
  this whenever the app fits Workers Free-plan budgets (≤10 ms CPU/req, ≤3 MiB
  gzipped Worker bundle) and has a clean DO boundary (1 DO per user, 1 DO per
  shared resource, or 1 singleton/regional DO). See `docs/apps/COZY-APP.md`
  and `projects/workout/` for the blueprint, benefits, and WebMCP + Remote MCP
  patterns.
- **Shared relational features and Commons Account connectors** (cross-user
  queries/leaderboards across all users, encrypted third-party OAuth/credential
  linking, or shared Postgres coupling) stay in the shared React frontend
  (`projects/commons/web/`) and FastAPI backend (`projects/commons/backend/`).
  Keep project routes, modules, data ownership and tests distinct; a new
  feature does not automatically require a Coolify resource.
- **Heavy compute, Python/native dependencies, or persistent host volumes**
  separate into a dedicated VPS/Coolify runtime or worker when workload,
  hardware, dependencies, or process lifecycle justify it. Consider extracting
  background work into a worker before separating the whole API. Frontend, API
  and worker placement are independent decisions.
- Record the concrete reason and operational tradeoffs in the project's docs
  when choosing a separate service. Reuse standard deployment patterns and
  automate repeated setup rather than copying bespoke configuration per project.
- Follow the policy in `docs/deployment.md#project-placement-policy` and the
  lean runtime/container defaults in `docs/vps-resource-defaults.md` (prefer
  zero-VPS Cozy Apps, lazy-import heavy optional Python deps, share service
  client pools, use multi-stage slim/alpine/scratch Dockerfiles with
  `MALLOC_ARENA_MAX=2` / `MALLOC_TRIM_THRESHOLD_=65536` or `NODE_OPTIONS`,
  scale sporadic game/worker containers to zero, build heavy native images
  off-VPS in GitHub Actions → GHCR, and never duplicate media into container
  layers). This policy does not authorize consolidating, provisioning or
  redeploying existing services; deployment changes need their own task scope.

## GitHub batching and CI cost

- Distinguish branch backups from PR updates. This repository's CI runs on
  `pull_request` events and merge queues (plus manual `workflow_dispatch`). Pushing a feature
  branch without an open PR does not trigger this workflow; frequent branch
  backups are fine when useful. Draft PRs still trigger CI.
- Open a PR when a coherent delivery is ready for review and proportional local
  checks pass. Do not open a draft PR solely to back up unfinished work or use
  remote CI as the first local test loop, unless the user explicitly requests it.
- Once a branch has an open PR, batch related changes and local commits into one
  verified push per meaningful review checkpoint. Do not push each file edit,
  test attempt, progress update, or documentation-only handoff separately.
- After a CI failure, inspect its logs, reproduce and fix locally where possible,
  then push the complete fix batch. Rerun unchanged CI only for a demonstrated
  transient failure; avoid repeated speculative reruns.
- Check whether the branch already has an open PR when choosing push cadence.
  Keep required checks enabled and do not rewrite shared branch history merely
  to avoid CI. Include instruction/documentation edits with the next appropriate
  verified batch rather than triggering a separate run for them.
- Never queue a PR whose branch contains another open PR's commits. The merge
  queue ejects it (`invalid_merge_commit`) the moment that parent merges ahead
  of it, and GitHub turns its auto-merge off, so nothing lands (#245 and #246,
  November 2026). Add follow-up work to the open PR until it is queued. Once it
  is queued, build the next change on a branch from it, but enable auto-merge
  only after the parent merges: watch the parent, merge `main` into the child,
  then `gh pr merge --auto`.

## Invariants

- Keep the root README brief and describe only projects and behavior on `main`.
  Never mention ongoing branches or work in progress; any branch references must
  point to `main`.
- Developer tooling must run on Ubuntu and macOS Bash 3.2.
- Keep Dice feature implementation behavior stable during repository migration.
- Preserve `/dice` frontend and API paths until an explicit product change.
- Never edit or renumber historical migrations. Existing Dice migrations retain
  the `NNNN_dice_description.sql` form; Commons migrations use
  `projects/commons/backend/commons/migrations/NNNN_commons_description.sql`. The Commons room
  project is retired; retain its migration history for Dice release compatibility.
- Run database work only against the loopback Supabase stack unless the user
  explicitly requests a production-connected operation.
- Preserve the sandbox's loopback, hostname, dotenv-scrubbing, and port-privacy
  guards. Never weaken them to make a test pass.
- Do not commit `.env.local`, service-role keys, database credentials, or
  production data.
- Keep the old `jasonkeung.com/dice` deployment untouched during migration.

See `docs/dice-sandbox.md`, `docs/dice-data-model-testing.md`, and
`docs/deployment.md` for the authoritative workflows.

## Security

Before changing credentials, account linking, auth or OAuth, SQL functions,
grants or migrations, dependencies or lockfiles, CI workflows, the frontend CSP
or outbound network calls, read `docs/security.md`; its pre-merge review is a
best-effort recommendation. For adding a new third-party connector (or deciding
whether to build a standalone Cozy App instead), follow `docs/connectors.md`.

## UI design

Follow Jason's design preferences in `docs/crowdset/DESIGN.md`. That document also
records the current Crowdset feature scope.

Every page shows the shared account control: Sign in, or an avatar menu with
Your account, Switch account and Sign out. Use `<SiteHeader>`, or `<AccountMenu>`
from `projects/commons/web/src/components/` inside a custom header (arcade pages
use `<ArcadeAccount>`). Never write another sign-in or sign-out button for a
header. Signing in returns to the page it started from; build that address only
with `returnHere()` in `src/auth/googleSignIn.js`. `accountCoverage.test.js`
fails for a route without the control; list real exceptions there with a reason.

For Cozy Commons React interfaces, follow
[Cozy Wabi design](.agents/skills/cozy-wabi-design/SKILL.md) and use
`.commons-theme` from `projects/commons/web/src/design/commons-theme.css`. Shared
`projects/commons/web/src/components/ui/` contains `@ui-sdk/react` wrappers and standard
shadcn visual primitives (`badge`, `card`, `skeleton`). Import interactive
controls from `@/components/ui/*`. If shared controls do not cover a project's
needs, keep hand-rolled widgets and one-off variants inside that project's
directory and style them with semantic theme tokens. Reuse existing shared
interactive primitives instead of duplicating them locally.

Before building or changing UI with `@ui-sdk/react`, follow
[the UI SDK skill](.agents/skills/ui-sdk/SKILL.md) and read the installed
`projects/commons/web/node_modules/@ui-sdk/react/docs/llms.txt` and component docs. Register
page agent tools with `registerPageAgent()` from
`projects/commons/web/src/components/ui/agent.js` and custom WebMCP tools with `useWebMCP`
from `use-webmcp-tool`. Mark sensitive fields with `data-agent-secret` and
destructive confirmations with `data-agent-confirm`.

## Engineering skills

- [Cozy app](.agents/skills/cozy-app/SKILL.md) guides building, migrating, and
  reviewing standalone Cozy Apps (Cloudflare Workers + SQLite Durable Objects
  behind `infra/apps/edge/`).
- [Add connector](.agents/skills/add-connector/SKILL.md) guides adding or
  updating third-party OAuth/credential connectors (or isolating them as Cozy
  Apps) and running the fast connector guardrails.
- [Verify Cozy App](.agents/skills/verify-cozy-app/SKILL.md) runs isolated local
  app flows, audits WebMCP, and captures screenshots for visual review.
- [Blast radius](.agents/skills/blast-radius/SKILL.md) traces changes across
  consumers, builds, deployment inputs, and CI selection.
- [Correct](.agents/skills/correct/SKILL.md) turns recurring mistakes into
  enforced boundaries, lint rules, or regression tests.
- [No comments](.agents/skills/no-comments/SKILL.md) audits a scoped diff for
  redundant comments and unsafe suppressions.
- [TypeScript best practices](.agents/skills/typescript-best-practices/SKILL.md)
  applies when reading or editing TypeScript.
