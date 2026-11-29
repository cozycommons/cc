# andre-policies-v1

In league-sim-v1's replayed league, do the habits seen in a rival's adds (hold adds instead of churning; pick up a free agent right after his minutes jump, borrowed role included) beat the market stream policy?

3500 league runs; this invocation took 36 s with 4 workers.

Primary metric: regular-season points vs stream.

| Policy | Δ points/season vs stream (dev, 95% t) | per dev season | Δ weekly win rate (95% t) | Title | Playoffs | Adds/season | Comebacks (won / trailed at day 4) | Dev bar | 2026 (reused) Δ pts · Δ win |
|---|---|---|---|---|---|---|---|---|---|
| stream | +0 ± 0 | +0 +0 +0 +0 +0 +0 | +0.0 ± 0.0 pp | 9.2% | 33.2% | 104 | — | — | +0 ± 0 · +0.0 pp |
| stream_hold | -873 ± 148 | -1024 -610 -916 -940 -897 -848 | -7.5 ± 1.5 pp | 3.8% | 17.8% | 56 | — | worse | -1035 ± 164 · -7.7 pp |
| riser | -1401 ± 212 | -1453 -1107 -1644 -1593 -1311 -1299 | -12.1 ± 1.9 pp | 2.2% | 11.2% | 62 | — | worse | -1877 ± 257 · -15.2 pp |
| riser_stream | +116 ± 82 | +208 +116 +8 +161 +163 +39 | +0.6 ± 0.6 pp | 7.7% | 34.5% | 138 | — | **better** | +72 ± 124 · -0.1 pp |
| riser_stream_hold | -957 ± 193 | -768 -753 -1103 -1210 -897 -1010 | -8.7 ± 2.0 pp | 3.3% | 14.8% | 88 | — | worse | -908 ± 139 · -8.2 pp |

Baseline title rate is about 1 in 12 (the focal team equals its opponents). Seasons are the independent units; replications share draws across policies (common random numbers). "better"/"worse": the primary metric has one sign in all 6 dev seasons and its 95% interval excludes 0.
