# luck-neutral-sim-v1

In autopilot's shipped shape, does pricing add/drop decisions on luck-neutral observed-v1.1 values win regular-season points over observed-v1.1 on raw FPTS?

1800 league runs; this invocation took 313 s with 1 workers.

Primary metric: regular-season points vs shipped11.

| Policy | Δ points/season vs shipped11 (dev, 95% t) | per dev season | Δ weekly win rate (95% t) | Title | Playoffs | Adds/season | Drops rivals took/season | Comebacks (won / trailed at day 4) | Kept finds | Playoff-period pts | Dev bar |
|---|---|---|---|---|---|---|---|---|---|---|---|
| shipped11 | +0 ± 0 | +0 +0 +0 +0 +0 +0 | +0.0 ± 0.0 pp | 10.2% | 36.0% | 89 | 38.4 | 24% | 5.1 | 4953 | — |
| neutral11 | +115 ± 170 | +180 +180 +272 -113 +234 -63 | +0.7 ± 1.4 pp | 12.5% | 39.7% | 82 | 35.3 | 24% | 5.1 | 4905 | unclear |
| shipped | -18 ± 141 | -10 -94 -227 -19 +149 +94 | -0.6 ± 1.8 pp | 11.7% | 35.8% | 92 | 38.4 | 24% | 5.2 | 4934 | unclear |

Baseline: shipped-setting proxy. Seasons are the independent units; replications share draws across policies (common random numbers). "better"/"worse": the primary metric has one sign in all 6 dev seasons and its 95% interval excludes 0.
