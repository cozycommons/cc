# Minutes-trend shadow v1

Private shadow forecast, prospective scoring only. Claude Opus 5.5 built it from the
November 3 edge study. It changes assumptions; it is not validated. No decision reads it; the
display-only [eye test](eye-test.md) shows each player's next frozen row.

**Promoted into autopilot only (owner, 2026-11-05)** as `minutes-trend-v1.1`, before
this gate passed (268 frozen rows over 2 days, gap −0.55 [−0.72, −0.39]). Autopilot
scales its own projections by predicted over ESPN minutes and demotes on a positive
trailing 7-day gap; see [autopilot.md](autopilot.md#minutes-trend). The gate below
still governs any wider promotion; frozen rows and scoring are unchanged.

## Why

ESPN's captured season projection average barely moves: in the study only 15 of
1,542 consecutive capture-day pairs moved (2 of 1,210 in the repository rerun, which
omits free-agent pool snapshots). Recent minutes beat it. On 1,141 played
player-games over 13 days, every point of last-5 minutes above ESPN's projected
minutes was worth about +0.68 to +0.70 FPTS (shrunk 90% interval +3.2 to +4.5 per SD),
with a walk-forward MAE gain of 0.49 ± 0.17 FPTS/game. The effect held for free agents
and rostered players and across 1–2, 3–4 and 5+ prior games. Actual minutes ≈ 1.4 +
0.75 × last-5 + 0.20 × ESPN projected minutes (MAE 4.6 versus 6.0 for ESPN's minutes).
The opportunity shadow's role term carries some of this; minutes trend still adds
about +0.53/min beside it. Shooting luck, usage and shot mix showed no edge.

## Model

`backend/courtside/minutes_trend.py`, version `minutes-trend-v1`:

- **Minutes.** `a × last-5 played minutes + b × ESPN projected minutes` (stat 28),
  clamped to 0–48. a and b are a no-intercept ridge fit toward the study's .75/.20,
  with strength 100 pseudo-games. Players with no played game this season use ESPN's
  minutes alone.
- **Walk-forward.** Training rows are pregame captures (minutes-v1, opportunity-v1,
  breakout-role-v1 and this shadow) whose public box line was observed **at or before**
  the capture and whose game tipped before it. Earliest capture per player-game wins.
  Every row's features, training or frozen, including the returner classification,
  use only earlier-date box lines already observed at that row's own capture. A game
  observed late cannot change a fit made before it was observed. The FA bias at a
  capture uses only snapshots taken and box lines observed before it.
- **Returners.** `games_missed` counts team games without an appearance after the
  player's last played game, including explicit zero-minute boxes. Since 2026-11-09,
  missing box rows are inferred from observed teammate boxes (deduplicated by event)
  and the saved season calendar (deduplicated by date). Team assignments come from
  timestamped forecast captures and injury-feed snapshots; teammate boxes use the
  assignment known by their observation. A calendar is usable only after its saved
  capture, and only earlier ET dates qualify, so today's scheduled game is never
  counted as missed. Unknown teams supply no inferred games. `returning` means at least one, after an earlier
  played game. Returners' blended minutes are scaled by a pooled ratio of actual to
  blended minutes among earlier returners, starting at 1 and moving `n/(n+20)` toward
  the data, clamped .5–1.1. The study's negative rest effect fits this: each game
  missed cost about 2 FPTS beyond minutes trend. On November 3 the ratio was about .9
  (61 returners). This is a per-ratio prior, not a hard cap. Autopilot additionally
  caps a returner's applied factor at 1.0: stale pre-absence minutes cannot justify
  a boost above ESPN's projection. The shadow retains its predicted-minutes formula.
- **Historical boundary.** New shadow captures and autopilot share `player_features`;
  exploratory replay also uses it. Frozen predictions and their scoring are never
  rewritten. Training uses each minutes-trend capture's frozen features, including
  corrected features on new rows; legacy captures without those fields retain the
  original box-only reconstruction. The repair therefore does not retroactively
  refit the historical return ratio or move unrelated current factors.
- **Points.** Expected points if playing = predicted minutes × (B − FA bias) / ESPN
  minutes × shrink. B is ESPN's season projection average; the FA bias is
  `autopilot.fa_bias` at capture, subtracted from free agents' projections before
  shrink as autopilot does (zero for rostered players, zero while thin); shrink is
  the shared `forecast_model.fit_shrink` factor at capture. The baseline it is scored
  against is the same corrected B × shrink, so the gap measures minutes only.
- **Availability** is out of scope. OUT/IR players are not frozen; DNPs are counted
  and excluded from scoring, matching how matchup v2 separates availability.

Nothing in `forecast_model.py` changed: no live forecast imports these assumptions.

## Capture and storage

`minutes_trend_forecasts` holds one immutable row per account/season/player/event
(SQLite triggers reject UPDATE and DELETE; first capture wins). Two collectors freeze it,
inside a guard that cannot stop them:

- the lab collector (beside `opportunity-v1`): every rostered player in the league
  with a game in the current or next scoring period;
- the breakout collector: every pool player and our roster with a next game,
  so free agents get rows and the FA bias applies.

A row freezes only for a `pre` game 0–24 hours away, with `captured_at < tipoff`.
It stores inputs, fit, shrink, FA bias and status, `games_missed`, `returning` and
the scoring weights. Outcomes are joined from `breakout_games` at report time; nothing
is updated after freeze.

The public box parser now also stores the NBA `starter` flag (true/false, null when
absent) on every `breakout_games` line, so later studies can test it.

## Scoring and promotion rule (pre-registered November 3, before any frozen row settled)

```sh
.venv/bin/courtside minutes-trend            # frozen rows only, read-only, no ESPN
.venv/bin/courtside minutes-trend --replay   # plus walk-forward replay on existing captures
```

Played games only. Paired absolute-error gaps (shadow minus comparator; negative
favours the shadow) with standard errors clustered by ET game day, 95% intervals:
against the corrected baseline on every row, and against `opportunity-v1`'s frozen
conditional estimate (minutes if playing × ppm × shrink) where both exist.

Readiness requires all of:

1. at least 300 settled, played frozen rows over at least 21 calendar days;
2. the later half's (by calendar span) gap against the baseline has its 95% upper
   bound below zero;
3. the mean gap against `opportunity-v1` on shared rows is at most zero.

Replay rows never count. Readiness never promotes: promotion is the owner's
decision, a new version, and a list of every forecast it would reach. Until then the
shadow reaches no live forecast, lineup, autopilot, trade, Radar or publish path
(`tests/test_minutes_trend.py` checks that only the lab, breakout, CLI and display-only
eye-test modules mention it).

## Replay, November 3

Read-only walk-forward on the live database's existing captures (not gate credit),
rerun after training features were restricted to lines observed by each row's capture:
each row was refitted on outcomes settled before its own capture, with history,
shrink and FA bias as of that capture.

| Comparison | Rows | Days | Paired MAE gap (95%) |
| --- | ---: | ---: | ---: |
| vs baseline, rows with a fit | 989 | 11 | −0.84 (−1.12 to −0.56) |
| vs baseline, later half | 721 | 7 | −0.78 (−1.08 to −0.48) |
| vs opportunity-v1, shared rows | 238 | 3 | −0.14 (−0.36 to +0.08) |

Minutes MAE was 4.7 against ESPN's 6.1. This gap is larger than the study's 0.49
because the study's comparator refit an intercept and B slope; here the comparator
is the forecast the app actually uses. Three days of opportunity overlap cannot
separate the two shadows yet.

## Garbage time

`garbage-v1` (`backend/nbastats/garbage.py`) measures each player-game's blowout minutes from the
ESPN play-by-play the research store already keeps (`raw` summaries, one per final game). Stints
come from the box starters and substitution plays; each later period's opening five is inferred
from who acts or is subbed out before being subbed in, with unseen players carried over from the
previous period. On 123 games (October 20 to November 5, 2,770 player-games) the reconstructed
minutes were within one minute of the box for 95% (median 0.27; box minutes are whole numbers).

- **Garbage minutes**: 4th-quarter or overtime seconds on the floor while the margin (after the
  last play) is at least 20. **Near minutes**: the same at 15 to 19.
- **Flag**: `garbage` when garbage minutes are at least half the player's minutes; `ambiguous`
  when garbage plus near minutes are at least 3 and at least 20% of the player's minutes; otherwise none.
  Ambiguous player-games are the [judge](judge.md)'s `garbage_time` questions.

The player sheet shows the last three flagged games under Minutes, labeled eye test. No forecast,
lineup, autopilot or publish path reads it (nbastats stays research only).

**Replay, November 6** (`scripts/garbage_time_study.py`, read-only). Each variant changes only the
recent-minutes feature, never the target, and refits minutes-trend-v1 walk-forward at every capture.
The play-by-play was backfilled November 4, after most captures; a final game's play-by-play never
changes, and each history line still needs its box line observed by the capture. Pre-registered
before the run: the primary variant `exclude` (garbage minutes removed from each earlier game)
replaces v1 only if its paired MAE gap against v1 on rows with a fit has a 95% upper bound below
zero and its later-half mean is below zero.

| Variant | Points MAE | Minutes MAE | Gap vs v1 (95%) | Later half vs v1 |
| --- | ---: | ---: | ---: | ---: |
| minutes-trend-v1 | 9.392 | 4.669 | | |
| exclude (primary) | 9.400 | 4.723 | +0.008 (−0.064 to +0.079) | −0.034 |
| half weight | 9.387 | 4.668 | −0.005 (−0.040 to +0.030) | −0.023 |
| drop garbage games | 9.477 | 4.854 | +0.085 (+0.009 to +0.161) | +0.062 |

1,272 played rows over 13 days; the corrected ESPN baseline's MAE was 10.172 (v1 gap −0.78).
**Not promoted**: removing blowout minutes does not make recent minutes a better predictor, and
dropping blowout games is worse. Minutes-trend-v1 and v1.1 are unchanged. Rerun with
`.venv/bin/python -I scripts/garbage_time_study.py` once more games settle.

## Edge study

`scripts/edge_study.py` reproduces the November 3 study for the planned November 20
rerun, stdlib only, read-only. It builds the panel with `minutes_trend.panel` and
prints aggregates; `--out` writes JSON to a private path outside git. Last-season
totals come from the private ESPN response under `COURTSIDE_DATA_DIR/research`.

Pre-registration (frozen 2026-11-03 before residuals were inspected): target
`actual − B` on played games; controls intercept + B + free agent (dropped in a
single-kind subset); signals added one at a time: minutes trend over last 5 and 3,
opened minutes, FG% and 3P% luck against last season (≥20 recent FGA / ≥100 last
season; ≥10 / ≥50 for threes), three-point share, FT rate, usage change, back-to-back,
rest (capped at 4), fantasy momentum over last 5 and 3, last-season gap. The rerun
adds the role term, NBA starter rate over the last 5 and games missed. OLS with CR1
errors clustered by day, t(G−1) 90% intervals; a N(0, 1.5²) prior on the per-SD
effect; walk-forward from the sixth day, fitting on earlier days only. Thirteen-plus
signals: an interval excluding zero is still a hypothesis.
