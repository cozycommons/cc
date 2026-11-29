# Playoff path study (playoff-path-study-v1), 2026-11-12

**Short version.** Twelve wins nearly locks a top-4 seed (94%); eleven is a coin flip (58%). From 3-0
that means 9 more wins in the 16 weeks left, a 56% weekly rate, against the 52% season v2.1 projects
for us. Tanking hurts lottery teams' stars and starters in March, and their bench players gain. A
volume edge in a playoff round is real: one extra start is about +32 points, or +3 points of win
probability. **Do not turn the two rotating spots into March holds at any date.** Every hold policy
lowered title odds in both the dev seasons and the 2026 holdout, because streaming keeps beating holding
through the playoff rounds themselves.

Script: [scripts/playoff_path_study.py](../scripts/playoff_path_study.py). Results:
[research/playoff-path/](../research/playoff-path/) (`protocol.json`, `q1-season-v2.json`,
`q2-march.json`, `replays.jsonl.gz`, `replay-summary.json`). Research only: no forecast, lineup,
autopilot, trade gate or publish path reads any of it.

## Questions

Owner, 2026-11-12: "Backtest and figure out how does tanking work and how does volume work and when the
right time is to start holding as we get closer to playoffs. Number of wins to get to top 4."

1. How many wins does a top-4 seed take, and what does that mean for us from 3-0?
2. How do minutes, games and points change in March for tanking, bubble and secure teams, by role?
   When do shutdowns start, and which signals show up in time?
3. How much do games vary in the playoff rounds (Mar 1-14, Mar 15-28), and what is +1 game worth?
4. When should we switch from streaming to holding players for March?

## Data

All local and read-only. No network, no ESPN writes.

| Piece | Source | Coverage |
| --- | --- | --- |
| Our league's forecast | Saved season v2.1 capture (`season_replays`, 2026-11-12 20:06 UTC, matchup 4), re-run from its saved inputs, seed and the 2w+ scale 1.9 | 10,000 trials. The re-run reproduces the saved playoff odds for all 12 teams exactly |
| Box lines | nbastats `clean/box`, regular season | 2021-22 to 2025-26 (seasons 2022-2026) |
| Team standings | Wins summed from the same box scores; conference rank by win share on any date | Same |
| Injury reports | nbastats `clean/injury_reports`, last report per player and game day | Same seasons |
| Ages | `player_stats_advanced` through the clean id map (`research/league_sim/data.load_ages`) | Same |
| League replays | `research/league_sim` (12 teams, this league's rules and scoring, robot opponents that stream) | 5 seasons × 200 replications |

**Missing:**

- **Real league outcomes.** There are no Sleeper datasets under `research/` or anywhere in the repo,
  and this ESPN league has no previous seasons (`season_diagnosis.py` records
  `real_league_has_no_previous_seasons`). Q1 rests on season v2.1 for this league and on the replayed
  robot leagues. No human-league standings check exists.
- The replay's playoff rounds follow 19 weeks from each season's opener, so they land within 3 days
  of Mar 1-28: 2022 Feb 28-Mar 27, 2023 Feb 27-Mar 26, 2024 Mar 4-31, 2025 Mar 3-30, 2026 Mar 2-29.
  Q2 and Q3's schedule tables use the literal dates.

## Q1. Wins for top 4

### Season v2.1, this league (as of 2026-11-12, us 3-0, 16 weeks left)

Wins of the team finishing in each seed, over 10,000 simulated seasons:

| Seed | Mean | 10% | 25% | Median | 75% | 90% |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 3rd | 11.9 | 11 | 11 | 12 | 12 | 13 |
| **4th** | **11.1** | **10** | **11** | **11** | **12** | **12** |
| 5th | 10.4 | 10 | 10 | 10 | 11 | 11 |

Our P(top 4) by our final win total. n is trials; intervals are Wilson intervals on Monte Carlo error
only, not model error:

| Our final wins | n | P(top 4) |
| --- | ---: | ---: |
| 9 | 1,053 | 0% [0, 0.4] |
| 10 | 1,424 | 8.5% [7.2, 10.1] |
| **11** | 1,623 | **58.3% [55.9, 60.7]** |
| **12** | 1,635 | **93.9% [92.6, 94.9]** |
| 13 | 1,294 | 99.8% [99.3, 99.9] |

Every team pooled (120,000 team-seasons) is nearly the same: 10 wins 12.6%, 11 wins 62.9%, 12 wins 95.4%.
Records go in with points-for as the tiebreak, which is why the same total gives a different P(top 4)
for different teams.

**For us:** season v2.1 gives 11.3 expected wins (80% range 8-14) and P(top 4) 56.5%. A 90% chance
takes 12 final wins: **9 of the remaining 16, a 56% weekly win rate.** 13 wins (10 more, 63%) is
essentially certain. v2.1's own projection for us is 8.3 more wins, 52% a week, so we sit right on the
11/12 line.

### Replayed leagues (generic 12-team, 19-week H2H, robot opponents)

1,000 replayed leagues (2022-2026, 200 each; descriptive, every season in-sample):

| Seed | Mean | 10% | Median | 90% |
| --- | ---: | ---: | ---: | ---: |
| 3rd | 12.2 | 11 | 12 | 13 |
| **4th** | **11.3** | **10** | **11** | **12** |
| 5th | 10.6 | 10 | 11 | 12 |

P(top 4) by final wins (12,000 team-seasons): 10 wins 11.5% (n = 1,088), 11 wins 54.0% (n = 1,013),
12 wins 90.5% (n = 878), 13 wins 99.4% (n = 699). Two independent models agree within 5 points.

**Recommendation:** treat **12 wins as the target**: 9-7 or better over the remaining weeks. At 11 it
comes down to points-for, so points still count.

## Q2. Tanking and late-season rest

Player-seasons with at least 10 played games before Feb 19 and no team change after it. n = 1,773 over
5 seasons. Team class comes from conference rank by win share on Feb 19, which is known in time: top
(1-4), mid (5-6), bubble (7-10), lottery (11-15). Roles are from before Feb 19: star = top 30 in FPTS per
game (25+ games), starter = started half of games and averaged 24+ minutes, bench = 12+ minutes. The
denominators are the player's team games from the day he joined that team. Intervals are 95% bootstraps
over team-season clusters. **All Q2 tables are pooled in-sample;** the two walk-forward checks are
marked.

### March against Oct-Feb, by Feb 19 class and role

FPTS per team game, March 1-28 over pre-Feb 19 (1.00 = unchanged; below 1 = fewer points, from missed
games or a smaller role). "Apr" = Mar 29 to the end of the season, after our final.

| Class | Role | n | Played pre | Played Mar | Minutes when played, Mar ratio | FPTS/team game, Mar | FPTS/team game, Apr |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Top 4 | star | 53 | 88% | 79% [73, 85] | 1.01 [0.99, 1.02] | 0.90 [0.82, 0.98] | 0.75 [0.66, 0.84] |
| Top 4 | starter | 157 | 84% | 82% [78, 85] | 0.99 | 0.99 [0.94, 1.03] | 0.86 [0.80, 0.92] |
| Top 4 | bench | 241 | 79% | 74% [71, 78] | 0.99 | 0.94 [0.87, 0.99] | 1.05 [0.98, 1.11] |
| 5-6 | all | 239 | 80% | 74% [70, 77] | 0.99 | 0.93 [0.88, 0.97] | 0.93 [0.87, 0.97] |
| Bubble 7-10 | star | 41 | 81% | 69% [58, 80] | 0.98 | 0.83 [0.69, 0.95] | 0.91 [0.80, 1.03] |
| Bubble 7-10 | starter | 170 | 82% | 78% [73, 84] | 0.99 | 0.99 [0.91, 1.05] | 0.90 [0.82, 0.97] |
| Bubble 7-10 | bench | 267 | 74% | 68% [64, 73] | 1.00 | 0.95 [0.88, 1.02] | 0.95 [0.89, 1.01] |
| **Lottery 11-15** | **star** | 27 | 79% | **55% [42, 72]** | 0.99 | **0.67 [0.51, 0.86]** | **0.37 [0.18, 0.62]** |
| **Lottery 11-15** | **starter** | 221 | 81% | **65% [59, 71]** | 0.99 | **0.83 [0.76, 0.89]** | **0.55 [0.47, 0.64]** |
| **Lottery 11-15** | **bench** | 357 | 71% | 63% [59, 67] | **1.16 [1.12, 1.20]** | **1.07 [1.01, 1.13]** | 1.09 [0.99, 1.18] |

Everyone loses a little by March (0.93 for top-4 teams overall) because a sample selected on playing
through Feb 19 then picks up injuries. Against that baseline, lottery teams' stars and starters lose
about a third and a sixth of their output in March, almost all of it in **missed games, not minutes**:
when they play, their minutes are unchanged (0.99). Lottery bench players get **16% more minutes** and
7% more points. The real collapse comes in April (stars 0.37, starters 0.55), which **falls after our
final**. Using the end-of-season class instead of the Feb 19 class gives nearly the same table (in the
JSON as `final_cls`), so Feb 19 standing is an adequate early signal.

### Young against veteran, lottery teams (all roles)

| Age | n | Played pre | Played Mar | Minutes when played, Mar | FPTS/team game, Mar | Apr | Rose ≥ 5 FPTS/team game |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| ≤ 23 | 235 | 77% | 73% [69, 76] | **1.10 [1.07, 1.13]** | **1.04 [0.98, 1.11]** | 0.93 | 34% [29, 41] |
| 24-29 | 266 | 74% | 61% [56, 65] | 1.00 | 0.84 [0.78, 0.90] | 0.65 | 24% [20, 30] |
| ≥ 30 | 104 | 74% | **50% [43, 59]** | 0.98 | **0.69 [0.60, 0.79]** | 0.54 | 18% [12, 27] |

On a lottery team, a young player keeps his output and gains minutes, while a veteran misses half of
March's games and loses about 30% of his points.

### Shutdowns

Core players (stars and starters who played ≥ 60% before Feb 19, n = 694). A shutdown means his last
game came with 5 or more team games left.

- 124 shutdowns, **17.9% [15.2, 20.9]** of core players. By Feb 19 class: top 4 4.7% (9/192),
  5-6 5.1% (5/99), bubble 11.3% (21/186), **lottery 41.0% (89/217) [34.7, 47.7]**.
- Timing of the last game: 22% [15, 30] before Mar 1, **75% [67, 82] before Mar 28**, median Mar 18
  (10th percentile Feb 11, 90th Apr 1). Counts by week from Feb 1 rise steadily, from 3 in the week of
  Feb 1 to 29 in the week of Mar 29.
- The injury report lists 118 of 124 as injuries and only 6 as "Rest". **The report cannot separate a
  tank shutdown from a real injury**; teams list a body part.

### Signals that arrive by Mar 1

Outcome: a core player plays under half of his team's Mar 1-28 games. Base rate 15.0% (104/694).

| Signal on Mar 1 | With: rate (n) | Without |
| --- | ---: | ---: |
| **Missed his team's last 3 games** | **60.3% [48.0, 71.5] (63)** | 10.5% (631) |
| Veteran (30+) on a lottery team | 31.4% [18.6, 48.0] (35) | 14.1% |
| Team in the lottery on Feb 19 | 24.0% [18.8, 30.1] (217) | 10.9% |
| "Rest" or "Injury Management" Out listing Feb 1-28 | 22.9% [12.1, 39.0] (35) | 14.6% |
| Veteran (30+), any team | 12.7% (189) | 15.8% |
| Team top 4 on Feb 19 | 9.4% (192) | 17.1% |

**Walk-forward (held out):** a rate table on (missed last 3, Feb rest listing, lottery), fitted on
earlier seasons and shrunk 10 games toward the base rate, beats the base rate on every held-out season.
Brier scores: 2024 0.127 against 0.154 (n = 142), 2025 0.130 against 0.133 (n = 140), 2026 0.121
against 0.143 (n = 134).

**March factor (used by Q4), walk-forward:** a shrunk ratio by (Feb 19 class × age group) fitted on
earlier seasons. Per-player MAE of March FPTS per team game, factor against flat: 2023 6.92 against
6.86, 2024 7.56 against 7.49 (worse, with one and two training seasons), 2025 7.86 against 8.01, 2026
7.91 against 8.23 (better). It helps only once three seasons of history are behind it.

**Recommendation:** in March, discount **stars and starters on teams outside the play-in on Feb 19**,
veterans most, and prefer young rotation players on those same teams. The strongest single flag is
**"missed his last 3 games going into March"** (60% lose the month). A "Rest" designation is too rare
to rely on. Shutdowns mostly begin mid-to-late March, so a February read covers only some of the risk.

## Q3. Volume in the playoff rounds

### NBA schedule (literal windows, 30 teams × 5 seasons)

| Window | Games per team, range | Mean per season |
| --- | --- | --- |
| Mar 1-14 | 5-9 | 6.9-7.3 |
| Mar 15-28 | 4-8 | 6.7-7.1 |
| Mar 1-28 | 12-16 | 13.6-14.3 |

The full per-season counts are in `q2-march.json` → `schedule`. In every season, teams' March 1-28 game counts
differ by 3 or 4 games (12 to 16 at the extremes).

### A 10-starter roster (replayed leagues, every team, both rounds)

19,200 team-rounds (1,000 leagues × 12 teams × 2 rounds, rosters drafted and streamed by the
replay's market policy; descriptive, in-sample):

| Per 2-week round | 10% | Median | 90% |
| --- | ---: | ---: | ---: |
| Credited starts (a starter who played) | 70 | 80 | 88 |
| Points | 2,149 | 2,568 | 2,964 |
| Points per credited start | 28.7 | 32.2 | 35.8 |

- **Volume explains about half of a round's spread.** In log points, credited starts carry 54% of the
  variance (0.0087 of 0.0162) and points per start 46% (0.0074). R² of points on starts = 0.53. Slope =
  **31.8 points per credited start.**
- A playoff matchup's 2-week margin has SD 430 points (2,400 replayed playoff matchups). In an even
  matchup, **+1 start ≈ +32 points ≈ +3.0 points of win probability**, +2 starts ≈ +6.0, +3 starts
  ≈ +8.9.
- An extra NBA game counts only when a lineup slot is open. A held player's 16th March game adds
  nothing on a day his slot is already full. That is why credited starts, not team games, is the unit.

**Recommendation:** volume is worth chasing in the playoff rounds: 3 extra starts move a coin-flip
semifinal to about 59/41. Get it the way the regular season does, by streaming the open slots day by
day (14 adds per round). Before the Feb 19 deadline, use the March game counts (12-16) as a
tiebreaker in core trades.

## Q4. When to start holding for March

### Method (registered before scoring, [protocol.json](../research/playoff-path/protocol.json), commit 3a6dcd1)

Replayed leagues with this league's rules. The eleven opponents and our team before its switch run
league-sim's stream policy, which streams the two lowest rest-of-season spots. From the switch date on,
our two rotating spots become **playoff holds**:

- **Hold value** = shrunk ppg × min(1, availability) × team games in the two playoff rounds × the
  March factor (Q2, fitted on earlier seasons only; 2022 uses 1.0).
- For each rotating spot, the best free agent by hold value replaces the incumbent if it beats it by 10
  points; otherwise the incumbent is pinned.
- A pin is released and refilled after 4 straight missed team games. This charges for churn.
- Pinned spots are never streamed. With both spots pinned, the team stops streaming, playoff rounds
  included.

Five policies, all on the same draws (common random numbers). The switch is set relative to the first
playoff day, as Feb 19 is to Mar 1: **never**, **deadline** (10 days before), and 2, 4 and 8 weeks
earlier (24, 38 and 66 days). Dev = 2022-2025 (4 seasons × 200); holdout = 2026 (200), scored once
after dev, with nothing changed. Decision rule: a policy beats never only if its dev paired title
difference excludes 0 and the holdout agrees.

### Historical churn (how a hold survives to March)

Share of players who, on the anchor date, had played ≥ 10 games and 7 of their team's last 10, and who
then played ≥ 70% of Mar 1-28 games at ≥ 85% of their pre-anchor FPTS per game. Mean of five seasons ±
t half-width, 120 or 80 players per season:

| Anchor | Top 120 (core) | Rank 121-200 (streaming tier) |
| --- | ---: | ---: |
| Nov 15 | 49% ± 4 | 48% ± 6 |
| Jan 15 | 57% ± 4 | 48% ± 7 |
| Feb 19 | 67% ± 9 | 60% ± 6 |

**A November hold is a coin flip to still be healthy and in role in March.** In the replays, the
8-week policy released 0.5 to 5.6 pins per season to injuries.

### Results

Δ is the paired difference against never in the same replication. Dev = mean of 4 season values ± t
(3 df). Holdout = ± 1.96 SE over 200 replications; the title column is a Wilson interval.

| Policy | Dev P(top 4) | Dev P(title) | Dev Δ title | Dev Δ top 4 | Dev Δ wins | Dev Δ playoff-round points | Holdout P(title) | Holdout Δ title |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **never** | **32.1%** | **6.9%** | — | — | — | — | **6.0% [3.5, 10.2]** | — |
| deadline | 29.5% | 3.8% | −3.1 ± 1.8 pp | −2.6 ± 2.3 | −0.14 ± 0.09 | −404 ± 86 | 1.0% [0.3, 3.6] | −5.0 ± 3.0 pp |
| deadline − 2 wk | 26.1% | 3.3% | −3.6 ± 1.8 pp | −6.0 ± 2.5 | −0.44 ± 0.13 | −420 ± 120 | 0.5% [0.1, 2.8] | −5.5 ± 3.2 pp |
| deadline − 4 wk | 22.9% | 2.1% | −4.8 ± 1.7 pp | −9.2 ± 5.1 | −0.72 ± 0.39 | −476 ± 141 | 2.0% [0.8, 5.0] | −4.0 ± 3.4 pp |
| deadline − 8 wk | 17.0% | 1.8% | −5.1 ± 2.0 pp | −15.1 ± 3.2 | −1.48 ± 0.24 | −505 ± 100 | 2.0% [0.8, 5.0] | −4.0 ± 3.4 pp |

Pooled dev P(title), n = 800 each: never 6.9% [5.3, 8.8], deadline 3.8% [2.6, 5.3], −8 weeks 1.8%
[1.0, 2.9]. P(title | top 4) falls from 0.18-0.25 (never, by season) to 0.07-0.14 under every hold
policy.

**Every hold policy is worse, and the holdout agrees.** The deadline switch costs almost nothing in the
regular season (−0.14 wins), so its loss comes from the playoff rounds: about −400 points over the four
playoff weeks, roughly 100 a week, the value of two streamed spots at 7 adds a week. An earlier switch
also gives up regular-season wins (−1.5 at 8 weeks) and seeding. No start date wins.

**Recommendation: never.** Keep streaming the two rotating spots through the regular season and both
playoff rounds. If anything changes for March, change the 11-player core before the Feb 19 trade
deadline: favor March volume (12-16 games) and steer clear of lottery-team veterans (Q2). That core move
was not simulated here.

## Owner summary

| Question | Answer | Do this |
| --- | --- | --- |
| Wins for top 4 | 4th seed median 11 (10-12). 11 wins → 58%, 12 → 94%, 13 → ~100% (season v2.1, 10,000 trials; replays agree within 5 pts) | Target 12 wins: 9 of the remaining 16 (56% a week; v2.1 projects 52%) |
| Tanking | Lottery stars ×0.67 and starters ×0.83 in March points per team game, from missed games. Lottery bench ×1.07 with +16% minutes. Shutdown rate 41% on lottery teams against 5% on top-4 teams. Median shutdown Mar 18 | In March, discount lottery-team stars, starters and veterans. Flag anyone who missed his last 3 games going into Mar 1 (60% lose March) |
| Volume | A round's starts run 70-88. +1 start ≈ +32 pts ≈ +3 pp win probability in an even playoff matchup | Keep streaming in the playoff rounds. Use the March game count as a tiebreaker in deadline trades |
| When to hold | Every hold start date lowers P(title): dev 6.9% → 3.8% (deadline) down to 1.8% (8 weeks early). Holdout 6.0% → 0.5-2.0% | Never convert the rotating spots into March holds |

## Limits

- **No real-league outcomes.** No Sleeper data exists in the repo, and this league has no past seasons.
  Q1's distribution comes from season v2.1 (one capture, Monte Carlo intervals only, model error not
  included) and robot leagues.
- **Robot opponents.** The replays have no trades, no IR slot, approximate positions and identical
  streaming opponents (see [league-sim.md](league-sim.md#known-limits-up-front)). Real rivals who stream
  less make streaming worth more and holding cost less. The sign of Q4 should hold; its size may not.
- **Q4 tested one kind of holding**: both rotating spots, pinned with no streaming around them. It did
  not test holding one spot, changing core players for March, or trades. Its hold value uses the March
  factor, which helped on only two of four held-out seasons.
- **Q4 dev is 4 seasons** (2022 with a neutral factor, since 2020 and 2021 had no normal March). The
  2026 holdout is the same season league-sim used as its holdout, for a different question.
- **Q2 is pooled in-sample** apart from the two walk-forward checks. The class cut is conference rank
  only. Roles and stars come from per-game production, not ESPN's ranks. Deadline movers are excluded.
  Injury reports cannot tell a tank shutdown from an injury.
- **Q3's "+1 start"** is the average start (32 points). A marginal streamed start is probably worth a
  little less. The win-probability conversion assumes an even matchup.
