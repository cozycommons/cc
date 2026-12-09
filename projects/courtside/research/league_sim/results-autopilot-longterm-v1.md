# autopilot-longterm-v1

With autopilot's promoted shape (3 rotating spots, +5 minimum gain, up to two swaps a day, 80% pool check), does ranking adds and drops on matchup value plus a weight on rest-of-season value (so durable finds are preferred and kept, and streaming converges as the season runs out) beat ranking on matchup value alone?

2400 league runs; this invocation took 130 s with 4 workers.

Primary metric: regular-season points vs auto3_gain5_cap2.

| Policy | Δ points/season vs auto3_gain5_cap2 (dev, 95% t) | per dev season | Δ weekly win rate (95% t) | Title | Playoffs | Adds/season | Drops rivals took/season | Comebacks (won / trailed at day 4) | Kept finds | Playoff-period pts | Dev bar |
|---|---|---|---|---|---|---|---|---|---|---|---|
| auto3_gain5_cap2 | +0 ± 0 | +0 +0 +0 +0 +0 +0 | +0.0 ± 0.0 pp | 7.8% | 34.8% | 102 | 42.0 | 19% | 3.9 | 4802 | — |
| lt_w02 | -10 ± 98 | -15 -113 +148 -66 -56 +41 | +0.3 ± 1.8 pp | 8.5% | 38.5% | 91 | 37.7 | 20% | 4.1 | 4804 | unclear |
| lt_w05 | -184 ± 117 | -207 -257 -46 -60 -332 -200 | -1.9 ± 2.0 pp | 8.8% | 32.8% | 73 | 30.6 | 19% | 4.1 | 4825 | worse |
| lt_w10 | -447 ± 132 | -521 -308 -554 -383 -597 -321 | -3.9 ± 1.4 pp | 6.5% | 28.2% | 50 | 21.0 | 17% | 4.1 | 4837 | worse |

Baseline title rate is about 1 in 12 (the focal team equals its opponents). Seasons are the independent units; replications share draws across policies (common random numbers). "better"/"worse": the primary metric has one sign in all 6 dev seasons and its 95% interval excludes 0.
