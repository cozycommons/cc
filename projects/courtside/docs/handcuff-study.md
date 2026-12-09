# Handcuff study, 2026-11-12

**Verdict: fail. Do not price contingent roles.** No handcuff policy came within 5 points a week of a
streaming spot in either fold; in the past fold every policy loses to streaming with an interval that
excludes zero. Even the upper bound, which assumes we always lose the add race after the news, falls
short. Nothing changes at runtime, and no tag is proposed.

Script: [scripts/handcuff_study.py](../scripts/handcuff_study.py). Result:
[research/handcuff/handcuff-study-2026-11-12.json](../research/handcuff/handcuff-study-2026-11-12.json)
(every decision, race event and plan day). Research only: no forecast, lineup, autopilot, acceptance or
publish path reads either.

## Question

Owner, 2026-11-12: "do we want to price that in? Is that an important part of fantasy league? How can
we figure that out from the data?" League Winner Sports flagged Sandro Mamukelashvili at 06:30 PT;
"Team 1" added him 3.4 h later. Hoop Snacks' reason: "if Doncic or Reaves miss time." Today we price
only absences already underway (the [flier rule](playbook.md)).

Hypothesis: holding a handcuff beats streaming that spot only when
uplift × P(absence in horizon) × P(we lose the add race) exceeds the stream slot's value.

**Bar (fixed before the run):** the best policy beats the stream slot by ≥ 5 points per roster-spot-week,
with a 95% interval excluding zero, in both the past fold and the current fold. At most four policies;
nothing tuned on either fold.

## Data

All local, read-only, no network.

| Piece | Source | Coverage |
| --- | --- | --- |
| Box lines | SportsDataverse `player_box` 2022–2026 and the archived `player_box_2027` | 2021-22 to 2026-11-11, regular season |
| Fantasy points | League scoring saved by breakouts (PTS+REB+2AST+4STL+4BLK−2TO+2FGM−FGA+FTM−FTA+3PM) | |
| Absence risk | games-missed-v2.1 `estimate()` on the packaged history, seasons before the target only | not retuned |
| Add race | `injury_feed_snapshots` (every 30 min since 2026-11-03) × `league_activity` | 42 events |
| Stream slot | `next_week_plans` curve (gain by flex slots), 667 fresh full-week plans | 2026-11-07..12 |

## Method

Weekly walk-forward. Each Monday, using only data before it:

- **Starter:** ≥ 28 min over his last 10 played games, ≥ 3 games for his current team this season, and
  he played the team's last game (healthy now, so the role is contingent).
- **Backup:** a current teammate outside the top 156 by FPTS per game over his last 20 played games
  (12 teams × 13 active slots: a free-agent proxy), with ≥ 5 shared games with the starter playing.
- **Uplift:** backup FPTS per team game (0 when he did not play) with the starter out minus with him in,
  this season and last. Shrunk with 10 pseudo-games toward a role prior: pooled uplift by backup
  position (G/F/C), same position as the starter or not, and minutes bucket, from the three prior seasons.
- **Absence:** per-game miss probability = 1 − games-missed-v2.1 share. Expected value per week =
  uplift × P(miss) × team games that week.
- **Outcome:** for each held pair, every absence spell of that starter that begins in the week, credited
  through the spell (capped 14 days past Sunday): backup FPTS minus his ex-ante baseline, per game.
  Game weights come from the race: game one counts `p_lose + (1 − p_lose) × p_late`, later games `p_lose`.
  The upper bound sets both to 1. The hold costs one stream-slot week, plus `p_lose` × slot value for
  any tail days held.
- **Net per roster-spot-week** = that value − the stream slot. Interval: 2,000 bootstrap draws over
  team-season clusters, with the stream slot redrawn from its plan days in each draw.

Policies (frozen, four):

| Policy | Rule |
| --- | --- |
| `ev` | Top pairs by expected value, one backup per starter |
| `ev-min8` | `ev`, shrunk uplift ≥ 8 FPTS/game |
| `risk` | Top starters by miss probability, each one's highest-uplift backup |
| `recent-miss` | `ev`, starters who missed a team game in the last 21 days and are back |

K = 1..3 handcuffs is the reporting dimension, not extra candidates.

Folds: **past** = 2023-24, 2024-25, 2025-26 (72 decision weeks). **Current** = 2026-27, the two
complete weeks with outcomes (Oct 26, Nov 2); boxes end Nov 11, so the Nov 9 week is excluded.

## Results

### Stream slot (baseline)

The planner's curve prices the same week with one fewer flex slot. The marginal slot is worth
**+24.7 points/week, 95% [+7.0, +43.1]**, six plan days (n = 667 plans):

| Plan day | Nov 7 | Nov 8 | Nov 9 | Nov 10 | Nov 11 | Nov 12 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Marginal slot | 28.9 | 61.3 | 47.3 | 12.4 | 1.2 | −3.0 |
| Average slot (gain ÷ slots) | 28.9 | 61.3 | 52.3 | 31.3 | 19.6 | 23.9 |

Per add: mean +16.8, median +19.3 (2,328 plan steps). The second flex slot is worth little in the
last three days' plans; see Limits.

### Uplift

A backup gains on average about +3 FPTS per game when a 28-minute teammate sits. Past fold, 9,863
distinct pairs (8,065 with any starter-out games):

| Decile | 10% | 30% | 50% | 70% | 90% |
| --- | ---: | ---: | ---: | ---: | ---: |
| Shrunk uplift (FPTS/game) | −0.6 | +1.4 | +2.1 | +3.2 | +5.6 |
| Raw uplift | −4.8 | −0.6 | +1.3 | +4.5 | +10.4 |
| Starter-out games behind it | 0 | 2 | 6 | 13 | 28 |

Ex-ante uplift does rank backups. Realized excess per starter-out game by predicted tercile:

| Predicted tercile | Predicted | Realized | Games |
| --- | ---: | ---: | ---: |
| Low | +0.1 | +2.0 | 12,365 |
| Middle | +2.4 | +3.1 | 12,367 |
| High | +5.4 | +4.4 | 12,418 |

Starters' per-game miss probability (v2.1): median 0.21, 90th percentile 0.27.

### Add race (this season)

42 starter Out events (≥ 28 min) first seen in our feed, Nov 3–12, against rival adds of any teammate
from 48 h before to 72 h after:

| Rival teammate add | Events |
| --- | ---: |
| Within 0.5 / 2 / 6 h after the news | 0 / 0 / 0 |
| Within 24 / 72 h after | 2 / 5 |
| In the 48 h before the news | 9 |
| None in the window | 28 |

Rivals do not chase injury news quickly here. `p_lose` = 9/42 = **0.21** counts the pre-news adds as
lost races, which is generous to holding: most were ordinary streams, and any teammate counts, not the
handcuff. `p_late` = 7/38 = **0.18** of Out news first appeared after that day's roster lock (first tip),
so a reactive add misses game one.

### Net per roster-spot-week

Gross = points the hold earns; net = gross − stream slot. Brackets are 95% intervals; n is spot-weeks
(team-season clusters).

**Past fold**

| Policy | n | Gross | Net (race-adjusted) | Gross, upper | Net, upper bound |
| --- | --- | ---: | ---: | ---: | ---: |
| ev K1 | 72 (27) | 2.0 | −23.4 [−42.3, −5.3] | 7.6 | −20.4 [−41.6, +0.1] |
| ev K2 | 144 (40) | 1.9 | −23.3 [−44.3, −4.4] | 6.6 | −20.3 [−42.7, +0.4] |
| ev K3 | 216 (52) | 2.1 | −23.1 [−41.9, −5.6] | 7.4 | −19.7 [−40.0, −0.5] |
| ev-min8 K1 | 72 (27) | 2.0 | −23.4 [−42.4, −5.1] | 7.6 | −20.4 [−41.6, +0.1] |
| ev-min8 K2 | 144 (39) | 2.0 | −23.2 [−43.3, −4.5] | 7.2 | −19.8 [−42.1, +0.6] |
| ev-min8 K3 | 216 (52) | 2.0 | −23.2 [−42.1, −5.9] | 7.2 | −20.0 [−40.5, −1.1] |
| risk K1 | 72 (15) | 1.7 | −23.8 [−42.8, −5.5] | 6.8 | −21.7 [−44.1, −0.1] |
| risk K2 | 144 (24) | 1.8 | −23.6 [−43.4, −5.2] | 6.6 | −21.3 [−43.4, −0.9] |
| risk K3 | 216 (27) | 2.0 | −23.4 [−42.3, −5.2] | 7.1 | −20.7 [−41.4, −0.7] |
| recent-miss K1 | 69 (38) | 3.2 | −22.2 [−42.5, −3.9] | 11.0 | −16.7 [−40.3, +4.5] |
| recent-miss K2 | 138 (53) | 1.8 | −23.5 [−42.7, −5.1] | 6.0 | −21.5 [−42.6, −0.8] |
| recent-miss K3 | 206 (63) | 2.1 | −23.2 [−42.7, −5.1] | 7.3 | −20.2 [−42.0, −0.2] |

**Current fold** (two weeks; descriptive, the intervals are mostly the stream slot's own spread)

| Policy | n | Gross | Net (race-adjusted) | Gross, upper | Net, upper bound |
| --- | --- | ---: | ---: | ---: | ---: |
| ev / ev-min8 K1 | 2 (1) | 3.9 | −20.8 [−39.2, −2.9] | 10.8 | −13.9 [−32.3, +3.9] |
| ev / ev-min8 K3 | 6 (3) | 1.0 | −23.7 [−43.5, −6.6] | 2.8 | −21.9 [−43.4, −4.6] |
| risk K1 | 2 (2) | −2.2 | −27.2 [−45.9, −8.5] | −8.2 | −34.7 [−56.6, −11.7] |
| recent-miss K1 | 1 (1) | 12.5 | −12.2 [−30.6, +5.7] | 34.7 | +10.0 [−8.4, +27.9] |
| recent-miss K3 | 3 (3) | 7.5 | −17.2 [−37.1, +1.3] | 20.8 | −3.9 [−30.8, +20.4] |

Why it fails: the top `ev` handcuff has a shrunk uplift of +12 FPTS/game and a starter who misses 28%
of games, but a new absence starts in only 21 of 72 held weeks (0.9 spell games per held week). When
one does, the hold is worth about +26 that week, roughly one stream slot; the other 70% of weeks it
earns nothing. The race then removes most of what is left: with rivals slow after news, we can usually
add the backup after the absence is known, which is what the flier rule already does.

Sensitivity, not the bar (`weak_slot` in the JSON): against the weakest slot, the last three plan days'
marginal mean (+3.5/week, two flex slots), the past fold is break-even, not a win:

| Past fold vs weak slot | Race-adjusted net | Upper-bound net |
| --- | ---: | ---: |
| ev K1 | −1.6 [−10.8, +5.0] | +3.6 [−6.9, +12.7] |
| recent-miss K1 (best) | −0.5 [−9.3, +6.2] | +7.0 [−3.8, +17.0] |
| every other policy and K | −1.9 to −1.5 | +2.1 to +3.6 |

Every interval includes zero, so the past fold fails the bar under either baseline. In the current fold
`recent-miss` K1 reaches +8.9 [+0.0, +15.4] against the weak slot, but that is one spot-week (n = 1).
Practical reading: when the roster's last flex slot is idle, holding a handcuff costs about nothing; it
still does not earn enough to price.

### Worked example: Mamukelashvili

Lakers (ESPN team 13). Team 2 added him 2026-10-20 and dropped him 2026-11-02; Team 1 added him
2026-11-12 17:52 UTC (09:52 PT). At that moment our feed listed Doncic (ankle), Reaves (heel), Sexton
and Grimes as Day-To-Day; none was Out.

Ex ante (data through Nov 11, the Nov 12 decision):

| Starter | With-starter base | Starter-out games | Raw uplift | Shrunk | P(miss) | EV/team game | Rank of 848 pairs |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Austin Reaves | 21.0 | 1 (Nov 9: 51) | +30.0 | +6.0 | 0.22 | +1.35 | 87 |
| Walker Kessler | 23.3 | 0 | — | +3.6 (prior) | 0.34 | +1.23 | 105 |
| Luka Doncic | 23.9 | 2 (Oct 28: 32, Nov 8: 8) | −3.9 | +2.4 | 0.24 | +0.58 | 435 |

So the study's own best case for him is about +4.7 a week at 3.5 games, a fifth of a stream slot. He
already scored 21 FPTS per game with the starters in, so he was a playable streamer on his own; the
contingent part is small. His last two games (51 and 38) came with Reaves out on Nov 9. **His
production after the add is not observable yet**: box data ends 2026-11-11.

## Limits

- **Current fold is tiny.** Two decision weeks, one to six spot-weeks per policy. It cannot confirm
  anything; the bar fails on the past fold alone.
- **Stream slot is six plan days, one owner's roster.** The marginal value swings from 61 to −3
  (beam noise and the move from one to two flex slots). Its interval drives the width of every net
  interval. The average-slot view (+36) would make handcuffs look worse.
- **Generous to handcuffs** in four ways: the held backup's baseline is assumed equal to the incumbent a
  stream replaces (his base is ~10–20 FPTS/game, a roster bottom is ~20); no add is charged for
  rotating handcuffs weekly; `p_lose` counts any teammate's pre-news add as a lost race; every held
  backup is assumed to start whenever he plays.
- **Free-agent proxy.** League rosters saved on 2026-11-10 show 1 of 15 current-fold picks rostered
  (Matisse Thybulle). Past seasons have no league rosters; the rank cut is the only filter.
- **Race data** is 10 days of one league's feed. The NBA's official reports could extend `p_late` to
  past seasons; not done.
- Spells and uplift come from box presence: a game in a player's team tenure with no played line is an
  absence, whatever the cause. Overlapping absences of other teammates are not separated.
- Nothing here measures the playoff or title value of a hold, only points per week.

## Next step

None proposed. The bar failed, so no unproven tag. If the owner wants to revisit, the cheapest
evidence is the flier rule's own scores from 2026-11-22: they price the reactive path this study says
is enough.
