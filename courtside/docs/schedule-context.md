# Future opponent, rest and blowout context

`schedule-context-v1` is a completed research-only test. It failed its registered
promotion bar. No forecast, lineup, autopilot, planner, trade or publish path reads
it. Existing role, rest-risk, fraud-watch and Bench risk behavior is unchanged.

Owner, 2026-11-15: figure out the temporal statistics, backtest with the existing
infrastructure, then promote as necessary.

## Question and fixed test

Can upcoming opponent strength and rest, combined with a player's past response
to blowouts, improve the next team game's minutes and FPTS estimate? This differs
from the failed garbage-v1 study, which removed garbage minutes from recent form.

[Protocol](../research/schedule_context/protocol.json) and
[runner](../research/schedule_context/run.py) were committed in `2586f3a7` before
scoring. One candidate, no tuning, one 9.4-second scoring pass. The runner enforces
a 20-minute scoring limit and refuses an already-spent candidate or output.

The runner reuses SportsDataverse boxes, `momentum.run.read`, the shared as-of
source selector, research look accounting, and player plus 28-day-block uncertainty.
Features exclude every game on the prediction date. Models fit on earlier seasons
only; 2020–2025 is the registered gate and 2026 a separately reported exposed fold.
Every team's first game of each ISO week supplies anchors. Inferred current-team
players need five played games in their last ten team games and a played game in
the previous 14 days; a missing appearance in the target game scores zero.

The control uses recent minutes, points, play share and starter share. The candidate
adds the next opponent's and team's trailing margins, rest days/back-to-backs,
pregame blowout risk and player-specific past blowout minutes response. Probability
counts update only after a whole date. This is an incremental context test against
a historical box-score proxy, **not an exact replay of current autopilot prices**.

## Result

[Aggregate results](../research/schedule_context/results-2026-11-15.json).
Gate: 44,726 player forecasts, 903 players; blowout-risk scoring: 6,588 unique games.
Negative error differences favor the candidate.

| Metric | Control | Context | Difference, 95% interval | Registered requirement |
|---|---:|---:|---|---|
| FPTS mean absolute error | 10.8451 | 10.8373 | −0.0078 [−0.0156, +0.0001] | At least −0.25, interval below zero |
| Minutes mean absolute error | 7.1638 | 7.1677 | +0.0040 [+0.0005, +0.0074] | At least −0.15, interval below zero |
| Blowout Brier difference vs expanding league rate | — | — | −0.00062 [−0.00107, −0.00017] | Interval below zero |

The 2026 exposed fold has 8,065 forecasts: FPTS error difference −0.0218,
minutes +0.0070. Both intervals include zero. The opponent-risk component passed
its narrow check, but the player-production candidate failed. Predicting a
blowout a little better did not produce a useful player-value adjustment.

## What the temporal statistics show

These are descriptive outcome groups among eligible forecasts in 2020–2025,
classified by prior starter share (at least 80%). They are not matched causal
estimates. Absolute final margin at least 20 is a proxy for a blowout, not actual
fourth-quarter garbage minutes.

| Prior role | Close: minutes / FPTS | Blowout win: minutes / FPTS | Blowout loss: minutes / FPTS |
|---|---:|---:|---:|
| Starter | 28.8 / 30.1 | 25.3 / 33.1 | 24.1 / 20.4 |
| Bench or mixed | 15.3 / 13.7 | 15.9 / 17.5 | 16.3 / 12.5 |

Starters lose minutes in both blowout directions, but scoring differs sharply by
which side wins. A winning starter can earn more FPTS in fewer minutes. Bench
minutes increase modestly on average; that alone does not imply improved FPTS.
This is why a blanket minutes or points haircut is unsuitable.

The predeclared high-risk slice (probability at least .25) had zero forecasts;
this candidate supplies no evidence about that tail. Its probability buckets
were too conservative to identify such a group, and were not retuned afterward.

## Evidence limits and decision

Both NBA splits were already exposed: `box-history:2013-2025` look 3 and
`box-form:2026` look 9, recorded before scoring. These are weaker historical
results. Historical game dates/opponents and box-inferred roster membership do
not prove contemporary schedule publication, transaction eligibility or current
medical availability. Team injuries, betting spreads and published future
rotation plans were not inputs. This evaluates one next-game candidate, not
weekly streaming decisions or championship odds.

Four focused checks passed: current-outcome exclusion, whole-date freezing,
missing appearances scored zero, and recovery of a planted context effect without
reading test labels. A private real-data audit independently recomputed one Durant
anchor's prior-ten-team-game baseline and target from source rows; both matched.

**No promotion and no new scheduled collection.** Keep the historical finding
available as evidence alongside the existing Bench risk/garbage displays. A
stronger probability source (timestamped pregame spreads plus current lineup
availability) would be a distinct candidate with its own fixed protocol. This
failed pass does not authorize another search or a live adjustment.

## Reproduce

The scoring pass is spent. The original invocation was:

```sh
.venv/bin/python -m research.schedule_context.run --reuse \
  --output research/schedule_context/results-2026-11-15.json \
  --private-rows "$HOME/.local/share/courtside/research/schedule-context-v1/rows-2026-11-15.json"
.venv/bin/python -m pytest tests/test_schedule_context_study.py -q
```

Row-level output stays outside git. The runner opens no application database,
uses no network and changes no runtime preferences.

## Three deeper litmus checks, November 15

The owner asked to look deeper and try a few more times. The follow-up fixed exactly
three checks in [its protocol](../research/schedule_context/protocol-followup.json),
committed in `f4565f70` before scoring. [Runner](../research/schedule_context/followup.py)
and [results](../research/schedule_context/results-followup-2026-11-15.json).

### 1. Is the pattern present within comparable player situations?

Match each played blowout anchor with up to three nearby close-game anchors of the
same player, same season and same prior starter status. Require dates within 28
days and baseline minutes within three. Compare actual-minus-baseline residuals,
so a player's changing recent role is partly controlled. Controls may occur after
the blowout. This is descriptive matching, not a pregame feature or causal study.

| Matched group | Anchors | Minutes difference, 95% interval | FPTS difference, 95% interval |
|---|---:|---|---|
| Starter, blowout win | 1,339 | −4.73 [−5.27, −4.19] | +1.70 [+0.32, +3.08] |
| Starter, blowout loss | 1,063 | −4.68 [−5.25, −4.11] | −9.96 [−11.58, −8.35] |
| Bench/mixed, blowout win | 1,852 | +0.19 [−0.37, +0.75] | +4.69 [+3.64, +5.73] |
| Bench/mixed, blowout loss | 1,595 | +0.04 [−0.67, +0.74] | −2.31 [−3.34, −1.27] |

Both starter minutes patterns passed the registered Holm-4 check, practical
one-minute bar and exposed-2026 direction check. Neither bench minutes pattern
passed. The broader v1 group averages had suggested extra bench minutes, but
that largely disappears in the matched comparison. Starter minutes loss is the
more robust pattern. FPTS comparisons are descriptive and were not promoted to
additional hypothesis tests after seeing them.

### 2. Were absences hiding a useful minutes signal?

Fit and evaluate v1 context only among players who actually appeared, with
conditional-play baselines. This is a separate estimand, not a way of knowing
pregame who is healthy. It requires an availability model before any live use.

Across 36,454 played anchors, minutes error improved by 0.0033
(95% interval −0.0090 to +0.0025 for candidate-minus-control error), and FPTS error
by 0.0071 (interval −0.0189 to +0.0047). Neither passed. Context's lack of useful
incremental accuracy is not explained solely by including absences in v1.

### 3. Does separating wins from losses improve prediction?

The new candidate separates pregame blowout-win and blowout-loss probability,
uses the player's prior played-game response to each, and centers the adjustment
on his historical blowout mix. That avoids treating a baseline already containing
blowouts as if it described only close games. Team strength uses prior 20 games;
player response uses prior 20 played games, shrunk for sparse groups. All histories
and probability counts update only after the full date.

| Predictive metric, 44,726 gate anchors | Error difference, 95% interval | Result |
|---|---|---|
| FPTS MAE vs form/role control | −0.01964 [−0.03039, −0.00889] | Detectable, Holm-4 adjusted p=0.00069; below practical −0.25 requirement |
| Minutes MAE vs form/role control | −0.00006 [−0.00467, +0.00455] | No clear gain; below practical −0.15 requirement |
| FPTS MAE vs v1 context (secondary) | −0.01188 [−0.01886, −0.00489] | Small descriptive improvement |

The exposed 2026 fold has FPTS error difference −0.0231 [−0.0544, +0.0082]
and minutes +0.0014 [−0.0162, +0.0191]. Directional blowout Brier also improves
versus expanding league rates, but that is a risk-prediction diagnostic, not
proof of an actionable player-value adjustment. Four predictive tests were
corrected together; all candidates and losing metrics are reported.

### What changed in our understanding

There are three different conclusions, not one blanket failure:

- **Pattern:** starters play materially fewer minutes in observed blowouts, even
  in within-player matched situations. The general bench-minutes gain did not
  hold up to this litmus test.
- **Prediction:** separating winners and losers adds a small, detectable FPTS
  signal. It still does not usefully improve minutes prediction or meet the
  registered production bar. Predicting game type remains a separate task from
  measuring its observed consequences.
- **Decision value:** improved streamer choices and legal credited starts were
  not tested here. Global prediction error alone cannot establish that value.

No candidate was promoted. No new scheduled collection was added. A future
stream-selection test would be a distinct, fixed decision-focused protocol, not
another tuning pass on this batch. Existing Bench risk evidence remains available.

### Execution and evidence limits

The original scoring attempt hit a `loss`/`lose` key mismatch in the reporting
summary, after predictions but before any result was printed or saved. One
reporting-only repair and an end-to-end synthetic test were committed in
`0a195e33` before the single harness recovery. No candidate, parameter, fold,
metric or threshold changed. Both attempts consumed recorded looks; the completed
batch is history look 5 and box-form look 11. The completed run took 19.61 seconds;
this was two forecast candidates plus the matched-pattern check, not a search.

Ten focused tests passed, including same-date exclusion, conditional baseline
semantics, a planted matched pattern, prior-season fits and the entire synthetic
report. A real Durant anchor and three matched controls were independently checked
against source minutes and final margins. All original historical-proxy and reused-
outcome limitations still apply. The batch is spent; no more candidates were run.


## Entertainment live odds are a separate use

Owner clarification, 2026-11-15: the live-odds view is also entertainment, not only
a tool for better roster decisions. The weak pregame production result therefore
does not rule out using the supported starter-minutes pattern in a clearly labeled
live explanation. In-game score, clock, fouls and on-court status can be observed;
the pregame studies had to predict game type from historical proxies.

The whole-game matched differences still cannot supply a specific player's
remaining minutes, re-entry probability or weekly win chance. Use current rotation
evidence and explicit conditional scenarios. Preserve banked points and avoid a
general bench-player bonus, which did not survive matching. Entertainment display
may remain unproven; claims of better calibrated odds need frozen live evaluation.
See [the live-rotation purpose and evidence bar](live-rotation.md#entertainment-purpose-and-evidence-bar).
No runtime behavior or decision weights change with this documentation.
