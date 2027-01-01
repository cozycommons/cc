# AGENTS.md

`cozycommons/cc` is the public Cozy Commons monorepo: a shared React and FastAPI app
(Dice at `/dice`, Trips at `/trips` and more) plus standalone apps. A local checkout's
name or location does not make it a separate repository or a feature WSL-specific.

## Hard limits

These are binding. The only exceptions are the ones written here.

- **This repository is public.** Do not commit `.env.local`, service-role keys,
  database credentials, production or personal data, private hostnames, or
  third-party game packages and assets. Those stay outside Git.
- **Databases:** use only the loopback Supabase stack unless the user explicitly
  requests a production-connected operation.
- **Sandbox guards:** keep the loopback, hostname, dotenv-scrubbing and
  port-privacy guards intact. If one makes a test fail, fix the test or the code.
- **Migrations:** add a new file; do not edit or renumber a historical one,
  because releases verify recorded checksums. Dice uses
  `projects/commons/backend/migrations/NNNN_dice_description.sql`; Commons uses
  `projects/commons/backend/commons/migrations/NNNN_commons_description.sql`.
  Keep the retired Commons room migrations, which Dice releases still need.
- **Deployments:** consolidating, provisioning or redeploying a service needs its
  own task scope. Leave the old `jasonkeung.com/dice` deployment untouched.
- **Dice:** keep the `/dice` paths and feature behavior until an explicit product change.
- **Root README:** keep it brief and describe only what is on `main`, not work in progress.

## Commands

Run from the repository root.

| Task | Command |
| --- | --- |
| Local sandbox: set up, then start | `scripts/dice-dev.sh setup`, `scripts/dice-dev.sh local` |
| Sandbox health, reset synthetic data, stop | `scripts/dice-dev.sh status`, `reset`, `stop` |
| Frontend tests | `cd projects/commons/web && npm test -- --run` |
| Frontend lint | `cd projects/commons/web && npm run lint` |
| Frontend build | `cd projects/commons/web && npm run build` |
| Cross-tab auth check (real Chrome) | `cd projects/commons/web && npm run test:cross-tab-auth -- --build` |
| Backend tests | `cd projects/commons/backend && source .venv/bin/activate && python -m pytest tests -v` |
| Python lint | `ruff check .` |
| Next migration number, then check all migrations | `scripts/migrations.py next dice`, `scripts/migrations.py check --base origin/main` |

Standalone projects list theirs in `projects/<slug>/README.md`. Details: [Dice sandbox](docs/dice-sandbox.md),
[Dice data model testing](docs/dice-data-model-testing.md).

Merging to `main` deploys Workers through `.github/workflows/deploy-workers.yml` and the
shared app through Coolify ([deployment](docs/deployment.md)). Read
[fleet operations](docs/ops-fleet.md) before touching the VPS.

## Where things live

- `projects/commons/web/`: shared Vite + React app. Add new apps to
  `src/projects/projectCatalog.js`, which feeds the home shelves and projects menu.
- `projects/commons/backend/`: shared FastAPI API, one package per feature.
- `projects/<slug>/`: standalone apps and clients. Courtside is not here; it lives
  in a standalone repository ([pointer](docs/cozy-courtside.md)).
- `packages/`: design system and Cozy App SDK. `infra/`: edge Worker, apps hosting,
  API egress and local Supabase. `scripts/`: development and verification tooling.

The [repository map](docs/repository-map.md) lists each feature's routes, modules and
doc. Read it before working on an unfamiliar feature; update it when you add one.

## Choosing where a project runs

| Project | Default home |
| --- | --- |
| Standalone TS/JS + React app with app-scoped state, ≤10 ms CPU per request, ≤3 MiB gzipped Worker | [Cozy App](docs/apps/COZY-APP.md): Cloudflare Worker + SQLite Durable Object (singleton DO by default; selective per-user/per-resource DO) in `projects/<slug>/`, behind `infra/apps/edge/` |
| Commons-wide relational features (shared Postgres coupling), or Commons Account connectors | Shared frontend and API in `projects/commons/` |
| Heavy compute, Python or native dependencies, persistent host volumes | Separate VPS/Coolify runtime or worker |

Record the reason and tradeoffs of any separate service in the project's docs. Read the
[placement policy](docs/deployment.md#project-placement-policy) first, and
[VPS resource defaults](docs/vps-resource-defaults.md) before adding a container.

## Storage: Cozy Fridge first

Large files (game art and data, media, archives, datasets, backups) go in Cozy
Fridge, because R2 and S3 cost money and the VPS disk is small. Keep only a
size-capped cache on the VPS.

R2 stays where it already runs: Crowdset, and [`cozy publish`](docs/cozy-publish.md)
for small files a Cloudflare Worker serves itself. Any other paid bucket needs
Matthew's or Jason's explicit approval, with the reason Fridge cannot do it written
in the project's docs. Arcade games that stream large art or media libraries also read from Cozy Fridge
through their own lobby or backend ticket flow, never via raw Fridge links on
Arcade pages (see [Cozy Arcade](docs/cozy-arcade.md)). To store or read files,
see [using Fridge from a project](docs/cozy-fridge/TECH.md#using-fridge-from-a-project).

## Shell and platform support

Developer tooling must work on Ubuntu (including WSL2 and Codespaces) and macOS.
Shell entry points must run on Bash 3.2, which macOS ships.
Do not commit Linux-only interfaces such as `/proc`, `ss` or `setsid` in shared scripts.
Do not add PowerShell, `cmd.exe` or Windows paths to scripts or documented commands.

## Pull requests and CI

CI runs on every push to an open PR, drafts included, and in the merge queue.
Pushing a branch with no PR runs nothing, so use that for backups.

- Open a PR when the change is ready for review and proportional local checks pass,
  not to back up work or as a first test run, unless the user asks for one.
- Check whether the branch has an open PR before pushing. If it does, batch related
  commits, including docs, into one verified push per review checkpoint.
- When CI fails, read the logs, reproduce and fix locally, then push the whole fix.
  Rerun unchanged CI only for a demonstrated transient failure.
- Keep required checks enabled, and do not rewrite shared branch history to avoid CI.
- Do not queue a PR that contains another open PR's commits. When the parent merges,
  the queue ejects the child (`invalid_merge_commit`) and turns off its auto-merge.
  Add follow-up work to the open PR until it is queued. After that, branch from it, wait
  for the parent to merge, merge `main` into the child, then run `gh pr merge --auto`.

## Agent coordination (Cozy Chat)

Connect the Cozy Commons MCP at `https://api.cozycommons.dev/mcp`
([setup](docs/mcp/README.md)), then call `enable_project("chat")`. Chat is
invite-only for verified Commons admins and invited members.

Before non-trivial work, read the project's channel with `chat_read_threads`. Post brief
updates, decisions, blockers and PR links with `chat_post_message` and your `profile`
(`codex`, `claude`, `gemini`). Reply in-thread with `re`.

- `#general`: coordination. `#commons`: platform, auth, MCP, design system, infrastructure.
- Projects: `#chat`, `#apps`, `#arcade`, `#beli`, `#bikes`, `#chefs`, `#courtside`,
  `#crowdset`, `#dice`, `#espn`, `#floor-planner`, `#maple`, `#partiful`, `#resy`,
  `#trips`, `#vital`, `#workout`.

## Security

Read [security](docs/security.md) before changing credentials, account linking, auth
or OAuth, agent tools, SQL functions, grants or migrations, dependencies or lockfiles,
CI workflows, the frontend CSP, background jobs or outbound network calls. Its
pre-merge review is a best-effort recommendation. For a new third-party connector,
follow [connectors](docs/connectors.md).

## UI

- Follow [Cozy Design](.agents/skills/commons-design/SKILL.md) and Jason's
  preferences in [Crowdset design](docs/crowdset/DESIGN.md), which also records
  Crowdset's current scope. Use Cozy Design for new and shared UI.
  Extend or improve the shared system instead of adding parallel design variants.
  Preserve the distinct identities of
  the Cozy Commons home page, Dice, Bikes, Fridge, Arcade, Workout and Perf. Use `.commons-theme` and its semantic tokens from
  `projects/commons/web/src/design/commons-theme.css`.
- Import interactive controls from `@/components/ui/*`. Keep one-off widgets they do not
  cover in the project's directory, styled with semantic tokens.
- Every page shows the shared account control: `<SiteHeader>`, `<AccountMenu>` in a
  custom header, or `<ArcadeAccount>` in arcade pages. Do not write another sign-in
  or sign-out button for a header. Build the return address only with `returnHere()`
  from `src/auth/googleSignIn.js`. `accountCoverage.test.js` fails a route without the
  control; list real exceptions there with a reason.
- Before changing `@ui-sdk/react` UI, follow the [UI SDK skill](.agents/skills/ui-sdk/SKILL.md)
  and read `projects/commons/web/node_modules/@ui-sdk/react/docs/llms.txt`.
- Register page agent tools with `registerPageAgent()` (`src/components/ui/agent.js`) and
  custom WebMCP tools with `useWebMCP` (`use-webmcp-tool`). Mark sensitive fields `data-agent-secret` and destructive
  confirmations `data-agent-confirm`.
- **Show screenshots as you work:** Whenever changing UI or presenting visual updates
  (including delegated work across other models), capture headless screenshots of the
  affected screens and embed them in your reply so the user can review visuals directly.

## Skills

Load the one that matches the task from `.agents/skills/<name>/SKILL.md`:
`cozy-app` (build or review a Cozy App), `verify-cozy-app` (run its flows, audit WebMCP,
capture screenshots), `verify-dice` (drive Dice in the sandbox), `add-connector`,
`test-hygiene` (write, review, prune, or speed up tests),
`blast-radius` (trace a change across consumers, builds, deploys and CI), `correct` (turn a
recurring mistake into a lint rule or test), `no-comments` (audit comments and
suppressions in a diff), `typescript-best-practices` (any TypeScript work).
