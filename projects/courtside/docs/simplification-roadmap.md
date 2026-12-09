# Simplification roadmap

Goal: fewer moving parts, one source of truth for what is live, and every past correction enforced by code instead of
prose. Built from the data on 2026-11-27, not from the docs. Approach: Lauren Tan's order of investment (code and
lint first, verification second, prose last; every correction becomes a deterministic check).

## Where the setup contradicts the data or the owner's stated intent

| # | Contradiction | Evidence | Fix (phase) |
|---|---|---|---|
| 1 | Autopilot's code defaults describe superseded rules | `DEFAULTS`: min gain 15, daily cap 1, 2 rotating spots, stream-worth `health`. The owner's decisions (5, 2, 3, `since`) live only in the saved preference; a reset silently reverts them | Defaults = current decisions; saved config holds only `mode` and pins (1) |
| 2 | McCain is called a guarded hold; nothing guards him | Policy store has no `guarded_holds` key; only autopilot's hold pin protects him, so Moves' "Consider" warning never runs | the owner decides; then `courtside policy --guard-hold 4683778` or delete the rule (1) |
| 3 | Expired state kept as if live | Podziemski IR hold `until 2026-10-31` still stored | `courtside policy` prunes expired entries (1) |
| 4 | "Display only" modules supply decision code | `autopilot` imports `sanity.our_drops`, `market_heat.settled_games`, Radar's preference for our team | Shared readers move to one data module; display modules import it, never the reverse (3) |
| 5 | "Operations are the edge, not predictions" (11-13) | About 40 unproven prediction signals since; several failed their own bar and still run daily (absence severity prior, never shown; momentum below its useful bar; luck forecast gain; game-overlap; deadweek lost 371 pts/season) | Retirement rule below (3) |
| 6 | "Follow the data" vs owner overrides without a tripwire | `--stream-worth since`: dev +445, 2026 −82. Matchup v2.2 failed its holdout but has `backtest --moments` as a tripwire; `since` has none | Every override gets a prospective scorecard and a stated rollback trigger (5) |
| 7 | "Notifications never disagree with autopilot" (11-22) | fa-watch and nba-moves page players with an ESPN add link that autopilot's guards may refuse | One notifications module; pages that suggest an add say what autopilot would do (3) |
| 8 | The same event pages twice | `limbo_events` and `nba_moves` both page our players' team changes; a KPJ-type signing pages from fa-watch and nba-moves | One event ledger keyed by player and event (3) |
| 9 | "Surface a stopped model rather than delete it" vs less churn | 132 version tags, 112 tables, 877 commits in 26 days | the owner decides the retirement rule (3) |
| 10 | No import-boundary tests (11-10) vs lint rules (11-27) | The talk's strongest rule is a layer boundary | the owner decides; until then layering is reported by `courtside arch`, not enforced (4) |
| 11 | Exact version pins | `pyproject.toml`: `cryptography==50.0.1`, `pytest==8.3.4`, against the global rule | Compatible ranges (1) |
| 12 | Docs that drift | nba-moves said it polls 07:00–23:00; it runs around the clock. Fixed 2026-11-27 | Docs generated from code where possible (2) |

## Performance, measured 2026-11-27

| Where | Now | Budget |
|---|---|---|
| Database | 13 GB; `add_path_plans` is 12.4 GB, almost all `replay_inputs` (about 6 MB per plan, about 150 plans a day: +0.9 GB/day); 79 tables store JSON blobs | Each part stored once by content hash with keyframe deltas, nothing deleted; growth under 50 MB/day ([decision](decisions/2026-11-27-replay-parts.md)) |
| Radar preference | About 10 MB rewritten into `preferences` on every capture | Captures write rows, not one blob |
| `/api/radar` | 6.1 MB to the phone on every load (others 0.03–0.7 MB) | One view per screen, 300 KB at most |
| API latency | 0.14–0.53 s on the Mac mini (`/api/roster-sync` computes per request) | p95 under 300 ms, nothing computed on request |
| Captures | Median: Radar 31 s, breakouts 29 s, simulation 15 s, trades 11 s. Max: trades 789 s, season 425 s, Radar 289 s | p95 under 60 s; slow parts run as their own steps |
| Test suite | 3,164 tests in 3.5 min | Decision core tested in-memory in seconds |

## Target architecture

Dependencies point one way; nothing reaches back up.

```
espn/     ESPN and other sources, the read gateway          (the only network code)
collect/  jobs that read sources and write raw tables       (append-only, typed columns, content-hash dedupe)
derive/   signals: pure functions, raw tables -> derived     (incremental, versioned, display unless promoted)
decide/   autopilot, lineup, add-path, free lane            (pure core: snapshot in, decision out, `now` passed in)
act/      transaction lane: lock, journal, post, verify     (the only code that writes to ESPN)
serve/    one precomputed view per screen, built after each capture; the API only reads views
notify/   one event ledger and the pushes
store/    schema and repositories: one writer per table, retention per table
```

- `decide/` reads only promoted inputs through `store/` repositories; it imports no `derive/` module directly.
- Work happens once per capture as a pipeline (collect, then derive, then views and events), never on request.
- Hot tables get typed columns instead of JSON blobs; large snapshots are stored once by hash and referenced.
- A pure decision core makes ops-sim replay, property tests and the formal model cheap: same function, recorded
  inputs.

Migration is incremental: each phase below moves one concern into its package without changing behavior, checked
by `scripts/check` and the ops-sim scenarios.

## Phase 0: done 2026-11-27

- AGENTS.md is current architecture and hard rules (69 lines); history in [decisions/](decisions/).
- `scripts/lint.py` on added lines (history comments, clocks bound at load, silent catch-alls, AGENTS.md history and
  length); `.githooks/pre-push`; `scripts/check`.
- Stale memories pruned; archived links fixed.

## Work items

Tracked in beads (`bd ready`, `bd show <id>`; the database is `.beads/` in the main checkout, outside git). This
file keeps the why; beads keeps what is open, its order and its acceptance.

| Epic | Scope |
|---|---|
| `cs-zxa` Phase 1 | Storage (replay inputs by hash, Radar as rows, per-screen views), autopilot defaults = decisions, policy pruning, version ranges |
| `cs-1qp` Phase 2 | Declared job steps with health, `courtside arch`, `courtside reads`, post-deploy smoke, generated docs |
| `cs-n8m` Phase 3 | Notifications module and event ledger, data module, signal retirement, split `cli.py` and `autopilot.py`, lint debt |
| `cs-rzs` Phase 4 | Lint rules from past corrections: gateway-only network, read-only DB, pushes via notify, injected `now`, doc links, layering |
| `cs-2fw` Phase 5 | Property tests, transaction-protocol model check, scorecards and rollback triggers for owner overrides |

Owner decisions (`bd list --label owner`): McCain's guard (`cs-tzq`), the retirement rule (`cs-9ul`), enforcing the
layer rule (`cs-5o2`), Java for TLA+ (`cs-ymv`).

Forecasts and signals stay with preregistered backtests and prospective scorecards; proofs do not fit them.
