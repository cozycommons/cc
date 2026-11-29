# ACTIVE availability by horizon

Owner promotion, the owner, 2026-11-11: **“Act on it man”**, in response to replacing
flat 97% ACTIVE availability with measured league availability. `horizon-v1` changes
assumptions; there is not yet enough saved forecast evidence to claim calibrated odds.

For an ACTIVE player, with `d` calendar days from capture to game:

    P(play) = 0.7727372342756959 + (0.945 - 0.7727372342756959) * exp(-max(0, d - 1) / 14)

Today/tomorrow are 94.5%, day 7 is 88.50%, day 30 about 79.44%, and six months
approaches 77.27%. A distant next scheduled game still uses its calendar horizon.
There is no player-specific estimate, runtime fitting, network or parquet read.
Unknown status retains the legacy rate. Explicit research `active=` overrides remain literal.

## Evidence and reproduction

The next-game anchor is durability-v1's ACTIVE / zero-missed cell: realized .945,
n=1,958, Wilson 95% [.934, .955]. The long-run rate pools 890 single-team rotation
player-seasons, 73,008 team-game opportunities, from 2022–2025. Rotation means
at least 10 played games and mean played minutes at least 20. Denominators and
limitations follow [games-missed-v1](games-missed.md).

`scripts/availability_horizon.py --source PATH` reads cached SportsDataverse boxes
only. For each eligible player's played game it pairs every later scheduled team
game that season, including missing boxes as misses. This is a **played-origin
proxy**, not a historical ESPN ACTIVE designation. Single-team full-season tenure
is assumed; late signings, missing boxes, full-season role selection and survivor
bias remain limitations. Origin-target pairs overlap heavily; pair counts are
not independent sample sizes. No confidence claim uses them as independent trials.

One fixed grid (7, 14, 30, 60, 120 days) selects 14 on 2022's 593,764 pairs.
Subsequent seasons retain that decay and use only earlier seasons for the pooled
floor. The .945 anchor comes from current saved evidence, so this is an exploratory
historical check, not wholly unseen walk-forward evidence for the anchor.

| Held season | Pairs | Earlier league floor | Flat .97 Brier | Curve Brier |
| --- | ---: | ---: | ---: | ---: |
| 2023 | 579,752 | .75510 | .17851 | .15287 |
| 2024 | 577,356 | .77279 | .18214 | .15379 |
| 2025 | 588,161 | .77938 | .20412 | .16789 |

The horizon availability check beats flat .97 on these historical pairs. It does
not establish a matchup or season forecast improvement. Full fit output is in
[availability-horizon-evidence.json](availability-horizon-evidence.json).

## Reach and double counting

- Matchup v2 and its trade scenarios, private season-v1 basis, season v2/v2.1,
  private season trade odds, market/add-path planning, autopilot step values and
  whatif credited starts call shared `availability()` and receive the ACTIVE curve.
- Season v3 shadows inherit the season simulator's curve; opportunity and
  minutes-trend shadows retain their own hypotheses. Saved historical forecasts
  and all their scores remain immutable.
- Frozen public season-v1 modes, histories, baselines, exports and publish bytes
  retain their independent public basis. `publish.py` is unchanged.
- Lineup execution keeps its legal-slot/status rules. Autopilot hold prices,
  rotating thresholds and guarded-consider's constant `ros_value` do not call
  `availability()` and retain .97. No guards, config or readiness files change.
- DAY_TO_DAY, default OUT, dated-return and Personal-return branches are unchanged,
  including their legacy .97 later-game fallback. ACTIVE-after-missed and DTD
  cell promotion require a separate pass with as-of history plumbing.

`fit_shrink` explicitly excludes DNPs, using settled ACTIVE starters who played.
Autopilot `fa_bias` explicitly excludes DNPs. Their point corrections are conditional
on playing. Season v2.1 scales margins **about the weekly mean**, leaving means
unchanged; it is a dispersion fit, not a points multiplier for missed games. E1 uses
actuals per games played; its historical fitting also excludes absence outcomes
(the conditional played-game fit in `season_backtest.py`).
Season v2's future historical absence control remains `min(P(play), 1-absence)`;
it is a cap, never another multiplicative absence discount. It can dominate the
curve at shorter future horizons. The frozen dispersion fit is retained, with
prospective scoring required under the changed assumptions.

## Version and rollback

Set `COURTSIDE_ACTIVE_AVAILABILITY=flat-0.97` in the server/job environment and
restart those processes through the normal deployment process to restore the
legacy flat ACTIVE rule exactly (including any explicitly promoted learned
`active_play` parameter). Unset it, or set `horizon-v1`, to restore the curve.
Explicit learned ACTIVE parameter experiments remain literal and bypass the curve;
season v2.1 remains independent of those learned parameters. No autopilot config mutation is required. Do not edit production data to toggle it.

Private matchup metadata/replays and private season bases/freezes record the
availability version. Backtest and season prospective gates separate rule versions;
rollback does not pool new evidence with the horizon rule. Old captures remain
unversioned legacy records.

## Saved pregame checks

Tools ran against an isolated SQLite backup opened read-only at the source.
`backtest`: six first-day forecasts, frozen headline Brier .33445, log loss .86901.
`scripts/availability_replay.py --db PATH` reruns the same selected players, means,
seeds and outcomes: flat same-seed Brier .33380 / log loss .86778; horizon .32021 /
.83808. Saved rounded headline differs slightly from same-seed reconstructed
odds. This sensitivity omits bench reselection, so it is not a full counterfactual
planner replay. Six matchups is below the 60-matchup calibration target.

`calibrate` scores immutable opportunity-v1 rows, so changing live availability
cannot change its historical score. Season prospective gate has zero eligible
finished matchups across 1w/4w/ROS, so before/after scores are unavailable.
`durability` remains a next-game cell diagnostic; its comparator now uses the
current ACTIVE anchor, not the long-horizon curve. No retrospective replay earns
prospective gate credit.

Follow-ups: ACTIVE-after-missed/DTD cells; full bench-reselection matchup replay;
prospective season scoring and revisiting dispersion after enough new captures.

Durability's direct live-comparator Brier on 2,294 saved next-game rows moves
from .105072 to .102114; the 1,958 ACTIVE/zero-missed rows move from .052269 to
.051661. The anchor was measured on those same rows, so this is descriptive,
not held-out improvement. The existing walk-forward cell shadow-minus-live gap
rounds to −.02 before and after (20 days); it is a different comparison.
`calibrate` remains unchanged: opportunity-v1 984 rows, frozen availability
Brier .0510 vs constants .0517, points MAE 11.383 vs v2 proxy 11.513;
close arm 973 rows, Brier .0116 vs .0123, points MAE 10.163 vs 10.275.
Neither opportunity gate promotes.

Existing numerical integration fixtures explicitly select the flat rollback
basis so their point totals continue to test their own contracts. New default-rule
behavior tests cover calendar horizons, planner and season propagation, public
basis equality across the switch, injury branch equality, and exact rollback.
