# Free-agent form replay, November 5, 2026

## Result and decision

Keep form-v1 display-only. In this retrospective as-of replay, form and a fixed
50/50 ESPN/form blend have lower next-recorded-game error than the saved ESPN
season projection. The evidence is four capture days, not a prospective trial.
After deduplicating repeated player-game outcomes, form's paired improvement
interval includes zero. Rest-of-matchup evidence is only the last day of one
matchup. Nothing here promotes a forecast or authorizes a pickup.

The success bar for a later promotion is below. It is a proposed future gate,
not a preregistration for these already-observed results. The 50/50 weight was
fixed for this replay; no weights, windows or subgroups were optimized.

## Data and as-of contract

[Evidence JSON](free-agent-form-2026-11-05.json) contains aggregate results,
paired deltas, source counts, exclusions, ranking identities and input/panel
hashes. The cutoff is **2026-11-05 15:15 UTC** (07:15 Pacific).
Inputs are 164 `free_agent_snapshots`, 146 `add_path_plans`, 25 `season_replays`
and the one retained radar preference. FA captures start November 1.

Each feature uses only the saved card at its capture time. `market.player_card`
stores `forecast_model.season_mean` in `projection`; neither recent-average
fallbacks nor today's ESPN values replace it. League scoring comes from the
latest `breakout_forecasts` capture no later than the origin. Fantasy points
are computed with `player_value.points`.

Form uses the last five complete, played boxes whose **tipoff is strictly before
the capture and observed_at is no later than the capture**. At least three games
and one within 15 days are required, matching `free_agent_form.value`. DNPs are
excluded from form's denominator. A box backfilled after the capture cannot
become a feature even if it tipped earlier. Unreadable/incomplete boxes and
missing observation timestamps are unknown. All outcomes must be observed by
the report cutoff. No network, current injury feed or current schedule is read.

For each horizon, the earliest eligible capture per Pacific day/player is selected
before checking form or outcomes. The complete FA pool wins source ties; selected
add-path cards and radar are additional saved observations. Rest-of-matchup
origins also require a known matchup end and positive saved game count. We do
not retry a later capture because its form or outcome happens to be available.

The headline next-game panel additionally keeps the earliest origin for each
player/event. The daily-origin panel remains in JSON as a sensitivity check.
Repeated daily origins are not independent games.

## What the targets measure

**Next game means the next recorded settled player box after the origin**, with
an explicit DNP scored zero. Missing player boxes may hide an earlier game; they
are never assumed to be DNPs. When an as-of schedule establishes an earlier
missing date, the row is excluded. Only 59 paired rows on one capture day have
the next date corroborated by an archived as-of schedule. The wider panel is
therefore a next-*recorded*-game estimate, not proof of complete next-game coverage.

**Rest of matchup** uses the saved remaining-game count times each per-game
basis. The matchup must have ended before the cutoff's Pacific date, and exactly
that many post-origin, completely scored boxes must be present through its saved
end. Five player/day rows fail the count check; 323 with form are still in an
unfinished matchup. This does not score a partial week as a full week. The 19
accepted rows all cover one game on November 1, so there is no multi-game
rest-of-matchup validation yet.

These are raw player-point comparisons: no projection shrink, availability
probability, autopilot FA bias correction, positional displacement or acquisition
cost. Played-only and ACTIVE-at-origin sensitivities are in JSON. DNP-inclusive
errors mix rate and attendance error, consistently across bases. Future ownership
is not a filter: a player available at capture stays in the evaluation even if
someone later acquires him.

## Error results

Bias is prediction minus actual, in league fantasy points. Brackets are 95%
percentile bootstrap intervals: 4,000 resamples of whole Pacific **capture-day**
blocks, seed 20261105. Paired differences use the same rows and blocks. With only
one day the interval is null, not a zero-width certainty claim. Four blocks,
serial player performance and overlapping horizons make all intervals descriptive.

### Next recorded game, unique player/event outcomes

Paired sample: **142 player-games, 74 players, four capture days** (November 1–4).

| Basis | MAE [95% CI] | Bias [95% CI] | Paired MAE minus ESPN [95% CI] |
| --- | --- | --- | --- |
| ESPN season projection | 11.80 [10.83, 12.09] | +6.09 [3.07, 6.65] | Reference |
| form-v1 | 9.86 [9.22, 11.13] | +1.10 [−1.36, 1.74] | −1.94 [−2.87, +0.29] |
| 50/50 blend | 10.32 [10.20, 10.34] | +3.59 [0.86, 4.21] | −1.48 [−1.79, −0.63] |

Form has the lowest point estimate; its difference from ESPN is uncertain under
the deduplicated day bootstrap. The blend's interval is below zero, but that is
mechanical: all four days favor the blend, so every day-block resample does too
(a 4/4 sign pattern is one-sided p ≈ 0.06). Four capture days do not establish
stability across matchups or changing player roles.

The repeated daily-origin panel has 247 paired rows but the same 142 distinct
outcomes. MAE is ESPN 12.09, form 10.00, blend 10.56; bias is +6.39, +1.27, +3.83.
Those tighter intervals must not be mistaken for additional independent games.
Played-only daily rows (234) yield MAE 11.50, 9.65, 10.07; ACTIVE-at-origin rows
(222) yield 11.70, 9.67, 10.19. The schedule-corroborated subset (59, one day)
yields 12.34, 9.62, 10.67 with no day-block CI.

### No ESPN projection

There is no ESPN or blend estimate for these players. A missing projection is
not a zero prediction and cannot establish that form beats ESPN.

The deduplicated next-recorded-game sample is **20 player-games, 11 players,
four days**. Form MAE is **11.22 [7.52, 18.77]**, bias **+3.35 [0.81, 8.08]**.
The daily-origin sensitivity has 31 rows, MAE 9.89 and bias +3.81. This suggests
form can supply a value where ESPN supplies none, with substantial uncertainty;
it does not establish that admitting these players improves pickup decisions.

### Rest of matchup

| Cohort | Sample | ESPN MAE / bias | Form MAE / bias | Blend MAE / bias |
| --- | --- | --- | --- | --- |
| Paired | 16 players, one day | 11.41 / +5.25 | 9.75 / +0.70 | 10.08 / +2.97 |
| No ESPN | 3 players, one day | Unavailable | 9.93 / −2.47 | Unavailable |

No bootstrap CI is estimable by day here. All targets are one remaining game;
these numbers cannot answer whether form improves a multi-game matchup forecast.

## Would the top add change?

Yes in the available comparisons, with two different meanings of “top.”

The first full FA snapshot of each usable day is ranked by raw mean times its
saved remaining-game count, among ACTIVE players with form. In the paired pool,
form and blend both change the top on **4/4 days**. The same holds after admitting
no-ESPN players under form. November 2 lacks a usable positive count at its first
snapshot. This rank is independent of future outcomes, but omits slots, drop cost,
locks and budget. It is not the historical pickup planner's decision.

| Capture day | ESPN top | Form top | Blend top |
| --- | --- | --- | --- |
| November 1 | Nikola Vucevic | Keon Ellis | Jake LaRavia |
| November 3–5 | Mitchell Robinson | Nolan Traore | Nolan Traore |

The bootstrap change-rate interval is mechanically [1, 1] with four unanimous
days; it is not evidence that the true future change rate is 100%.

For the **retained November 5 15:14:33 UTC radar**, the script reruns the full
schedule-swap-v2 planner with saved roster, rules, shrink and an as-of archived
schedule. It requires both the rebuilt baseline and ESPN top package/gain to
match the capture before reporting alternatives:

| Basis | Top add package | Drop package |
| --- | --- | --- |
| ESPN | Malik Monk + Quentin Grimes | De’Anthony Melton + Jared McCain |
| Form where available, otherwise ESPN | Ziaire Williams + Nolan Traore | De’Anthony Melton + Jared McCain |
| Blend where both exist, otherwise ESPN | Nolan Traore | De’Anthony Melton |

These experimental arms replace every available form value, including downward
adjustments. They are **not** the display pass's flagged-only substitution, and
the display still keeps its ESPN planner row in the lead. The form arm alone can
admit no-ESPN players. This is one unscored full planner replay, not a transaction
recommendation. Historical add-path archives contain selected cards and outputs,
not the complete roster/slates needed for the same replay, so historical legal
planner change rates and realized decision gains remain unknown.

## Proposed promotion gate

Start a new, frozen prospective experiment; this replay receives no gate credit.
Freeze ESPN, form and the 50/50 blend at collection time, including full FA pool,
roster, schedule/tips, league scoring, health, locks, budget and legal candidate
outputs. Pick one arm before the trial; do not retune on evaluation outcomes.

A planner change requires all of the following on fresh data:

- At least 30 capture-day blocks, 300 unique FA next-game outcomes and four fully
  settled matchups with at least 100 complete player/matchup targets. Verify
  expected event coverage; no skipped missing games or partial matchup sums.
- At both horizons, the paired day-block 95% upper bound for candidate MAE minus
  ESPN is below zero, with at least a 5% point-estimate MAE reduction. Absolute
  bias is at most 2 FP per scheduled game and no worse than ESPN's absolute bias.
- Freeze full legal-start planner alternatives and score credited points after
  displacement, acquisition cost and missed starts. The paired day-block lower
  bound for candidate decision gain versus ESPN must exceed zero. Separately
  report rankings that change and outcomes for those decisions.
- Admit no-ESPN players only after a separate frozen comparison against a declared
  fallback (the as-of eligible pool's median ESPN mean), with at least 100 unique
  outcomes, 20 players and 20 days, satisfying the same error and bias thresholds.
  Missing ESPN itself is never the comparator zero.

Autopilot additionally needs its own prospective replay with the existing bias
correction, minimum-gain sensitivity and every transaction guard unchanged. A new
basis needs fresh calibration; a per-player MAE win cannot authorize swaps.
Owner approval and the existing readiness gate remain required for any promotion.
This change adds no consumer to autopilot's import closure and changes no live
forecast, radar job or scheduled work.

## Reproduce and verify

Run from a checkout with its Python test dependencies installed:

```sh
.venv/bin/python scripts/free_agent_form_study.py \
  --as-of 2026-11-05T15:15:00Z \
  --rows-out /tmp/courtside-form-study-rows.json \
  > /tmp/courtside-form-study.json
.venv/bin/python -m pytest -q tests/test_free_agent_form_study.py tests/test_free_agent_form.py
```

The worktree smoke run used the main checkout's virtualenv and this worktree's
script/imports. SQLite is opened with `mode=ro`, `query_only` and one read
transaction. Only the explicit optional private rows file is written; aggregate
JSON goes to stdout. No account credentials are selected. Tests cover late
backfills, tip boundaries, scoring completeness, DNPs, missing projections,
closed-horizon coverage, outcome-independent sampling/ranking, whole-day paired
resampling, baseline-checked planner replay, and an unchanged SQLite input file.

The radar preference and cached boxes are mutable retained sources. A later rerun
can lose the old radar or gain newly repaired boxes; the cutoff alone cannot
restore overwritten payloads. Source/panel hashes identify this run, and the
checked-in JSON retains its aggregate result. The private row file provides its
player-level audit, not a new production capture or an immutable forecast freeze.
