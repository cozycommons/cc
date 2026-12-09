# title-late-odds-v1

Can a late playoff odds trigger make a ceiling/floor stream ranking win more titles?

Seed 1112, 600 paired runs per season. Dev baseline title 7.00%, playoffs 33.89%, playoff-period points 4768, weekly wins 50.42%, regular-season points 22215.

| Candidate | Title Δ pp ± 95% | 2020–25 signs | Playoff Δ pp | Playoff-period Δ pts | Weekly win Δ pp | Regular-season Δ pts | 2026 title Δ pp | Verdict |
|---|---:|:---:|---:|---:|---:|---:|---:|---|
| Late playoff odds | -0.03 ± 0.62 | − − − + + 0 | +0.00 | +0.9 | +0.00 | +0.0 | +0.33 | inconclusive |

- Late playoff odds triggered in 1194 dev runs and made at least one add under the variant in 1126.

2026 is reused (league-sim:2026 look 14).

The replay uses historical NBA boxes, a single position per player, as-of box-based projections and absence, and robot rivals with a calibrated pickup model. It approximates autopilot as greedy open-slot streaming, with no add-path reserve, hold-list pins, keep cost, latest live valuation stack, IR or trades. The health guard filters the pool; live can skip the run on a failed selected step. The replay knows player pool membership, the realized NBA schedule and its next-listed club proxy. This win probability is conditional on frozen rosters and assumed independent player appearances and scoring. Future adds, availability changes and correlated misses are omitted. Ranking changes only the add order.
