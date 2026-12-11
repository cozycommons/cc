# autopilot-knobs-v2

Do autopilot-knobs-v1's single wins stack: 3 or 4 rotating spots with a +5 minimum gain, with and without a second swap a day, against autopilot's live 2 spots, +15 and one swap a day?

3500 league runs; this invocation took 25 s with 4 workers.

Primary metric: regular-season points vs auto2.

| Policy | Δ points/season vs auto2 (dev, 95% t) | per dev season | Δ weekly win rate (95% t) | Title | Playoffs | Adds/season | Drops rivals took/season | Comebacks (won / trailed at day 4) | Dev bar | 2026 (reused) Δ pts · Δ win |
|---|---|---|---|---|---|---|---|---|---|---|
| auto2 | +0 ± 0 | +0 +0 +0 +0 +0 +0 | +0.0 ± 0.0 pp | 5.5% | 21.3% | 55 | 23.0 | 16% | — | +0 ± 0 · +0.0 pp |
| auto3_gain5 | +360 ± 85 | +419 +271 +348 +469 +267 +385 | +3.2 ± 1.5 pp | 6.2% | 27.8% | 82 | 34.1 | 17% | **better** | +266 ± 149 · +4.1 pp |
| auto4_gain5 | +410 ± 134 | +643 +409 +392 +424 +292 +298 | +3.8 ± 2.1 pp | 5.5% | 30.5% | 92 | 38.4 | 19% | **better** | +456 ± 165 · +5.4 pp |
| auto3_gain5_cap2 | +650 ± 99 | +694 +539 +656 +807 +580 +624 | +5.8 ± 1.7 pp | 7.8% | 34.8% | 102 | 42.0 | 19% | **better** | +656 ± 154 · +6.1 pp |
| auto4_gain5_cap2 | +689 ± 130 | +857 +692 +607 +807 +527 +642 | +5.9 ± 1.9 pp | 7.0% | 35.5% | 116 | 48.3 | 19% | **better** | +750 ± 173 · +7.8 pp |

Baseline title rate is about 1 in 12 (the focal team equals its opponents). Seasons are the independent units; replications share draws across policies (common random numbers). "better"/"worse": the primary metric has one sign in all 6 dev seasons and its 95% interval excludes 0.
