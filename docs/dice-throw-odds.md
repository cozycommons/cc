# Dice throw-by-throw odds

`throw-by-throw` v1.0.0 estimates who wins a live game from the score, who
throws next, whether the turn can still earn dice back, and each player's
record. It runs beside the served `elo-score-composition` odds and is shown in
Dice v2 as "Throw by throw, testing". Virtual markets never use it.

## Model

- The game is solved exactly over score, throwing team, throws made this turn
  and whether every throw this turn has scored. Simulated games check it in
  [`test_dice_throw_odds.py`](../projects/commons/backend/tests/test_dice_throw_odds.py).
- Both teammates throw, then the other team. When both score a point or sink
  they get dice back. A point or sink is 1. A self-sink gives the other team 1
  in scoring v2 and 2 in v1. A conceded FIFA gives them 1.
- Every player starts at their team's rate. The group's scoring rate is shifted
  up for one team and down for the other until a new game, averaged over who
  starts, matches the match's saved pregame probability.
- Recorded throws then pull each player away from that start, from earlier
  games and from this one. The start counts as 40 throws. The group's rate
  starts at 20% and counts as 100 throws. Self-sink and FIFA rates are shared
  by everyone.
- Live odds use the new target after a save. Extended games are excluded from
  historical fitting because their target changes during play. The model does
  not anticipate future saves, off-roof losses or catching skill.

## Which games count

The app cannot know that a scorer skipped a miss, so live games normally finish
with `unknown` coverage. A game counts as fully recorded only when:

- it ended by reaching the target;
- its recorded throws add up to the final score;
- at least one throw did not score;
- at least 85% of throws follow turn order.

Player rates for a game use only fully recorded games that finished before it
started. They are read once per live game in each API process, so odds do not
shift when another game ends.

## When it may replace the current odds

`GET /dice/admin/live-odds-report` replays every fully recorded game and
compares both models' squared error after each throw, weighting games equally.
Admins see the result on the Dice v2 You page.

The verdict is `insufficient_data` below 40 games. After that it is `better` or
`worse` only when the average difference is larger than twice its standard
error, and `too_close` otherwise. These limits were set before any production
games were scored. Replacing the served model still needs its own change.

Expect `too_close` for a long time. In simulated eight-player seasons the new
odds beat the served odds in all six runs, but by only about 0.002 to 0.005 in
games to 5, which can take several hundred games to prove. An earlier version
that always kept the pregame strength gap gained almost nothing and was dropped.
