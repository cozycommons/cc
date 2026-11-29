# Trade value experiment, 2026-11-12

No candidate passed. Runtime trade prices, whatif, board rows and season-risk remain unchanged.
No `trade-value-v1` is promoted. Autopilot, planner_basis, holds, execution guards,
lineup, forecasts and publish are untouched. The known availability double discount
in season-risk remains a follow-up, per the owner's instruction to change nothing
if the experiment finds no winner.

## Fixed question and bar

Predict rostered players' next five games **played**, with next ten secondary.
The pre-run bar was at least 0.5 FPTS/game lower MAE than the conditional autopilot
baseline both overall and for top-50 projections, with a player-bootstrap 95%
interval excluding zero for both gains. Five variants, one chronological split,
no final-split tuning; budget at most two hours. This was one local experiment,
not a new collection job or prospective promotion.

Cuts are daily at 12:00 UTC. November 4 at 12:00 UTC begins the held-out split.
Blend k is selected from 5, 10, 20 on earlier cuts whose entire next-five target
was observed before that split. There are 91 such training rows; every blend
selected k=20. a and b have no fitted constant. Candidate e is a last-five
production blend with n capped at five. No second candidate search was run.

## Data and leakage controls

Source SQLite was opened with `mode=ro`, timeout=10 and query_only. Outcome cutoff
was 2026-11-12T08:08:59.501601+00:00. Dated pregame lab, breakout and minutes-trend
captures supply projections, via minutes_trend.captures; no current ESPN projection
is substituted for past cuts. Each cut uses its latest available dated capture.
Box lines come from minutes_trend.box_lines and the scoring stored in that capture.
Production diagnostics use fraud_watch.league_scoring. DNPs and unreadable stats
are excluded rather than zeroed. Predictor boxes must be observed before the cut;
target boxes must be observed by the outcome cutoff.

The minutes factor is reconstructed with the current minutes_read algorithm,
including its tripwire, borrowed-role cap, and a shrink fit settled by each cut.
Pundit adjustments are read as-of each cut, with the latest prior saved injury feed.
Missing historical injury coverage remains unknown. This estimates the current
pricing rule on dated projections, not an exact replay of every historic deployment,
owner switch or recent-pickup bias correction. Current roster membership defines
the cohort, so survivorship and collection coverage can bias results.
The baseline removes ros_value's availability factor. The shipped-scale comparison
uses **0.97**, the actual learned.value('active_play') default used by ros_value,
not the diagnosis's 0.945. horizon-v1's long-run rate is a different term.

A harness audit found that minutes_read's tripwire can see late-collected boxes
in retrospective calls. The experiment filters its box source as-of each cut;
no live minutes code was changed. Baseline accounting was corrected before the
record below; the split, candidate family and pass bar were unchanged.

There are 603 evaluable player-cuts, 120 players. The final split has only 41
player-cuts, all November 4, including just 11 top-50 players. Later cuts lack five
settled games. Top-50 means highest dated projection among the available rostered
cohort at that cut, not today's top 50. Next-ten has 58 rows / 19 players overall
and **none in the final split**. Those results are descriptive, not validation.

## Scores

All entries are FPTS per played game. Positive bias means overprediction.
The intervals resample whole players (2,000 draws, seed 1041), preserving their
repeated cuts and overlapping target windows. Intervals do not account for shared
date shocks. All-date columns include training data and are descriptive.

| Rule | All MAE | All top-50 MAE | Final MAE | Final bias | Final top-50 MAE | Top-50 bias | Next-10 MAE (all) |
|---|---:|---:|---:|---:|---:|---:|---:|
| Conditional autopilot baseline | 5.869 | 6.111 | 5.170 | -0.005 | 8.351 | 0.066 | 4.909 |
| Autopilot as shipped (×0.97) | 5.886 | 6.075 | 5.216 | -0.890 | 8.266 | -1.121 | 4.879 |
| a. ESPN × shrink | 6.403 | 6.425 | 6.338 | 1.092 | 8.392 | 1.073 | 5.030 |
| b. Minutes price floored at realized mean | 6.759 | 7.086 | 6.103 | 2.442 | 8.118 | 2.435 | 6.051 |
| c. Season realized + projection, k=20 | 6.163 | 6.306 | 5.995 | 1.050 | 7.982 | 1.010 | 5.133 |
| d. Season realized + minutes projection, k=20 | 5.769 | 6.068 | 5.045 | 0.196 | 7.923 | 0.229 | 4.959 |
| e. Last-five realized + projection, k=20 | 6.187 | 6.316 | 5.990 | 1.221 | 8.006 | 1.031 | 5.133 |

| Candidate | Final gain over baseline [95% player interval] | Final top-50 gain [interval] |
|---|---:|---:|
| a. ESPN × shrink | -1.168 [-1.801, -0.540] | -0.041 [-0.929, +0.792] |
| b. Minutes price floored at realized mean | -0.932 [-1.924, +0.019] | +0.233 [-2.136, +2.447] |
| c. Season realized + projection, k=20 | -0.824 [-1.363, -0.272] | +0.370 [-0.787, +1.404] |
| d. Season realized + minutes projection, k=20 | +0.126 [-0.171, +0.430] | +0.428 [-0.146, +1.012] |
| e. Last-five realized + projection, k=20 | -0.820 [-1.421, -0.234] | +0.346 [-0.853, +1.449] |

The best candidate d improves final MAE by 0.126 overall and 0.428 in the top-50
subset. Both fall short of 0.5 and both intervals include zero. There is no
supported new value rule or constants to ship. Full scores and sample sizes,
including next-ten and all-date intervals, are in
[aggregate evidence](../research/trade-value-2026-11-12.json).

## Diagnosis and current prices

The named prices and stacked discounts reproduce. The current 150-player sample
with five or more played games gives raw ESPN MAE 5.695 / bias +2.543;
ESPN × shrink (0.894092) MAE 5.178 / bias −1.062. Applying the raw minutes factor
makes MAE 3.986 / bias −2.171; the full current planner/ros_value chain is
4.509 / −2.977. For ESPN ≥38, shrink alone is 4.473 / −0.518;
adding minutes is 4.587 / −2.352; full current pricing is 5.033 / −3.040.
These contemporaneous comparisons are in-sample, and the raw-factor intermediate
omits planner corrections such as borrowed-role caps and pundit terms.

The diagnosis therefore identifies real underpricing of several stars and a
real availability double discount in season-risk, but it does not establish
that replacing minutes with realized production predicts future games better.
The same replay does **not** support changing autopilot roster values: held-out
top-50 conditional baseline bias is +0.066 (shipped-scale -1.121), compared with
candidate d +0.229. Today's star underpricing is not a demonstrated walk-forward
star bias. A separate owner decision is still required for autopilot changes.

| Player | Old price | New price | Season actual / played game | ESPN |
|---|---:|---:|---:|---:|
| Luka Doncic | 51.61 | 51.61 | 65.82 | 60.63 |
| Jalen Johnson | 41.36 | 41.36 | 41.44 | 49.99 |
| Bam Adebayo | 36.15 | 36.15 | 40.73 | 39.63 |
| Zion Williamson | 36.64 | 36.64 | 40.27 | 39.97 |
| Dejounte Murray | 32.17 | 32.17 | 29.78 | 39.04 |
| Damian Lillard | 31.99 | 31.99 | 31.18 | 38.62 |
| Brandin Podziemski | 28.01 | 28.01 | 36.80 | 30.84 |
| Paul George | 27.73 | 27.73 | 41.80 | 38.47 |
| Cooper Flagg | 40.37 | 40.37 | 51.90 | 45.36 |
| Stephen Curry | 31.02 | 31.02 | 44.20 | 43.05 |
| Victor Wembanyama | 46.58 | 46.58 | 67.08 | 60.51 |

Old equals new because no runtime change passed the shipping gate. Prices are
not an exact trade or drop recommendation.

## Verification and follow-ups

Full local verification: 2,176 Python tests passed, one skipped (104.40 s),
and 225 JavaScript tests passed. The owner-reported
`test_free_lane_lifecycle_and_partial_failure[None]` failure did not reproduce:
it passed both the full suite and an explicit focused run.

The isolated SQLite harness tests reject future projections and late-observed
boxes, exercise the production floor, thin-history fallback and missing ten-game
targets. Existing autopilot and publish behavior tests run unchanged. No new test
asserts that a runtime star/availability fix exists, because none shipped.

Reproduce with `COURTSIDE_DATA_DIR=$(mktemp -d) ~/repos/courtside/.venv/bin/python
scripts/trade_value_study.py --as-of 2026-11-12T08:08:59.501601+00:00` (one line).
The explicit production source connection stays read-only; the environment isolates
any ancillary path. Future source repairs may alter this retrospective record;
the checked-in aggregate is the evidence from this run.

Follow-ups, not implemented: accumulate complete next-five/ten final targets,
freeze daily trade values prospectively with complete roster coverage, and decide
separately whether to remove availability from the existing trade/season-risk
basis without promoting a new production blend. Do not retune this final split.
