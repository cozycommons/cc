# stream-since-v2

In autopilot's live shape with stream-worth-v1.1's health rule, does counting only the team games since his situation last changed (he joined his current team; games the injury report listed him Out are skipped while he is no longer listed Out), and passing a player with no such games, win or lose regular-season points against the rule as shipped?

2800 league runs; this invocation took 25 s with 4 workers.

Primary metric: regular-season points vs sw_healthy.

| Policy | Δ points/season vs sw_healthy (dev, 95% t) | per dev season | Δ weekly win rate (95% t) | Title | Playoffs | Adds/season | Drops rivals took/season | Comebacks (won / trailed at day 4) | Kept finds | Playoff-period pts | Dev bar | 2026 (reused) Δ pts · Δ win |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| sw_healthy | +0 ± 0 | +0 +0 +0 +0 +0 +0 | +0.0 ± 0.0 pp | 6.0% | 34.2% | 99 | 41.0 | 21% | 3.9 | 4783 | — | +0 ± 0 · +0.0 pp |
| sw_since2 | +445 ± 302 | +31 +603 +621 +163 +481 +770 | +3.9 ± 2.4 pp | 12.3% | 43.5% | 101 | 42.6 | 22% | 3.6 | 4933 | **better** | -82 ± 140 · +0.7 pp |
| sw_since | -224 ± 375 | -328 +373 -513 -393 -524 +41 | -1.7 ± 3.5 pp | 8.2% | 28.5% | 113 | 48.0 | 19% | 3.5 | 4929 | unclear | -568 ± 167 · -3.9 pp |
| auto3_gain5_cap2 | +68 ± 120 | -111 -35 +122 +149 +176 +109 | -0.2 ± 1.7 pp | 7.8% | 34.8% | 102 | 42.0 | 19% | 3.9 | 4802 | unclear | -231 ± 144 · -2.8 pp |

Baseline title rate is about 1 in 12 (the focal team equals its opponents). Seasons are the independent units; replications share draws across policies (common random numbers). "better"/"worse": the primary metric has one sign in all 6 dev seasons and its 95% interval excludes 0.
