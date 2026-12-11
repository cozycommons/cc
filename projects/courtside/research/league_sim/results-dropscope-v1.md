# drop-scope-v1

In league-sim-v1's replayed league, does limiting a stream's drop to the bottom 2 roster spots by rest-of-season value (the sim's stream policy) score more than letting streams drop from a wider pool?

2800 league runs (report rebuilt from saved rows).

Primary metric: regular-season points vs stream.

| Policy | Δ points/season vs stream (dev, 95% t) | per dev season | Δ weekly win rate (95% t) | Title | Playoffs | Adds/season | Drops rivals took/season | Comebacks (won / trailed at day 4) | Dev bar | 2026 (reused) Δ pts · Δ win |
|---|---|---|---|---|---|---|---|---|---|---|
| stream | +0 ± 0 | +0 +0 +0 +0 +0 +0 | +0.0 ± 0.0 pp | 9.2% | 33.2% | 104 | 0.0 | 18% | — | +0 ± 0 · +0.0 pp |
| stream_bottom3 | +244 ± 113 | +259 +420 +146 +188 +307 +146 | +2.3 ± 1.6 pp | 8.8% | 37.2% | 123 | 0.0 | 19% | **better** | +225 ± 130 · +1.6 pp |
| stream_bottom4 | +325 ± 118 | +408 +508 +243 +208 +297 +282 | +2.6 ± 1.8 pp | 10.3% | 39.2% | 134 | 0.0 | 19% | **better** | +182 ± 163 · +1.3 pp |
| stream_below_bar | +344 ± 151 | +525 +459 +142 +273 +407 +255 | +2.9 ± 1.7 pp | 8.8% | 38.3% | 136 | 0.0 | 19% | **better** | +161 ± 177 · +0.9 pp |

Baseline title rate is about 1 in 12 (the focal team equals its opponents). Seasons are the independent units; replications share draws across policies (common random numbers). "better"/"worse": the primary metric has one sign in all 6 dev seasons and its 95% interval excludes 0.
