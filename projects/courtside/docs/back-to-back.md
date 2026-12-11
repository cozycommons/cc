# Back-to-backs (b2b-study-v1)

Owner, 2026-11-06: "back to back days is interesting… consider that scheduling when doing
streams." The question: does a player sit more, or play fewer minutes, on the second night of a
back-to-back?

## Study

`scripts/back_to_back_study.py` is offline and read-only (SQLite `mode=ro`). Rows are settled box
lines (`breakout_games`), joined to their event's two teams (nbastats `games`) and the cached season
schedule (`season_schedules`). A player's team is the one team present in every one of his events;
one-game and ambiguous players drop. A game is a **second night** when that team also played the
previous Pacific date. Only games after a game the player played count, on both sides, so an injury
absence never reads as rest.

- `dnp_rate`: share of those games he did not play.
- `minutes_delta`: minutes minus his own mean in his other played games (played games only).
- Diffs are second night minus other games; `ci95` is a 2,000-draw bootstrap that resamples players.
- Role is the player's mean played minutes; tier is his mean fantasy points (league scoring).
- Age: radar cards carry `age` 0 (ESPN's read has no birth date), so ages come from the SportsDataverse
  advanced-stats parquet, joined on the name. About half the rows match.

```sh
cd ~/.local/share/courtside/nba-stats
duckdb -no-agent -csv -c "select player_name as name, max(age) as age from 'dataverse/player_stats_advanced_2027@<stamp>.parquet' group by player_name" > /tmp/ages.csv
cd ~/repos/courtside && .venv/bin/python -I scripts/back_to_back_study.py --ages /tmp/ages.csv
```

## Result, 2026-11-06 (games Oct 22 to Nov 5)

| Group | 2nd-night games (players) | DNP 2nd night | DNP other | DNP diff (95%) | Minutes diff (95%) |
|---|---|---|---|---|---|
| All | 446 (328) | 15.0% | 8.3% | +6.7 pts (+3.1, +10.4) | +1.9 (+1.1, +2.7) |
| Bench, under 20 min | 190 (151) | 30.0% | 18.7% | +11.3 (+4.3, +18.5) | +3.1 (+1.5, +4.6) |
| Rotation, 20-30 min | 149 (102) | 3.4% | 1.4% | +1.9 (-0.8, +5.2) | +1.4 (+0.1, +2.7) |
| Heavy, 30+ min | 107 (75) | 4.7% | 0.2% | +4.5 (+0.7, +8.6) | +0.9 (-0.2, +2.0) |
| Under 20 FPTS/g | 234 (179) | 24.4% | 15.6% | +8.7 (+3.0, +14.5) | +2.9 (+1.7, +4.2) |
| 20-35 FPTS/g | 151 (106) | 4.6% | 0.6% | +4.1 (+1.1, +7.4) | +1.2 (-0.1, +2.4) |
| 35+ FPTS/g | 58 (41) | 1.7% | 0.8% | +1.0 (-1.6, +5.4) | +0.2 (-1.0, +1.5) |
| Age 32+ | 31 (23) | 25.8% | 8.4% | +17.4 (+2.9, +32.4) | -1.0 (-3.9, +2.0) |
| Age 30-31 | 19 (14) | 31.6% | 9.1% | +22.5 (+0.3, +44.5) | +1.8 (-1.9, +5.6) |
| Age under 30 | 151 (109) | 9.9% | 6.2% | +3.8 (-1.2, +9.1) | +1.7 (+0.4, +3.0) |

Skipped: 475 games after a DNP, 41 with no single team.

What it says, with its limits:

- Second nights do carry more DNPs: about +7 points overall, clear of zero. For the streaming pool's
  typical player (20-35 FPTS, 20-30+ minutes) it is a few points on a low base, 1-5% sit rate.
- Age looks like the real driver: 30+ players sat about a quarter of second nights against 8-9% of
  other games. Only 50 second-night games across 37 players, so the intervals are wide.
- Minutes go **up** on second nights for those who play, about +2. I read this as rotation backfill
  (someone else rests, survivors play more) plus early-season minutes ramps, not as rest being free.
  Hypothesis, untested.
- Two weeks of one season. Nothing here separates rest from short injuries that started on the
  second night, and late-season rest (playoff seeding, load management) is not in the sample.

## Display only

Moves marks second nights without pricing them: `/api/simulation` adds `back_to_back` (per matchup
day, teams that also played the day before; a day whose previous day is not cached is left out as
unknown). The plan cards' day dots show ◐ under a day an add plays a second night, the plan rows
read `3 g · 1 b2b`, the step sheet's game table uses ◐ for those games, Who's out there tags the
player `B2B Sa` (in the row's tags, never the inline mark), and the Games axis detail adds `· N b2b`.

## Rest-risk shadow

Owner requested player-specific rest probabilities on 2026-11-10. [rest-risk-v1](rest-risk.md)
now saves a token-free shadow and annotates whatif and Plan with second-night sit probabilities
and legal-start points at risk. It shares this study's team and Pacific-date definitions, but uses
pregame trailing roles to prevent lookahead. No decision path reads it. Per-date planner scaling
is blocked by the byte-pinned `market.scheduled_day`; the owner switch is deferred under the
handoff's rule 5 fallback. Decision policy's existing dense-schedule rest tag remains unchanged.
