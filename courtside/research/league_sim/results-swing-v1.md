# swing-policies-v1

In league-sim-v1's replayed league, does choosing higher-variance players (streams and starters ranked by ceiling) win more weeks and titles than the mean-based stream policy, either always or only when behind in the current matchup?

2800 league runs; this invocation took 25 s with 4 workers.

Primary metric: weekly win rate vs stream.

| Policy | Δ points/season vs stream (dev, 95% t) | per dev season | Δ weekly win rate (95% t) | Title | Playoffs | Adds/season | Comebacks (won / trailed at day 4) | Dev bar | 2026 (reused) Δ pts · Δ win |
|---|---|---|---|---|---|---|---|---|---|
| stream | +0 ± 0 | +0 +0 +0 +0 +0 +0 | +0.0 ± 0.0 pp | 9.2% | 33.2% | 104 | 18% | — | +0 ± 0 · +0.0 pp |
| ceiling_stream | -300 ± 90 | -270 -299 -182 -335 -442 -272 | -3.0 ± 1.5 pp | 5.0% | 26.8% | 123 | 16% | worse | -542 ± 170 · -4.7 pp |
| swing_when_behind | -136 ± 55 | -109 -99 -83 -163 -226 -136 | -1.3 ± 1.6 pp | 6.8% | 31.2% | 113 | 17% | unclear | -277 ± 161 · -2.8 pp |
| swing_late_behind | -49 ± 73 | -78 +28 +48 -121 -71 -98 | -1.0 ± 1.2 pp | 8.2% | 30.8% | 110 | 17% | unclear | -114 ± 127 · -1.3 pp |

Baseline title rate is about 1 in 12 (the focal team equals its opponents). Seasons are the independent units; replications share draws across policies (common random numbers). "better"/"worse": the primary metric has one sign in all 6 dev seasons and its 95% interval excludes 0.
