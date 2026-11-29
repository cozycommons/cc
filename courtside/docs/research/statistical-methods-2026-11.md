# Statistical methods from the League Winner study: design and shadows

Written November 4–5, 2026 (Pacific) by the Fable statistical-design agent from
the [League Winner hand-off](league-winner-method.md). Design first, build second.
Everything here is shadow or scorecard work: no live forecast, lineup, autopilot,
trade, gate or publish path reads it, and nothing below grants decision use.

Data basis: `breakout_games` (3,196 public box lines, 474 players, 117 events,
Oct 20–Nov 4), earliest pregame captures in `lab_forecasts`, `breakout_forecasts`
and `minutes_trend_forecasts`, the free-agent pool snapshots (from Nov 1), the
injury-feed archive (from Nov 3) and the cached NBA schedule. TEST and
`heldout-2026.json` were not opened. Replay numbers below are exploratory and
earn no gate credit; every pre-registration is dated before its first run.

## Ranked methods

Rank weighs expected edge where our decisions happen (streamers and holds whose
minutes depend on who else is dressed), what Courtside already covers, and how
much saved data each needs. "Edge" is FPTS/game of paired MAE against the named
comparator unless stated.

| # | Method | Hypothesis from the study | Expected edge | Data need | Status |
| --- | --- | --- | --- | --- | --- |
| 1 | Teammate-context minutes (`minutes-context-v1`) | A role change persists only while specific teammates stay out; temporary openings inflate last-5 minutes | ≈0.2–0.4 overall, concentrated on return/opening rows (≈3 min ≈ 3 FPTS there) | 150+ rows with ≥10 net opened minutes; have ≈500 on replay | Built, replayed |
| 2 | Durability scorer (`durability-v1`) | Score missed games separately from conditional production; a conditional forecast must not pay for a DNP | None on points; fixes a blind spot: no surface scores P(play) today | 100+ DTD rows and 100+ returner rows for the pooled rates; have 116 DTD | Designed; scorer built as a read-only report |
| 3 | Volume-vs-conversion decomposition | Recent shooting conversion adds no signal once attempts and prior efficiency are controlled | ≈0, the test is a null; value is retiring the all-stat rate proxy | The Nov 20 edge-study rerun panel (≥1,500 rows) | Designed; pre-registered for the rerun |
| 4 | Robust recent summaries | Outlier removal and per-minute rates separate stable roles from spikes | ≤0.1; minutes-trend's mean of 5 is already a damped summary | Same rerun panel | Designed; one comparator swap in the rerun |
| 5 | Component-wise form shrink for season-v2.1 | Early-season form needs different shrink by stat and sample size | Unknown; the v3 arms needed thousands of pairings to resolve smaller gains | A new multi-league backtest, not our league's 60–114 pairings | Not started; tuning stopped by the owner |
| 6 | Light-night scheduling | Matters only through marginal credited starts | 0 beyond the day-lineup planner | None | No method; principle already implemented |
| 7 | Analyst-disagreement panel | Disagreement flags projection misses | Unknown and uncollectable today | Timestamped board-level ranks before each game, scoring-format aligned | Not started; collection design only |

### 1. Teammate-context minutes (`minutes-context-v1`), built

**Estimand.** Minutes of player *i* in game *g*, conditional on which rotation
teammates are expected to dress for *g*, versus the context the last five played
games were earned in. minutes-trend-v1 predicts `a·recent5 + b·ESPN`; this model
adds one term that moves recent minutes toward what they would have been under
today's teammate context.

**Feature.** For each teammate *m* on *i*'s pro team with an ESPN projected-minutes
capture, the net opened-minutes change

`Δ_i,g = Σ_m proj_m · ( w_m(today) − mean_j absent_m,j )`

where *j* runs over *i*'s last five played games known at capture. `absent_m,j` is
realized: 1 if *m* was DNP or missing from that event's public box, 0 if *m*
played, skipped if the box was not yet observed. `w_m(today)` is the expected
absence: 1 if *m* is listed OUT/IR at capture; `1 − DTD_PLAY` (0.40) if
DAY_TO_DAY; `1 − ACTIVE_PLAY` (0.03) if ACTIVE and every recent absence of *m*
coincided with a captured OUT/IR/DTD listing (an injury return); otherwise *m*'s
realized absence rate over the team's last five games (a healthy DNP-CD pattern,
or an unknown status, persists). Unknown is never healthy: a teammate with no
status and no box evidence contributes zero. Statuses come only from captures
timestamped at or before *i*'s capture (lab and breakout rows, pool snapshots,
injury-feed snapshots). ESPN's projected minutes weight the teammate; there is no
rotation floor and no position filter, so one fewer constant than opportunity-v1.

Team membership is not stored on box lines. It is derived from capture
`pro_team_id`, pool and feed `team` fields (314 seeds, 110 of 110 agree with the
schedule), then the cached schedule (a player's team is the one on every date
they played) and event co-occurrence; 459 of 474 players resolve. A traded
player keeps one team; this is a documented limitation, not a correction.

**Model and pooling.** `minutes = clamp(minutes_trend_pred + c·Δ, 0, 48)`;
points if playing = minutes × corrected ESPN rate × shared shrink, exactly as
minutes-trend-v1. *c* is a one-parameter ridge toward 0 with strength 100
pseudo-games (the minutes-trend prior strength), refit walk-forward at each
capture on rows settled before it. Prior *c₀ = 0* means the shadow equals
minutes-trend-v1 until the data move it.

**Enters.** A shadow beside minutes-trend-v1, computed on demand from the frozen
minutes-trend row and inputs known at its capture; shown only by `eye_test.py`.
If it earns promotion it becomes the next minutes-trend version, which keeps its
own gate; it reaches no live forecast on its own.

**Walk-forward protocol.** Earliest pregame capture per player-day; features
from inputs observed by that capture; fit as of capture; played rows only.
Paired absolute-error gaps (shadow − comparator, negative favours the shadow)
with 95% t intervals clustered by ET game day, against minutes-trend-v1 replay
(the hardening target) and the corrected ESPN baseline. Subsets with their own
intervals: returns (`Δ ≤ −10`), openings (`Δ ≥ +10`), quiet (`|Δ| < 10`). A
role-survival diagnostic independent of the fit: minutes-trend-v1's signed
minutes residual on return rows (does it overpredict when teammates come back?).

**Minimum sample.** With residual SD ≈5.5 minutes and Δ SD ≈15 on non-quiet rows,
150 non-quiet rows give SE(*c*) ≈ 0.03 against plausible *c* of 0.2–0.4.

**Promotion gate (pre-registered 2026-11-05, before the first replay).**
Frozen rows only, none exist yet: (1) 300 settled played rows over 21 days with at
least 100 non-quiet; (2) later-half gap against frozen minutes-trend-v1 has its
95% upper bound below 0; (3) the return-subset gap is not positive; (4) the
quiet-subset gap is within ±0.1 (the term must not hurt rows it should not touch).
Freezing rows is the next step if replay shows an effect; the gate cannot start
before that.

### 2. Durability scorer (`durability-v1`), scorer built

**Estimand.** P(plays | status at capture, consecutive games missed), scored
separately from points-if-playing. Today minutes-trend excludes DNPs "scored
elsewhere" and no surface scores them.

**Features.** Status bucket (ACTIVE, DAY_TO_DAY, OUT/IR) × games-missed bucket
(0, 1, 2–4, 5+), from the same panel rows.

**Model.** Pooled beta-binomial per cell with the live rule as its prior
(ACTIVE .97, DTD .60, OUT next game 0) at 20 pseudo-games, walk-forward.
Comparator: the live constants. Score: Brier difference, 95% t interval clustered
by ET day, plus a calibration table (predicted vs realized by cell with counts).

**Enters.** A read-only report (`courtside durability`) and the eye test's
per-player note; never `availability()`. A change to the shared rule is an
owner decision listing every forecast it reaches (matchup v2, season-v1 private,
season-v2.1, trade odds, autopilot projections).

**Minimum sample and gate.** 100 DTD rows and 100 returner rows (currently 116
DTD, returners unmeasured); gate: Brier upper bound below 0 on the later half and
no cell with realized rate outside the prior's 95% interval left unexplained.

### 3. Volume-vs-conversion decomposition, designed

Pre-registered for the November 20 edge-study rerun, added to its signal list:
recent FGA, 3PA and FTA per 36 versus ESPN-implied attempts (volume); FG%, 3P%
and FT% shrunk toward last season with attempts as pseudo-games (conversion).
Each enters one at a time over minutes-trend-v1 as the incremental comparator.
Expectation is a null on conversion and a small positive on volume. If
confirmed, hot-start-v1's all-stat rate is retired; if volume shows an effect,
it becomes a minutes-context-style term, not a rate blend. Minimum 1,500 rows,
intervals clustered by day, no tuning grid.

### 4. Robust recent summaries, designed

One pre-registered swap in the rerun: median of the last five played minutes
versus the mean, and a five-game trimmed mean dropping one extreme. Blowout and
foul-out games are not removed by rule; instead the spread's size (eye-test line)
enters as a control to see whether blowouts explain the outliers. Edge expected
≤0.1 FPTS/game; the swap is kept only if its interval excludes zero.

### 5–7. Not started

Component-wise form shrink restarts only as a new multi-league backtest; our
prospective data cannot resolve it (docs/eye-test.md). Light-night scheduling is
already the credited-starts planner. An analyst panel needs a collection design:
archive each board with its publication time and scoring format before any game,
then grade as a forecast; no model until a season of boards exists.

## Hardening the current models

| Model | Weak spot the method exposes | Fix proposed the same way |
| --- | --- | --- |
| minutes-trend-v1 | Last-5 minutes earned while a teammate was out carry into games after the teammate returns; the returner ratio covers the player's own return only. | Method 1's Δ term; promote as minutes-trend-v2 only through its gate. |
| opportunity-v1 | `opened_minutes` is a level, added on top of recent minutes that already reflect those openings (double count); its 3,600-minute ridge leaves β at 0 after 400 rows, so the term is inert. Position filter and OUT-only status miss DTD and DNP-CD. | Replace the level with the change Δ and the fixed ridge with the 100 pseudo-game prior; keep as a shadow comparison, not a second fit. |
| `availability()` | DTD .60 rests on nine games; consecutive games missed is ignored although it is known at capture; no surface scores P(play). | Method 2's scorer and cell posteriors; any rule change is an owner decision with its forecast list. |
| hot-start-v1 | Its recent rate bundles attempts, conversion, assists, stocks and turnovers, so a null says nothing about shooting luck. | Method 3's split in the rerun; retire the proxy if conversion is null. |
| Box-line store | Lines carry no pro team; team membership is reconstructed. Trades break the reconstruction silently. | Store `proTeamId` at capture on new box lines (collector change, separate PR); keep the reconstruction for history. |
| Status coverage | The breakout collector skips OUT players, so pool OUT statuses were unknown before the pool snapshots began (Nov 1); unknown must stay unknown. | Method 1 treats unknown as zero contribution; a status archive for every pool player is a future collector change. |

## Replay results, 2026-11-05 (exploratory, no gate credit)

### minutes-context-v1

`scripts/minutes_context_study.py` (read-only; row-level output private under
`research/league-winner-method/minutes-context-walk-forward.json`). 1,243 played rows
over 13 ET days, Oct 22–Nov 4; 459 of 474 players resolved to a team; 92 rows had no
earlier played game and 1 no team. Replay inherits minutes-trend-v1's November 3
prior and the accumulated team map. The eye-test path costs about 3 s when new box
lines arrive and is memoised between; a frozen table would remove that.

**Specification fix after the first run (2026-11-05, labelled deviation).** The
pre-registered text weighted an ACTIVE regular at `1 − ACTIVE_PLAY`; the realized
side is 0 for a dressed regular, so every healthy teammate added a constant +0.03 ×
projected minutes to Δ and the no-intercept ridge read the offset as noise. The fix
sets that weight to 0. The as-pre-registered run reached the same conclusion
(*c* 0.043; return-band bias +2.07 [+0.31, +3.83], 53 rows). The Sol cross-check then
found that teammate projected-minutes weights were taken from any capture, including
later ones; weights are now the latest value captured at or before the row. The
numbers below are from the corrected run.

| Comparison | Rows / days | Paired gap [95% CI] |
| --- | ---: | --- |
| Minutes vs minutes-trend-v1 | 1,243 / 13 | +0.01 [−0.00, +0.02] min |
| Points vs minutes-trend-v1 | 1,243 / 13 | 0.00 [−0.02, +0.01] FPTS |
| Points vs corrected ESPN baseline | 1,243 / 13 | −0.86 [−1.20, −0.51] FPTS (minutes-trend's gain, inherited) |
| Later half, points vs minutes-trend-v1 | 863 / 7 | −0.01 [−0.03, +0.01] FPTS |

Walk-forward *c* ended at 0.047 (1,243 rows, 267 non-quiet). Minutes MAE 4.554
against minutes-trend's 4.544. **The pre-registered single-slope term is inert.**

The role-survival diagnostic, which does not depend on the fit, supports the
hypothesis. Signed minutes error of minutes-trend-v1 (prediction − actual):

| Band | Rows / days | minutes-trend-v1 bias [95% CI] | context bias |
| --- | ---: | --- | --- |
| Return (Δ ≤ −10), all | 74 / 12 | **+2.20 [+1.18, +3.23]** | +2.28 [+1.18, +3.39] |
| Return, later half | 47 / 6 | **+3.11 [+1.42, +4.81]** | +3.00 [+0.94, +5.06] |
| Opening (Δ ≥ +10), all | 193 / 11 | −0.97 [−2.14, +0.20] | −0.79 [−2.13, +0.54] |
| Quiet, all | 976 / 13 | −0.38 [−0.89, +0.14] | −0.37 [−0.89, +0.15] |

Minutes-trend-v1 overpredicts minutes by two to three when teammates return, with
the interval excluding zero in both halves; it underpredicts by about one when a new
opening appears, interval touching zero. One post-hoc look at the same outcomes
(labelled as such, not a result): the residual-on-Δ slope is 0.081 on negative-Δ rows
(n 233) and 0.043 on positive-Δ rows (n 390). The single slope is pulled toward the
opening and quiet rows; the symmetric model was the wrong shape, not the wrong idea.

**Next pre-registration (2026-11-05), to be scored only on captures from November 6
onward:** `minutes-context-v2` with separate slopes for Δ < 0 and Δ > 0, each a ridge
toward 0 at 100 pseudo-games, same features, bands and gate. The size to beat is a
return-row bias of about +2 minutes; the gate adds that the return-band context bias
must have its 95% upper bound below minutes-trend's. No further look at the
Oct 22–Nov 4 outcomes.

### durability-v1

`courtside durability` (read-only). 1,522 captured player-days over 14 ET days with a
status at capture and a settled box, 186 of them DNPs. Brier gap, shadow minus live
rule (negative favours the shadow): **−0.02 [−0.03, −0.01]**; later half (976 rows,
7 days) −0.01 [−0.03, −0.00]. Calibration of the live rule by cell (Wilson intervals):

| Status at capture | Games missed | n | Realized play rate [95%] | Live rule |
| --- | --- | ---: | --- | ---: |
| ACTIVE | 0 | 1,271 | 0.936 [0.921, 0.948] | 0.97 |
| ACTIVE | 1 | 98 | **0.531 [0.433, 0.626]** | 0.97 |
| ACTIVE | 2–4 | 77 | **0.481 [0.373, 0.590]** | 0.97 |
| ACTIVE | 5+ | 8 | 0.375 [0.137, 0.694] | 0.97 |
| DAY_TO_DAY | 0 | 48 | **0.896 [0.778, 0.955]** | 0.60 |
| DAY_TO_DAY | 1 | 10 | 0.50 [0.237, 0.763] | 0.60 |
| DAY_TO_DAY | 2–4 | 5 | 0.60 [0.231, 0.882] | 0.60 |
| OUT | any | 5 | 3 of 5 played (status changed after capture) | 0.00 |

Two findings matter for decisions and need the owner, not this shadow:

1. **An ACTIVE listing after a missed game is a coin flip on this panel.** The panel
   mixes rostered players with the top of the free-agent pool, where a DNP is often a
   coach's decision rather than an injury, so this is the population autopilot's
   stream candidates come from. The live rule gives them 0.97. The next scorer version
   should split free agents from rostered players; a guard such as "the add played the
   team's last game" is an autopilot policy change for the owner.
2. **DAY_TO_DAY players who have not missed a game play about 90% of the time**, not
   60%. The .60 constant came from nine games; conditioning on games missed separates
   the two populations.

`availability()` is unchanged. Any change is an owner decision listing every forecast it
reaches: matchup v2, private season-v1, season-v2.1, the trade odds built on them and
autopilot's own projections.
