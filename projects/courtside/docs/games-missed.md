# Season availability price (games-missed-v2.1)

## Corrected inputs, 2026-11-12

Games-missed-v2.1 corrects inputs with v2's constants and shrink-half arm unchanged.
Private and display only. No forecast, autopilot, lineup, trade gate or publish path changes.
The earlier sections below describe the original v2 experiments and are retained as
archived evidence; this section supersedes their input and grading caveats.

Current-season opportunities join the saved schedule to completed teammate boxes.
A past calendar date alone does not verify completion. A missing played box is a
miss only on a verified completed team opportunity. Counts begin at first played
appearance or timestamped roster evidence, whichever is earlier. No membership is
extrapolated backward. Before a changed team capture, the gap since the old capture
is unknown; after the new capture the new team applies. Explicit settled boxes
remain usable in unknown spans. No network reads occur. Counts deduplicate dates.

Historical source presence is required: missing seasons are never synthesized.
An explicit season with fewer than 10 plays inherits the preceding season's role
only if that preceding season had at least 10 plays and 20 mean minutes. Thus an
established rotation player's explicit 0/82 season counts, while a rookie, prior
bench player or player with no preceding league presence receives no inherited
role. Future seasons never establish eligibility. First source seasons begin at
the first appearance or explicit DNP row, so left-truncated 2022 histories also
use that conservative rule. Later single-team seasons retain inferred full-season
tenure. Multi-team seasons split the calendar gap halfway between the last old-team
and first new-team source row; the midpoint belongs to the old team. These seasons
are labeled approximate. Overlapping team spans stay unknown. Historical Cup-final
dates and exact signing/trade dates remain limitations.

Daily immutable freezes now grade against the same completed schedule opportunities
strictly after each freeze's timestamp. Saved played boxes count as played; verified
team games without a played box count as missed. Unknown spans are excluded and
partial coverage keeps its caveat. Versioned freezes preserve original estimates;
old freezes can also receive corrected outcome denominators. Unknown counts refer
to player-dates when team membership itself is unknown, not invented team games.
The interval is relabeled **conditional uncertainty in the long-run rate**, not a
predictive range for the remaining season. Model, tenure and role uncertainty are
not included; no predictive calibration was added.

### Forward test against horizon-v1 (ledger row (g))

Owner, 2026-11-12: "account for injuries when scoring because catastrophic risk is going to be
important to avoid". `games_missed_forward.py` (games-missed-forward-v1) grades the daily v2.1
freezes; the bar and sample are pre-registered in its docstring and the
[ledger](experiments.md) row (g). `courtside durability --forward-test [--json]` prints the scorecard;
`/api/season-risk` and the Plan tab's roster-shape card carry `forward_test`.

- Per team game: played 1, verified absence 0, unknown spans excluded, tips strictly after the
  freeze's as-of time. 2w and 4w windows are graded only after they close plus one settle day;
  ROS after the saved schedule's last date.
- horizon-v1 is not frozen beside the freezes. It is reconstructed from the freeze date and game
  date with fixed constants, applied to every frozen player regardless of ESPN status. v2.1 is that
  curve × share / long-run rate (the `relative_factor` convention), capped at .99, so the test
  isolates per-player durability from the horizon shape. Raw share is a descriptive line.
- Status: pending below 150 players or 28 graded freeze dates in either 2w or 4w; passing when
  both upper bounds are below zero; failing otherwise. Power is modest at the threshold (about
  a third of a season of games); a fail there is weak evidence of no effect.
- First look, 2026-11-12: 279 frozen rows on one day, nothing graded, **pending**. Freezes are
  prospective, so each look is a progress check, not a used-up split.

### Fixed scorecard, old and corrected

Same walk-forward folds, shrink-half constants, seed-711 player-cluster bootstrap,
and equal player-season MAE. Coverage changes the scored population, so the numbers
are not a matched-player causal comparison. Corrected 2025 MAE is lower; the 2026
league-gap interval still includes zero. No constants were retuned or new arm
promoted. Full selection results for all five predeclared arms, fold counts, paired
intervals and example histories are in
[the correction artifact](games-missed-correction-2026-11-12.json).

| Fold | Players old → corrected | Model MAE old → corrected | League MAE old → corrected | Corrected paired gap 95% interval |
| --- | ---: | ---: | ---: | --- |
| 2023 | 192 → 250 | 0.15817 → 0.15438 | 0.16381 → 0.16033 | [-0.01291, 0.00208] |
| 2024 | 204 → 241 | 0.15844 → 0.15665 | 0.16396 → 0.16478 | [-0.01501, -0.00095] |
| 2025 | 204 → 241 | 0.16831 → 0.16387 | 0.17697 → 0.17565 | [-0.01833, -0.00554] |
| 2026 | 212 → 251 | 0.18949 → 0.18411 | 0.19279 → 0.18928 | [-0.01208, 0.00180] |

Selection still favors shrink-half.

### Read-only production snapshot

As of 2026-11-12T08:09:56.109322+00:00.

| Player | Old share | Corrected share |
| --- | ---: | ---: |
| Dejounte Murray | 68.22% | 67.45% |
| Damian Lillard | 74.47% | 64.62% |
| Trae Young | 80.85% | 71.45% |
| Kevin Durant | 80.79% | 78.74% |
| Zion Williamson | 70.25% | 69.68% |
| Joel Embiid | 65.73% | 65.20% |
| Paul George | 68.72% | 68.06% |

Roster coverage: {'players': 164, 'opportunities': 1784, 'unknown_player_dates': 722, 'misses': 146, 'fully_covered_players': 22}. All stored players: {'players': 506, 'opportunities': 4946, 'unknown_spans': 2923, 'misses': 1117, 'fully_covered_players': 75}. Unknown spans are player-dates, not a measurable count of team games.

### Verification of v2.1

Full Python suite with isolated `COURTSIDE_DATA_DIR`: 2,176 passed, 1 skipped in
107.36 seconds. The reported main failure in
`test_free_lane_lifecycle_and_partial_failure[None]` did not reproduce in this run;
no autopilot code was changed. Node: 225 passed after installing existing frontend
dependencies with `npm ci`. Final focused availability, publish-privacy and import
boundary checks: 165 passed. Production access was read-only throughout.

Follow-ups: exact historical signing/trade dates, missing current team-assignment
coverage, completed games with no saved teammate box, NBA Cup-final filtering and
a calibrated predictive season-share interval. None were added to this pass.

## Archived v2 evidence



**Measured on 2025 holdout, unproven prospectively.** Private and display only.
V2 halves v1's deviation from the league mean. The preselected model passed the
single held-out season: mean absolute error (MAE) .16831 versus .17697 for league
mean, paired difference −.00866, 95% player-bootstrap interval [−.01520, −.00178].
No forecast, trade gate, autopilot, lineup or publish behavior changes.

`courtside durability --season-risk --player 'Joel Embiid'` prints history,
expected remaining-game share and the fixed holdout result. Trade-mode whatif
shows each piece's share and `autopilot_ppg × share / ACTIVE_LONG_PLAY`, then sums the
scaled values into a separate our-price sensitivity. Missing history or corrected
value makes that check unknown. This does not price credited starts or replace
the legal-slot workbench. The original durability command is unchanged.

## Model and data

V1's recency-weighted player rate receives 20 pseudo-games from an age/role cell;
the cell receives 20 pseudo-games from the weighted rotation league rate. Seasons
weigh `.8 ** (target - season)`. Age advances by the season gap; age cells are
under 30, 30–31, 32+, unknown; played-minute roles are 20–30 or 30+.
V2 is `(v1_share + unweighted_rotation_league_share) / 2`. Its conditional interval uses that same transformation. The legacy model factor
remains frozen; display prices use the league-relative convention below. The interval transforms v1's
approximate beta-posterior interval conditional on a fixed league mean. It is
**not** a calibrated predictive interval and omits model, tenure and role uncertainty.

Historical records come from cached SportsDataverse regular-season boxes and
advanced-stat ages, 2022–2026. Runtime reads the packaged
`backend/courtside/games_missed_history.json` and SQLite only. Historical rotation
eligibility requires ≥20 mean played minutes and ≥10 played games. A known latest
bench role yields unknown. Current-season history uses explicit settled saved box
opportunities, ≥20 mean played minutes, without the ten-play minimum. Neither
missing boxes nor entirely missing seasons become invented current-season absences.

Historical team games are distinct team dates; single-team players are assumed
rostered the whole season. Multi-team seasons are excluded because tenure is
ambiguous. Late signings can inflate absences; NBA Cup finals may remain in source
regular-season dates. Coach decisions and injuries are not separated. This predicts
all-cause season share under a stationary-rate assumption, not a return date.
History lacks 2026; current 2027 boxes are partial. Both limit today's estimates.

The importer now extracts consecutive missed **team opportunities**, including
season-edge absences. Calendar gaps do not break spells. It also counts isolated
misses on either back-to-back night; these are not diagnosed rest. The generated
spell features are study-only; the selected runtime model needs no new resource.

## Bounded experiment, 2026-11-11

Question: does a small per-player model beat the stronger v1 comparator, unweighted
prior rotation-player league plays / team games? Selection used targets 2023 and
2024 only. Each target's training data, priors and player eligibility use strictly
earlier seasons. Held-season single-team players with earlier rotation history are
scored even if their role changed. This retains v1's survivorship limitation:
missing whole seasons and traded players cannot be scored. MAE weights each
player-season equally. Selection refuses any target outside 2023/2024 and discards
all later rows before evaluating variants.

Five variants and constants were frozen before selection. The winner was locked
before 2025 was evaluated once. Success required the 95% paired MAE interval below
zero and a worst decile missing ≥10 percentage points more than the rest, with its
95% separation interval above zero. Budget: five variants, at most two compute
hours; no additional tuning after holdout. Selection/bootstrap compute took 1.6
seconds; extraction and the one holdout run took seconds, not hours. No paid model
calls, network collection or production writes. Artifact:
[complete frozen results](games-missed-experiment-2026-11-11.json).

| Variant | Rule | 2023 MAE | 2024 MAE | Selection MAE |
| --- | --- | ---: | ---: | ---: |
| v1 | Existing age/role shrinkage | .16546 | .16539 | .16542 |
| shrink-half (selected) | Half the v1 deviation from league mean | .15817 | .15844 | .15831 |
| capped-spells | Cap each spell at 8 games; half the player's excess capped miss rate over pool | .16073 | .15914 | .15991 |
| repeat-spells | Capped spells + 3 misses per extra spell of ≥3 games | .16035 | .15901 | .15966 |
| recent-spells | Repeat spells with .35 recency instead of .8 | .16035 | .15892 | .15961 |
| League mean | Fixed comparator | .16381 | .16396 | .16389 |

Selection has 396 player-seasons. Small differences among spell arms are not
established improvements; all their league-gap intervals include zero. Even the
selected arm's selection interval includes zero [−.01170, +.00111].

The **single 2025 holdout** contains 204 players. V2 MAE .16831 beats league .17697
by .00866 (4.9% relative). The 21 predicted-worst players played 52.6% of games
(predicted 67.5%); the other 183 played 74.3%. Thus missed-game shares were 47.4%
and 25.7%, a 21.7-point difference, bootstrap interval [10.1, 32.7] points.
Intervals use 1,000 seed-711 bootstrap resamples; MAE resamples player clusters
(v1's method). Decile separation resamples within the two fixed predicted groups.
The calibration mismatch in the worst decile remains substantial. No variant was
rescored or changed after holdout; historical skill is not prospective proof.

## Coverage and deferred features

| Season | Single-team player-seasons | Rotation player-seasons | Injury report rows | Report dates | Named players |
| --- | ---: | ---: | ---: | ---: | ---: |
| 2022 | 516 | 233 | 206,716 | 242 | 591 |
| 2023 | 478 | 217 | 183,846 | 227 | 514 |
| 2024 | 506 | 212 | 201,552 | 224 | 558 |
| 2025 | 495 | 228 | 215,095 | 228 | 558 |

All retained historical rows have spell features. Injury reports span October to
July in all four seasons, including nonregular-season dates and repeated reports.
These are raw coverage counts, **not** verified pregame player/team-date matches
or a body-part recurrence coverage rate. ESPN's injury archive starts 2026-11-03,
so it cannot supply historical 2022–2025 features. We did not add a sixth injury,
age-interaction or usage variant after five declared variants. A future experiment
would first audit injury identity/timestamp joins and distinguish rest from injury.
Minutes already define the role prior. No claim of clinical causality is supported.

## Today's comparison and prospective grading

2027 estimates from the read-only production snapshot on 2026-11-11, including
partial settled current-season boxes:

| Player | V1 share | V2 share |
| --- | ---: | ---: |
| Joel Embiid | 57.9% | 67.9% |
| Paul George | 66.4% | 72.1% |
| Zion Williamson | 58.8% | 68.3% |
| Kevin Durant | 80.5% | 79.2% |
| Trae Young | 85.0% | 81.4% |
| Austin Reaves | 87.1% | 82.5% |
| Damian Lillard | 72.2% | 75.0% |
| Bam Adebayo | 87.3% | 82.6% |

The result JSON separately records comparisons using only completed 2022–2025
history, excluding partial current-season boxes. Do not confuse those with today's
snapshot.

284 estimates were frozen on 2026-11-11 in
`~/.local/share/courtside-experiments/games-missed.sqlite3`, outside app data.
The offline tool creates daily immutable account/season/player/version snapshots;
rerunning on the same day preserves the first estimate. Source SQLite is opened
`mode=ro`, timeout 10 seconds, `query_only=ON`. The tool rejects any experiment DB
inside the production data directory. That initial experiment had no scheduled job; the production path below replaces it.

```sh
COURTSIDE_DATA_DIR=$(mktemp -d) ~/repos/courtside/.venv/bin/python scripts/games_missed_history.py \
  --database ~/.local/share/courtside/courtside.sqlite3 \
  --freeze-db ~/.local/share/courtside-experiments/games-missed.sqlite3
```

Add `--score` to read both databases without writes and return interim per-freeze
MAE against explicit settled opportunities strictly after the freeze, excluding
future tips and not-yet-observed boxes. Zero observations return unknown. These
are incomplete saved-box denominators, not verified full-season outcomes. Final
season grading still needs schedule-coverage verification; freezes do not promote.

## Promotion boundary

Owner promotion could connect v2's per-player remaining share to **private season
forecasts' per-player availability and trade our-price**. That would require a
separate implementation defining current-injury timing and avoiding double-counted
rest/absence discounts. A one-line owner approval can authorize that work. Nothing
in this experiment connects those decision paths. The display-only scaled check
already uses v2; the trade gate and headline projections do not.

## Verification

Full Python suite: 2,165 passed, 1 skipped, with only the pre-existing
`test_free_lane_lifecycle_and_partial_failure[None]` failure (expected free_move_ok,
observed free_move_owner_call), 103 seconds. The subsequently added importer fixture
also passed in the focused 15-test module. Node: 225 passed after `npm ci` supplied
missing frontend dependencies. Focused model/publish/boundary checks: 158 passed
before that final importer fixture. Production `accounts` was checked read-only:
exactly one row. Production data was never opened writable. No ESPN mutations ran.


## 2026 data completion (2026-11-11)

The missing file was a budget failure, not unavailable source data. The research
store logged `player_box_2026` on 2026-11-04 at 02:45 UTC as
`BudgetExceeded: Daily dataverse read budget exhausted`. The history builder also
hard-coded 2022–2025. The sanctioned `courtside stats dataverse --season 2026`
now succeeded, storing nine append-only assets (1,938,336 bytes), including
SportsDataverse's ESPN player boxes and NBA advanced-stat ages. No new source.
The builder now includes 2026 and excludes null athlete IDs. It produces 516
single-team 2026 records, 251 rotation seasons, with ages for 490 records.
Team denominators are 82 or 83 (the existing Cup-final limitation remains).

The 2025 holdout result predates this data. No model constant or selection changed.
One additional walk-forward check used only seasons before 2026 and frozen
`shrink-half` v2: 212 players, MAE .189490 versus league .192788 and .97 baseline
.280661. Paired model-minus-league MAE is −.003298, player-bootstrap 95% interval
[−.010005, +.003674]. This second out-of-sample check does not establish skill
above league mean. The original holdout and prospective label remain separate.

With the same saved 2027 boxes, absolute remaining shares changed as follows:

| Player | Before 2026 | With 2026 | 2026 record |
| --- | ---: | ---: | --- |
| Zion Williamson | 68.32% | 70.15% | 62/82 |
| Joel Embiid | 67.86% | 65.71% | 38/82 |
| Paul George | 72.12% | 68.70% | 37/82 |
| Trae Young | 81.44% | 80.79% | Unknown, multi-team season excluded |
| Damian Lillard | 75.00% | 74.38% | 0/82, excluded from fit by rotation rule |
| Kevin Durant | 79.19% | 80.74% | 78/82 |

Trae and Lillard move through updated population priors, not invented individual
evidence. Missing and multi-team seasons print unknown in player history.

## Ranked league view and scaling

`courtside durability --season-risk` shows our roster first and the league top 40.
`--team 3` or `--team 'team name'` filters a team, preserving league rank and rank
change. `--player NAME` retains the detailed history. `/api/season-risk` exposes
these same default sections and interim prospective scores, with no writes.
Roster membership comes from the saved workbench plus verified membership snapshot;
a stale or incomplete roster fails explicitly until its scheduled refresh.

Values come from `trade_pricing.our_prices`, the trade whatif's sanctioned
`autopilot.planner_basis` chain. ESPN season projection is shown alongside.
Expected points per team game are **relative to the average player**:
`corrected per-game value × absolute remaining share / 0.7727372342756959`.
The fixed denominator is horizon-v1's `ACTIVE_LONG_PLAY`, not a refitted baseline.
No additional horizon curve is multiplied in, and durable players can earn a
premium. Trade whatif uses the same convention. Absolute share and conditional
interval remain visible; the API also supplies literal `value × share` as
`absolute_expected`. Unknown history ranks at unscaled value, marked `*`.
Missing corrected values remain unknown and sort last. Rank changes are versus
the same league ranked on corrected per-game value alone, before filtering.
These are display sensitivities, not credited starts, injury timing, or trade gates.

## Scheduled prospective evidence

The existing token-free `out-starter` launchd path (every five minutes) calls
`games_missed.freeze(store.db, store.db)`. It appends the first known estimate
per account, season, Pacific day, player and version to `games_missed_freezes`;
repeated runs cannot replace or duplicate it. Errors are reported separately
without preventing notifications. The first deployed scheduled run refreshes
production estimates; development never runs this write against production.
The old experiment DB is retained as earlier evidence, not copied or backdated.

`prospective_scores` grades immutable freezes against explicit settled boxes
strictly after each freeze. `/api/season-risk` returns those interim scores on
read, so grading requires no model call or manual research script. Unknown outcomes
remain unknown. Final full-season scoring still needs verified schedule coverage;
no score promotes this display-only model.


Owner, 2026-11-12: "Fix all yes". Board edge/send-out and trade-whatif display
verdicts use games-missed-v2.1 relative availability prices when every piece has
history and our price. Plain-positive but adjusted-nonpositive says
`no: injury history`; both checks remain visible. Any missing piece retains the
plain verdict with `injury history unknown`. Incoming DAY_TO_DAY is a verdict
caveat. This changes no acceptance gate, forecast, lineup, autopilot or publish.

## Absence-shape experiment, 2026-11-12

**No v3 promotion.** None of the four fixed candidates clears the acceptance gate. Games-missed-v2.1 remains unchanged everywhere, including the display-only trade verdict. No forecast, lineup, autopilot, acceptance gate or publish path changes.

Owner: "I agree though that we should adjust and be firmer on how many games. But keep in mind catastrophic injuries and how that would skew things and also how that would affect likelihood of follow up injury". Follow-up: "We need to figure that out because there's enough data to".

The [frozen protocol](games-missed-v3-protocol.json) fixes four candidates and one scoring pass. Acceptance requires overall MAE no worse than v2.1 on **both** 2025 and 2026; bottom-quartile MAE improvement with a paired interval excluding zero on at least one fold and no point regression on the other; and bottom-quartile bias closer to zero on both. No candidate was retuned or rescored.

### Fixed baseline: v2.1 by prior-history bin

Bins use unweighted prior rotation plays / team opportunities, ordered before observing the target. Bottom decile overlaps bottom quartile; rest excludes the bottom quartile. Each interval is a 2,000-draw player-cluster percentile bootstrap, seed 12112. Values below are percentage points or percentages, including MAE. The intervals describe sampling uncertainty conditional on the source and fixed matches; they omit tenure, missing-season and matching uncertainty.

| Fold | History bin | n | Predicted share [95%] | Realized share [95%] | Bias [95%] | MAE [95%] |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 2025 | bottom decile | 25 | 66.0 [63.9, 67.8] | 52.0 [43.0, 61.1] | 14.0 [4.3, 23.6] | 22.7 [16.6, 29.4] |
| 2025 | bottom quartile | 61 | 70.2 [68.8, 71.4] | 57.3 [50.7, 63.3] | 12.9 [6.8, 19.5] | 22.4 [18.2, 26.7] |
| 2025 | rest | 180 | 81.0 [80.5, 81.4] | 76.2 [73.3, 79.1] | 4.7 [1.9, 7.6] | 14.3 [12.4, 16.3] |
| 2026 | bottom decile | 26 | 64.1 [62.7, 65.4] | 54.8 [44.1, 64.7] | 9.3 [-0.9, 20.2] | 23.5 [16.8, 30.9] |
| 2026 | bottom quartile | 63 | 68.4 [67.2, 69.5] | 61.9 [54.9, 68.4] | 6.5 [0.3, 13.4] | 20.7 [16.3, 25.6] |
| 2026 | rest | 188 | 79.8 [79.3, 80.3] | 71.1 [67.8, 74.4] | 8.7 [5.5, 12.0] | 17.7 [15.3, 20.1] |

V2.1 is optimistic in the poor-history groups on both folds. The 2026 rest group is also optimistic, so that fold does not isolate an extreme-history-only problem. These reproduce the corrected v2.1 overall MAEs .16386693 and .18410918, rather than the older v2 data.

### Catastrophic shape and follow-up

A catastrophic-shaped season has prior-season rotation evidence and one continuous missed span of at least max(30, ceil(half the season opportunities)), accounting for at least 75% of all misses. A recurrent season is noncatastrophic with at least three distinct spans of two or more misses. This separates one dominant loss from repeated interruptions; it does **not** diagnose a traumatic injury. Explicit zero-game seasons count when prior role supports them. Missing seasons remain unknown.

The [wide resource](../research/games-missed/wide-history.json) contains 13,914 player-seasons across **28 seasons, 1999–2026**, including **360 catastrophic-shaped seasons**. We collected boxes and advanced-stat ages through the actual shared Dataverse gateway, using 46 reads on top of 14 already used that day. The ledger reached 60/60; 1998 boxes and ages were rejected before network by `Daily dataverse read budget exhausted`. Earlier seasons remain untested, not unavailable. No stats.nba.com requests ran. The [source manifest](games-missed-v3-sources-2026-11-12.json) records local filenames, upstream URLs and SHA256s.

For each index season, controls have no catastrophic shape that year, the same prior age band and played-minute role, and prior played share within 15 points. Choose up to five nearest controls by prior share, ties by ESPN id, with replacement. Age bands are v2.1's under 30, 30–31 and 32+ at the index season; role is 20–30 or 30+ minutes in the preceding season. Outcomes retain low-minute and explicit zero-play seasons. Follow-up means the next chronological season, not necessarily the first season the player returns. No future role defines index eligibility.

| Follow-up | Matched cases | Case played share [95%] | Control share [95%] | Paired share gap [95%] | Case long absence [95%] | Control long absence [95%] | Long-absence gap [95%] |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Season +1 | 248 | 58.1 [54.2, 62.2] | 72.8 [70.9, 74.5] | -14.7 [-18.8, -10.4] | 23.0 [17.8, 28.1] | 8.7 [6.8, 10.7] | 14.3 [8.9, 19.5] |
| Season +2 | 197 | 63.6 [59.3, 67.7] | 71.2 [69.0, 73.3] | -7.6 [-11.7, -3.3] | 13.2 [8.7, 17.9] | 9.3 [7.2, 11.3] | 3.9 [-0.7, 8.8] |

A second long absence means another span covering at least half the season and at least 30 opportunities, regardless of its cause or share of all misses. The next-season excess is supported in this span-based cohort. By season +2 the played-share deficit persists, while the excess long-absence interval includes zero. These are associations, not proof that the original injury caused another injury.

| Follow-up | Prior age band | Matched n | Played-share gap [95%] | Long-absence gap [95%] |
| --- | --- | ---: | ---: | ---: |
| +1 | under 30 | 161 | -13.7 [-18.8, -8.6] | 12.8 [6.3, 19.1] |
| +1 | 30-31 | 31 | -20.5 [-31.6, -9.0] | 23.1 [7.4, 39.4] |
| +1 | 32+ | 50 | -14.4 [-25.4, -3.5] | 13.3 [-0.4, 29.0] |
| +1 | unknown | 6 | -10.9 [-30.7, 9.4] | 16.7 [0.0, 50.0] |
| +2 | under 30 | 139 | -7.6 [-12.1, -2.9] | 3.6 [-1.8, 9.1] |
| +2 | 30-31 | 25 | -10.3 [-23.0, 1.6] | 10.3 [-6.6, 28.5] |
| +2 | 32+ | 29 | -6.5 [-20.6, 7.4] | 0.6 [-14.5, 17.2] |
| +2 | unknown | 4 | 2.2 [-31.3, 31.5] | 0.0 [0.0, 0.0] |

Older cases play less in absolute terms, but these estimates do not establish a stronger catastrophe effect with age: age-specific gap intervals overlap, and no age-interaction term was fitted. Season +1 omits 75 cases with no explicit following season and 18 without matched controls; +2 omits 115 and 16 respectively. Another 19 latest-season cases have no +1 observation window, and 32 have no +2 window. Retirement, waivers, benching, signing dates, trade-midpoint approximations and unobserved entire seasons can bias both shape and follow-up. Matching on observed future presence makes these survivor-conditional estimates, not outcomes for every injured player.

### Clinical coverage audit

The local official reports cover 2022–2026, not the full 28-year box history. The [audit](games-missed-injury-audit-2026-11-12.json) joins unambiguous normalized names and game dates, accepts reports strictly before midnight on game day and requires a unique report team. Of 67 recent catastrophic-shaped seasons, 64 have single-team, unambiguous tenure suitable for this audit; 55 have at least one matched report. Reports cover 2,483 of 3,913 long-span opportunities in those 64 cases. Reasons include ACL tears and surgery, but also not-with-team, G League assignments and pending trades. Therefore spans cannot all be labeled injuries. ESPN's archive starts 2026-11-03 (394 snapshots at audit), too late for either held-out season.

As an independently labeled descriptive check, 43 cases have `Injury/Illness` reasons on at least half their longest span. No clinical subset affected candidate scoring or penalty fitting.

| Clinically supported cohort | Matched n | Case share [95%] | Control share [95%] | Share gap [95%] | Second long-absence gap [95%] |
| --- | ---: | ---: | ---: | ---: | ---: |
| +1 | 28 | 63.1 [54.8, 71.3] | 68.0 [65.6, 70.4] | -4.9 [-13.0, 3.2] | 5.0 [-5.9, 17.9] |
| +2 | 17 | 68.4 [53.8, 80.8] | 68.0 [61.9, 73.3] | 0.4 [-11.2, 11.3] | -2.6 [-11.8, 9.4] |

The clinical subset does not establish an injury-specific recurrence penalty. The much larger historical span study supports a first-following-season availability penalty for long absences, but extending clinical conclusions to Achilles tears or same-body-part re-injury requires older reason coverage. We do not infer managed minutes or clinical re-injury from a DNP.

### Four frozen candidates

Each candidate keeps v2.1's age/role prior and 20 pseudo-games. Recurrent raises player-deviation weight from .5 to .8 after two recurrent seasons; catastrophe quarter-weights catastrophic seasons and subtracts the measured first-following-season deficit. Recent-recurrent changes recency from .8 to .5, and combined applies both changes. Shares clamp to [0,1].

The fixed first-following-season term is **15.18 percentage points**, fitted using 2002–2024 index/outcome data only. Candidate scoring happened once after 2002–2026 collection; the subsequent 1999–2001 discovery expanded **descriptive follow-up only**. The fitted term and all candidate scores stayed sealed. Thus neither 2025 nor 2026 outcomes enter fitting, and no new data caused a second candidate pass.

| Candidate | 2025 overall MAE | 2025 bottom-Q MAE | 2025 paired bottom-Q change [95%] | 2026 overall MAE | 2026 bottom-Q MAE | 2026 paired bottom-Q change [95%] | Pass |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| baseline | 0.16387 | 0.22424 | 0.0 [0.0, 0.0] pp | 0.18411 | 0.20651 | 0.0 [0.0, 0.0] pp | baseline |
| recurrent | 0.16312 | 0.21985 | -0.4 [-1.2, 0.3] pp | 0.18482 | 0.20544 | -0.1 [-1.0, 0.8] pp | no |
| catastrophe | 0.16313 | 0.22131 | -0.3 [-0.9, 0.3] pp | 0.18409 | 0.20882 | 0.2 [-0.4, 0.9] pp | no |
| recent-recurrent | 0.16342 | 0.22242 | -0.2 [-1.1, 0.7] pp | 0.18335 | 0.20480 | -0.2 [-1.3, 0.9] pp | no |
| combined | 0.16299 | 0.22072 | -0.4 [-1.5, 0.7] pp | 0.18346 | 0.20724 | 0.1 [-1.2, 1.3] pp | no |

All four bottom-quartile paired intervals include zero on both folds. Recurrent also worsens 2026 overall MAE; catastrophe and combined worsen its bottom-quartile MAE. Recent-recurrent clears the point-estimate checks but fails the interval requirement. [Full sealed scores](games-missed-v3-results-2026-11-12.json) include bias and intervals for every arm. No more tuning is authorized by this experiment.

### Current estimates: no runtime change

These absolute shares use one read-only production snapshot, including partial 2027 opportunities. “After” is the unchanged deployed v2.1 rule, not a rejected candidate. The full result artifact preserves all candidate estimates.

| Player | Before | After |
| --- | ---: | ---: |
| Joel Embiid | 65.2% | 65.2% |
| Damian Lillard | 64.6% | 64.6% |
| Zion Williamson | 69.7% | 69.7% |
| Paul George | 68.1% | 68.1% |
| Trae Young | 71.5% | 71.5% |
| Jamal Murray | 79.4% | 79.4% |
| Kevin Durant | 78.7% | 78.7% |
| LeBron James | 76.6% | 76.6% |
| Bam Adebayo | 81.8% | 81.8% |
| Jalen Johnson | 72.8% | 72.8% |

The exact Embiid trade was not rerun because no runtime model shipped. No ESPN transaction, production app-DB write, backend/espn edit, clinical re-injury model or change to decision consumers was made.

The reusable collectors/builders are `scripts/games_missed_collect.py`,
`scripts/games_missed_v3_study.py` and `scripts/games_missed_injury_audit.py`.
The collector uses the real shared gateway ledger regardless of scratch app-data
settings. It stops each dataset at the first budget/coverage failure. The study
rejects an existing results output; reproductions must use a new scratch output
and are not a new selection pass. `--descriptive-only` updates follow-up evidence
without fitting or scoring candidates. The fixed fit window is 2002–2024.
All production app database connections in these scripts use `mode=ro`, timeout 30,
and `PRAGMA query_only=ON`. The scripts do not initialize app storage.

Verification: full Python suite **2,189 passed, 1 skipped** (101.19 seconds);
Node **225 passed**. The initial Python run exposed the new resource's conflict
with the creator catalog's top-level JSON contract; moving the array into its own
research subdirectory fixed it, and the full rerun passed. The initial Node run
lacked esbuild; `npm ci` supplied the existing lockfile dependencies before the
passing run. No frontend source changed, so no frontend build was required.
Production `accounts` has exactly **one row**, checked with `mode=ro`, timeout 30;
the tailnet root returned HTTP 200. Deployment is left to the existing automatic
job after the documentation/research commit reaches main.

## Hold availability and pile-up risk (owner, 2026-11-12, display only)

Walk-forward check over 2000–2022: [games-missed-walkforward](games-missed-walkforward.md). The
pile-up line below assumes stationary, independent rates; that study finds the rates too low and
late-season windows far worse than the average.

Owner: "We should account for injuries when scoring because catastrophic risk is going to be important to avoid."
Promotion into hold values stays queued; this pass only shows the numbers. The hold bar,
keep costs, add-path, autopilot, season v2.1, matchup v2, trade gates, lineup and publish
read none of it.

- **Holds.** Plan's roster rows (`/api/plan` `long_term.ours[].availability`) and `courtside holds`
  show the v2.1 share as a bar and `value × share / ACTIVE_LONG_PLAY`, the same relative convention
  as `durability --season-risk`. Labeled unproven; unknown history shows nothing (Plan) or unknown (CLI).
- **Pile-up.** P(two or more of the top 8 by value mostly out of a 2-week window), for the next 2 weeks,
  the semifinal (2027-03-01 to 03-14) and the final (03-15 to 03-28). Plan uses the hold list
  (`long_term.pile_up`); `durability --season-risk [--team]` prints one line for the shown team's top 8 by
  our value and `/api/season-risk` returns `pile_up`.
- **Per-player window rate.** v2.1 exposes only a long-run share, so `window_out = clustering × (1 − share)`.
  `clustering` is one pooled league factor from the packaged rotation spells: windows of ~7 team games with
  4+ missed per missed game (0.80 today). Each spell counts alone and season edges are not clipped, so
  two short spells inside one window are missed. Not per-player, not calibrated on windows.
- **Current injuries.** An ESPN OUT report (latest saved injury-feed snapshot, by SQL) dated past a window's
  midpoint counts that player out for it. Otherwise every window uses the same stationary rate, so the
  three numbers match unless such a return date exists.
- **Independence.** Absences are assumed independent across players; games-missed has no correlation
  evidence. Players with unknown history drop out of the product, so a number with unknowns is a floor.
- 2026-11-12 reading: 51% in all three windows (top 8 by our value: Jalen Johnson, Durant, Zion, Bam,
  Murray, Lillard, Podziemski, Anunoby; expected 1.6 of 8 mostly out per window).
