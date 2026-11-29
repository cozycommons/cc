# deadweek-v1

When this matchup is already decided, or on its last game day, do adds ranked on next week's value (ppg x next week's games) win more weekly matchups than autopilot's shape, which prices an add only on this matchup's remaining games?

Seed 1126, 400 paired runs per season. Dev baseline weekly wins 50.81%, title 7.58%, playoffs 34.46%, regular-season points 22263, adds 99.

| Candidate | Weekly win Δ pp ± 95% | 2020–25 signs | Title Δ pp | Playoff Δ pp | Points Δ | Playoff-period Δ pts | Adds Δ | Pivot adds/season | Triggered weeks (contradicted) | 2026 weekly win Δ pp | Verdict |
|---|---:|:---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| dw_decided | +1.04 ± 1.25 | + + + + + − | -0.79 ± 1.37 | +1.08 | -371 ± 121 | -35 | -20.1 | 26.0 | 14.6 (0.87) | not opened | inconclusive |
| dw_lost | +0.48 ± 1.07 | + + + + + − | -1.17 ± 0.75 | +0.88 | -194 ± 87 | -34 | -10.3 | 14.4 | 7.2 (0.35) | not opened | inconclusive |
| dw_lastday | -0.31 ± 1.31 | + + − − + − | -1.42 ± 1.28 | -1.50 | -57 ± 122 | -17 | -15.3 | 11.7 | 16.5 (0.00) | not opened | inconclusive |

Looks: league-sim:2020-2025 look 4 (all reused: weaker evidence).

Historical NBA boxes, one position per player, as-of box projections and absence, robot rivals with calibrated pickups. Autopilot is approximated as greedy open-slot streaming with no add-path search, reserve, holds, keep cost, IR or trades. The win probability is title-late-odds-v1's, conditional on frozen rosters and independent appearances. The sim knows the realized NBA schedule and the next-listed club proxy, as week_left does.
