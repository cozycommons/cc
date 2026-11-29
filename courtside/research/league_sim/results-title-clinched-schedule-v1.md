# title-clinched-schedule-v1

Can semifinal scheduling after a mathematically clinched berth win more titles?

Seed 1112, 600 paired runs per season. Dev baseline title 7.00%, playoffs 33.89%, playoff-period points 4768, weekly wins 50.42%, regular-season points 22215.

| Candidate | Title Δ pp ± 95% | 2020–25 signs | Playoff Δ pp | Playoff-period Δ pts | Weekly win Δ pp | Regular-season Δ pts | 2026 title Δ pp | Verdict |
|---|---:|:---:|---:|---:|---:|---:|---:|---|
| Clinched berth → semifinal | +0.00 ± 0.75 | − − + + + − | +0.00 | +8.3 | -0.23 | -26.9 | +1.83 | inconclusive |

- Clinched berth → semifinal triggered in 704 dev runs and made at least one add under the variant in 638.

2026 is reused (league-sim:2026 look 15).

The replay uses historical NBA boxes, a single position per player, as-of box-based projections and absence, and robot rivals with a calibrated pickup model. It approximates autopilot as greedy open-slot streaming, with no add-path reserve, hold-list pins, keep cost, latest live valuation stack, IR or trades. The health guard filters the pool; live can skip the run on a failed selected step. The replay knows player pool membership, the realized NBA schedule and its next-listed club proxy. Semifinal team games are schedule volume, without legal-start displacement across the future round or individual play probabilities. The strategy protects the berth and can change seeding.
