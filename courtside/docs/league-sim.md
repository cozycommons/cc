# Backtested fantasy league (league-sim-v1)

Owner, 2026-11-12: "It would even be fun to have a 'back tested' fantasy league with our model.
But without the knowledge of the future and see how we would do with various drafting strategies
etc" and "we must not overfit".

`research/league_sim/` replays a past NBA season as a 12-team head-to-head points league. Every
draft pick, add and lineup is decided from information available before that moment. It is a
research toy: no runtime forecast, autopilot, trade gate, lineup or publish path reads it, and a
result here changes nothing in the app.

Rerun the whole study (about 10 minutes on four workers):

```
~/repos/courtside/.venv/bin/python -m research.league_sim.run --seasons all
```

`--seasons dev` runs only 2020-2025; `--report` rebuilds the tables from the saved rows. Output:
`research/league_sim/rows-2026-11-12.jsonl.gz` (every league run), `results-2026-11-12.json` and
`results-2026-11-12.md`. It reads `~/.local/share/courtside/nba-stats` through the DuckDB CLI and
writes nothing there.

## Known limits, up front

- **ESPN projections and ADP are not archived.** "The market" is modeled: the eleven opponents
  draft on our own pre-season per-game projection times a consensus error (log-normal, σ .10)
  and a manager error (σ .05). A real draft room's ADP is not this.
- **Injury status as known on the day is mostly missing.** Official injury reports exist only from
  December 2018 and are not used here. The simulator's only injury signal is box-score absence:
  a player whose team's last two games he missed is treated as out today.
- **League-mates are robots.** All eleven opponents draft the same way (with independent noise)
  and stream the same way. Real managers trade, panic, hoard and go dormant. No trades are simulated.
- **Roster knowledge is read ahead; production is not.** The draft pool is every player who
  appears in a box score this season (played or not), and a player's team on a day is his next
  listed team. That is who is on an NBA roster and where, which a drafter knows. It means a
  player who sat the whole season (Klay Thompson in 2020 and 2021) is not draftable, and
  retired players are excluded. No points, minutes or appearances are read ahead.
- **Positions are approximate** (below), and the IR slot is not simulated.
- **Seasons are few.** Six dev seasons (two irregular) and one holdout. See "What the numbers
  can support".

## League rules used

From ESPN mSettings saved in the Radar snapshot (read-only, 2026-11-12):

| Rule | Real league | Simulated |
|---|---|---|
| Teams | 12 | 12 |
| Scoring | PTS + REB + 2 AST + 4 STL + 4 BLK − 2 TO + 2 FGM − FGA + FTM − FTA + 3PM | same, from box scores |
| Starters | PG, SG, SF, PF, C, G, F, 3 UTIL | same |
| Bench / IR | 3 / 1 | 3 / not simulated |
| Center limit | 4 | 4 |
| Regular season | 19 one-week matchups | min(19, weeks − 4); week 1 runs opener to Sunday, then Monday–Sunday, weeks without games skipped |
| Playoffs | 4 teams, 2-week rounds, seeded by H2H record | 1v4, 2v3, final; wins then points; higher seed wins a tie |
| Adds | 1 per scoring day, summed per matchup (7 a normal week) | 1 per game day in the period: 7 a normal week, 14 for a 2-week round |
| Waivers | 24 hours, processed Sundays | a dropped player is unavailable the next day; no claims |
| Lineup lock | per game | set once per day before any game, from as-of values |

Free agents are every pool player not rostered. When two teams want the same player, teams act
each day in a random claim order (first come, first served), drawn per replication.

**Position eligibility.** Box scores list one position per player per game; the simulator uses
the most common listing in the latest earlier season (a newcomer uses this season's). PG → PG, G;
SG → SG, G; G → PG, SG, G; SF → SF, F; PF → PF, F; F → SF, PF, F; C → C; everyone → UTIL.
ESPN gives many players two positions (PG/SG, PF/C), so real eligibility is looser.

**Season shapes.** 2019-20: weeks from the opener to the March shutdown, then the bubble; the
two playoff rounds land on early March and the first bubble weeks. 2020-21: 72 games, a December
start, so 17 regular weeks. Regular seasons end in late February or March as in the real league,
whose regular season ends 2027-02-28.

## As-of projections

Both are fixed rules declared in `protocol.json`, not fitted to simulated results.

- **Pre-season**: weights 5/4/3 on the last three seasons' played games, regressed toward the
  earlier seasons' population mean by 15 games, times a fixed age curve (+2.5%/yr under 26, flat
  26–29, −3%/yr after, floor .7). Availability is weighted played / team games, regressed toward
  .70 by 20 team games. Expected games = 82 × availability; the replayed season's schedule is not
  read. Rookies (no earlier played game) get the median first-season per-game mean of earlier
  debuts (9.5 FPTS/G for 2022), so a top pick like Cade Cunningham is valued as an average rookie.
- **In-season** (the shrunk baseline from [backtesting](backtesting.md)): (season-to-date points
  + 10 × pre-season ppg) / (games + 10), recomputed each morning from games before that day.

`AsOf` in `data.py` returns only rows with a game date strictly before the decision time, the same
contract as the as-of loader being added to `research/backtest/` in parallel. **Merge the two
loaders** once that lands. `tests/test_league_sim.py` rewrites every box score from mid-season on
and checks that every projection row up to that day, the draft and every swap and lineup through
that day are identical; making the view include the decision day fails that test.

## Strategies and policies (fixed before scoring)

Draft strategies (snake, 13 rounds; each takes the best-scored player that keeps the seven
positional slots fillable and the C limit):

| Strategy | Score |
|---|---|
| best_ppg | projected points per game |
| best_total | ppg × expected games (durability-aware) |
| vor | total over the replacement total in its group (48 G, 48 F, 24 C) |
| stars_scrubs | ppg² × games: convex, a 50/g star over two 35/g players |
| balanced_floor | (ppg − 0.5 × game-to-game SD) × games |
| young_upside | total × (1 + 0.03 × years under 25) |
| injury_discount | total, but a player who played under 55% last season is valued as healthy (85%) |
| market | noisy ppg; the eleven opponents' strategy |

In-season policies: **none**; **stream** (daily: if a start is open, drop the weaker of the bottom
two roster spots who is not starting today for the best free agent with a game today, by ppg ×
team games left this period, with a 5-point edge, up to two a day; the opponents' policy);
**form_chaser** (period start: up to three swaps of the coldest player for the hottest free agent
by last five games within 15 days); **shrunk_picker** (period start: up to three swaps by
rest-of-season shrunk value, 30-point edge).

The **oracle** drafts on realized season totals. It knows the future by design and is reported as a
leaky ceiling; tests require it to beat every real strategy on the synthetic season.

## Not overfitting

1. `protocol.json` (strategies, constants, seasons, 100 replications, metric, stability and
   confirmation rules) was committed before the first scored run.
2. Development used the synthetic season and mechanics-only checks on dev seasons (loading,
   period shapes, timing and the projection top 12 for 2022); no strategy result was read before
   the protocol commit.
3. The holdout, 2025-26 (season 2026), is scored once after the dev result is final.
4. Every candidate is reported, losers included. Ideas that come from the results go to
   `next_experiments`, not into this run.

### Trial ledger

| # | Date | Run | Seasons | Replications | Notes |
|---|---|---|---|---|---|
| 0 | 2026-11-12 | mechanics: three pairings, timing only | 2022 | 1 | 0.12 s per league; no outcome printed |
| 1 | 2026-11-12 | scored dev run, protocol a46d4ec unchanged (authored 18:16 PT; the dev run started after it) | 2020-2025 | 100 | 19,800 leagues, 820 s on 4 workers |
| 2 | 2026-11-12 | holdout, scored once | 2026 | 100 | 3,300 leagues, 136 s; nothing changed after trial 1 |

## What the numbers can support

Seasons are the independent units: the same NBA season replayed 100 times varies draft slots and
noise, not basketball. Six dev seasons give a t interval with 5 degrees of freedom (t = 2.57), so
only large, consistent effects show. A candidate that leads in all six seasons would do so by
chance 3.1% of the time; with about ten headline candidates, one such fluke is roughly a 27%
event, which is why the holdout must also agree.

## Results (2026-11-12)

Full tables, per-season matrices, ranks and the 32-cell grid:
[results-2026-11-12.md](../research/league_sim/results-2026-11-12.md). Δ = focal regular-season
points minus the baseline (market draft + stream, identical to the opponents) in the same
replication. Dev = mean of six season values ± t half-width; holdout ± 1.96 SE.

**Null check passes.** The baseline wins 9.2% of dev titles (expected 8.3%) and makes the playoffs
33.2% of the time (expected 33.3%); holdout 12% and 38%.

**Draft strategies** (in-season: stream, like the opponents):

| Draft | Dev Δ pts | Dev title | Dev playoffs | Holdout Δ pts | Holdout title |
|---|---|---|---|---|---|
| young_upside | +2384 ± 753 | 35.5% | 86.2% | +1315 ± 339 | 22% |
| stars_scrubs | +2423 ± 593 | 34.7% | 85.2% | +1089 ± 358 | 14% |
| best_total | +2359 ± 692 | 34.8% | 86.5% | +1140 ± 350 | 13% |
| vor | +2310 ± 697 | 31.5% | 85.3% | +1001 ± 343 | 15% |
| balanced_floor | +2263 ± 697 | 30.8% | 82.3% | +1059 ± 359 | 17% |
| injury_discount | +1980 ± 694 | 29.2% | 78.2% | +1060 ± 353 | 13% |
| best_ppg | +1818 ± 403 | 26.3% | 74.0% | +969 ± 381 | 17% |
| market (baseline) | 0 | 9.2% | 33.2% | 0 | 12% |
| oracle (leaky ceiling) | +5296 ± 573 | 77.5% | 99.8% | +5124 ± 288 | 78% |

**In-season policies** (draft: market, like the opponents):

| Policy | Dev Δ pts | Dev title | Dev playoffs | Holdout Δ pts | Holdout title |
|---|---|---|---|---|---|
| stream (baseline) | 0 | 9.2% | 33.2% | 0 | 12% |
| shrunk_picker | −1248 ± 361 | 1.3% | 12.0% | −1324 ± 182 | 2% |
| form_chaser | −1505 ± 974 | 1.2% | 10.2% | −2087 ± 218 | 0% |
| none | −3318 ± 365 | 0.7% | 3.3% | −4287 ± 315 | 1% |

### What holds and what does not

- **Streaming beats not streaming, every season.** Policy ranks are identical in all six dev
  seasons except form chaser and shrunk picker swapping places (Kendall W .91), and the holdout
  agrees. Standing still costs about 3,300 points and nearly every title. Caveat: the opponents
  stream, so this says "don't fall behind streamers", not that streaming is free of drop costs a
  human would feel.
- **Every rule-based draft beats the market, every season, holdout included** (all seven
  "confirmed" under the protocol). Read this carefully: the market is our own projection plus about
  11% noise, so a noise-free drafter with the same projection wins. The edge is mostly "draft on
  a clean board", and it halves on the holdout (+1,000 to +1,300 against +1,800 to +2,400).
- **The order among the seven draft strategies is not stable.** They sit within about 600 points
  of each other and ranks reshuffle (Kendall W .65). Three patterns repeat, all exploratory, not
  protocol tests: injury_discount is in the bottom two of the seven in all six dev seasons (middle
  on the holdout); best_ppg (ignoring durability) is last of the seven in four dev seasons but
  first in 2024, and lowest on the holdout; young_upside is first or second in four of six and
  first on the holdout. None is enough to change how we draft.
- **The scoring works.** The future-knowing oracle beats everything by about 5,000 points and wins
  about 78% of titles; real strategies capture under half of that gap.

### How far this league is from ours

- Scoring scale matches: simulated baseline teams average 1,126–1,250 points a week; our real
  league's first three matchups averaged 1,038, 1,196 and 1,266.
- Opponents are busier and more uniform than ours. Simulated streamers average about 5.5 adds a
  week; our league-mates made 3 to 25 adds in the first 3.3 weeks (about 1 to 7.5 a week, median
  about 3). Nobody here trades, tanks or misses a lineup.
- Opponents share our projection. Real managers draft on ESPN ranks and news we did not archive,
  so the large "beat the market" edge should not be expected against them.

## Next experiments (not run; ideas that came from these results)

1. Compare the seven draft strategies against each other, with best_total as the declared
   baseline, so the market-noise edge cancels; pre-register best_ppg < best_total and young_upside
   > best_total as the two hypotheses.
2. A market that does not share our model: opponents drafting on last season's per-game alone,
   or on a different age curve, so "beat the market" measures something.
3. Mixed opponents: a few dormant managers and a few heavy streamers, matching our league's
   observed add counts.
4. Injury reports (2020 onward in the clean layer) as day-of status, the IR slot, and two-position
   eligibility.
5. Merge `AsOf` with research/backtest's as-of loader.
