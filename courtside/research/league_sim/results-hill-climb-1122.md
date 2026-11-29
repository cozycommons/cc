# Shipped-rule hill climb, 2026-11-22

Two preregistered studies, each with 100 paired replications per season, seed 1112
and calibrated rival pickups. The shipped-setting proxy was identical in all 700
baseline replications shared by the two studies.

| Rule | Shipped | Candidate | Dev Δ regular-season points ± 95% t | Dev signs, 2020–25 | 2026 Δ points | Dev Δ weekly wins | Dev Δ playoffs | Dev Δ titles | Dev Δ playoff-period points | Verdict |
|---|---|---|---:|---|---:|---:|---:|---:|---:|---|
| Recent drops | 14 days, hold-bar exception | Remove the 14-day block | +16 ± 92 | − + + + + − | +172 | +0.1 pp | −1.5 pp | −2.8 pp | +11 | Unclear |
| observed-v1 | 50/50 last-five and season, qualifying history | Revert to ten-game shrink | −1,060 ± 527 | − − − − − − | −1,642 | −9.2 pp | −16.2 pp | −9.2 pp | −392 | Rollback worse in this simulation |

- **Recent drops.** Keep the 14-day rule. Removing it raised recent re-adds
  from 0.29 to 4.82 per simulated season. The dev title difference was −2.8 pp
  (95% t [−5.44, −0.23] pp), while 2026 moved from 7% to 10%. The points
  difference was positive in four of six dev seasons. The independent
  same-matchup veto was active in both arms. [Protocol](protocol-readd-window-v1.json),
  [results](results-readd-window-v1.json), [pairs](rows-readd-window-v1.jsonl.gz).
- **Observed-v1.** Keep the blend. The rollback took simulated titles from
  11.7% to 2.5% across dev and 7% to 3% in 2026. It also cut moves from
  92 to 63 per dev season. The historical control uses the sim's preseason
  prior in place of ESPN prices and their bias and minutes corrections.
  [Protocol](protocol-observed-blend-v1.json), [results](results-observed-blend-v1.json),
  [pairs](rows-observed-blend-v1.jsonl.gz).

The historical model applies these rules to greedy paid swaps. It uses as-of
box scores, daily slot matching and estimated injury status. The whole-matchup
planner, live hold protections, exact ESPN value history, manual drops, IR lane
and within-day locks are outside its coverage. The development seasons supply
the six units for the t intervals. The 2026 season was reused at look 11 for
recent drops and look 12 for observed-v1. [Look ledger](../looks.jsonl).

## Fidelity checks and operational losses

The read-only production sample covered 130 autopilot runs through 10:26 a.m.
Pacific on November 22. Eight repeated the Turner-to-Oubre path, which spent
1.0 keep point at a zero risk budget. The recorded step also failed the
hold-list guard and the then-active two-start check. The retained sample
contained no failing `not_recent_drop` guards. Below-bar recent cuts can be
filtered before the journal has a step to test.

| Candidate screened | Evidence and reason it was skipped |
|---|---|
| Risk budget of zero | Live adds spend from a running whole-matchup keep-cost budget. The daily sim has neither that path spend nor the commitment ledger. The recent 1-point refusal also failed independent guards. |
| 5% hold margin and rotating pass-down | Live pass-down responds to held, pinned, protected and same-day players and stops at the bottom three plus three and 3 FPTS/game above the bar. The sim has a bottom-three proxy and lacks the historical protections that drive this interaction. |
| Fraud-watch 0.60 and 0.50 discount coefficient | No historical as-of fragility states across the study seasons. |
| Free lane and acquisition reserve | 18 of 130 journal plans retained a reserve of one and none failed the acquisition guard. Sim coverage lacks the IR lifecycle, whole-matchup last-add marginal and fresh acquisition check. |

The lost-starts-v2 scoreboard covered 33 finished dates from October 20 through
November 21. It still shows the two previously documented rostered misses:
42 points under the October 26 lineup error and 36 under the November 13
lock skip. There are regression scenarios covering both incident shapes.
The ledger counts 124 empty starts, with 54 unknown prices. It estimates 17
fills worth 344 gross box-score points under a shared acquisition budget.
That estimate does not establish legal drops, displaced points, or an
operational cause. No additional recurring operational loss was isolated.
[Lost-starts definition](../../docs/adversarial-flow.md#lost-starts-v2-empty-start-estimates),
[resilience cases](../../docs/resilience.md).
