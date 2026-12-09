# Bench risk

`backend/courtside/tags.py`: one unproven, display-only tag, `bench-risk-v1` (any player, rostered anywhere or a
free agent), scored by `tags-score-v1`. No forecast, lineup, autopilot, trade gate or publish path reads it.

Buy and sell calls are not tags. They are [player-card](player-card.md) verdicts; `buy-low-v1` and
`sell-high-v1` were removed ([decision](decisions/2026-11-27-retire-buy-sell-tags.md)). Their saved freezes and
outcomes stay in `tag_freezes` and `tag_outcomes`; nothing settles or reads them.

## Inputs

Fraud watch's gathered inputs (`fraud_watch.gather`: settled box lines, garbage-v1 rows, the stored schedule,
minutes-trend's ESPN baselines) and its recent window (last 5 played games inside 15 days).

## Bench risk

For a starter (≥ 60% of recent starts) over this season's stored games of his team. A team-game is a
**blowout** when one of the team's players logged ≥ 2 garbage-v1 minutes (4th quarter or OT at a 20+
margin). He is **benched** in a blowout when his 4th-quarter minutes are ≤ 35% of his close-game 4th
quarter (which must be ≥ 4 minutes). Fires with ≥ 2 blowouts played, benched in ≥ half of them, a team
blowout rate ≥ .2 and ≥ 3 fewer minutes in blowouts than close games. Score = benched share × team rate
/ .4, clamped; shown at .5 or more. Evidence: team games and blowouts, each blowout's date, margin, 4th
quarter and benched flag, minutes close vs blowout.

## Runs and scoring

`courtside tags run` (also in the pundit-watch job after fraud watch; a failure never fails the poll):

- `tag_runs`: tagged players (name and score only), appended when the result changes and at least every 6 hours.
- `tag_freezes`: the first evaluation per player per ET day, tagged or not, for players with ≥ 20 recent minutes.
- `tag_outcomes`: after the next 3 played games (fewer after 10 days; none voids). `delta` = next mean minutes −
  window minutes, `hit` = any next game that was a team blowout whose 4th quarter he mostly sat.

All three are append-only and private. The scorecard compares tagged with untagged rows frozen the same days
(day-clustered, as fraud watch); `predicts` needs 30 rows over 5 days and a 95% bound below zero. It is
descriptive; promotion is the owner's call.

## Display

`/api/eye-test` carries `tags` (ranked, scorecard) and each tagged player's `tags` note. Moves' Who's out there
shows one mark per row (order: out, fragile, denied, guarded, rotating, teammate out, bench risk, riser, form,
ESPN +N); the player sheet shows the strongest tag. A tap opens the evidence as bars and dots (team blowouts,
4th quarters sat). No sentences.
