# drop-scope-punish-v1

Does drop-scope-v1's result (wider stream drop pools beat bottom 2) survive when human-like rivals take the players our streams drop, at this league's measured pickup rates and at a harsh every-drop rate?

2800 league runs; this invocation took 21 s with 4 workers.

Primary metric: regular-season points vs stream.

| Policy | Δ points/season vs stream (dev, 95% t) | per dev season | Δ weekly win rate (95% t) | Title | Playoffs | Adds/season | Drops rivals took/season | Comebacks (won / trailed at day 4) | Dev bar | 2026 (reused) Δ pts · Δ win |
|---|---|---|---|---|---|---|---|---|---|---|
| stream | +0 ± 0 | +0 +0 +0 +0 +0 +0 | +0.0 ± 0.0 pp | 8.3% | 32.2% | 103 | 41.8 | 17% | — | +0 ± 0 · +0.0 pp |
| stream_bottom3 | +297 ± 97 | +396 +348 +276 +270 +357 +137 | +3.3 ± 1.4 pp | 10.0% | 39.8% | 123 | 50.7 | 19% | **better** | +152 ± 166 · +2.1 pp |
| stream_bottom4 | +324 ± 140 | +514 +433 +197 +239 +364 +196 | +3.0 ± 2.2 pp | 9.8% | 39.0% | 134 | 55.2 | 20% | **better** | +337 ± 161 · +2.9 pp |
| stream_below_bar | +329 ± 198 | +640 +416 +115 +224 +370 +207 | +3.1 ± 2.8 pp | 9.0% | 40.2% | 136 | 56.9 | 18% | **better** | +132 ± 219 · +1.0 pp |

Baseline title rate is about 1 in 12 (the focal team equals its opponents). Seasons are the independent units; replications share draws across policies (common random numbers). "better"/"worse": the primary metric has one sign in all 6 dev seasons and its 95% interval excludes 0.
