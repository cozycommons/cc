# Live rotation odds, live-rotation-v1.2

Home and Matchup detail show an **unproven** shadow beside the headline odds during
live games. The target remains winning the weekly matchup. It is a changed assumption,
not a validated improvement, and never enters forecasts used by decisions, lineup,
autopilot, trade gates or public exports.

The normal simulation capture fetches at most four unique live NBA summaries through
the existing ESPN read gateway, with five-second request timeouts, no retries and the
shared soft daily target, host pacing and circuit breakers. Explicit refresh replaces
old hour-long summary caches;
other live summary readers share a 60-second TTL, completed boxes retain one hour for
stat corrections. Missing summaries retain clock-only inputs and show unavailable or
partial coverage. The frontend and API report do not fetch summaries themselves.

## Entertainment purpose and evidence bar

Owner clarification, 2026-11-15: live odds are also entertainment, a way to follow
the matchup and understand where the remaining points could come from. An optional
live estimate can be useful before it proves better roster decisions. The display
must distinguish observations, uncertain estimates and conditional scenarios.

The decision-value and entertainment questions have different success criteria:

| Surface | Question | Evidence required for the claim |
|---|---|---|
| Roster values and automation | Does the adjustment improve decisions before the game? | Existing decision-path graduation and owner promotion; a live-game pattern alone does not qualify |
| Optional live rotation view | Does current game state explain plausible remaining outcomes? | Correct observed state, explicit assumptions, timestamp and coverage, an unproven label for estimates, and scenarios that preserve banked points |
| Claim that live odds are more accurate | Does the live estimate predict settled outcomes better? | Paired scoring of frozen live moments against the clock baseline; entertainment use does not establish calibration |

### What the blowout study contributes

The [schedule-context follow-up](schedule-context.md#three-deeper-litmus-checks-november-15)
supports starter minutes loss in observed blowouts, including within-player
comparisons. Its weak pregame production gain does not establish that the pattern
is useless once a blowout is actually underway. Pregame analysis must predict the
game state; live analysis can observe the score, clock, fouls and on-court status.
That makes the pattern relevant to a live explanation, although it does not by
itself identify remaining minutes or a calibrated weekly win probability.

The same study found different points patterns in blowout wins and losses, and
no clear general bench-minutes gain after matching. Live odds must keep already
earned points banked, inspect the individual rotation and avoid granting reserves
a blanket garbage-time bonus. Whole-game final-margin statistics cannot be used
as a direct remaining-minutes multiplier for a specific fourth-quarter benching.

### Existing behavior and future refinement

The original optional live-rotation-v1.1 view shows observed rotation state,
an unproven late-blowout adjustment, historical re-entry evidence and an engine
scenario for the weekly chance if a benched player scores no more today. Return
probability is the estimate at substitution out, not a continuously updated chance
of return after waiting on the bench. The fixed 15% production factor is still an
illustrative rule, not a fitted minutes model.

A future entertainment refinement should focus on current-game states: who is
playing now, who may return, the game's score/clock, and conditional outcomes if a
player returns or is done. Its own version and assumptions must freeze with each
capture. Missing observations remain unknown or partial; they must not imply a
benching. Five fouls alone never means a player is done. Banked scores, future
games and roster permissions retain their existing contracts.

This clarification documents the product purpose. It does not change the current
factor, thresholds, headline odds or decision consumers, and it starts no new
collection or model-fitting job. A validated improvement claim still needs the
live scoring comparison.

## Live desk, version 1.2

The expandable live desk is an entertainment view of **our weekly matchup win**.
It shows observed NBA scores/clocks, on-court and bench state, fouls, remaining
player production ranges, a projected final fantasy-margin range, and fair-price
conversions. The format selector switches among probability, cents per $1 binary
payout, decimal odds and American odds. Prices are mathematical conversions of
Courtside's unproven estimate, with no fees or spread, not quotes from Kalshi or
another market. No market connection or transaction was added.

The 80% player and final-margin ranges come from the existing captured simulation.
The separate 95% sampling range measures Monte Carlo noise only; it is not a
confidence interval for the model's correctness. Zero simulated wins does not
establish impossibility. All observations and prices carry the capture timestamp;
missing or mismatched summaries retain the existing unknown/partial behavior.

Up to four covered benched players receive two coupled scenarios: **scores no more**
and **resumes captured clock pace**. Each scenario changes only that player's
remaining-today contribution, keeping banked points, future games, other players,
streaming assumptions and random draws fixed. The done branch removes the player's
entire random contribution, including negative fantasy-point tails. Six fouls also
means exactly zero remaining contribution in the rotation estimate.

The scenario slider is the viewer's assumed probability of resuming clock pace.
It mixes the two endpoint win probabilities, not projected means. It starts at an
explicit 50% assumption and resets on a new capture/player. Return probability
never sets this slider or production automatically: a return may involve fewer
minutes or points than the clock-pace branch. This is an illustrative two-state
scenario, not a fitted conditional production distribution. Opponent-player
scenarios correctly affect our chance in the opposite direction.

### Time-aware bench evidence

`live-return-timing-v1` adds a separate return estimate conditional on still
awaiting first return after each **full minute** on the bench. The old at-benching
estimate remains labeled separately. The new estimate uses the context at the
substitution and elapsed bench time; it does not refit when the current score
changes and does not claim a player's personal coaching pattern. Repeated
benchings in the same context receive no time-aware estimate because the study
retained only the first episode per player/game/context. Fewer than 20 comparable
at-risk episodes is unknown, not zero chance.

[Fixed protocol](../research/live_returns/timing-protocol.json), committed in
`54c50de4`, and [aggregate result](../research/live_returns/timing-results-2026-11-15.json).
One candidate, one offline scoring pass on the original 188 source summaries,
verified against their stored body hashes. Timing rejects nonmonotone return clocks;
1,326 eligible timing episodes remained. Final-box/reconstructed-minute quality
selection can bias coverage and ambiguous opening lineups can affect reconstruction.
No new historical downloads were made.

The chronological 70/30 whole-game split scored 985 still-benched test observations
at elapsed minute landmarks in 52 later games. Brier difference versus the unchanged
at-benching estimate was −0.03068, whole-game bootstrap 95% interval
[−0.05286, −0.00915]. That passes the narrow registered return-timing check. These
are reused same-season outcomes, not clean evidence of better weekly win odds.
Repeated landmarks stay together in each game-bootstrap sample.

The packaged aggregate cells have an `available_after` timestamp. Older captures
never acquire a model that did not exist then. Serving reads the packaged cells
only, never the research database, and does no fitting. The full desk, scenario
endpoints, timing evidence, observations and assumptions freeze in the existing
private `live_rotation` replay field. The ordinary clock/headline and every roster
decision path remain unchanged. Games must be live for this view to appear.

## Fixed first rule

An explicit off-court starter with at least 24 played minutes keeps 15% of clock-based
remaining production when the margin is at least 25 points, it is the fourth quarter,
and at most nine minutes remain. The same rule applies to either fantasy team. On-court
players are unchanged, including players still collecting points in garbage time.
Ordinary bench rests are unchanged. This is an illustrative bench-return allowance,
not a fitted probability or proof that someone will stay benched.

Only today's in-progress inputs change. Banked points, future games, play probabilities,
stream budgets, trial count, seed, spread and variance rules stay on the captured
headline basis. A summary that says final while fantasy scoring is still live is not
used to erase projections: recent points may not be banked yet. Clocks differing by
more than two game minutes are also left unchanged. Overtime receives no adjustment.
An absent `active` boolean is unknown, never evidence that the player is benched.

The expandable row shows the shadow chance, baseline chance, coverage reasons and
per-player before/after remaining-point bars. The 15% factor and thresholds are app
rules, labeled unproven. Version 1.1 adds personal fouls, the last substitution,
frozen Q4 re-entry evidence and conditional "if done" matchup chances. Six personal
fouls removes the player's rest-of-today production from the shadow. Five does not.
In-game injuries and full substitution-pattern models are not included.

## Re-entry evidence, November 15

The fixed [live-returns-v1 protocol](../research/live_returns/protocol.json) tested one
grouped return model against a pooled return rate. It inspected 188 local ESPN game
summaries, excluded seven ejection games and ten overtime games, and retained 1,344
Q4 starter bench episodes in 171 games after player-level foul and minutes checks.
No new historical data was downloaded. These same-season outcomes were already used
by other research, so this is weaker retrospective evidence, not a clean promotion test.

The chronological split kept whole games together: 119 earlier games (967 episodes)
trained; 52 later games (377 episodes) tested. Brier loss fell from 0.2504 for the
pooled baseline to 0.2019 for the grouped candidate. The paired gap was -0.0485,
with a game-cluster 95% interval [-0.0721, -0.0250], clearing the registered bar.
No parameter search or second scoring pass was run.

| Context at substitution out | Returns / episodes, all eligible history | Observed return rate | 95% Wilson interval |
| --- | ---: | ---: | ---: |
| Late blowout, margin at least 25 | 6 / 91 | 6.6% | 3.1–13.7% |
| Five fouls, final six minutes, outside blowout | 16 / 45 | 35.6% | 23.2–50.2% |
| Five fouls, earlier in Q4, outside blowout | 18 / 30 | 60.0% | 42.3–75.4% |
| Other starters, final six minutes | 175 / 526 | 33.3% | 29.4–37.4% |
| Other starters, earlier in Q4 | 482 / 652 | 73.9% | 70.4–77.2% |

The model shrinks each group's rate with 20 pooled pseudo-episodes. A five-foul late
benching therefore gets a roughly 41% re-entry estimate, not the raw 36% frequency.
Only eleven such episodes were in the held-out block. The overall test win does not
establish a separate effect of the fifth foul beyond clock and bench selection.
These are broad groups, not a player's personal coaching pattern.

Features use only the score, clock and counted personal fouls through the substitution.
Final box and reconstructed minutes are quality checks; future plays supply labels only.
The offensive-foul turnover is not counted as a second personal foul. Incomplete foul
timelines, fewer than 20 comparable episodes, missing substitution anchors, nonstarters,
and periods outside Q4 receive no numerical re-entry estimate.

The packaged [model](../backend/courtside/live_returns_model.json) is fitted once over
all eligible past games after the fixed test. It cannot attach to a capture made before
the model was built. Serving never fits or reads the research store. The original at-benching
estimate belongs to the recorded substitution, using its clock and margin. It stays
fixed. Version 1.2 adds the separately tested, time-aware estimate described above.
The inspected Turner snapshot maps to the 41% group and correctly identifies his fifth
foul and 4:36 Q4 substitution. That is an implementation check, not a prospective win.

## Re-entry and fantasy production stay distinct

Re-entry probability does not identify how many minutes a player will get, so it does
not multiply fantasy production or change the headline. At most four covered benched
players per capture also receive an engine scenario: "Our weekly chance if he scores
no more today." It zeros only that player's remaining **today** mean, retaining banked
scores, future games, all other rotation adjustments and the same simulation inputs.
It is conditional, not a new blended forecast. Return evidence and scenarios freeze
with the existing private `live_rotation` replay field.

The full aggregate report and source hashes are in
[results-2026-11-15.json](../research/live_returns/results-2026-11-15.json); the local-only
runner is `research/live_returns/run.py`. Its output path is single-use. Additional
evaluation requires a new reason and recorded look; this pass promotes nothing.

## Evidence and limits

`simulation_replays` saves `live_rotation` with normalized player observations, game
margin, clock, capture timestamp, coverage errors and rule version. That enables later
frozen-forecast scoring; old captures have no invented rotations. One saved 6:07 PM
November 15 capture plus its contemporaneous Houston/Washington summary reproduced
the expected mechanism: Durant and Jabari discounted, Sarr and Kyshawn unchanged.
Incomplete other-game summaries correctly mark that local replay as partial.

Synthetic tests check both teams, close games, other periods, final-state disagreement,
clock mismatch, missing feeds, future inputs, banked-score immutability and replay
archival. These establish implementation behavior, not probability calibration.
The shadow must be scored against the unchanged headline on identical settled saved
moments before any promotion. The owner chooses that promotion. No parameter search,
historical win claim or automatic promotion is part of this change.

Rollback: hide/remove the display-only `live_rotation` capture and row. No live
decision configuration or readiness fingerprint changes.
