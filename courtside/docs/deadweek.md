# Dead weeks and expiring adds (deadweek-v1, deadweek-desk-v1)

Edge hunt, 2026-11-26. Adds are a per-matchup budget that does not carry over. Live add-path prices
a drop's games after the matchup (keep cost) but never an add's (`after_matchup_gain`: "Not priced
beyond the verified matchup horizon"), and nothing in autopilot reads matchup odds. So once a week is
won or lost, or on its last game day, an unused add expires and any add is ranked on 0–1 games.

## The test (deadweek-v1)

[Protocol](../research/league_sim/protocol-deadweek-v1.json), registered before scoring;
[results](../research/league_sim/results-deadweek-v1.md). League-sim, sw_healthy baseline (the
title studies' autopilot shape), calibrated rival pickups, 400 paired runs a season. On a trigger day
the focal team ranks adds and drops by next matchup's value, ppg × next week's games × availability,
with autopilot's +5 and 80% checks and no open-slot requirement.

| Candidate | Trigger | Weekly wins Δ (dev 95% t) | Seasons + | Title Δ | Points Δ/season |
| --- | --- | ---: | :---: | ---: | ---: |
| dw_decided | last 4 game days, odds ≤10% or ≥90% | +1.04 ± 1.25 pp | 5/6 | −0.79 ± 1.37 pp | −371 ± 121 |
| dw_lost | same, ≤10% only | +0.48 ± 1.07 pp | 5/6 | −1.17 ± 0.75 pp | −194 ± 87 |
| dw_lastday | the matchup's last game day | −0.31 ± 1.31 pp | 3/6 | −1.42 ± 1.28 pp | −57 ± 122 |

Baseline: weekly wins 50.8%, title 7.6%, playoffs 34.5%. The bar (interval above zero, ≥ +0.5 pp,
6/6 seasons, then a positive 2026) is missed by all three: **inconclusive**. The reused 2026 holdout was
not opened. The pattern is a trade, not an edge: deciding-day pivots win slightly more weeks while
scoring fewer points and making about 20 fewer adds a season, and titles do not rise. Look 4 on
league-sim:2020-2025 (look 3 crashed in the harness before any rows were written).

## The desk (deadweek-desk-v1)

`courtside deadweek [--json]` (`backend/courtside/deadweek.py`), read-only, display only:

- **Today's matchup.** Saved headline odds (`simulation_captures`), actionable game days from add-path's
  earliest effective date, adds left, adds today's plan uses and the adds that will expire. "Decided"
  uses the protocol's 10% / 90% in the last four game days; "last day" is the final game day.
- **What expiring adds buy next week.** For add-path's own practical drops (`bounds.drop_ids`, lowest
  value first), the 12 best free agents by value × next week's games, priced by `whatif.next_week`'s
  legal-lineup delta (before next week's own streams), with whatif's flags; +5 marks autopilot's gain.
  Days with fewer than 6 teams cached are named as a partial schedule.
- **Finished matchups.** Adds used against the cap (one per game day, our ADD and WAIVER ADD actions by
  Pacific week), the first morning in the last four game days whose saved odds read decided, and the
  result, with flipped calls marked. On 2026-11-26: 7 adds expired in 5 matchups; 3 decided calls, one
  flipped (matchup 4: 93% on the final morning, lost).

Nothing here reaches autopilot, add-path, a plan, a gate, a forecast or publish. A row is a next-week
delta, not a recommendation; any add still needs `courtside whatif` and the owner's yes.

## Not tried / retry when

- Spending only adds that would otherwise expire (the sim's pivot replaced the day's stream).
- Pricing an add's post-matchup games in every week (symmetric with keep cost), not only on trigger days.
- A sharper odds trigger. The live record already has one 93% call that flipped, and the sim's
  independent-appearance odds contradicted 0.9 of 14.6 triggered weeks a season.
