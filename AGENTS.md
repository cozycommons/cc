# AGENTS.md

`cozycommons/cc` is the public Cozy Commons monorepo (shared React + FastAPI app plus standalone apps). A local checkout's name or location does not make it a separate repo or WSL-specific.

## Hard limits

- **Public repo:** never commit `.env.local`, service-role keys, DB credentials, production/personal data, private hostnames, or third-party game packages/assets.
- **Databases:** loopback Supabase stack only unless the user explicitly asks for a production-connected operation.
- **Sandbox guards:** keep loopback, hostname, dotenv-scrubbing, and port-privacy guards intact.
- **Migrations:** add new files only—never edit or renumber historical migrations (releases verify checksums). Dice: `projects/commons/backend/migrations/NNNN_dice_*.sql`; Commons: `projects/commons/backend/commons/migrations/NNNN_commons_*.sql`. Keep retired Commons room migrations.
- **Deployments:** provisioning/redeploying needs its own task scope. Leave `jasonkeung.com/dice` untouched.
- **Dice:** preserve `/dice` paths and behavior until an explicit product change.
- **Root README:** keep brief and describe only what is on `main`.

## Commands

Run from repo root (standalone projects list theirs in `projects/<slug>/README.md`):

| Task | Command |
| --- | --- |
| Dice sandbox | `scripts/dice-dev.sh setup \| local \| status \| reset \| stop` |
| Frontend test / lint / build | `cd projects/commons/web && npm test -- --run` / `npm run lint` / `npm run build` |
| Backend tests / lint | `cd projects/commons/backend && source .venv/bin/activate && python -m pytest tests -v` / `ruff check .` |
| Commons migration contract | `scripts/check-commons-migration-contract.sh` |
| `cozy` CLI | `uv tool install --from "git+https://github.com/cozycommons/cc.git#subdirectory=projects/cozy" cozy-cli` (`cozy update`) |

## Layout & placement

- `projects/commons/{web,backend}/`: shared React + FastAPI app (add home-shelf entries in `src/projects/projectCatalog.js`).
- `projects/<slug>/`: standalone apps & CLIs (`projects/cozy/`, `projects/fridge/`, `projects/courtside/` has its own `AGENTS.md`).
- `packages/`, `infra/`, `scripts/`: design system + Cozy App SDK, Workers/Supabase infra, tooling.
- Read [docs/repository-map.md](docs/repository-map.md) before touching an unfamiliar feature and update it when adding one.
- **Placement:** read [placement policy](docs/deployment.md#project-placement-policy) and [VPS resource defaults](docs/vps-resource-defaults.md) before adding a service or container. Default standalone TS/JS+React apps (≤10 ms CPU, ≤3 MiB gzip) to [Cozy App](docs/apps/COZY-APP.md). Read [ops-fleet.md](docs/ops-fleet.md) before touching the VPS.
- **Storage:** large files go in [Cozy Fridge](docs/cozy-fridge/TECH.md#using-fridge-from-a-project) (capped VPS cache only). New paid R2/S3 buckets require Matthew's or Jason's explicit approval. Arcade games stream Fridge media via lobby/backend tickets, never raw links ([docs/cozy-arcade.md](docs/cozy-arcade.md)).

## Platform, PRs & CI

- **Shell/OS:** tooling must work on Ubuntu (including WSL2/Codespaces) and macOS; shared shell entry points must run on Bash 3.2 (no `/proc`, `ss`, `setsid`, PowerShell, `cmd.exe`, or Windows paths).
- **PRs:** open a PR once proportional local checks pass (push a branch with no PR for backups). Batch commits per review checkpoint on open PRs. Never rewrite shared branch history or disable required checks.
- **Stacked PRs:** do not queue a child PR containing an open parent PR's commits (`invalid_merge_commit` ejects it and disables auto-merge). Add follow-up work to the parent until queued, then wait for it to merge, merge `main` into the child, and queue.

## Coordination, Security & UI

- **Cozy Chat:** read project channels via `chat_read_threads` before non-trivial work (`enable_project("chat")`, discover channels via `chat_list_channels`). Ask before posting if external-action approval applies.
- **Security:** read [docs/security.md](docs/security.md) before touching credentials, auth/OAuth, agent tools, SQL functions/grants/migrations, lockfiles, CI workflows, CSP, background jobs, or outbound network calls. New connectors follow [docs/connectors.md](docs/connectors.md).
- **UI:** follow `.agents/skills/cozy-wabi-design/SKILL.md` (Quiet `commons-theme commons-quiet` for new apps; existing apps keep Cozy Wabi; import controls from `@/components/ui/*`; keep shared account controls per `accountCoverage.test.js`) and `.agents/skills/ui-sdk/SKILL.md` for `@ui-sdk/react`.

## Skills

Load matching skills from `.agents/skills/<name>/SKILL.md`: `cozy-app`, `verify-cozy-app`, `verify-dice`, `add-connector`, `blast-radius`, `ci-flake-triage`, `correct`, `cozy-wabi-design`, `no-comments`, `test-hygiene`, `typescript-best-practices`, `ui-sdk`.
