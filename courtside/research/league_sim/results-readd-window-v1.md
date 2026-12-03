# readd-window-v1

Does removing the 14-day below-hold-bar re-add block increase focal regular-season points when the same-matchup no-re-add rule stays in force?

1400 league runs; this invocation took 32 s with 4 workers.

Primary metric: regular-season points vs shipped.

| Policy | Δ points/season vs shipped (dev, 95% t) | per dev season | Δ weekly win rate (95% t) | Title | Playoffs | Adds/season | Drops rivals took/season | Comebacks (won / trailed at day 4) | Kept finds | Playoff-period pts | Dev bar | 2026 (reused) Δ pts · Δ win |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| shipped | +0 ± 0 | +0 +0 +0 +0 +0 +0 | +0.0 ± 0.0 pp | 11.7% | 35.8% | 92 | 38.4 | 24% | 5.2 | 4934 | — | +0 ± 0 · +0.0 pp |
| readd_off | +16 ± 92 | -41 +28 +100 +26 +108 -122 | +0.1 ± 1.1 pp | 8.8% | 34.3% | 93 | 38.9 | 24% | 5.2 | 4945 | unclear | +172 ± 117 · +2.7 pp |

Baseline: shipped-setting proxy. Seasons are the independent units; replications share draws across policies (common random numbers). "better"/"worse": the primary metric has one sign in all 6 dev seasons and its 95% interval excludes 0.
