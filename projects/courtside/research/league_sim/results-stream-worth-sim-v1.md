# stream-worth-sim-v1

In autopilot's live shape, do stream-worth-v1's two guards (an add played 85% of his team's games in the last 15 days including the latest; an add gets 2+ games while held) win or lose regular-season points against the same shape without them?

2800 league runs; this invocation took 21 s with 4 workers.

Primary metric: regular-season points vs auto3_gain5_cap2.

| Policy | Δ points/season vs auto3_gain5_cap2 (dev, 95% t) | per dev season | Δ weekly win rate (95% t) | Title | Playoffs | Adds/season | Drops rivals took/season | Comebacks (won / trailed at day 4) | Kept finds | Playoff-period pts | Dev bar | 2026 (reused) Δ pts · Δ win |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| auto3_gain5_cap2 | +0 ± 0 | +0 +0 +0 +0 +0 +0 | +0.0 ± 0.0 pp | 7.8% | 34.8% | 102 | 42.0 | 19% | 3.9 | 4802 | — | +0 ± 0 · +0.0 pp |
| sw_healthy | -68 ± 120 | +111 +35 -122 -149 -176 -109 | +0.2 ± 1.7 pp | 6.0% | 34.2% | 99 | 41.0 | 21% | 3.9 | 4783 | unclear | +231 ± 144 · +2.8 pp |
| sw_starts | -314 ± 95 | -218 -235 -421 -428 -290 -293 | -3.1 ± 1.6 pp | 6.5% | 28.0% | 82 | 34.3 | 16% | 4.1 | 4745 | worse | -157 ± 151 · -0.0 pp |
| sw_live | -331 ± 172 | -97 -248 -479 -543 -262 -359 | -3.0 ± 2.2 pp | 6.8% | 26.0% | 78 | 32.8 | 17% | 4.2 | 4751 | worse | +8 ± 153 · +0.8 pp |

Baseline title rate is about 1 in 12 (the focal team equals its opponents). Seasons are the independent units; replications share draws across policies (common random numbers). "better"/"worse": the primary metric has one sign in all 6 dev seasons and its 95% interval excludes 0.
