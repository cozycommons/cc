# Courtside

A self-hosted fantasy basketball lab for ESPN points leagues: it forecasts matchups, sets lineups, streams free
agents under guards, and keeps a ledger of every strategy it tried, including the ones that lost.

It arrived here in 14 parts, each self-contained and passing its own tests: first the data and the backtest
harness, then where naive models broke and the measured fix, then the outputs and decisions built on them.

1. **Backtest data**: NBA box scores from 1993-94 and play-by-play from 1996-97, pinned by SHA-256.
2. **Backtest harness**: purged walk-forward folds, cluster-bootstrap intervals, multiple-testing
   control and an append-only trial ledger.
3. **Box-score form**: per-played-game scoring hides missed games.
4. **Matchup Monte Carlo**: win probabilities scored against a normal baseline.
5. **Matchup calibration**: availability and streaming in the expected margin.
6. **Realized mean**: shrinking ESPN projections toward games actually played.
7. **OUT with no return date**: play rates by games already missed.
8. **Absent players**: a stopping rule for holding a player away from his team.
9. **Experiment ledger**: every study, preregistered, including the failures.
10. **Season Monte Carlo**: playoff and title odds, checked on sealed held-out leagues.
11. **Player reads**: one value and one verdict per player, with durability and borrowed-minutes reads.
12. **League sim and autopilot**: unattended add/drops behind guards, settings chosen in simulation.
13. **The ESPN client**: a shared read gateway with per-host budgets, a lineup planner that
    replans around locked players, and owner-only add, drop and waiver-claim paths.
14. **The app and self-hosting** (this part): the web app, the scheduled jobs as launchd templates, and
    a deploy job that fast-forwards a clean checkout and swaps the frontend build atomically.

## Rebuild the backtest data

```sh
cd courtside
python3.14 -m venv .venv && .venv/bin/pip install --require-hashes -r requirements.txt
PYTHONPATH=backend .venv/bin/python -m courtside.cli stats fetch    # 2019-20 on: 370 pinned files, about 410 MB
# add --from-season 2002 for 2001-02 on (1,000 files, 1.2 GB), or --all for every family
PYTHONPATH=backend .venv/bin/python -m courtside.cli stats clean    # needs the DuckDB CLI
```

`stats fetch` prints a dataset id. Two backtests are comparable only when their ids match. Details:
[docs/backtest-data.md](docs/backtest-data.md).

## Run the app

```sh
cd courtside
(cd frontend && npm ci && npm run build)
PYTHONPATH=backend .venv/bin/python -m courtside.cli connect --league YOUR_LEAGUE --season 2027  # prompts for SWID and espn_s2
PYTHONPATH=backend .venv/bin/python -m courtside.cli serve       # http://127.0.0.1:4178
```

Cookies are stored encrypted under `~/.local/share/courtside` (`COURTSIDE_DATA_DIR` moves it), never in the
repo. The server binds to loopback and its only POST runs allowlisted read-only collection jobs. Add/drop and
waiver commands preview unless given `--apply`. The scheduled jobs (lineups, autopilot, alerts, watchdog,
deploy) are macOS launchd templates in [deploy/launchd](deploy/launchd/README.md) and run only once installed.
Autopilot's default mode, `shadow`, records add/drop swaps without submitting them but does execute free moves
(an OUT player to IR plus an add, no drop); `courtside.cli autopilot --status` prints the settings, `--mode off`
stops all execution, and [docs/autopilot.md](docs/autopilot.md) lists the guards.

Licensed under Apache-2.0 ([LICENSE](LICENSE)). The data comes from
[SportsDataverse](https://github.com/sportsdataverse/sportsdataverse-data) (MIT) and is downloaded, not
redistributed.
