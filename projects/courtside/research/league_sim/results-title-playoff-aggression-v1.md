# title-playoff-aggression-v1

Does opening more room for streams only in live playoff rounds improve title rate?

Seed 1112, 600 paired runs per season. Dev baseline title 7.00%, playoffs 33.89%, playoff-period points 4768, weekly wins 50.42%, regular-season points 22215.

| Candidate | Title Δ pp ± 95% | 2020–25 signs | Playoff Δ pp | Playoff-period Δ pts | Weekly win Δ pp | Regular-season Δ pts | 2026 title Δ pp | Verdict |
|---|---:|:---:|---:|---:|---:|---:|---:|---|
| Playoff cap 4 | +0.28 ± 0.44 | + + + + − + | +0.00 | +3.5 | +0.00 | +0.0 | +0.67 | inconclusive |
| Playoff 4 spots, +0 gain | +0.42 ± 0.36 | + + + + 0 + | +0.00 | +8.9 | +0.00 | +0.0 | +1.67 | better |

- Playoff cap 4 triggered in 1220 dev runs and made at least one add under the variant in 1220.
- Playoff 4 spots, +0 gain triggered in 1220 dev runs and made at least one add under the variant in 1220.

2026 is reused (league-sim:2026 look 13).

The replay uses historical NBA boxes, a single position per player, as-of box-based projections and absence, and robot rivals with a calibrated pickup model. It approximates autopilot as greedy open-slot streaming, with no add-path reserve, hold-list pins, keep cost, latest live valuation stack, IR or trades. The health guard filters the pool; live can skip the run on a failed selected step. The replay knows player pool membership, the realized NBA schedule and its next-listed club proxy. Rotating spots are the lowest by simulated rest-of-season value, with the current starters protected. The second arm changes scope and gain together.
