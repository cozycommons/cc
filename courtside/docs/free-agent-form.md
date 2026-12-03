# Free-agent form (form-v1) and snipe risk (snipe-v1)

Owner approved 2026-11-05. Both are display only: no forecast, gate, lineup job, autopilot or
publish path reads them. The server displays both; the offline `scripts/free_agent_form_study.py`
also reads `free_agent_form.value()`.

## Why

The live free-agent projection is ESPN's season projection (`forecast_model.SOURCE`), which ESPN
rarely moves: on 2026-11-05 Nolan Traore was projected 21.6 against 31.4 FPTS/g over his last
five, Quentin Grimes 28.1 against 16.6. Thirteen of the hundred captured free agents had no
projection at all (Cam Spencer: 33.6/g over five), and `market.eligible_add` drops those, so the
pickup planner, Moves and autopilot never saw them.

## form-v1

- Value: mean FPTS per played game over the last 5 settled box scores in `breakout_games`, in
  league scoring. At least 3 played games and one inside 15 days, else no form. The 15-day mean
  is shown beside it. No ESPN reads.
- Flag: a FREEAGENT with form and no ESPN projection, or form at least 5.0 above it.
- Pass: schedule-swap-v2 (`pickup_assessment.assess_pickups`, the planner behind This matchup)
  reruns on radar's saved snapshot with flagged free agents on form; every other player keeps
  the ESPN projection, the same shrink and the same availability rule. Slates are rebuilt from
  the cached season schedule and the saved lock; the pass blocks unless the rebuilt baseline
  equals radar's own. Each flagged free agent contributes his best row (from the full pass, else
  from a pass over him alone), screened like planner rows, at most five.
- Moves: form rows join This matchup ranked by the planner's key and read "form-v1, unproven",
  with no win change. The best planner row still leads; form rows rank among the rest, so an
  unproven row is never the one headline pickup while the planner has one. A form row that is already a planner package shows once, with its form gain in
  the details. Every row shows `proj · form` per add, and form for each player in the details.
  These rows open from Moves' collapsed Other estimates row; in the story form-v1 is only the pool's
  "Form" tag on flagged free agents. No row drops a held or guarded player.
- Chosen over add-path-v1 because This matchup rows are schedule-swap-v2 rows; one planner keeps
  form and planner rows on one key. The free-agent bias correction autopilot applies is not used.
- Reaches: Moves' This matchup rows. Does not reach: matchup v2, season v1/v2.1, the lineup job,
  add-path-v1, autopilot, trade odds, the player-sheet verdict (it reads planner rows only) or publish.
- Seams for the backtest against the ESPN projection: `games()` and `value()` take an as-of time.

## snipe-v1 (App rule)

ESPN accepts adds after the lock, effective the next scoring day, so rivals claim tomorrow's
streamers tonight. For each add in a Moves row: ESPN % owned, % change, and rival adds in the
24 hours before the capture (saved league activity). Change ≥ +1.0 is rising; with 2+ rival adds
it reads "rising · active league"; ≤ −1.0 is cooling. Rising shows as a chip.
Not validated; it changes no rank.

Route: `GET /api/free-agent-form`, computed once per radar capture.

## As-of replay (2026-11-05; no promotion)

[`scripts/free_agent_form_study.py`](../scripts/free_agent_form_study.py) reads saved
FA cards and settled boxes offline, using both pre-capture tipoff and observation
times. It compares the raw saved ESPN season mean, form-v1 and a fixed 50/50 blend;
missing ESPN projections are a separate cohort, never zero-valued baselines.
It changes no live consumer.

The [dated research note](../research/free-agent-form-2026-11-05.md) and
[evidence JSON](../research/free-agent-form-2026-11-05.json) report MAE, bias,
paired day-block intervals, sampling and ranking limits. Across 142 unique
next-recorded-game outcomes on four capture days, MAE was ESPN 11.80, form 9.86,
blend 10.32 FP. Form's paired improvement interval includes zero after removing
repeated outcomes. Only 16 paired, one-game targets support rest-of-matchup
scoring; no multi-game matchup claim is established. Both alternatives change
the retained radar's top legal package, but that single replay has no settled
outcome yet. This is thin retrospective evidence, not prospective validation.

The note's proposed promotion gate requires a new frozen trial, at least 30 days,
300 unique next-game outcomes, four complete matchups and 100 matchup targets,
paired error improvements at both horizons, and improved realized legal-start
pickup decisions. No-ESPN admissions need their own comparison. Autopilot needs
separate calibration with every existing guard intact and owner approval.

## Missing-projection owner price, 2026-11-12

Owner approval: "Fix all yes". Missing ESPN projections now receive a separate
planning fallback from `market_heat.recent_form`: the last five settled played
games within 15 days, shrunk by five replacement-prior games at 15 FPTS/game.
The seed is `(n * mean + 5 * 15) / (n + 5)`, followed by the existing free-agent
bias and fraud corrections. No played games stays unknown. Whatif, week plans
and pickup rows label this price `no ESPN projection: priced from recent games,
unproven`. The paid lane requires the named `espn_projection_available` guard;
only an exact approved plan step may bypass that projection requirement.

A descriptive replay of 483 saved FA snapshots retained the first missing-projection
capture per UTC player-day with settled form and a complete seven-day future window.
There were 45 paired player-days, 12 distinct players with at least one future
played game. The raw seed's per-played-game MAE was 5.39 FPTS versus 20.63 for zero.
Only boxes observed before each capture entered form; future targets were read
at the analysis cutoff on November 12. This tests the seed, before FA bias and
fraud discount. Windows overlap, the sample is small, and absent players have no
numeric baseline except the explicit zero comparison. No tuning, significance
claim, acquisition gain claim or unattended promotion follows from this replay.

## Prospective ranking trial, 2026-11-13

[form-rank-v1](playbook.md#form-rank-v1-protocol-registered-2026-11-13-before-first-freeze)
reuses `value()['last5']`, requiring exactly five played games and recent coverage,
to compare daily top-three raw heat5 picks against saved corrected pickup values.
It freezes and scores real pools, not forecast accuracy or form-v1's legal-start
Moves rows. Unproven, display only, no decision consumer.
