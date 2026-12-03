# Absence v1

`backend/courtside/absence.py`, version `absence-v1`. Owner, 2026-11-13: "Ok go". The trigger was Dejounte
Murray: ESPN's feed said OUT, ankle, back Nov 20, while he had asked for a trade and was away from the team.
The official NBA injury report had listed him Out for "Personal Reasons" on 2026-11-02, but that store was
research only and nothing read it.

**Unproven and display only.** No forecast, lineup, gate, autopilot, keep-cost or publish path reads a
record. `publish.py` loads none of it (publish-privacy list in `tests/test_boundaries.py`). Promotion into
keep cost is the owner's call.

## Step 1: the severity study (failed its bar)

Preregistered in [research/absence/protocol.json](../research/absence/protocol.json) before any outcome was
computed. Runner: `scripts/absence_study.py`; results: `research/absence/results.json`.

- **Unit:** one absence spell of a rotation player (minutes in 3 of his team's last 5 games), from the first
  Out listing in `injury_intervals` to his next played game; outcome games missed, capped at 30.
- **Model:** an empirical games-missed distribution per diagnosis group (body part and injury type parsed
  from the reason, or a non-injury category), shrunk toward its parent with 10 pseudo-spells. Median,
  quartiles and P(back within 7 and 14 days).
- **Selection** on training data only (fit 2020–22, validate 2023): diagnosis only (M1) 2.156 games MAE,
  plus age band 2.147, plus position 2.167. Neither add-on cleared the 0.10-game rule, so M1.
- **Bar:** pooled 2024–25 MAE gap ≤ −0.50 games with 95% upper bound < 0, Brier(P back 14d) upper bound < 0,
  and a negative MAE gap in 2024 and in 2025 separately.

Held-out 2024–25, look 1, **reused split** (the 2026-11-08 severity-word study had already inspected
official-report spells by injury word for 2022–26), 2,418 spells, 466 players, player-cluster bootstrap:

| Metric | absence-v1 | Pooled | Gap [95%] | Bar |
| --- | --- | --- | --- | --- |
| MAE games missed | 2.43 | 2.65 | −0.22 [−0.27, −0.17] | ≤ −0.50: **miss** |
| Brier P(back 14d) | .109 | .123 | −.013 [−.017, −.010] | upper < 0: pass |
| Brier P(back 7d) | .183 | .205 | −.021 [−.026, −.017] | reported |
| MAE 2024 / 2025 | | | −0.17 / −0.26 | both < 0: pass |

**Verdict: fail.** Diagnosis helps, reliably but by a fifth of a game: most in-season spells are one to
three games whatever the reason (pooled median 2). The rotation rule also drops season-opening absences,
so long surgeries are rare in the sample (knee surgery has one spell). The severity line therefore does
not ship. The prior is still built (`absence_prior.json`, fit on 2020–26), frozen with every record and
graded prospectively, so later evidence exists if the owner wants to revisit it. `PRIOR_SHOWN = False`.

**Non-injury absences (registered secondary, descriptive).** Rotation players listed Out for Personal
Reasons or Not With Team were no longer out than injured players (Gc 3.87 vs 3.95, gap −0.08
[−1.51, +1.64], n 87), but were traded within 60 days far more often: **23% vs 3.9%, +19 pp [+11, +28]** on
2024–25, and 20% vs 3.8% (+16 pp [+10, +23]) on 2020–23. That is the early warning's basis: the reason
category says "trade or exit risk", not "long absence".

**ESPN baseline (a).** Since the ESPN feed archive began (2026-11-03), 26 spells with an ESPN return date have
ended: ESPN's date missed by 0.58 games, the prior by 0.42. Thirty more are unreturned. Too thin to mean
anything; recorded as descriptive.

## Step 2: live records

`courtside absence [--run] [--json]`; the pundit-watch job runs it every 30 minutes, 07:00–23:00 Pacific,
just before news-watch. One record per current absence on our roster (Radar's saved snapshot) and every
trade watch's get player. A player is in it when the current official report lists him Out or Doubtful,
ESPN lists him out, or news-watch's newest class is away from team or suspended.

| Field | Source |
| --- | --- |
| `official` | newest official listing after his last played game: status, reason, game date, source, `stale` |
| `espn` | ESPN feed status, injury type and return date (newest saved snapshot) |
| `news` | news-watch's newest classification, read by SQL |
| `diagnosis` | the parsed reason (`injury/ankle/sprain`, `nonmedical/personal`, `illness`) and its label |
| `flags` | `non_injury`, `unlisted`, `second_absence_30d`, `repeat_body_30d`, `lottery_team` |
| `team_context` | march-v1.1's likeliest Feb 19 tier for his team and its chance |
| `prior` | the hidden diagnosis prior; shown only when `PRIOR_SHOWN` |

Flags:

- `non_injury`: the official reason is Personal Reasons, Not With Team or a suspension (even after the
  listing went stale), ESPN says Suspension, or news-watch says away from team or suspended.
- `unlisted`: his team filed a report for a later game without him, his last listing was Out, and he has
  not played since.
- `second_absence_30d`: an earlier Out spell (before his last played game) within 30 days of this onset;
  `repeat_body_30d` when that spell named the same body part.
- `lottery_team`: his team is likelier than not to be in the lottery tier on Feb 19 (march-v1.1 tiers).

### Official report sources

1. **official.nba.com, direct (fresh).** The index page lists a PDF every 15 minutes on game days; both are
   reachable from this Mac without a browser or cookies (checked 2026-11-13: index 200, PDF 200, newest
   report 02:15 AM ET for the 11-14 slate). Each run reads the index and the newest PDF through the shared
   gateway's own `nba-official` bucket (80 GETs a Pacific day, three failures open a six-hour circuit; never
   ESPN's 4,000). `nbastats/official_injury.py` reads the PDF with the standard library: plain WinAnsi text,
   one block per table cell, the column from the block's x position. Reports are appended to
   `absence_official`. Early-morning reports mostly say NOT YET SUBMITTED; that is the league's timing.
2. **SportsDataverse `injury_report` (a day behind).** The newest saved daily file, read with the DuckDB
   CLI inside the job, gives 45 days of history for the flags.

A failed official read falls back to the saved rows and never fails the job. The server reads only the
saved runs (`absence_runs`) by SQL.

### Push and targeted news

One ntfy push through the out-starter path the first time a player shows a non-injury absence from the
official report or ESPN: `Dejounte Murray: not with team`. Name and reason category only. Keyed by player,
category and onset, so one per absence; a failed send retries next run. A category known only from
news-watch is skipped, because news-watch already pushed it. A pushed player joins news-watch's targeted
call in the same job run (`news_watch.run(also=...)`), inside news-watch's own caps.

### Display

Eye test's `players[id].absence` carries the newest record from the last 36 hours. Home's Risks and the player
sheet show one tag beside the news tag, `absence: personal reasons`, with the official status, ESPN entry,
flags and team context in its title, labeled unproven. A non-injury reason, `unlisted` or a repeat absence
puts the player in Risks even when ESPN lists him healthy. Team context alone never makes a tag. The
severity line ("ankle sprain: typical 3–8 games, 70% back in 14d") renders only if the backend sends one.

## Scoring

The first record per player per Pacific day is frozen (`absence_freezes`) and graded after 14 days on saved
box lines (`breakout_games`): days to his first game back, played within 7 and 14 days, the hidden prior's
Brier scores and whether ESPN's return date landed within ±2 days. `courtside absence` shows the scorecard,
split by non-injury and injury. Evidence for the owner; nothing promotes from it.

## Limits

- A listing is a team's report, not a diagnosis. Reasons like "soreness" and "injury management" are vague.
- Names join the official report to ESPN players (`name_key`); two players sharing a normalized name would
  collide.
- The PDF layout is read by column position; a layout change stops new rows (the job falls back to the
  daily file) rather than mislabeling them, since the status cell must be a known status word.
