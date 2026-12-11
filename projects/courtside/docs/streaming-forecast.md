# Streaming forecast v1

Home and our matchup detail show a private **With streaming** estimate beside
the current-roster matchup v2 forecast. The main odds, trend and score path keep
their existing basis. No public export, season forecast, trade gate, lineup job
or autopilot reads the estimate.

For us, a fresh add-path-v1 plan replaces the historical allowance when its
baseline dates, legal starters and expected points match the matchup forecast on
the days from its first step on. Earlier days carry no plan move, and today's
matchup v2 keeps ESPN's actual starters while the planner's baseline optimizes
them, so a bench-to-start change before lock no longer hides a matching plan. A
hold plan (no steps) changes no day, so it is our basis at 0 planned adds and gain 0
instead of falling back to trailing habits.
The estimate remains conditional on making the proposed moves and future pool
availability; it does not authorize swaps or price long-term drop costs.

For each manager, streaming-v1 averages acquisition counts over completed
matchups in the trailing 28 days. Zero-add matchups count. Matchups starting
before the earliest archived activity are excluded. Expected further adds are
`max(0, average adds - already used)`, capped by the saved remaining matchup
budget. Archived adds since that counter are included, so a stale counter cannot
grant those adds again. This is a simple average-based assumption, so a manager already above
his average gets no further projected adds even though he may make more.

Net gain per add averages completed, scoreable one-for-one swaps in the same
28-day window. A pre-acquisition season replay freezes the roster, projection
ranks, eligibility and schedule. The same legal-slot engine selects before and
after lineups; final boxes score only changed starts. Common starters cancel.
An interval ends at matchup end or before the next roster-transaction date for
that manager, preventing overlapping stream credit. Same-day points count only
when acquisition precedes the earliest saved box tipoff. These are hypothetical
legal-lineup replays, not proof that the manager adopted those lineups.

Missing pre-acquisition captures, intervening roster changes, missing schedule
or changed-player boxes exclude a sample. Ongoing intervals are not zero-gain
samples. Each gain is clipped to the number of remaining unlocked dates before
averaging, so a late add cannot inherit a full week of production. Excluding
same-day transaction intervals biases the sample toward isolated adds; coverage
is thin until more complete intervals accumulate. Unknown manager gain stays unknown; zero expected further adds needs
no gain estimate. The sheet shows sample counts and missing intervals.

Known future streaming points shift the existing matchup v2 Monte Carlo margins
for both teams. Streaming count, gain and availability uncertainty are not added
to the trials, so the result is labeled unproven. Shared per-game availability
comes from `forecast_model.availability`; it changes no existing assumptions.
All inputs come from local saved evidence. There are no new network calls or
scheduled jobs.

## Other pairings

League matchup pages show the same overlay with both managers on trailing habits; only
our own matchup uses our current plan and the "Us" label (`perspective: ours`). Other
pairings carry only saved projected totals and the 80% margin band, so their chance shifts
a normal fit to that band instead of rerunning trials. Gain replays need a frozen capture
before the swap; captures began 2026-11-01, so earlier swaps stay unscored.

## Swaps without a frozen capture

`lineup_history.py` saves every team's actual daily lineup (slot, eligibility, game,
points) for finished days in the trailing 28, once per day; a six-hourly server thread and
`courtside lineup-history` collect it with read-only ESPN reads. A swap the frozen replay
cannot score is scored on those lineups: the added player's credited points minus the
dropped player's points if he was eligible for that slot with a game, else the mean
eligible bench player with a game, else zero (basis `actual`, shown as "lineups"). Only a
swap neither can score falls back to the simple added-minus-dropped delta.

[rival-spots-v1](rival-spots.md) sits beside this estimate as a shadow: rivals' spot chains, pooled add
rates on empty-start days and the real counter. It changes none of the numbers above.
