# Season v3 climb (season-v3-climb-v1): pre-registration

The climb's code was removed after it failed ([decision](decisions/2026-11-27-prune-failed-shadows.md)); this
file is the record of its rules. The one accepted step, `v3_minutes`, stays as a season-v2.1 shadow arm.

A new pre-registered study, not a resumption of the stopped v3 tuning
([eye-test.md](eye-test.md)). It earns no promotion credit by existing. Research only:
nothing here reaches a live forecast, the Season headline, trade odds, lineups,
autopilot or publish. Promotion is the owner's call after a passing TEST look. The
contract is [the handoff](handoff/season-v3-climb.md); this file fixes the rules
before any candidate is scored. **No fitted values, TUNE or TEST results, or ledger
contents belong in git.** They stay in the private ledger and in chat.

Code: `backend/courtside/season_v3_climb.py` (scoring and decisions),
`season_v3_climb_runner.py` (simulation driver), `season_v3_candidates.py`,
`season_v3_injuries.py` and `season_v3_climb_looks.py` (sealed TEST looks). They import `forecast_model` and the calibration
modules directly and reach `season_v2` and `season_diagnosis` through the private
replay, editing none of them. No live path reads them.

## Data, and what the older data newly identifies

- **TUNE**: the real Sleeper 2025 leagues already split by league-ID hash (NBA 2025-26,
  ESPN season 2026), rescored in Courtside format, one forecast origin per Monday from
  week 2 (`sleeper-nba-2025/README.md`). TEST is sealed; look 1 was spent on
  season-v2.1.
- **Seasons**: ESPN played-game rows with minutes for 2024-25 (prior season) and
  2025-26 (the TUNE season), behind the existing T1–T8 coverage gates.
- **New: the 2025-26 official NBA injury reports** (SportsDataverse `injury_report`,
  every report of the season). They identify, as of each cutoff, each player's
  official status and reason, and the start of report-identified OUT spells, so the
  OUT return hazard, which season-v2 hand-sets, becomes estimable walk-forward.
- **Not identified**: 2024-25 injury reports (no such file), as-of usage and tracking
  for 2025-26 dates (only end-of-season stamps exist), and starter flags or DNP
  reasons (`player_box` was not pulled: the dataverse daily budget was spent the day
  Phase 0 ran). No candidate may use them.

Report timestamps are naive. A report counts at a Monday 00:00 Pacific cutoff only if
its naive time is at or before Sunday 21:00, which is earlier than the cutoff whether
the clock is UTC, Eastern or Pacific. Report teams join ESPN teams by game-date
overlap; people join ESPN athletes by normalized name, and by team when a name is
shared. Anything that does not join stays unknown and keeps the incumbent's rule.

## Frozen harness

- **Simulator**: the private TUNE replay (`tune_replay.py`, `tune_calibration.py`)
  unchanged: leagues, origins, truth, seed rule, trials, inferred-OUT rule and native
  season-v2 without the replacement pool. A candidate edits one origin's frozen inputs
  before that simulator runs. The step-0 baseline must reproduce the stored v2.1-basis
  draws bit for bit at every origin (`parity`).
- **No lookahead by construction**: a non-oracle candidate sees only a world cut at the
  origin's cutoff (`CutWorld`: this season's rows, boxes and unresolved rows before it)
  and injury reports, and the person join built from them, known by Sunday 21:00. Only
  the oracle ceilings read the full season. A test pins that the hazard fit at a cutoff
  is unchanged when rows after it are added or removed.
- **Code identity**: the freeze hashes every module on the simulation path, the injury
  reader and the plan hook. Each candidate's digest covers its function and every module
  function and constant it reaches. An attempt runs only from a clean tree, records
  HEAD, refuses if an accepted step's digest changed, and first re-simulates a fixed
  sample of the incumbent's origins, which must match its stored draws bit for bit.
- **Incumbent at step 0: season-v2.1 as frozen.** Margins widened about their weekly
  mean by `forecast_model.SEASON_V21_SCALES`: 1w rows by the 1w scale, 4w rows by 2w+,
  ROS rows and ROS wins by 2w+ unless one week remains. Every candidate keeps this
  scaling; only the dispersion family below may change it.
- **Rows and metrics** (per horizon 1w, 4w, ROS): win Brier per pairing (primary), log
  loss, team-week points MAE and bias (diagnostic), and ROS 80% central-interval
  coverage as the mean fractional inclusion, judged by its distance from 0.80.
- **Inference**: paired candidate-minus-incumbent loss, 2,000 bootstrap resamples of
  whole leagues (the league-season cluster) jointly with moving four-week calendar
  blocks shared by all leagues, fixed seed. At the 95th percentile this equals
  `paired_difference_interval`'s joint_90 upper endpoint (a test pins it), the law
  TEST look 1 used. League-only and calendar-only bounds are reported beside it.
- **Walk-forward folds**: by season, the 2024-25 season is entirely prior data; by
  date, every mechanism parameter at an origin is estimated from data dated strictly
  before that origin's cutoff (or from the prior season). Origins fall in three date
  blocks (weeks 2–7, 8–13, 14+); per-block deltas are reported for stability. They do
  not gate.
- **Noise floor**: the baseline re-simulated under two changed Monte Carlo seed
  offsets. Per horizon, the floor is the largest absolute Brier difference from the
  baseline; the coverage floor is the largest change in |coverage - 0.80|. **Fold
  changes** (two changed bootstrap seeds, calendar blocks of three and six weeks) enter
  the decision directly: an accepted bound must hold under each of them.
- **Plausible-gain ceilings** (diagnostics, never candidates): `oracle_availability`
  (every future game's play known from the box) and `oracle_means` (each player's
  realized rest-of-season points per played game). They indicate, not bound, what a
  family could gain: truth refreshes rosters at later cutoffs while every forecast holds
  today's roster, and the frozen scales were fitted to the incumbent's spread.
- **Ledger**: `$COURTSIDE_DATA_DIR/research/season-v3-climb/ledger.jsonl`, locked,
  fsynced, append-only, mode 600. Every event carries the frozen harness digest. A
  harness revision may re-freeze only while zero attempts exist; after the first
  attempt, a new harness is a new study.

## Acceptance rule (one change per step, TUNE only)

A candidate is the incumbent plus one change. Accept it only if all hold:

1. The Brier 95% upper bound of (candidate - incumbent) is below 0 at 4w **or** ROS, in
   the main bootstrap and in each pre-registered fold variant.
2. Every other horizon's Brier point difference is at most that horizon's noise floor.
3. ROS |coverage - 0.80| does not grow by more than the coverage noise floor.

Otherwise reject and log every reason. Accepted steps become the incumbent and are
committed as small stacked commits (code and tests only). Every attempt, accepted or
not, is a ledger event with its hypothesis, source digest, chain, scores and decision;
the attempt count is part of the result.

## Search space and queue

Parameters come from basketball data (box scores, injury reports) dated before the
cutoff or from the prior season, never from a TUNE score, except the dispersion family,
which is cross-fitted over league folds. Mechanism before knobs. The queue is one fixed
list (`season_v3_candidates.QUEUE`) consumed in order across rounds; the runner picks
the next attempt itself. A round is up to five attempts against one incumbent and ends
early on an acceptance. A candidate whose precondition fails when reached is skipped.

Round 1, availability and schedule:

1. `km_return_hazard`: OUT players listed Out for an injury return by the Kaplan-Meier
   hazard of report-identified OUT spells before the cutoff (spell age in team games,
   measured by box scores; long vs short reason class; a class with under 30 completed
   spells borrows the pooled curve; under 30 overall keeps the incumbent rule). Beyond
   the longest spell, a constant hazard from the upper half of the observed range.
   P(play) = (1 - P(still out)) x (1 - absence). OUT players not listed Out for an
   injury (G League, not with team, suspension, personal, rest, unlisted) keep the
   incumbent rule.
2. `official_status`: the official report at the cutoff sets OUT (Out) or ACTIVE
   (anything else), replacing three trailing missed games; unknown keeps the
   inferred rule. Plans follow whatever return law the incumbent holds.
3. `report_dtd_rates`: a Questionable, Doubtful or Probable status at the cutoff that
   refers to the team's upcoming game sets that game's play probability to the
   empirical play rate of the same status known by 21:00 the evening before earlier
   2025-26 games (at least 30 such games); later games as ACTIVE.
4. `player_absence_rate`: each ACTIVE player's per-game play probability uses his own
   missed share of complete team games (prior season plus this season before the
   cutoff), beta-binomial shrunk with a method-of-moments prior from the prior season,
   then normalised so the league's ACTIVE rostered players average the incumbent's
   play rate. Only the spread between players is new.
5. `back_to_back_rest`: on the second night of a team back-to-back, ACTIVE play is
   reduced by the pooled excess missed share on such nights in complete boxes (prior
   season plus this season before the cutoff).

Then means and dispersion:

6. `recent_minutes_means`: mean x clamp(m̂ / m_E1, 0.5, 1.5), where m_E1 blends prior-
   season and season-to-date minutes with E1's own weight, m̂ = m_E1 + β(last-5
   minutes - m_E1) and β is one no-intercept least-squares fit on 2024-25 (base the
   season-to-date mean, target the next 28 days' mean minutes). Needs five games
   played this season. Lineup priorities stay E1's, as the truth manager's do.
7. `dispersion_recheck`: only after an accepted availability, schedule or means step,
   the two window-band scales re-fitted on the incumbent's own draws with
   `cross_fit_scale`'s grid, objective and tie-break over five league folds, each league
   scored with its held-out fold's scales. The incumbent keeps its in-sample all-TUNE
   scales, so this comparison is conservative.
8. `e1_weight_walkforward`: E1's prior weight re-selected by `season_backtest.choose`
   on 4w windows of 2025-26 that ended before the cutoff.

After an accepted step, every candidate rejected since it last ran, and run fewer than
twice, re-enters once at the end of the list; that is a new attempt. Variants not listed
here need a dated addendum in Status before they are scored.

## Stop rules

Stop and report, without inventing a new phase, on the first of:

- three consecutive rounds with no accepted step;
- 40 attempts in total;
- no oracle ceiling clears acceptance criterion 1 (its own Brier upper bound below 0
  at 4w or ROS), so the harness cannot resolve gains of that size;
- the queue is empty.

## Known limits

- **Truth's lineup manager benches by the incumbent's inferred-OUT rule** and starts a
  player listed Out for one or two games. Status-family candidates are scored against a
  target that encodes the rule they replace, so a rejection there does not show the
  official report is a worse status signal.
- **One NBA season.** Leagues share players' injury spells and outcomes, and TEST comes
  from the same 2025-26 season. League and four-week calendar blocks cannot vary a
  spell present in every league; intervals understate player-level dependence, and
  their error rates are nominal. Each origin's checkpoint privately records which
  players a candidate changed, so the spread of a gain over players can be checked.
- **Rosters are held fixed** in every forecast, while truth refreshes holdings at later
  cutoffs.
- **`recent_minutes_means` transfers its slope**: β is fitted on 2024-25 against the
  season-to-date mean (no 2023-24 prior exists) and applied against E1's blend of prior
  and to-date minutes, which probably under-corrects early in a season.

A null result is a valid result: write it up and stop.

## TEST plan (sealed)

At most two new TEST looks in total, numbered after look 1 in
`sleeper-nba-2025/test-looks.jsonl` (`test-look-2-…`, `test-look-3-…`). TEST is used
only for a finalist: the final incumbent with at least one accepted step. A pass
certifies held-out rosters and pairings within 2025-26, not a new NBA season.

Before the first decryption, after council round 2, both looks are frozen at once:

- **Look A**: the final incumbent. Its primary horizon is whichever of 4w and ROS has
  the lower upper bound in its TUNE comparison against the step-0 baseline.
- **Look B**: the incumbent before the last accepted step (none when the finalist has
  one step), with its primary horizon chosen the same way. It is opened only if look A
  fails, and that pass or fail is the only TEST output that may inform anything.

Each frozen finalist records its commit, chain digest, primary horizon and digests of
the TEST driver and private loader; a look runs only from a clean tree at that commit
with that code. Each look is reserved in the ledger before decryption, after a preflight
of everything that is not TEST itself. A failure after the reservation can only be
resumed under the identical spec, never re-opened as a new look; plaintext removal is
checked, not assumed. A look simulates the finalist and the
season-v2.1 baseline on TEST with the same unchanged replay and seed rule; baseline
parity is checked inside the look against look 1's stored margins and matchups. Look 1's
TEST draws are never read outside a reserved look.

A look **passes** only if the 97.5% one-sided upper bound of (finalist - v2.1) Brier is
below 0 at its primary horizon, the other horizons' point differences stay within their
TUNE noise floors, and ROS coverage error does not grow beyond the coverage floor. Two
pre-declared looks at 2.5% each keep the nominal familywise false-pass rate at 5%.
After a look the finalist never changes. Plaintext TEST leaves with the look; only the
encrypted archive remains.

## Result (2026-11-04)

Numbers live in the private ledger and in chat, not here.

- **Climb**: stopped when the queue was exhausted. Thirteen attempts in four rounds;
  one accepted step, `recent_minutes_means` (fitted only on 2024-25). It was accepted at
  4w and ROS, held under every bootstrap variant and in every date block, and improved
  log loss at every horizon. Every availability and schedule step was rejected against
  v2.1 and again against the new incumbent; `official_status` made ROS clearly worse.
  The dispersion re-check and the walk-forward E1 weight changed nothing that counted.
- **TEST**: look A, `test-look-2-62b6b07c3546b7f0`, **failed** at its pre-declared
  primary horizon (4w): the 97.5% upper bound was not below zero. The direction
  replicated at every horizon and in every date block, and the 1w and ROS bounds were
  below zero; that is descriptive and earns no pass. There is no look B for a one-step
  finalist, so TEST is closed for this study. Nothing is promoted.
- **What the older data identified**: the official reports give status and OUT spells as
  of every cutoff, so the return hazard is estimable walk-forward. In this harness that
  did not translate into a resolvable gain. The availability oracle shows large
  headroom, but every forecast holds the origin's roster while truth refreshes holdings
  at later cutoffs, and truth's lineup manager benches by the inferred-OUT rule; both
  limit what a better availability law can show here. The gain that survived came from
  minutes, already present in the box scores.
- **Recorded attempts and a later fix**: when two ESPN players shared a name, the
  report person join could use a played row dated on the cutoff Monday itself. It
  touched only the availability candidates, all rejected; the join is now strictly
  before the cutoff day.
- **Next move (owner's call)**: score the minutes mechanism prospectively as a
  descriptive season shadow beside season-v2.1 under `shadow_gates`, rather than
  spending TEST; a promotion would need that prospective record. That shadow needs a new
  implementation on the live basis: `recent_minutes_means` edits the replay's E1 means
  (prior equal to mean, form off), while live season-v2.1 inputs carry ESPN-projection
  priors with form on, and its TUNE gain was measured on the replay basis only.

## Council review

`ctxreview run --legs kimi,grok,sol,opus` at three points: (1) this harness and
pre-registration, (2) each finalist before its TEST look, (3) the final PR. Every
finding is adjudicated locally; agreement raises attention, not truth.

## Status

- 2026-11-03: Phase 0 harness built; pre-registration written before any candidate is
  scored.
- 2026-11-04: council round 1 ran the sol and opus legs on ctxreview's own prompt
  (herdr and cursor-agent are not installed on this Mac, and ctxreview's Codex MCP
  isolation check fails on a plugin server, filed as a ctxreview bug), so kimi and grok
  did not review. Accepted and fixed before any candidate was scored: the hazard fit's
  dependence on post-cutoff play (now structural cut views plus an invariance test),
  candidate identity and incumbent drift, inert bootstrap variants, operator-typed
  rounds, unresolved rows bridging spells, the person join's lookahead, non-injury
  absences on the injury curve, the oracle stop rule, the second TEST look's adaptivity
  and the vacuous spec test. Addendum before scoring: `returner_ramp` is dropped (the
  simulator holds one mean per player over the horizon, so a four-game ramp cannot be
  expressed without editing it) and `teammate_vacancy` is not built.
- 2026-11-04: the climb stopped when the queue was exhausted. One step was accepted,
  `recent_minutes_means`; the finalist is that single step, so look B does not exist.
  Council round 2 (sol and opus) found the finalist clean and two gaps in the TEST
  driver: a failure after reservation could burn the look, and the plan did not bind
  the driver's code. Both were fixed before planning (resume, preflight, code digests).
- 2026-11-04: look A failed at 4w (see Result); TEST is closed for this study.
- 2026-11-04: The owner approved the Next move. `recent_minutes_means` now runs on the
  live basis as the `v3_minutes` season shadow ([season-v2.md](season-v2.md)): saved
  each capture beside `v3_offset_bands` and `v3_x1`, scored under `shadow_gates`,
  shown in the Season card's eye-test table, never the headline, trade odds or a
  gate. The slope was re-fitted by `season_v3_candidates.minutes_beta` on the same
  replay prior (2024-25 only) and frozen privately with the 2025-26 per-player mean
  minutes; no fitted value is in git. The live arm keeps ESPN-projection priors and
  form on and applies the ratio on top, which the climb never measured.
