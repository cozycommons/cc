# planner-rules-v1

In the week planner's keep-cost shape (any non-starter may be dropped when week gain minus keep cost clears the minimum), do (A) autopilot's stream rules inside the search (an add needs 2+ games while held unless his value clears the hold bar; a hold-list player is cut only for an add with 2+ games) and (B) pricing a hold-list player's keep cost on the same undiscounted value the hold list uses (no durability factor) win more regular-season points than the planner as it is?

3500 league runs; this invocation took 26 s with 4 workers.

Primary metric: regular-season points vs kc_now.

| Policy | Δ points/season vs kc_now (dev, 95% t) | per dev season | Δ weekly win rate (95% t) | Title | Playoffs | Adds/season | Drops rivals took/season | Comebacks (won / trailed at day 4) | Kept finds | Playoff-period pts | Dev bar | 2026 (reused) Δ pts · Δ win |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| kc_now | +0 ± 0 | +0 +0 +0 +0 +0 +0 | +0.0 ± 0.0 pp | 1.8% | 13.2% | 141 | 61.2 | 13% | 5.9 | 4435 | — | +0 ± 0 · +0.0 pp |
| kc_two_starts | -168 ± 84 | -81 -80 -201 -252 -136 -257 | -0.9 ± 1.0 pp | 0.5% | 11.2% | 131 | 56.9 | 12% | 6.4 | 4401 | worse | -128 ± 171 · -2.6 pp |
| kc_one_value | -81 ± 184 | -37 -24 -298 +156 -4 -279 | -0.7 ± 2.5 pp | 0.8% | 12.5% | 141 | 61.5 | 13% | 6.0 | 4408 | unclear | -267 ± 156 · -3.6 pp |
| kc_both | -190 ± 117 | -119 -135 -321 -78 -148 -341 | -1.3 ± 1.3 pp | 0.3% | 10.3% | 131 | 56.8 | 12% | 6.5 | 4406 | worse | -303 ± 174 · -4.1 pp |
| auto3_gain5_cap2 | +1147 ± 372 | +1140 +710 +1466 +1640 +855 +1069 | +11.8 ± 3.8 pp | 7.8% | 34.8% | 102 | 42.0 | 19% | 3.9 | 4802 | **better** | +818 ± 225 · +7.2 pp |

Baseline title rate is about 1 in 12 (the focal team equals its opponents). Seasons are the independent units; replications share draws across policies (common random numbers). "better"/"worse": the primary metric has one sign in all 6 dev seasons and its 95% interval excludes 0.
