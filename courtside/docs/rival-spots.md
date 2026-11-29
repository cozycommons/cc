# Rival spots (rival-spots-v1)

Owner, 2026-11-12: "are we able to model other people's holds and stream spots?" then "Ok build a
little more accuracy based on how the streaming spot people have and if we can predict their
streaming patterns". Unproven, private, display plus one shadow number. Nothing reads it to decide:
not matchup v2's headline odds, autopilot, trade gates, lineups, forecasts or publish.

## Spot chains

`rival_spots.chains` walks saved `league_activity` oldest first (no ESPN reads):

| Activity | Chain |
| --- | --- |
| one add + one drop in a transaction | the add takes the dropped player's spot |
| drop, no add | the spot is left open |
| add, no drop | fills the team's one open spot; none or several open → its own spot, **unknown** origin |
| move to IR | opens a spot (origin `IR: <player>`) |
| drop of a player in IR | frees the IR slot only; opens no spot |
| return from IR | consumes an open spot, else the team's next unpaired drop (`dropped for an IR return`) |
| several adds and drops in one transaction | each add starts an **unknown** spot |
| trade | the player leaves one team and starts a spot on the other; not a turnover |
| same-day reversal (Poeltl → Kuzma → Poeltl) | the middle stint is dropped and Poeltl's stint continues |
| quick change to someone new (Sharpe for a day) | a real turnover |

Activity newer than the saved roster capture wins; a chain that disagrees with an older roster is
listed as unknown. A **stream spot** turned over 2+ times in 21 days and its occupant is not a hold.
A **hold** sat through 3+ of the team's turnovers (fewer if the team made fewer) and 7+ days.

## Pattern per manager

From the same adds, saved daily lineups (`lineup_days`), box lines and the schedule: adds by weekday,
hours before the first tip of the day the add can play, matchup day, cap exhaustion, whether the add
landed on an otherwise-empty start (realized: a rostered player counts only if he played), what the
added player looked like at the add (season, last-7 and last-15 days, games left that matchup,
position), tenure, re-adds, and points per team game while held in the first 7 days. Shares and rates
are pooled toward the league, `(x + k·league) / (n + k)`: k = 5 adds, 2 matchups, 7 team-days.
Labels: thin under 5 adds, low under 15, moderate above. Never "high": about five weeks of one league.

## Prediction

For each remaining day the add can still play (after today's first tip that is tomorrow), the rival's
otherwise-empty starts come from its saved roster, the schedule and the shared availability rule. Adds
arrive at the manager's pooled rate for a day with or without an empty start (Poisson); expected adds
are `E[min(N, adds left)]` on the real counter (ESPN's count, or the archived adds if higher). A new
streamer stays the manager's pooled tenure window, has a game at the pooled game share and scores the
pooled points per team game, credited only on that team's own empty starts; adds beyond the counter
are scaled away. Upgrades over a rostered starter are not counted. The next spot to turn over is an
OUT stream occupant, else the stream occupant with the fewest games left (longest tenure first).

`/api/simulation` carries `streaming.rival_spots_v1` beside streaming-v1 (our side keeps
streaming-v1's own row; the rival reads rival spots; chance from the same matchup v2 trials) and
`streaming.league[key].rival_spots_v1` for other pairings (normal fit to the saved 80% band, as
streaming-v1). The "With streams" sheet shows one line and one bar per remaining day per rival.

`courtside streaming --spots [--team ID|NAME] [--json]` prints spots, holds, pattern and both
matchups' predictions (default: this week's and next week's opponents) beside streaming-v1.
`--spots --replay` prints the walk-forward replay.

## Scoring

The out-starter job freezes every team's prediction once per Pacific day in `rival_spots_freezes`
(append-only), with streaming-v1's numbers and the naive newest-add spot beside it and a
`grade_on` date (matchup end + 2). `rival_spots.score` grades rivals only after that date: adds,
first drop and credited points of post-freeze adds, against both models. The comparison and pass bar
are fixed in [the protocol](../research/rival-spots/protocol.json); the judged grade is 2026-12-01.

Walk-forward replay (descriptive, [record](../research/rival-spots/replay-2026-11-12.json)): weeks 2
and 3 predicted from earlier activity on the rosters saved each week's first morning, injuries not
replayed. Adds MAE 1.86 against 2.19 for streaming-v1's adds part (n 24 team-matchups). Points
under-predicted: mean 68.6 against 93.6 realized gross credited points, MAE 49.7, no baseline
(streaming-v1's points need frozen pre-swap captures). Two weeks of 12 managers is thin.
