# Courtside

The owner's private fantasy basketball app for one ESPN points league. Prod: https://courtside.example.ts.net:8444/
(end every reply about the app with it). Merging to `main` deploys on the Mac mini within a minute
(deploy/launchd/README.md); never rebuild prod by hand.

This file is the current architecture and the hard rules. Why something is the way it is lives in
[docs/decisions/](docs/decisions/) (append-only history), and each feature's detail in `docs/<feature>.md`.
Open work is tracked in beads (`bd ready`); the structural plan and its reasons are in
[docs/simplification-roadmap.md](docs/simplification-roadmap.md).

## Workflow

- Work in a worktree under `~/worktrees/courtside/`; never switch branches in `~/repos/courtside` (deploy reads it).
  No PRs or CI: run `scripts/check`, then `git pull --rebase origin main && git push origin HEAD:main`.
- `scripts/check` runs the slop lint on your diff, the backend tests and the frontend tests. A change is done when it
  passes and, for anything a user sees or a job does, you have checked it on prod (API, CLI or browser).
- When the owner corrects you, make the fix structural: a lint rule in `scripts/lint.py`, a test, an API shape or a
  `courtside` command. Add prose here only for what code cannot check.
- Code comments state a current contract or a non-obvious constraint. No owner quotes, dates, version history,
  study results or justifications for workarounds in code: those go in `docs/decisions/`. The lint rejects new ones.
- Record a decision (owner call, promotion, rollback, study verdict) as a dated entry in `docs/decisions/` and
  link it from the feature doc. Do not restate it here.

## Architecture

- `backend/espn/`: ESPN client, lineup engine, roster swap and waiver claim. Every network read goes through the
  shared read gateway (`espn/reads.py`: per-host budgets, cache, breaker). Kept ahead of Cozy Commons per
  [docs/upstream-cozy.md](docs/upstream-cozy.md); read it before changing ESPN reads, writes, lineup or schedule code.
- Collectors write SQLite tables and preferences under `COURTSIDE_DATA_DIR` (`~/.local/share/courtside`):
  server workers (Radar, simulation, breakouts, lab, trades, season, roster watch) and launchd jobs (auto lineup,
  autopilot, out-starter, pundit watch, nightly brief, watchdog, deploy).
- Signals (forecasts, tags, boards, pundit and news reads) compute from saved data and write their own tables. A
  signal is display only until the owner promotes it.
- Decisions read only promoted inputs: the autopilot config (`courtside autopilot --status` prints it; a bare
  `courtside autopilot` is a live run), shared forecast
  assumptions in `forecast_model.py`, and signal-gate promotions (`courtside pundit-minutes`).
- Surfaces: `server.py` serves `frontend/dist` and read-only APIs on loopback; the CLI; ntfy pushes. Pushes carry
  names, teams and times, never model values. Frontend views: Home, Plan, League, Pundits.
- Transactions: lineup POSTs (`espn/lineup.py`, autopilot's free lane) and adds/drops (`espn/roster_swap.py`,
  `espn/waiver_claim.py`). `tests/test_boundaries.py` keeps them out of every server and job path.

## Hard rules

- Never print cookies or serve the database or key files. Read the prod DB read-only and briefly
  (`.venv/bin/python`, `mode=ro`); snapshot it with `Connection.backup`, never `cp`.
- The only POST the server accepts is `/api/jobs/<name>/run` for allowlisted read-only collection jobs.
- Lineup slot moves are authorized: preview, apply, reread ESPN. After any verified roster change, set today's lineup.
- Adds, drops and waiver claims need the owner's explicit yes on the exact transaction, then run at once through
  `courtside swap --apply` (`--next-day` after the lock) or `courtside waiver --add --drop --apply`. Trades have no
  execution path. Never drop or trade Jared McCain without that yes.
- Autopilot may make unattended free-agent swaps, free moves and approved plan steps only under the guards in
  [docs/autopilot.md](docs/autopilot.md), [docs/free-moves.md](docs/free-moves.md) and
  [docs/plan-mode.md](docs/plan-mode.md). Never weaken a guard or change its config without the owner.
- Strategy changes are preregistered and backtested first ([docs/experiments.md](docs/experiments.md),
  [docs/backtesting.md](docs/backtesting.md)); only the owner promotes.
- Scheduled model calls exist only in pundit extraction, the judge, news watch, the nightly brief, the weekly miss
  review and limbo scoring, each with its own cost cap and started only from the CLI or `scripts/nightly_report.py`.
- A change to a job, schedule or transaction lane adds or updates a scenario in [docs/ops-sim.md](docs/ops-sim.md).
- Cozy Commons is public: nothing goes upstream (push, PR, draft) until the owner approves the exact diff, title,
  description and destination. Code of any kind may go public; league data, credentials, owner records, other
  managers' names and the deployment host never do. A public snapshot comes only from `scripts/export_public.py`,
  whose gate must pass (the open-source decision in `docs/decisions/`).

## Recommending moves

- Name every player by his card: one value and one verdict (`courtside card`, [docs/player-card.md](docs/player-card.md)).
  A read that disagrees is a conflict with the card, not a new answer.
- Moves are ranked by the change in our playoff odds: `courtside move-list` ([docs/move-list.md](docs/move-list.md)).
  Record what the owner acts on with `--log`, and how it ended with `--settle`.
- Answer roster questions from the engine. Run `courtside whatif` on the exact move, read its whole output and quote
  its per-day starts, role lines and sanity verdict. Needing hand math is an engine gap: add the missing command or
  field.
- Before any cut, follow the trade-before-drop review in [docs/roster-swap.md](docs/roster-swap.md).
- Adds are one shared matchup budget with no daily cap. Brand-name stars rarely move here; trade targets are
  productive non-brand players unless there is a concrete sell reason.
- Name forecasts by surface and version (matchup v2.2, season v2.1); call one improved only after it beats its
  baseline on saved pregame forecasts.
