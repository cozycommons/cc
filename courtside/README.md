# Courtside

A self-hosted fantasy basketball lab for ESPN points leagues: it forecasts matchups, sets lineups, streams free
agents under guards, and keeps a ledger of every strategy it tried, including the ones that lost.

It arrives here in parts. Each part is self-contained and passes its own tests:

1. **Backtest data** (this part): NBA box scores from 1993-94 and play-by-play from 1996-97, pinned by SHA-256 and rebuilt
   from public files in two commands.
2. ESPN client: lineups, roster moves and waiver claims that refuse unsafe writes.
3. Forecasts: matchup and season odds, scored against plain baselines.
4. Experiment lab: preregistered backtests and the full results ledger.
5. Player reads: one value and one verdict per player.
6. Autopilot: unattended add/drops behind owner-set guards.
7. The app: server, CLI and web UI.
8. Self-hosting: scheduled jobs, auto-deploy and a watchdog on one Mac.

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
