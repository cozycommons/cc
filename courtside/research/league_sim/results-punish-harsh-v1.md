# drop-scope-punish-v1

Does drop-scope-v1's result (wider stream drop pools beat bottom 2) survive when human-like rivals take the players our streams drop, at this league's measured pickup rates and at a harsh every-drop rate?

2800 league runs; this invocation took 21 s with 4 workers.

Primary metric: regular-season points vs stream.

| Policy | Δ points/season vs stream (dev, 95% t) | per dev season | Δ weekly win rate (95% t) | Title | Playoffs | Adds/season | Drops rivals took/season | Comebacks (won / trailed at day 4) | Dev bar | 2026 (reused) Δ pts · Δ win |
|---|---|---|---|---|---|---|---|---|---|---|
| stream | +0 ± 0 | +0 +0 +0 +0 +0 +0 | +0.0 ± 0.0 pp | 9.0% | 34.3% | 103 | 102.2 | 18% | — | +0 ± 0 · +0.0 pp |
| stream_bottom3 | +216 ± 118 | +306 +137 +182 +298 +48 +328 | +1.8 ± 1.7 pp | 9.2% | 36.0% | 123 | 122.8 | 19% | **better** | +331 ± 151 · +2.6 pp |
| stream_bottom4 | +234 ± 181 | +455 +247 +140 +256 -44 +351 | +1.8 ± 2.2 pp | 7.8% | 34.7% | 134 | 133.2 | 17% | unclear | +355 ± 158 · +3.1 pp |
| stream_below_bar | +246 ± 235 | +594 +274 +47 +324 -40 +276 | +1.9 ± 3.0 pp | 9.0% | 35.5% | 136 | 135.3 | 19% | unclear | +196 ± 179 · +2.4 pp |

Baseline title rate is about 1 in 12 (the focal team equals its opponents). Seasons are the independent units; replications share draws across policies (common random numbers). "better"/"worse": the primary metric has one sign in all 6 dev seasons and its 95% interval excludes 0.
