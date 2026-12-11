# expiring-v1

On a matchup's last game day, after autopilot's shape has made its normal streams, does spending the adds that would otherwise expire on next week's value win more weekly matchups than letting them expire?

Seed 1126, 400 paired runs per season. Dev baseline weekly wins 50.81%, title 7.58%, playoffs 34.46%, regular-season points 22263, adds 99.

| Candidate | Weekly win Δ pp ± 95% | 2020–25 signs | Title Δ pp | Playoff Δ pp | Points Δ | Playoff-period Δ pts | Adds Δ | Pivot adds/season | Triggered weeks (contradicted) | 2026 weekly win Δ pp | Verdict |
|---|---:|:---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| exp_lastday | +0.18 ± 0.47 | − + + − + − | -1.21 ± 1.12 | +0.75 | +23 ± 48 | -9 | +0.6 | 1.5 | 9.6 (0.00) | not opened | inconclusive |

Looks: league-sim:2020-2025 look 5 (all reused: weaker evidence).

As deadweek-v1: historical NBA boxes, one position per player, as-of box projections and absence, robot rivals with calibrated pickups. Autopilot is approximated as greedy open-slot streaming with no add-path search, reserve, holds, keep cost, IR or trades. The sim knows the realized NBA schedule and the next-listed club proxy.
