# observed-blend-v1

Does rolling back observed-v1, with the recent-drop block in place, increase focal regular-season points under the simulator's own pre-season prior?

1400 league runs; this invocation took 16 s with 7 workers.

Primary metric: regular-season points vs shipped.

| Policy | Δ points/season vs shipped (dev, 95% t) | per dev season | Δ weekly win rate (95% t) | Title | Playoffs | Adds/season | Drops rivals took/season | Comebacks (won / trailed at day 4) | Kept finds | Playoff-period pts | Dev bar | 2026 (reused) Δ pts · Δ win |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| shipped | +0 ± 0 | +0 +0 +0 +0 +0 +0 | +0.0 ± 0.0 pp | 11.7% | 35.8% | 92 | 38.4 | 24% | 5.2 | 4934 | — | +0 ± 0 · +0.0 pp |
| observed_off | -1060 ± 527 | -432 -1456 -1276 -703 -1729 -767 | -9.2 ± 5.5 pp | 2.5% | 19.7% | 63 | 26.0 | 15% | 3.9 | 4541 | worse | -1642 ± 230 · -14.8 pp |

Baseline: shipped-setting proxy. Seasons are the independent units; replications share draws across policies (common random numbers). "better"/"worse": the primary metric has one sign in all 6 dev seasons and its 95% interval excludes 0.
