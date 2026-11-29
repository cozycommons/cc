# autopilot-knobs-v1

With autopilot's own shape (one swap a day, a minimum matchup gain, an 80% free-agent check, drops from the N lowest roster spots), do 3 or 4 rotating spots, or a lower minimum gain, score more than autopilot's current 2 spots and +15?

3500 league runs; this invocation took 27 s with 4 workers.

Primary metric: regular-season points vs auto2.

| Policy | Δ points/season vs auto2 (dev, 95% t) | per dev season | Δ weekly win rate (95% t) | Title | Playoffs | Adds/season | Drops rivals took/season | Comebacks (won / trailed at day 4) | Dev bar | 2026 (reused) Δ pts · Δ win |
|---|---|---|---|---|---|---|---|---|---|---|
| auto2 | +0 ± 0 | +0 +0 +0 +0 +0 +0 | +0.0 ± 0.0 pp | 5.5% | 21.3% | 55 | 23.0 | 16% | — | +0 ± 0 · +0.0 pp |
| auto3 | +173 ± 73 | +252 +194 +173 +229 +60 +130 | +1.7 ± 1.2 pp | 4.7% | 26.3% | 68 | 28.8 | 17% | **better** | +183 ± 146 · +2.5 pp |
| auto4 | +260 ± 137 | +457 +235 +255 +280 +47 +285 | +2.7 ± 2.2 pp | 5.8% | 28.0% | 77 | 32.8 | 18% | **better** | +267 ± 158 · +2.2 pp |
| auto2_gain10 | +88 ± 96 | +114 -31 +86 +226 +5 +127 | +1.1 ± 1.4 pp | 5.7% | 26.5% | 62 | 26.0 | 16% | unclear | +125 ± 111 · +2.6 pp |
| auto2_gain5 | +155 ± 81 | +240 +35 +173 +232 +121 +130 | +1.7 ± 0.8 pp | 7.8% | 28.5% | 68 | 28.1 | 16% | **better** | +132 ± 130 · +2.6 pp |

Baseline title rate is about 1 in 12 (the focal team equals its opponents). Seasons are the independent units; replications share draws across policies (common random numbers). "better"/"worse": the primary metric has one sign in all 6 dev seasons and its 95% interval excludes 0.
