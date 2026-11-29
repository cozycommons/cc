# Player value v1 (pre-registration)

`player-value-v1` is a planned private shadow: a per-game fantasy rating under our
league's scoring, plus a rest-of-season (ROS) total, built from the NBA stats store
and public box lines. This document is frozen **2026-11-03, before any fit or any
look at its errors**. Nothing here is validated. No decision reads it.

The question: does a player's own per-minute production this season, shrunk toward
ESPN's implied rate, predict league FPTS better than what Courtside already uses?
minutes-trend-v1 already covers minutes, so player value v1 has to earn its keep on
the **rate** side.

## Data coverage on 2026-11-03 (counts only, read-only)

| Source | What exists | Usable as-of history |
| --- | --- | --- |
| Box lines, `breakout_games` (main DB) | 2,926 lines, 107 events, 472 players, Oct 20–Nov 2, league stat ids, `observed_at` | Yes. The feature source. |
| ESPN pregame captures, `breakout_forecasts` `breakout-role-v1` | 1,244 rows, tips Oct 22–Nov 5: baseline B, projected minutes, scoring, `captured_at` | Yes. Comparator and capture source. |
| `minutes_trend_forecasts` | 276 frozen rows since 2026-11-04 01:27 UTC, none settled | Prospective overlap only |
| NBA store `games`, `espn_shots` | 107 games, 24,335 shooting plays | Yes (for slices) |
| `lines` | 107 closing; 24 pregame rows on 14 events (Nov 4 slate) | Pregame only from Nov 4 |
| `props` | 5,743 `pregame` rows on 8 events (Nov 4 slate); 15,410 `closing`, 28,262 `in_game` from the backfill | **Pregame only from Nov 4.** Backfill rows are excluded |
| SportsDataverse `player_stats_advanced`, `player_tracking_*` | One season-to-date stamp per season (2026 and 2027) | **None before 2026-11-03.** Per-day values need consecutive stamps |
| SportsDataverse `injury_report_2027` | 25,361 rows, 286 reports, Oct 19–Nov 3 | Yes, by `report_datetime` (timezone unverified) |
| SportsDataverse `player_box` (prior season) | Not imported | Needs `courtside stats dataverse --season 2026` (12 public reads) |
| `nba_player_games`, `nba_player_day`, `nba_shots` | Empty (stats.nba.com stalls) | No |

ESPN athlete ids and NBA person ids are not joined.

## Model (`player-value-v1`)

Per player-game, pregame, conditional on playing:

```
rating = M × R × shrink
M = clamp(1.4 + 0.75 × L5 + 0.20 × Mespn, 0, 48)          # fixed, not refit
R = (k × Rprior + Σ FPTS_obs) / (k + Σ MIN_obs)            # FPTS per minute
Rprior = (B − fa_bias) / Mespn
k = 400 minutes
```

- `L5` is the mean minutes over the last five played games observed at capture.
  `Mespn` is ESPN projected minutes (stat 28) and `B` is ESPN's season projection
  average, both from the source capture. With no played game, `M = Mespn`.
- `FPTS_obs` and `MIN_obs` sum this season's played games under the league scoring
  stored in the capture. Only box lines with `observed_at ≤ captured_at` and tipoff
  before the capture count.
- `fa_bias` and `shrink` are the capture-time values from `autopilot.fa_bias` and
  `forecast_model.fit_shrink`, the same corrections minutes-trend-v1 and the
  matchup v2 baseline use. That way every gap below measures M and R, not
  corrections.
- The minutes coefficients are the November 3 study's numbers, fixed. `M` is
  deliberately close to minutes-trend-v1's minutes, so the gap against minutes trend
  isolates `R`. `k` is fixed before fitting. Its single sensitivity arm, `k = 150`,
  is reported but never selected.
- **ROS** = rating × each remaining scheduled team game ×
  `forecast_model.availability()` with the as-of injury feed snapshot. That gives a
  points total, not credited starts. Lineup displacement stays with `market.day_lineup`.
- **Out of model in v1:** usage, tracking, props, lines, shot mix and injury
  reports. They do not have enough as-of history, and the edge study found no
  edge in shooting luck or usage. They are slices only.

## Strict as-of rules

Every value a row uses must have been publicly available at that row's `captured_at`:

- Box lines: `observed_at ≤ captured_at`, and the game tipped earlier.
- ESPN B, minutes and status: taken from the source capture itself.
- Props and lines: `phase = 'pregame'`, `captured_at` before the game's `start`,
  `last_updated` before `start`, and the latest snapshot no later than the row's
  `captured_at`. `closing` and `in_game` rows never enter a pregame test, including
  the backfill's 15,410 closing rows.
- SportsDataverse files: only stamps at or before `captured_at`. A season-to-date
  file never describes games before its stamp.
- Injury reports: `report_datetime ≤ captured_at − 1 h`, once the timezone is
  verified as ET. If it cannot be verified, drop the injury slice rather than guess.
- NBA↔ESPN join: a unique normalized name plus team match. Unmatched players drop
  out of the NBA-sourced slices only, and the match rate is reported.

## Test

Unit: one prospective frozen row per account/season/player/event. The earliest
capture wins and the row is immutable, enforced by triggers as in
`minutes_trend_forecasts`. Target: actual league FPTS on played games. DNPs are
counted and excluded, so availability stays separate as in matchup v2.

Comparators, each on the identical rows:

1. **ESPN**: raw B from the source capture.
2. **Courtside matchup v2** (conditional): `(B − fa_bias) × shrink`, matchup v2's
   per-game mean once availability is taken out.
3. **minutes-trend-v1**: its frozen expected FPTS if playing, on shared rows
   only. The CLI makes the join; `player_value.py` never reads minutes-trend tables.

Metric: paired absolute-error gap (player value minus comparator; negative favours
player value). Squared error is secondary. Standard errors are CR1, clustered by
ET game day, with t(G−1) 95% intervals. A player-clustered interval is reported as
a sensitivity.

Slices (descriptive only; no slice can promote or rescue the model). A slice needs
at least 100 rows over 7 days, or it reads `insufficient_coverage`:

- free agent vs rostered at capture;
- returners (`games_missed ≥ 1` after an earlier played game, the minutes-trend definition);
- usage change, by terciles of current-stamp `usg_pct` minus prior-season `usg_pct`
  (prospective from Nov 3, joined players only);
- props-covered rows: also scores `props-line-v0` = Σ league weight × pregame
  `target` for PTS, REB, AST, 3PM, STL and BLK, on rows that have all of PTS, REB and
  AST. Only the line is used, never price or `side_index`.

ROS is scored on 14-day forward windows from weekly origins (Mondays), against
ESPN B × games × availability and season-v2.1's per-player input where it exists.
It reads `insufficient_coverage` until four non-overlapping origins settle.

### Replay (sanity only, no credit)

A walk-forward replay over the existing `breakout-role-v1` captures (Oct 22 onward)
rebuilds each row with only that capture's as-of data. It is labelled `replay` and
never counts toward any status.

## Status rules (one evaluator, four outcomes)

`courtside player-value` reports exactly one status. The looks are 2026-11-25 and
2026-12-09; there are no other looks and no tuning between them.

- **Coverage** means at least 300 settled, played, prospective rows over at least
  21 days, **and** at least 150 rows shared with minutes-trend-v1 over at least 14 days.
- `insufficient_coverage`: the coverage bar is not met. That is not evidence of
  no edge. Capture continues unchanged, and the next look decides.
- `harmful`: the lower 95% bound of the gap against matchup v2 is above 0. Stop.
- `ready`: coverage is met, the later half's gap against matchup v2 has its upper
  bound below 0, **and** the gap against minutes-trend-v1 on shared rows has its
  upper bound below 0. Without the last condition minutes trend already does the
  job.
- `null_edge`: coverage is met and the result is not `ready`. The model then goes
  into the eye-test "where tuning stops" table, and v1 tuning stops. A restart
  needs a new pre-registered version.

If coverage is still unmet on 2026-12-09, the result is `insufficient_coverage`
(not null), and the owner decides whether to extend.

`ready` never promotes. Promotion is the owner's decision, a new version, and a
list of every forecast it reaches.

## Boundaries

- Files owned here: `backend/courtside/player_value.py`, `tests/test_player_value.py`,
  this doc, the CLI subcommand, an additive `player_value` key in
  `eye_test.report()`, and its display: the shadow line in each Home move's evidence and the
  scorecard on About (`player-value-view.js`, `roster-view.js`).
- Superseded 2026-11-10 (owner, [AGENTS.md](../AGENTS.md#tests-and-boundaries)): the closure
  comparison and importer test described in this bullet and the `nbastats` one below were removed with the
  byte pins; `player_value` stays display only. The statistical specification is unchanged.
- Dependency direction: `eye_test` and `cli` import `player_value`. `player_value`
  may import `storage`, `forecast_model`, `autopilot.fa_bias` and `nbastats.store`
  (read-only). Nothing in the autopilot code-fingerprint closure (61 files today,
  `autopilot.code_fingerprint()` = `e9ac125c5496f3af`, which includes `breakouts`,
  `lab`, `jobs`, `storage`, `minutes_trend`, `pundits` and `forecast_model`) may
  import `player_value` or be edited by this work. A test asserts both, and that
  the fingerprint is unchanged.
  Implementation-base note: after the owner's independent PR #98 merged at
  `fa8a548`, the 61-file closure fingerprint is `a6cf596a61d0e6e8`. The implementation
  compares the entire closure with its branch base, rather than pinning the older
  pre-registration hash. The statistical specification above remains frozen.
- `player_value` becomes a third `nbastats` importer, alongside `cli` and
  `eye_test`. That means updating `tests/test_nbastats.py` and the importer
  sentence in `docs/nba-stats.md` in the same change.
- Capture: `courtside player-value capture` (in `cli.py`, token-free, no ESPN
  reads) freezes rows from the latest `breakout-role-v1` capture per upcoming game
  with `captured_at ≤ now < tipoff`. It records the source capture's time.
  `courtside stats daily` (06:00, 12:00 and 15:30 Pacific) calls it after its own
  work, so no collector in the fingerprint closure changes.
- The eye-test-autopilot thread owns `eye_test` SWING/`_note`/verdict/autopilot,
  minutes-trend upcoming `captured_at ≤ now`, `/api/autopilot`, `Autopilot.jsx`,
  `autopilot-view.js` and their tests, and docs `eye-test.md` and `autopilot.md`.
- No live consumer: no forecast, lineup, autopilot, trade, Radar or publish path.
  Private fits, frozen rows and results stay under `COURTSIDE_DATA_DIR`. Git holds
  code and this pre-registration only.
