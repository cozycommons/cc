# Momentum (momentum-v1)

Owner, 2026-11-15: "Kick off another high agent that is solely focused on capturing momentum. And role and
growth or shrinking. We have some prior art and even back testing but I just am not convinced since we were
looking at Jordan Poole and some other shrinking players for example I just want more here."

momentum-v1 answers one question per player: over the next two weeks, will he score more or less per
**team** game (missed games are zeros) than his shrunk season baseline, and why. It is **unproven and
display only**. No forecast, lineup, autopilot, planner, add-path, keep-cost, whatif, gate, trade or publish
path reads `momentum.py` or `momentum_runs`.

## What it is

`expected = base + momentum`, both in FPTS per team game over the next 14 days.

- **base**: play rate (p+4)/(G+5) × (p × season FPTS per played game + 8 × last season's) / (p + 8). A player
  with under 10 games last season gets his minutes bucket's prior.
- **momentum**: a ridge fit (walk-forward, 2013-2025 box scores) of `team14 − base` on 23 terms from box lines
  only, frozen in [momentum_model.json](../backend/courtside/momentum_model.json):

| Group | Terms |
| --- | --- |
| Form and availability (the "form" comparator's terms) | last-5 FPTS gap, team games missed in a row now, last-season gap, 1/played games, form × 1/played |
| Minutes trajectory | last 5 vs the 10 before, slope over 10 shrunk by its own noise (τ = 1 min/game), minutes CV, **close-game minutes** (last 5 games with final margin under 20 vs his season), blowout share of last 5 |
| Role shape | start share change, usage share of the team's (FGA + .44 FTA + TOV), FPTS per minute vs season, **coach's-decision DNPs** in the last 10 team games, back from a 3+ game non-coach absence |
| Teammates | minutes of 15+ min teammates out now, minutes of teammates back after missing 2+ of his last 5 |
| Interactions | form × blowouts, × teammates out, × teammates back, × return, × thin; minutes × teammates back, × blowouts |

Label: **growing** at momentum ≥ +1.5, **shrinking** ≤ −1.5, else **steady**; **out** when he missed his
team's latest game. When the play-rate terms (out now, return, coach's DNPs) carry more than half the
momentum, the line says "availability: games he will play, not his role".

What the fit learned (the 2026 fold, per raw unit):

- **Close-game minutes carry the minutes signal**: +0.28 FPTS/team game per close-game minute; the raw
  last-5 minutes gap adds +0.002 once close games are in. Minutes gained in blowouts count for little.
- **Teammate back** (a 30-minute teammate returning): −0.63. The borrowed role ending is the shrink signal.
- **Last-5 form** keeps +0.11 per FPTS of gap (the form-only fit gives it +0.27): about 60% of what looks like
  form is explained by close-game minutes, slope and teammates.
- **Back from absence** +2.4 and **coach's DNPs** +0.27 each: both mostly correct the baseline's play rate,
  which counts those games as missed. They are why "availability" is split out in the line.
- Start share and usage share changes add almost nothing beyond minutes (−0.08, −0.05).

## Evidence (one preregistered pass, 2026-11-15)

Protocol [research/momentum/protocol.json](../research/momentum/protocol.json), committed in `5348b045`
before any outcome; features were checked for distributions only (`--dry` reads no outcome) and the scoring
code ran on synthetic labels first (a planted effect passed, pure noise failed H1-H3). Runner
[research/momentum/run.py](../research/momentum/run.py) imports the shipped `features()`. Rows:
[results-2026-11-15.json](../research/momentum/results-2026-11-15.json). 129,318 Monday anchors 2013-2026
(3+ played games, ESPN DNP reasons start 2013); test seasons fit only on earlier seasons.

Looks: `box-history:2013-2025` look 1 and `box-form:2026` look 5, **both reused** (role-growth-v1 and
box-form saw these outcomes). Weaker evidence, never a clean pass. The clean test is the prospective
scorecard below.

Models compared on identical rows, all `base + fitted residual`: **form** (L1: form and availability terms),
**role-v1** (L1 + role-v1's growing/shrinking/cause indicators and each × form), **momentum** (L3, shipped).

| Gated row (Holm-4, gate = walk-forward 2020-2025) | Gate 2020-25 | 2016-19 | 2026 holdout (exposed) | Verdict |
| --- | --- | --- | --- | --- |
| H1 momentum beats form, team14 MSE gain > 0 | +1.78 [1.40, 2.16] | +1.35 [0.96, 1.73] | +2.61 [1.48, 3.74] | **pass**, small |
| H2 momentum beats role-v1, team14 MSE gain > 0 | +1.36 [1.04, 1.68] | +0.91 [0.59, 1.24] | +1.66 [0.70, 2.62] | **pass**, small |
| H3 role-v1 shrinkers: top − bottom tercile of momentum, realized ≥ +1.0 | +6.38 [5.38, 7.37] | +6.28 [5.27, 7.29] | +7.81 [5.29, 10.34] | **pass**; +3.8 without availability (below) |
| H4 stream picks, top-3 from ranks 151-300, momentum − heat5 per pick > 0 | +1.28 [0.26, 2.29] | +0.81 [−0.13, 1.74] | +1.89 [−2.54, 6.33] (24 wks) | **pass**, gate only |

What the sizes mean:

- **Accuracy: real but small.** RMSE per team game over 14 days falls from 8.69 (form) to 8.59 (−0.10) and from
  8.67 (role-v1) to 8.59 (−0.08); MAE −0.05. The preregistered "useful" bar was −0.25: **not met**. 7 and 21 days
  look the same (−0.12, −0.09). role-v1 itself adds 0.024 RMSE over form; on top of momentum it adds 0.006.
  Momentum supersedes role-v1 as a forecast input; neither changes a forecast much.
- **Labels are calibrated.** Gate seasons, realized minus base against predicted momentum:

| Label | n | Predicted | Realized [95%] | Share below base |
| --- | --- | --- | --- | --- |
| momentum growing | 13,284 | +2.82 | +2.78 [2.39, 3.17] | 39% |
| momentum steady | 23,316 | +0.16 | +0.23 [−0.01, 0.47] | 49% |
| momentum shrinking | 3,147 | −2.31 | −2.16 [−2.64, −1.69] | 61% |
| role-v1 growing | 6,237 | | +2.36 [1.83, 2.88] | 40% |
| role-v1 shrinking | 5,575 | | −2.16 [−2.58, −1.74] | 60% |

  The 2016-19 and 2026 slices agree (shrinking −1.90 and −2.36; growing +2.78 and +3.34).
- **Streams: about +1.3 per pick over heat5** in 2020-25, the same size over form (+1.34 [0.28, 2.40]). heat5
  itself beats the season baseline by +3.27 per pick there, so momentum is a modest refinement of "pick by
  form", not a new edge. 2016-19 and the 24-week holdout are positive but their intervals cross zero.

### The Poole question: does "shrinking" reliably predict decline?

On average, yes; for any one player, no. Shrinking players (either label) land about 2.2 FPTS per team game
under their baseline over two weeks, and 60% land below it, so **four in ten shrinkers beat their baseline**.
role-v1's shrinkers lose 9.5 minutes per team game against their before-minutes, but most of that is
missed games, not a smaller role.

Which shrinkers keep shrinking (realized vs base, gate seasons; descriptive):

| role-v1 shrinking, and | n | Realized |
| --- | --- | --- |
| coach's DNP in the last 10 team games | 1,525 | −2.91 [−3.49, −2.33] |
| teammate back from absence | 3,412 | −2.60 [−3.09, −2.10] |
| lost his start | 1,169 | −1.94 [−2.81, −1.08] |
| 2+ blowouts in the last 5 | 1,705 | −1.85 [−2.51, −1.19] |
| all | 5,575 | −2.16 [−2.58, −1.74] |

Coach's DNPs and a returning teammate are the persistent shrinks. A dip during blowouts recovers only a
little (−1.85 against −2.16 overall); the blowout story (Green) is weaker than it sounds.

H3's spread (+6.4) is partly **availability**: a quarter of role-v1 shrinkers had missed their team's latest
game, and they keep missing games. A post-hoc pass (not preregistered; box-history 2013-2025 look 2 and
box-form 2026 look 6, reused; [posthoc-2026-11-15.json](../research/momentum/posthoc-2026-11-15.json)) reran the
split on shrinkers who **played** the latest game:

| Slice | Top tercile (rebound) | Bottom tercile (keeps shrinking) | Spread [95%] |
| --- | --- | --- | --- |
| 2020-2025 | +1.31 (predicted +0.60) | −2.45 (predicted −2.62) | +3.76 [2.69, 4.83] |
| 2016-2019 | +1.28 | −2.28 | +3.56 [2.51, 4.61] |
| 2026 (exposed) | +1.08 | −2.75 | +3.83 [1.80, 5.86] |

So momentum does sort healthy shrinkers: its top third beats the baseline, its bottom third loses 2.5 per team
game. That is the answer to "which shrinkers are real", with the caveat that it was looked at after the fact.

The same pass dropped one feature group at a time (2020-25, RMSE the full model saves over the model without
the group): return ramp 0.032, close-game minutes 0.021, teammates out/back 0.013, coach's DNPs 0.009, raw
minutes trend 0.005, start and usage share 0.000.

## Case studies (2026-27, box lines through 2026-11-14)

"Nov 8 call" reruns momentum as of 2026-11-08 15:00 UTC; "realized" is Nov 8-14 FPTS per team game. One week,
one player each: anecdotes, not evidence.

| Player | What we said | Momentum now | Nov 8 call → realized | A sharp read |
| --- | --- | --- | --- | --- |
| Jordan Poole | role-v1 "too few for a trend" (8 of 11); fraud 0.654 | growing +3.7, of which availability +3.2; role terms ≈ +0.5; 3 coach's DNPs, 3 of last 5 blowouts | out, expected 4.2 → 15.0 (4 of 5) | Fell out of the rotation (3 straight coach's DNPs after 3 unexplained absences), back at 21-24 min, 3 of 4 games lost by 31-51. A garbage-time bench scorer: hold off. Momentum's role part agrees (≈ 0); its Nov 8 "out" was wrong: trailing coach's DNPs count as out. |
| Jalen Green | role-v1 shrinking 29→25 | steady −1.2 (cold, teammate back, minutes sliding) | steady 22.3 → 13.3 (3 of 3) | Two of the low-minute games were blowouts, so the dip looked like noise; it wasn't, he kept sliding. Momentum missed it on Nov 8 and is only mildly negative now. |
| Kevin Huerter | role-v1 growing, teammate out (Duren back 11-24) | growing +4.1 (hot, close-game minutes, slope) | steady 18.0 → 40.2 (72 and 53 FPTS games) | Borrowed role with a dated end about nine days out: ride it for a week. Momentum cannot see return dates (no history for them); it prices the borrowed role only through the teammate's absence. |
| De'Andre Hunter | role-v1 growing (rotation) 30→36 | steady +0.4 (close-game minutes up, teammate back) | out → 26.0 (3 of 3) | Real rotation growth with heavy close-game minutes. Momentum under-called it. |
| Cameron Johnson | role-v1 thin (7-8 games) | steady +1.3 | growing +2.4 → 26.3 | Steady 30-minute starter after a slow first game; the thin label hid that. Momentum handles thin samples through the shrunk prior. |
| Jakob Poeltl | role-v1 growing, teammate out (Barnes back 11-15, Kawhi 11-23) | steady +1.2, teammate back −0.7 | steady 18.3 → 29.3 | Starter minutes borrowed from Barnes; Barnes is back. Momentum is the only signal that marks the borrowed role ending. |

## Surfaces

- `courtside momentum` (our roster) or `courtside momentum NAME...` (anyone with saved box lines); `--json`.
  Read-only. It copies the few tables it reads into memory (one short query each) and closes the app database
  before computing: the database uses rollback-journal mode, where a long reader blocks every writer.
- Live inputs come from saved ESPN finals (`breakout_games`), which carry no team or score: each event's two
  teams come from players' latest captured team, and players without one take the event team they share with
  most of their other events. Margins are the teams' summed points. A DNP is the coach's decision when the
  newest saved injury feed before its tip does not list him (feeds start 2026-11-03; earlier DNPs count as
  absences). Last season's priors are frozen in the model file.

## Prospective score

The pundit-watch job freezes every player with box lines once per ET day after role (`momentum.run`, table
`momentum_runs`, append only). `momentum.scorecard` grades each freeze after 14 days: FPTS per team game
(zeros for missed games) against the frozen base, form and momentum values, mean residual per label and the
three RMSEs. **Judge 2027-01-31.** A pass is evidence for the owner, not a switch (docs/strategy.md). The job
change touches no lineup, schedule or transaction lane, and ops-sim does not replay pundit-watch, so no
simulator scenario applies.

## Recommendation for the planner (owner's call)

- **Do not price momentum into decisions yet.** Its accuracy gain (−0.10 RMSE) is a fifth of what a
  forecast change should earn, on reused data. Its label calibration is the useful part.
- **If role-v1.1 needs a trajectory, take momentum's two strongest parts instead of raw minutes**: close-game
  minutes (not last-5 minutes) and teammate back. Coach's DNPs mark the persistent shrinks.
- **Read "shrinking" as −2 FPTS per team game with a 40% chance he beats his baseline**, never as a reason on
  its own to drop. A shrinking label driven by availability says nothing about role. Among healthy shrinkers,
  momentum's bottom third is where the decline is real (−2.5); its top third rebounds (+1.3, post hoc).
- Streams: momentum ranks the proxy pool +1.3 per pick above heat5; that is a candidate for form-rank-v1's
  successor, tested prospectively on the real pool, not a planner input now.

## Not built

- Lineup-based features (who closes games, stints, on-court share with the top players). The NBA play-by-play
  archive has on-court players, but its ids need a historical NBA→ESPN crosswalk and nothing collects lineups
  live; close-game minutes stand in for "who closes".
- ESPN or news return dates for teammates: no history to fit them on.
- Trailing coach's DNPs are treated as "out" by the availability control (Poole on Nov 8). Splitting them is a
  new variant, not a tune.
