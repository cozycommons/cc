# Private matchup forecast v2

This document and implementation belong only to the private Courtside lab.
The supplied October 29 Claude Opus 5.5 audit is the plan; GPT-6.1 Sol implemented
it. These estimates add testable assumptions and replayable inputs. They do not
establish better predictive accuracy until enough future matchups finish.

## Mean and availability

The private matchup and radar market both use ESPN's current-season **public
season projection average**, not the role-adjusted `private_ppg`. Role evidence
still labels decisions separately. Unknown projections withhold comparisons.
Conditional production is floored at zero for the requested nonnegative model;
real negative fantasy scores remain intact in settled data and performance views.

At capture time, read settled `minutes-v1` lab rows for this account and season.
Keep ACTIVE starters whose frozen timestamp precedes tipoff and whose settlement
was already available. Fit `ratio = sum(actual) / sum(baseline)` over those who played.
DNPs are excluded because availability is modeled separately; `excluded_dnp`
records the count. ESPN settles a DNP as an ordinary zero, so legacy rows without
a `played` value treat an exact 0 as a DNP. The common multiplier is `clamp(1 + n/(n+50) * (ratio-1), .75, 1)`.
Record the factor, ratio, n, prior size and cutoff timestamp. This is an early
season aggregate correction, not a player-specific accuracy claim. Almost all of it
is projection overshoot: on October 31 removing the one ACTIVE DNP moved the raw
ratio from .8688 to .8772 and the factor from about .952 to .955.

### November 1 prior adjustment

Before week 3's first frozen forecast on Monday November 2, reduce the prior
from 200 to 50 games. The prior is chosen before that freeze so the prospective
60-matchup backtest scores one model. Earlier frozen replay inputs stay intact.
The 200-game prior was outweighing the early-season evidence of projection
overshoot. This is a changed assumption, not a held-out accuracy claim.

Read-only walk-forward at `2026-11-01T23:53:09.128779+00:00` used the live
`lab_forecasts` snapshot: 131 eligible `minutes-v1` ACTIVE starter-games from
October 21 through November 1, with two DNPs excluded by `fit_shrink` itself.
Eligibility was checked by passing each row alone to `fit_shrink`; each scored
prediction was its frozen baseline times `fit_shrink` on the full read-only
database with `as_of` equal to that row's frozen capture timestamp. Thus only
outcomes already settled at capture enter each factor; no future data is used.
Bias is prediction minus actual, in fantasy points per player-game.

| Prior games | Walk-forward MAE | Bias |
| ---: | ---: | ---: |
| 200 | 10.4407 | +3.9209 |
| 100 | 10.2957 | +3.4002 |
| 50 | 10.1458 | +2.7856 |
| 20 | 9.9922 | +1.9958 |
| 0 | 9.9714 | +0.7594 |

These results agree directionally with Opus's 133-game audit; the exact cohort
excludes two DNPs that its weaker filter included. Choose 50 deliberately over
20 (and 0): these priors were compared on this same small sample, so selecting
the lowest observed error risks overfitting. At this cutoff, raw actual/baseline
was .8638309193, giving a live factor of .9014466874 with 50 rather than
.9461083094 with 200. The conditional CV stays .5; availability and the
under-30-point subgroup receive no changes.

The shared fit reaches private matchup v2 and its spread/schedule-swap shadows,
Radar, breakout comparisons, private trade health/shrink gains, and the opportunity
shadow's shrink input. Season v1 retains its separate forecast assumptions.
`scenario-v1`, `public-v2`, `publish.py` and the public snapshot stay frozen;
no private factor reaches their separate public basis. No live deployment or
public publishing accompanies this adjustment.

Availability constants live in `forecast_model.py`: ACTIVE .97; DAY_TO_DAY .60,
a provisional estimate from only nine games in the audit, for the next game and
games within `DTD_WINDOW_DAYS` (3) calendar days of capture, then ACTIVE. OUT/INJURY_RESERVE have
zero play probability for their next scheduled game and through two calendar
days after capture, then .15 per game. This is a provisional scenario, not a
medical return forecast. An ESPN injury-feed `returnDate` or undated Personal
absence replaces that default; see [injury-return-dates.md](injury-return-dates.md). IR occupants remain excluded on every date. Market
capacity counts legitimate injured IR occupants separately from active slots;
healthy IR occupants can still block an over-capacity roster.

Today retains ESPN starters. Future dates rank expected available production into
legal slots. Draw availability once per player-game, then nonnegative lognormal
production with conditional mean and 50% CV, plus a 10% shared team scale. A live
game's participating non-OUT starters pass the availability gate; only remaining
clock production is simulated. For live players, remaining production uses CV divided by the square root of the remaining fraction, capped at 2. This reaches matchup v2 live odds and other simulations using those live-day inputs, including scenario bands, paired comparisons and the spread shadow. Pregame draws are unchanged. Actual banked scores are never resampled.

### In-game spread (live-spread-study-v1, 2026-11-08)

`scripts/live_spread_study.py` (offline, read-only) scores every saved live capture's rest-of-day forecast
per side against the day's final, by how much of the in-progress games was left. Before 2026-11-08 captures
lacked the clock, so a player's remaining fraction is his mean over that day's largest (pregame) mean; live
entries now save `remaining_fraction` and `game_id`. First run: 10 days (10-29..11-08), 20 day-sides,
321 thinned captures, base CV 0.5. Central-80% coverage should read 0.80:

| Spread on the remaining mean | all live: CRPS / cover80 | last quarter left: CRPS / cover80 / below 5th pct |
|---|---|---|
| old, CV unchanged (alpha 0) | 12.26 / 0.67 | 6.67 / 0.43 / 0.32 |
| CV / fraction^0.25 | 12.22 / 0.72 | 6.55 / 0.60 / 0.27 |
| **CV / fraction^0.5 (shipped)** | 12.24 / 0.75 | 6.54 / 0.64 / 0.23 |
| CV / fraction^1 | 12.54 / 0.80 | 6.78 / 0.66 / 0.23 |

Square-root scaling keeps CRPS level with the best and lifts coverage most where the old spread failed. A
late-game mean discount (x0.8-0.85 under 25-35% left; realized was 83% of forecast there) did not help and is
rejected. Still miscalibrated: with a quarter left, actual points fall below the 5th percentile about a quarter
of the time. Hypothesis for the next round: late remaining points can be negative (turnovers, stat
corrections) and the lognormal cannot; also test a same-game factor once `game_id` captures accumulate.
Rerun the script weekly; 20 day-sides is thin, so read the direction, not the second decimal.

#### Negative remaining points (bounded follow-up, 2026-11-08)

Ran `scripts/live_spread_study.py --negative-tail --trials 800`, step 15 minutes,
seed 71, CV 0.5, same 20 day-sides / 321 live capture-sides (58 last-quarter).
Budget: exactly three candidates, no further tuning. A mean-preserving shifted
lognormal allows negative remaining points only for in-progress players:
`(remaining_mean + shift) * L - shift`, where `E[L] = 1`, using the shipped
square-root CV scaling and cap 2. Availability still owns DNPs; team scaling is unchanged.
The one shift parameter was fit only from this study's negative rest-of-day totals
per in-progress player, averaged equally by day-side: 1.1667 points, just two
negative day-sides. Tested half, full and double that magnitude.

| Shift, points | All live CRPS | cover80 | below5 | above95 | Last-quarter CRPS | cover80 | below5 | above95 | Gate |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| 0, shipped baseline | 12.2444 | .7537 | .1233 | .0323 | 6.5418 | .6383 | .2267 | .0667 | baseline |
| **0.5833, half (selected)** | **12.2518** | **.7984** | **.0803** | **.0194** | **6.5449** | **.8025** | **.0792** | **.0000** | pass |
| 1.1667, full | 12.2786 | .8300 | .0592 | .0139 | 6.6134 | .8775 | .0542 | .0000 | pass |
| 2.3333, double | 12.3675 | .8579 | .0536 | .0083 | 6.8414 | .8942 | .0542 | .0000 | reject: CRPS |

The smallest passing shift, `7/12` points, ships in `simulation.player_draws`:
last-quarter cover80 improves by .1642 (required .05); all-live CRPS increases
.0074 (allowed .05). The full shift passes but is not selected because the smaller
shift already reaches .80 coverage with less CRPS cost. The double shift fails
the CRPS gate. This is an in-sample result on a thin, correlated sample, not evidence
of general calibration; the zero upper-tail misses in the late bucket may indicate
excess width. No held-out claim or further search. Saved `remaining_fraction` is
used when present, with the historical mean-ratio fallback otherwise.

Reach: matchup v2 draws, sensitivity bands and paired scenarios, including league
matchup v2 and consumers of those same simulation functions. No forecast_model
assumption changes. Pregame draws remain byte-identical; frozen public matchup v1,
season v1/v2 and their trade odds, lineup, autopilot values and acquisition guards
retain their own forecast paths. Earlier saved captures are not rewritten.

Random streams use SHA-256 of seed, player ID, date and draw purpose. Availability
and points have separate streams; adding/removing/reordering another player cannot
shift them. The fixed seed is 71. `paired_delta` compares legal starter scenarios
using these shared draws and reports a win-chance delta, paired Monte Carlo SE
(in percentage points), and mean points delta. SE measures simulation noise, not
uncertainty about the model's assumptions or an acquisition recommendation.

The integer headline is labeled toss-up inside 40–60%, lean at the boundaries
through 20/80%, and strong outside 20–80%. The scenario band crosses common shrink
±.08 (clamped .75–1), DTD probability .4/.8, later OUT return 0/.3, and conditional
CV/team scale .35/0 or .65/.1. The same assumptions apply to both teams. Include
the central case in the displayed envelope. This band is not a confidence interval.

## Replay and backtest

Every successful v2 capture appends `simulation_replays`, even if rounded chance
and projected totals did not move. It freezes scores, selected player-games,
full scheduled roster inputs (ID/date/mean/p_play/status/source/slot/selection),
shrink fit, seed, CV, team scale, trial count and dates. Selected inputs record the
actual remaining-game mean and availability used. No credentials are stored in
these payloads. Earlier v1 chance-only captures cannot be replayed or reconstructed
as prospective v2 forecasts.

Every pairing also gets one `simulation_league_replays` row per scoring day, with
its v2 chance and the frozen public v1 chance. Only a forecast from a matchup's
first day is scored, so a week yields six independent-of-history forecasts.

Completed matchup totals are archived from the already-fetched league schedule
once ESPN's current matchup moves past them; this adds no network requests. Run:

```sh
.venv/bin/courtside backtest
```

The command opens the configured database with SQLite `mode=ro` and query-only,
without constructing a writable store, creating directories, settling results,
or contacting ESPN. It replays the earliest frozen v2 forecast per
account/season/matchup, aligns the final score to our team, and reports Brier and
log loss versus a simple independent normal forecast at the **same expected
available projected margin** (50% CV, minimum per-game SD 2, no team effect).
Unfinished matchups and ties are excluded and counted. Probabilities for log loss
are clipped to [1e-6, 1-1e-6]. There is one observation per matchup, rather than one
per correlated five-minute update. Fewer than 60 finished matchups is explicitly
too small for calibration claims. Matchups within a season also remain dependent;
these descriptive metrics are not a held-out validation study.

### Moment scoring

Owner, 2026-11-14: "test individual moments and see if it is all about right". `courtside backtest
--moments` (`moments.py`, read-only, no ESPN) scores **every** saved v2 forecast of a finished matchup,
not just the first. A moment is bucketed by calendar days left including today and phase: `pre` before
today's first tip, `live` while games run (a capture after tonight's games counts as tomorrow's `pre`;
`0d` is the final night after its games). Each matchup contributes its first capture per bucket, and
intervals resample whole matchups (95% cluster bootstrap). It reports Brier, log loss, a favorite-band
reliability table and a calibration slope beside the normal baseline and a coin flip on identical events,
and beside public v1 on the pregame subset that carries it (the first capture of each scoring day).

First read, 2026-11-14: 73 moments in 12 finished pairings (weeks 2–3; week 2 starts at 3 days left).
Too few for calibration claims; pairings in one week share NBA nights, so even these intervals are narrow.

| Bucket | n | Matchups | v2 Brier [95%] | Normal | v2 − normal [95%] | v1 Brier / v2 − v1 [95%] |
|---|---|---|---|---|---|---|
| all pre | 61 | 12 | 0.219 [0.118, 0.317] | 0.247 | −0.028 [−0.049, −0.005] | 0.168 / +0.013 [0.000, +0.026] |
| all live | 10 | 2 | 0.373 [0.223, 0.472] | 0.428 | −0.056 [−0.082, −0.016] | — |
| 7d pre | 6 | 6 | 0.334 | 0.404 | −0.069 [−0.123, −0.014] | 0.250 / +0.085 [+0.027, +0.150] |
| 6d pre | 6 | 6 | 0.368 | 0.437 | −0.069 [−0.132, −0.011] | 0.232 / +0.080 [+0.040, +0.119] |
| 5d pre | 6 | 6 | 0.299 | 0.343 | −0.045 [−0.104, +0.008] | 0.289 / +0.010 [−0.082, +0.095] |
| 4d pre | 7 | 7 | 0.207 | 0.215 | −0.008 [−0.041, +0.022] | 0.198 / −0.019 [−0.044, −0.004] |
| 3d pre | 12 | 12 | 0.195 | 0.213 | −0.018 [−0.046, +0.006] | 0.167 / −0.021 [−0.056, +0.006] |
| 2d pre | 12 | 12 | 0.150 | 0.166 | −0.015 [−0.037, +0.003] | 0.097 / +0.008 [−0.004, +0.022] |
| 1d pre | 12 | 12 | 0.149 | 0.162 | −0.013 [−0.029, −0.001] | 0.070 / −0.006 [−0.013, +0.001] |

v2 beats the normal baseline almost everywhere and trails public v1 early in the week (v1's day-one
Brier equals a coin flip's, 0.250; v2's is 0.334). Pregame slope 0.44: overconfident, the same direction the
historical replay below measures at volume. Rerun after each week; 60 finished matchups is the floor
for reading a bucket.

### Historical moment replay

`research/matchup_moments` (matchup-moments-v1, [protocol](../research/matchup_moments/protocol.json),
[results](../research/matchup_moments/results-2026-11-14.md)) replays league-sim weeks
([league-sim](league-sim.md)) and, before every regular-season day's points, calls the live
`simulation._trial_totals`, `forecast_model.availability` and shrink formula on the inputs matchup v2
would freeze. Substitutions: league-sim's as-of shrunk baseline for ESPN's projection; box absence
(missed the team's last two games) as OUT, no DTD or return dates; one listed position per player;
no in-game moments (no clocks) and no public v1. A test rewrites every box score from day t on and
checks every forecast through t is unchanged.

Dev 2020–2025 (5,364 matchups) and holdout 2026 (911, scored once) agree: **v2 is overconfident with a
week to go and slightly underconfident in the last three days**; it beats the normal baseline in every
bucket. With 7 days left, favorites forecast at 80–100% won 6–8pp less often (slope 0.79 dev, 0.75
holdout). The preregistered verdict is "not about right" at 7d, about right 5d–1d; the holdout could not
test reliability at 7d/6d (no band reached 200), which the results file records.

Mechanism: early in the week the projected margin is too big (only 79% of it shows up at 7d, 71% in
2026), split between later adds by the team with fewer frozen starts and availability shortfalls that
grow with starts; the simulated spread is about 7% too wide at every horizon. Candidate fix for the
owner (not applied): shrink projected rest-of-week margins by days left, or credit expected adds per
empty start, with a little less spread. The live model is unchanged.

## Matchup v2.2

Owner, 2026-11-14: "Fix all and then also remember that the likelihood to stream is an important aspect
so make sure we are properly accounting but otherwise I agree let's fix forward." matchup v2.2 is v2
plus three changes, each aimed at one part of the historical replay's diagnosis. **Status: headline (owner-promoted early 2026-11-14).** It
passed its dev bar and improved every holdout bucket's point estimate, but missed the preregistered
no-worse bound at 6d on the holdout ([results](../research/matchup_moments/results-v22-2026-11-14.md)).
**Owner-promoted early, 2026-11-14** ("yes switch to 2.2"), skipping that bound: v2.2 is the default
headline and v2 is saved beside it (`shadow`) on every capture. `COURTSIDE_MATCHUP_FORECAST=v2` on the
simulation worker is the rollback and reproduces matchup v2 exactly. Tripwire: `courtside backtest
--moments` (`v22_v2`); at 60 finished matchups a pooled pregame gap whose lower bound is above zero means
roll back. Captures and replays record `forecast_version`.

### Streaming credit (streaming-credit-v1)

`streaming_credit.py`. An **open start** is a starting slot on a later day of the matchup that the
frozen roster cannot fill with a player at play probability ≥ .5 (shared legal-slot matcher). For each
side and each day after today, the simulation draws, per trial, whether each open start is filled
(probability q, the manager's propensity) while the side's budget lasts (adds left × the league's credited
starts per add), and a filled start scores a replacement streamer: the mean of the five best ACTIVE free
agents with a game that day in the saved pool, projection minus autopilot's FA bias, times the capture's
shrink, at the ACTIVE next-game play rate and the same lognormal. Fills and points use their own seeded
streams keyed by side, date and open start, so paired scenarios share them. Today is never credited.

q is fit from saved data, both teams with one model (ours is not our plan): every first season-replay
roster of a Pacific day is a freeze; on each later day of that matchup, its open starts and how many of
them a player not on the frozen roster actually started (`lineup_days`). Each (team, target day) counts
once across freezes. Managers shrink to the league by empirical Bayes (beta-binomial, k from the
between-manager variance, 2–200 open starts); the league shrinks to .5 over 10 open starts. Teams out of
adds at the freeze are left out (the budget handles them). Fit on 2026-11-14 (13 freeze days, 331 pairs,
553 weighted open starts): league .090, k 16.4, 0.98 credited starts per add; by days ahead .04 (1d),
.11 (2d), .09 (3d), .21 (4d+). Per manager, from .023 (Team 8) to .195 (us): table in the
[results](../research/matchup_moments/results-v22-2026-11-14.md#streaming-propensity-live-fit-2026-11-14); each capture saves its pair's in `stream_fit`. Matchup closeness was not fit: 96 saved league
pairings are too few to split by. The robot league in league-sim fills ~21% of open starts; there the fit
runs inside each simulated league as of each day, so the replay tests the mechanism, not our rates.

### Availability: recent-missed-v1

`forecast_model.availability(missed=, game_index=)`, opt-in. An ESPN-ACTIVE player whose last team
game(s) passed without minutes (box lines observed by the capture) plays his next game at .566 (missed 1,
82/145) or .415 (missed 2+, 51/123), from the live durability-v1 next-game panel; those rates run high
because inactive games have no box line. The gap to the ACTIVE curve closes by .75 per later team game
(pooled fit .753 on dev 2020–2025 league-sim box histories). Missed-0 ACTIVE players stay on the curve:
live they played .944 of 2,327 next games, and the replay's flat ~4.5% ACTIVE shortfall is its box-absence
status stand-in (it has no DAY_TO_DAY). Other statuses are unchanged; OUT returns ran above .15 in both
sources, but only shortfalls were in scope.

Reach: only matchup v2.2 passes `missed` (its headline or shadow, league pairings, live moment rebuilds,
and lead guard through a v2.2 capture's saved inputs). It does not reach matchup v2, season v1/v2/v2.1/v3,
trade odds, market/add-path, autopilot values or guards, whatif, Radar, stream assessment, durability,
the opportunity and minutes shadows, lineups or publish: none of them pass it.

### Spread

`simulation.player_draws(spread=)` multiplies the pregame CV by .80; live, the multiplier fades as
`spread ** remaining_fraction`, so the in-game square-root law and negative shift fit on 2026-11-08 are
nearly unchanged late in games. The protocol fit the multiplier so v2.2's margin z SD would be 1; it was
.84 at 1.00 and .93 at the grid floor .80, so the floor was taken. Most of the excess width is not player
noise: the shared team scale (σ .10) is the likelier source. matchup-moments-v23
([results](../research/matchup_moments/results-v23-2026-11-14.md)) tested that: σ .05 with CV ×1.00 brings
z SD to about 1 in every bucket but scores worse on dev Brier (7d +.0013 [+.0004, +.0022], slope .92 → .76),
so it failed and was not wired. The width is offsetting an early-week expected margin that is still too big;
fix the mean first.

### Evidence

Historical moment replay ([protocol](../research/matchup_moments/protocol-v22.json)), v2 and v2.2 on
identical events. Dev 2020–2025: 7d slope .79 → .92, 80–100% favorites' gap −6.1/−5.7pp → −1.5/−3.3pp,
Brier lower in every bucket (7d −.0043 [−.0063, −.0021]). Holdout 2026, look 2 (reused, weaker
evidence): 7d slope .75 → .90, Brier −.0050 [−.0097, −.0003], pooled −.0033 [−.0053, −.0011]; 6d
−.0013 [−.0057, +.0026] fails the no-worse bound. Live `--moments` (12 matchups, v2.2 rebuilt from each
capture's frozen inputs as of its hour): pooled pregame −.0044 [−.0075, −.0006], better at 7d/6d, slightly
worse at 5d and 1d (intervals cross zero).

The real test is prospective: every capture now freezes both versions. Read `courtside backtest
--moments` (`v22_v2`) weekly; at 60 finished matchups, a pooled pregame v2.2 − v2 upper bound below zero
is the evidence for the owner to promote; if v2.2 has been promoted, a lower bound above zero means roll
back.

## Realized mean (realized-mean-v1)

Owner 2026-11-17 ("Go", after [rostered-realized-v1](experiments.md) passed: rostered per-game RMSE 14.41 →
13.93 on 891 pregame player-games). A player's per-game mean, ESPN's season projection average × the shared
shrink (× cluster factor), becomes `(realized sum + 10 × mean) / (n + 10)` over his settled played games this
season (`forecast_model.realized_games`, `realized_mean`; DNPs excluded, availability unchanged). Why: ESPN's
season projection barely moves, so it misranks individuals both ways (Klay Thompson 19.5 projected, 32.6 over
his last five; Lillard 38.6 against 30.2). After the shared shrink big names are not overrated on average; the
gain is per player.

Reaches: matchup v2.2's headline means (our and league-wide pairings) and the v2.4 shadow, so headline odds
and the lead guard's incumbent means; the lineup's start values (`lineup_values`); the trade board's private
lens (`trade_lenses.build_lenses`). Captures record `realized_mean`. Does not reach: the v2 shadow (kept on the
projection-only mean as the comparison, so `v22_v2` now also measures this change), season v1/v2.1 and trade
odds, the frozen public basis and publish, learned-parameter replays, stream assessment, and the lead guard's
price for an added free agent (still his projection). `COURTSIDE_REALIZED_MEAN=off` restores the
projection-only means exactly. Autopilot has its own switches (`--fa-realized`, `--roster-realized`).

## Matchup v2.4 (shadow)

`out-missed-v1` (`forecast_model.out_missed`, `out_missed_return`): an OUT player without an ESPN return date
plays his games after `OUT_WAIT_DAYS` at a rate by straight team games missed since his last played box line
(team schedule count, so inactive games count): 2 → .468, 3–5 → .334, 6–10 → .216, 11+ → .105, fit on
league-sim 2011–2019. Fewer than 2, or no played line observed this season, keeps the flat `out_return`.
matchup-moments-v24 ([results](../research/matchup_moments/results-v24-2026-11-15.md)) passed dev and the reused
2026 holdout (look 3): 7d Brier −.0026 [−.0040, −.0011], slope .90 → 1.01. The team-scale refit beside it failed.

It is saved, not shown: each v2.2 capture of our matchup stores `shadow_v24` (chance, by day, margin band and the
OUT players it re-priced) and `courtside backtest --moments` scores `v24_v22` on captures that saved it. No
headline, lead guard, lineup, autopilot or publish path reads it; promotion is the owner's.

### Lead guard under v2.2

Lead guard reads the headline capture, which is v2.2 since the owner's promotion on 2026-11-14. On a v2.2
capture both scenarios use the capture's stream inputs: ours recounts open starts on each scenario's
starters and an add from free agency spends one of our adds; recent-missed prices stay identical in both.
Effects: a swap that fills an otherwise-open start gains less (we would stream into part of it anyway);
a drop that opens a start loses less; an add near the budget costs a little more; the narrower spread
moves odds further per point in close matchups, so tight games block slightly more often and lopsided
ones less. `tests/test_matchup_v22.py` pins the first two.

## Opportunity shadow

`opportunity.py` estimates each game as `P(play) x minutes if playing x points per
minute x shrink`. It runs beside v2 and feeds nothing live: no odds, lineup, radar,
trade or public field reads it. Promotion is a human decision and a new version.

The lab freezes every rostered player in the league with a game, including OUT, IR
and DAY_TO_DAY, as `opportunity-v1` (first capture within 24 hours of tipoff) and
`opportunity-v1-close` (within 90 minutes). Status changes late, so the two horizons
are fitted and scored separately. Rows settle only from the public box: `didNotPlay`
or absence from a completed box with both teams present is a DNP; an empty,
incomplete or failed box leaves an absent player pending, and a player absent after changing NBA team is voided. Each freeze
stores the fit it used, so a score reflects only what was known at capture.

Availability is a Beta-binomial per status, back-to-back flag and horizon: 20
pseudo-games at the prior (ACTIVE .97, DAY_TO_DAY .60, OUT .05), then observed
games. This OUT prior is the shadow's own, separate from v2's next-game zero and
later .15. Minutes add `beta x opened_minutes`, the projected minutes of OUT/IR
teammates at an overlapping position. Beta is a ridge fit of minutes residuals
against opened minutes, centered so general projection bias is not read as an
injury effect. The penalty 3600 is four games of 30 opened minutes. With no data
both reduce to the prior. Two limits: injured players on no fantasy roster are
invisible, understating opened minutes; recent minutes already carry part of a
long absence, so beta estimates the remainder.

```sh
.venv/bin/courtside calibrate
```

This opens the database read-only without ESPN. Per horizon it reports availability
Brier and log loss against the constants, minutes error, and points error against
`v2_mean`, a per-player v2 proxy. It does not reproduce live lineup selection,
which excludes OUT and IR players and may leave others on the bench. The paired gap
is chain minus proxy absolute error, with standard errors clustered by day.
Promotion remains blocked until a comparable live baseline is available; it also
needs 300 settled rows over 21 calendar days and a later-half 95% interval below zero.

## Minutes-trend shadow

See [minutes-trend.md](minutes-trend.md): recent played minutes blended with ESPN's
projected minutes, frozen pregame beside `opportunity-v1` and scored the same way.
It reaches no live forecast.

## Publishing boundary

`publish.py` and its `public-v2` allowlist are unchanged. All league pairings,
including ours, are calculated separately through frozen `public_basis` and
`legacy_projected_lineup`: public ESPN averages, OUT excluded throughout, DTD at
full projection, symmetric Gaussian game variance and the existing team scale.
League capture rows retain `scenario-v1` as their basis. Public histories and
player expectations use only that path's benchmarks. Private shrink, availability,
role means, inputs and paired deltas never enter the public snapshot. Tests change
the fitted private factor and poison nested fields to check this boundary.
Nothing in this change is ported, published or uploaded to public code or a gist.

## October 29 stored-case validation

`/api/simulation`'s saved 603–542 preference covered October 29–November 1. The
read-only check used the capture at `2026-10-29T10:38:28.119987+00:00`, seed 71 and
20,000 trials. SHA-256 of the source preference:
`77353ccb9c4716921f4b6459d85734f85289db82befc0b518d8665b08f0ffa1d`.

| Saved case | Chance | Scenario band |
| --- | ---: | ---: |
| scenario-v1, reproduced exactly | 49.7% | 48.9–49.7% |
| private scenario-v2 | 55%, toss-up | 53–65% |

The fit was .9625802230 from 94 eligible ACTIVE starter-games, raw ratio
.8829636763. It predates the DNP exclusion, so the script no longer reproduces
this factor exactly. New expected finals were 1280–1260, with central 80% simulated margin
−182 to +225. This is a change in assumptions, not measured improvement.

| Hypothetical Gafford replacement | Paired win delta | Monte Carlo SE | Mean points delta |
| --- | ---: | ---: | ---: |
| Keaton Wagler | +4.445 pp | .167 pp | +18.21 |
| Nikola Vucevic | +6.985 pp | .188 pp | +28.75 |

Both incoming players' cached games were October 30 and November 1. These are
conditional comparisons, with no same-day lineup change, acquisition or ESPN
write. The original v1 snapshot lacks full raw inputs: validation retained its
selected opponent starters and dated statuses, used cached public means/NBA
schedule, and planned our swapped future lineup under the existing default legal
slots (PG/SG/SF/PF/C/G/F/3 UTIL, 3 bench, 1 IR). That reconstruction cannot certify
historical roster locks or transaction eligibility. Reproduce while the saved v1
preference and dated radar/schedule caches remain available:

```sh
.venv/bin/python scripts/validate_forecast_v2.py
```

The live database had **0 finished v2 replays** and 421 legacy captures at this
check. Backtest Brier/log loss are null, explicitly too small. Development used
isolated test databases and only `mode=ro` for stored-case validation; it did not
restart the live application or alter LaunchAgents.

## Average-based spread shadow

ESPN 2025-26 league-scored played games (430 players with 25+ games, 24,972
games) fit `SD = 4.32 * mean^.34`. `forecast_model.spread_cv` divides by the
conditional mean and clamps CV to [.30, 1.00]; nonpositive means use 1.00
and still produce zero points. Own-player CV residuals over the first 6, 10 or
20 games did not predict later volatility (correlations −.06, −.07, +.06), so
there is no own-volatility estimate or shrink toward it.

The private `spread_shadow` uses the same selected inputs, seed, trials,
availability and team scale as matchup v2, with only per-player CV changed.
Replays freeze its chances; per-player CV is recomputed from their frozen means. A
failed shadow saves as null and never blocks the headline. Consistency has no bonus,
score or day weight: its effect on win chance comes only through simulated
remaining games and the banked margin. Backtest compares shadow and headline
on the same finished first-day forecasts carrying both, with null scores below
60 matchups. This changes assumptions until it beats the baseline on saved
pregame forecasts; its label is “Changed assumptions; not validated”.

It reaches matchup v2's private shadow and schedule-swap-v2 shadow win deltas
(the flat .5 delta remains alongside it); pickup ranking stays unchanged.
It does not reach the matchup v2 headline or public snapshot, which retain their
existing spread; opportunity shadow keeps its separate assumptions; season v1
and trades retain their existing forecasts. No UI or publishing changes apply.

## Private evidence capture

`season_replays` appends every successful season v1 calculation's calendar,
weekly expectations, form ratios and provenance, current fixed points and remaining
means, playoff overrides, remaining pairings, records, roster projection values
(including labeled fallbacks), mode parameters/results, seed, trials and constants.
The projections mode's infinite k is encoded as `"infinity"` in strict JSON.
`free_agent_snapshots` records Radar's existing pool and each team's known
acquisition counters/cap only when content changes. Coverage is the top 100 by
percent owned, offset zero, including FREEAGENT and WAIVERS; lower-owned options
are absent. Known matchup games are retained; unknown counts stay null. No extra
requests or open-slot calculations are made. Hashing includes scoring date,
matchup and acquisition state, but excludes capture timestamp.

Both tables reject updates/deletes, contain no credentials, and stay local.
Archive failures log only exception types and do not change the saved capture.
`courtside backtest` reports counts, capture bounds and distinct saved calendar
weeks ended before today's UTC date; this is elapsed-calendar coverage, not
verified finals or scoring. Old databases without these tables report zero.
No watchdog expectation is added: these are side effects of existing collectors,
without a separate scheduled completion/heartbeat contract.

This evidence reaches no forecast: matchup v2, season v1, trade odds, pickup
rankings, opportunity shadow, UI, API and public publishing retain their existing
inputs and behavior. Scoring season replays and pickup audits is deferred.

## Player cluster shadow v1 — fixed November 1 before cluster outcome inspection

Private, prospective conditional-production experiment; no promotion or deployment.
Definitions are fixed by projected minutes (ESPN season projection stat 28) and
center eligibility at capture, in this order: `unknown_role` (missing, nonfinite,
nonpositive or >48 minutes), `reserve` (<24 minutes), `rotation` (24 to <32),
`heavy_big` (>=32 and eligible C, slot 4), `heavy_other` (>=32, no C eligibility).
These round role boundaries were not searched against outcomes. Multi-position
centers count as big. No actual score or under-30 points split defines a type.

Each minutes-v1 pregame capture attempt also attempts the first independent cluster freeze
within 24 hours of tipoff. The immutable payload saves role inputs, cluster,
flat fit and cluster fit, and both conditional point predictions. The comparison
cohort is ACTIVE fantasy starters who played, matching the flat fit's conditional
production target; DNPs and other statuses/bench rows are counted but excluded.
This tests per-player production, not lineup selection or win odds. An existing
minutes-v1 row does not prevent a new cluster freeze: its inputs and paired flat
factor are computed at the cluster's own timestamp, never backdated to that row.
Once frozen, repeat captures skip fitting and cannot replace it.
Cluster training uses only this version's eligible frozen rows already settled
at capture. Its multiplier is clamp((50*global_factor + n*cluster_actual_sum /
cluster_baseline_sum)/(50+n), .75, 1). With zero rows it equals the flat factor.
The global factor is the existing fit_shrink at that exact timestamp. No old
rows are assigned retrospective clusters. The cluster prior of 50 is fixed now.

Backtest reports paired MAE, prediction-minus-actual bias, and cluster-minus-flat
MAE/bias gaps overall and by fixed type. The 90% ranges use deterministic day
block bootstrap (2,000 resamples), preserving within-day dependence; fewer than
two distinct days has no range. These descriptive ranges do not remove repeated
player dependence. Promotion is never automatic: at least 300 unseen eligible
shadow player-games, the overall paired MAE gap's entire 90% range below zero,
and explicit owner approval are all required. Do not act on the rule here.

Capture code will run with the existing lab collector once installed; a PR alone
cannot begin live capture. The implementation worktree is not deployed.

Prior-season inventory (read-only November 1): repository research contains dated
October 2026 creator/role evidence, no 2025–26 pregame archive. The local database
has 157 minutes-v1, 135 opportunity-v1 and 112 close rows, all season 2027
(October 21–November 2); role_games also only season 2027. Cached ESPN stat blocks
include season 2026 source 0 actual season totals and source 1 season projections,
but these are retained in current-season caches without verified pregame capture
provenance. Snapshot timestamps begin October 21, 2026. They are not an honest
2025–26 held-out test; no prior-season scoring is claimed or reconstructed using
end-of-season averages. The documented 24,972-game spread study is a retrospective
volatility fit, not a frozen pregame cluster calibration test. Prospective cluster
coverage starts at zero. The CLI report is private; its cluster section is removed
from the browser API as well as staying outside publish.py/public snapshots.

## Private learned parameters v1

See [learned-parameters.md](learned-parameters.md) for the append-only private
store, nested walk-forward fitting, paired day-block reports, frozen challenger
captures, version-specific backtests, explicit future-matchup promotion/rollback,
and bounded prior-season inventory. The built-in November 1 champion remains
unchanged until an approved promotion. No learned values reach public publishing.
The first learner can fit shrink/CV (131 conditional games) and ACTIVE availability
(140 games); DTD (11), later OUT return (0 identifiable trajectories) and cluster
prior (0 settled eligible role freezes at inventory time) remain insufficient.
The initial paired ranges include zero; no improved-accuracy claim is made.


## Isolated season-v2 shadow

See [season-v2](season-v2.md#pr2-private-season-v2-shadow). Its assumptions and
private training-only strength addendum reach only the new private season shadow,
freeze/display and report. The hand-set champion pin does not follow learned
promotions. Season-v1, trade odds, matchup v2, lineups/auto-lineup, Radar, pickups,
learned stores and public publishing retain their existing inputs and behavior.
The preseason gate stays failed and promotion is blocked.
