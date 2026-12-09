# Games-missed walk-forward, 2000–2022 (games-missed-walkforward-v1)

**Bar met on MAE, with two caveats.** Unchanged games-missed-v2.1 beats the league average on
season MAE in every era, including 2017–2022. It is also optimistic in every era: it over-predicts
games played by 5–8 points for ordinary players and 10–12 points for the predicted-worst decile.
On Brier it does not beat horizon-v1's flat 0.773 in 2017–2022. And the app's pile-up number
under-states how often two of eight core players are out at once: 45% observed in 2017–2022
against 31% predicted. Nearly all of that gap comes from per-player rates being too low, not
from correlation between players. Late-season windows are the exception.

Research only. Nothing reads this: no hold value, keep cost, autopilot, forecast, ledger row (g)
or publish path changes. Historical evidence promotes nothing; only the owner promotes.

[Protocol](../research/games-missed-walkforward/protocol.json) (committed before scoring) ·
[results](../research/games-missed-walkforward/results.json) ·
`scripts/games_missed_walkforward.py` (refuses an existing output).

## Setup

- **Model.** `games_missed.estimate()` exactly as deployed: recency .8, 20 cell and 20 player
  pseudo-games, half of v1's deviation from the unweighted rotation league mean. No refit.
- **Walk-forward.** Each target season T (2000–2022) is predicted from the trailing five seasons
  (T−5 … T−1), the same depth as today's packaged 2022–2026 history. 1999 is history only.
- **Data.** `research/games-missed/wide-history.json` (the v3 study's stitch over on-disk ESPN
  regular-season boxes), unchanged. Day-level tenure for windows was rebuilt from the same boxes
  with the same rule; it matched 11,608 of 11,609 rows (one 1999-era duplicate-row ambiguity, not
  in any pile-up pool). No network reads.
- **Baselines.** The league mean is the unweighted rotation played share over the same five-season
  window (0.79–0.89 by season). horizon-v1 is the constant `ACTIVE_LONG_PLAY` = 0.7727.
- **Scores.** MAE and per-game Brier per player-season, each weighted equally. Paired
  model-minus-baseline gaps, player-clustered percentile bootstrap, 2,000 draws, seed 20261112.

### Data use

2000–2021 were never used to fit or score v2.1. Their outcomes were already inspected by the
v3 catastrophic follow-up (1999–2026), and 2002–2021 entered the rejected v3 penalty fit, so they
are not pristine. 2022 was training input for v2's selection and the packaged history; it is
scored here for the first time and is labeled reused. Looks: `games-missed:2000-2021` look 1,
`games-missed:2022` look 1 (reused). Dropping 2022 from 2017–2022 changes nothing (sensitivity s3).

### Eras and schedule breaks

| Era | Targets | Breaks |
| --- | --- | --- |
| E1 | 2000–2005 (1999 as history) | 1999 50-game lockout feeds 2000–2004 predictions; 29 teams until 2005; the 2000 source is missing 27 games |
| E2 | 2006–2012 | 2012 66-game lockout; 2009–2012 sources carry no DNP flag (absence comes from missing boxes, as everywhere) |
| E3 | 2013–2016 | none |
| E4 | 2017–2022, load-management era | 2020 suspension and bubble (8 teams stopped at ~65 games); 2021 72 games with health-and-safety absences |

All seasons are in the primary result. Sensitivities below drop the broken seasons; none
changes a conclusion.

## 1. Season skill: MAE and Brier

Paired gap = v2.1 minus baseline (negative is better), 95% player-clustered interval.

| Era | Player-seasons (players) | v2.1 MAE | League-mean MAE | horizon-v1 MAE | Gap vs league mean | Gap vs horizon-v1 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **E4 2017–22** | 1,443 (465) | .1682 | .1751 | .1796 | **−.0069 [−.0099, −.0039]** | **−.0114 [−.0155, −.0072]** |
| E3 2013–16 | 934 (365) | .1563 | .1686 | .1813 | −.0122 [−.0158, −.0088] | −.0250 [−.0307, −.0195] |
| E2 2006–12 | 1,571 (442) | .1668 | .1764 | .1924 | −.0096 [−.0125, −.0066] | −.0255 [−.0304, −.0205] |
| E1 2000–05 | 1,255 (408) | .1598 | .1654 | .1879 | −.0056 [−.0087, −.0023] | −.0281 [−.0348, −.0214] |
| All | 5,203 (1,040) | .1636 | .1720 | .1858 | −.0084 [−.0100, −.0067] | −.0221 [−.0249, −.0191] |

Era-weighted (4:3:2:1, recent first): −.0089 [−.0108, −.0070] vs league mean, −.0200
[−.0227, −.0170] vs horizon-v1. Twenty-two of 23 seasons favor v2.1 over the league mean on MAE
(2005 is the exception, by .0024). Against horizon-v1, the large old-era gaps mostly say
0.773 is the wrong level for 2000–2016, when rotation players played 83–89% of games.

| Era | v2.1 Brier | Gap vs league mean | Gap vs horizon-v1 |
| --- | ---: | ---: | ---: |
| **E4** | .1936 | **−.0030 [−.0049, −.0012]** | **+.0006 [−.0012, +.0025]** |
| E3 | .1674 | −.0043 [−.0062, −.0024] | −.0024 [−.0046, −.0003] |
| E2 | .1674 | −.0041 [−.0063, −.0022] | −.0019 [−.0039, +.0002] |
| E1 | .1608 | −.0019 [−.0039, −.0001] | +.0011 [−.0015, +.0038] |

v2.1 ranks players better than any constant (MAE), but its level is too high, and squared error
punishes that. In 2017–2022 a flat 0.773 ties it on Brier.

| Sensitivity | n | Gap vs league mean | Gap vs horizon-v1 |
| --- | ---: | ---: | ---: |
| s1 E4 without 2020–21 | 963 | −.0065 [−.0102, −.0031] | −.0125 [−.0177, −.0076] |
| s2 E2 without 2012 | 1,344 | −.0101 [−.0133, −.0070] | −.0265 [−.0318, −.0213] |
| s3 E4 without 2022 | 1,185 | −.0069 [−.0102, −.0038] | −.0126 [−.0176, −.0080] |

### Against the bar

- E4 MAE gap excludes zero against both baselines: **yes**.
- No other era worse beyond its interval: **yes**. Every era's MAE gap is negative with an
  interval below zero.
- **Evidence for promotion: met.** That is evidence for the owner, not a clean pass. The split
  was partly seen before (above), the Brier result in E4 is a tie with horizon-v1, and the
  calibration below is off. Ledger row (g)'s prospective test is unchanged and still decides.

## 2. Tail calibration

Within each season, players sorted by predicted share. Bias = predicted minus realized share, in
points; positive means v2.1 under-predicts missed games. Measured only; no fix in this study.

| Era | Group | n | Predicted | Realized | Bias [95%] |
| --- | --- | ---: | ---: | ---: | ---: |
| **E4** | worst decile | 147 | 70.2 | 60.6 | **+9.6 [4.9, 14.6]** |
| **E4** | worst quintile | 291 | 73.4 | 65.2 | **+8.2 [5.2, 11.5]** |
| **E4** | rest | 1,152 | 84.2 | 76.3 | +7.9 [6.6, 9.2] |
| E3 | worst decile | 95 | 71.9 | 60.2 | +11.7 [6.0, 17.5] |
| E3 | worst quintile | 187 | 75.2 | 66.1 | +9.0 [5.1, 13.0] |
| E3 | rest | 747 | 86.1 | 81.4 | +4.7 [3.3, 6.2] |
| E2 | worst decile | 161 | 72.1 | 61.4 | +10.7 [5.6, 16.0] |
| E2 | worst quintile | 317 | 75.6 | 67.5 | +8.1 [4.6, 11.8] |
| E2 | rest | 1,254 | 86.5 | 81.2 | +5.4 [4.1, 6.7] |
| E1 | worst decile | 128 | 74.0 | 69.8 | +4.2 [−1.1, 9.5] |
| E1 | worst quintile | 252 | 77.9 | 72.2 | +5.7 [2.1, 9.2] |
| E1 | rest | 1,003 | 89.3 | 82.2 | +7.1 [5.7, 8.5] |

The worst tail is optimistic by about 10 points from 2006 on, about the same as the 2025 holdout
(predicted 67.5%, played 52.6% there). But the rest of the population is optimistic too, by 5–8
points. In 2017–2022 the tail is barely worse than everyone else (9.6 vs 7.9). So the main miss
is a level shift for everyone, with a modest extra tail effect after 2006 and none in 2000–2005.
A likely mechanism, not tested: the league mean comes from rotation seasons (≥20 minutes, ≥10
games), while the scored seasons include players who lost that role or most of the season.

## 3. Pile-up risk in drafted cores

Each season T, the pool is the top 120 by season T−1 fantasy points per played game (≥20 games,
league ruler), with a season-T row. 200 rosters per season take one player from each of eight
tiers of 15. Windows are consecutive 14-day calendar blocks from opening night. "Mostly out" means
missing 4+ of the player's team games in the window (the app's rule), counted only when he had at
least 4. The app's prediction uses v2.1's walk-forward share and the walk-forward clustering
factor (0.82–0.89, vs 0.80 today), independent players. "Independence, true marginals" uses each
player's own realized window rate that season. The gap between that and observed is pure
dependence between players.

| Era | Roster-windows | Observed P(2+ of 8) | App | Independence, true marginals | Observed − app | Observed − independence |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **E4** | 14,062 | **45.3% [41.5, 49.2]** | 31.1% | 45.5% | **+14.2 [10.6, 17.9]** | −0.2 [−3.6, 3.2] |
| E3 | 9,600 | 34.5% [30.0, 39.0] | 27.7% | 34.3% | +6.8 [2.2, 11.3] | +0.2 [−4.0, 4.5] |
| E2 | 16,195 | 33.3% [30.0, 36.6] | 27.0% | 33.7% | +6.3 [3.0, 9.6] | −0.4 [−3.3, 2.5] |
| E1 | 14,399 | 30.9% [28.0, 33.9] | 19.3% | 31.0% | +11.6 [8.9, 14.3] | −0.1 [−2.4, 2.2] |
| E4 without 2020–21 | 9,960 | 44.7% | 30.7% | 44.8% | +14.0 [9.3, 18.6] | −0.1 [−4.5, 4.0] |

In 2017–2022 a core player was mostly out in 18.7% of his windows; the app's average was 14.2%.
Expected players mostly out per window: 1.50 observed vs 1.12 app. Players with unknown history:
1 of 720 pool player-seasons in E4 and none earlier, so the app's floor effect is negligible here. Intervals
resample (season, window) blocks and ignore cross-window player dependence, so they are too narrow.

**Timing breaks the stationary assumption.** Over a whole season, independence with the right
per-player rates matches the observed rate. Within the season it does not:

| Part of season (all eras, ~13 windows) | Approx. dates | Observed P(2+) | Independence | App |
| --- | --- | ---: | ---: | ---: |
| First fifth | late Oct – late Nov | 27.2% | 36.5% | 26.5% |
| Second | Dec – mid-Jan | 34.2% | 36.0% | 26.2% |
| Third | mid-Jan – early Feb | 34.9% | 36.0% | 25.8% |
| Fourth | Feb – ~Mar 20 | 39.3% | 35.8% | 25.8% |
| Last | ~Mar 21 – season end | **58.1%** | 37.0% | 26.2% |

Per-player mostly-out rate by fifth, 2017–2022: 14.1%, 19.0%, 20.0%, 19.4%, 25.3% (earlier eras
rise from 11–13% to 18–25%). That is the late-season shutdown and rest pattern every team shares,
and it is the main source of positive dependence. This league's final (Mar 15–28) straddles the
last two fifths, and the semifinal (Mar 1–14) sits in the fourth. Fifths are by window index, so
dates are approximate, and this split by fifth was pre-registered as descriptive. A March-specific
pile-up estimate would be a new study.

**Same-team correlation is not established.** Co-out lift is the number of pair-windows with both
players mostly out, divided by what their own rates predict:

| Era | Same-team pair-windows | Same-team lift | Cross-team pair-windows | Cross-team lift |
| --- | ---: | ---: | ---: | ---: |
| E4 | 15,104 | 1.06 [0.95, 1.19] | 482,653 | 1.05 [1.02, 1.07] |
| E3 | 9,972 | 1.07 [0.91, 1.24] | 332,748 | 1.07 [1.03, 1.12] |
| E2 | 16,092 | 1.09 [0.97, 1.23] | 559,006 | 1.05 [1.02, 1.09] |
| E1 | 15,635 | 1.00 [0.86, 1.15] | 495,629 | 1.02 [0.99, 1.05] |
| All | 56,803 | 1.06 [0.99, 1.12] | 1,870,036 | 1.05 [1.03, 1.06] |

Two players across the league are about 5% more likely to be out together than independent rates
say; that is the shared calendar. Teammates are no more correlated than strangers within these
intervals, even in 2021's protocol season (E4 without 2020–21 gives 1.09 [0.94, 1.24]).

## What this means

1. v2.1's ranking of who misses more holds across 23 seasons and four eras. That part of the
   2025 holdout was not luck.
2. Its level is too optimistic for everyone, and most of all for the worst decile. Any use of
   `share` as an absolute number (pile-up, `value × share`) inherits a 5–10 point overstatement of
   games played. The relative display (`value × share / 0.773`) cancels part of the level error,
   though not the extra tail error. Not tested here.
3. The app's pile-up line (51% on 2026-11-12) is likely low, and more so for March windows. The
   fix is per-player rates and a calendar term, not a correlation term. Both are candidates for a
   later, separately pre-registered experiment, not something this study changes.

## Limits

- Players with no source row in a season (retired, or a whole season missed with no box rows) are
  invisible. That biases realized shares and pile-up rates **up** for exactly the catastrophic cases.
- Tenure is inferred: full-season for established players, first appearance for new ones, midpoint
  splits for trades. Late signings and G League stints count as misses.
- All-cause absence: coach decisions, rest, suspensions and injuries are not separated.
- Pile-up pools use last season's per-game value, a proxy for draft position, not real drafts.
- Two eras' MAE gaps against horizon-v1 mostly measure a level difference, not skill.
- Partly exposed history (see Data use). Prospective row (g) remains the decision evidence.

Verification: `tests/test_games_missed_walkforward.py` (5 tests) covers the reusable pieces
(window status, Brier, cluster bootstrap, pair lift). Full Python suite: 2,265 passed, 1 skipped
(122 s). The scoring pass ran once, in 17 seconds.
