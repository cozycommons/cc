# Courtside

A self-hosted fantasy basketball lab for ESPN points leagues: it forecasts matchups, sets lineups, streams free
agents under guards, and keeps a ledger of every strategy it tried, including the ones that lost.

It arrives here in parts, each self-contained and passing its own tests: first the data and the backtest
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
13. **The ESPN client** (this part): a shared read gateway with per-host budgets, a lineup planner that
    replans around locked players, and owner-only add, drop and waiver-claim paths.
14. The app and self-hosting.

## Rebuild the backtest data

```sh
cd courtside
python3.14 -m venv .venv && .venv/bin/pip install --require-hashes -r requirements.txt
PYTHONPATH=backend .venv/bin/python -m courtside.cli stats fetch    # 2019-20 on: 370 pinned files, about 410 MB
# add --from-season 2002 for 2001-02 on (1,000 files, 1.2 GB), or --all for every family
PYTHONPATH=backend .venv/bin/python -m courtside.cli stats clean    # needs the DuckDB CLI
```

`stats fetch` prints a dataset id. Two backtests are comparable only when their ids match. Details:
[docs/backtest-data.md](docs/backtest-data.md). In this part only the `stats` commands are complete; the
rest of the CLI arrives with later parts.

Licensed under Apache-2.0 ([LICENSE](LICENSE)). The data comes from
[SportsDataverse](https://github.com/sportsdataverse/sportsdataverse-data) (MIT) and is downloaded, not
redistributed.
