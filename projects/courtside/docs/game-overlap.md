# Same-game scoring exposure

`courtside game-overlap` shows which remaining legal starts share an NBA game and
whether those pairings would widen or narrow the fantasy matchup margin under a
historical covariance estimate. The estimate missed its research bar. The audit is
unproven and changes no odds, lineup, player value or move recommendation.

```sh
courtside game-overlap
courtside game-overlap --json
```

The command reads the last saved matchup v2.2 snapshot, closes the store, and works
offline. It reuses the usual simulated margin standard deviation, including streaming,
availability and the shared fantasy-team scoring scale. No new snapshots or network
requests are made. The output lists the snapshot time and how many projected starts
have identifiable pregame NBA events and opponents. Missing mappings are not evidence
of no overlap. In-progress games are excluded from the adjustment.

Each bar is one NBA game. A positive bar widens the fantasy margin variance in
squared fantasy points (FP²). Same-side teammates who score above or below
expectations together widen the margin. Teammates on opposite fantasy sides can
cancel some of that effect. The command uses the frozen historical coefficients,
weights each pair by its two play probabilities and leaves the engine's means,
individual scoring spreads and shared fantasy-team factor alone. No alternate win
probability is computed. This is a sensitivity, not a calibrated interval.

On a saved Nov 25 capture, 44 of 44 projected starts mapped to NBA games. There
were 34 shared-game pairs across 15 games. The fitted covariance shifted the
weekly margin standard deviation from 146.15 to 146.40 FP. The full coverage and
small shift describe that snapshot, not the season.

## Historical result

The [registered protocol](../research/game_overlap/protocol.json) compared
matchup v2.2's zero cross-player conditional scoring covariance with two
coefficients fit once on seasons ending 2020–2022. The fitted values were +0.047
for NBA teammates and −0.005 for NBA opponents in units of the engine's
conditional standard deviations. Means were as-of played-game averages, not
archived ESPN projections.

| Test split (season end) | NBA games | Paired normalized MSE gain (95% block bootstrap) |
| --- | ---: | ---: |
| 2023–2025 | 3,220 | +0.00042 [−0.00018, +0.00115] |
| 2026, exposed | 1,070 | +0.00290 [+0.00007, +0.00756] |

The candidate failed the +0.0025 development gain bar and the positive lower
bound. The 2026 sign agreed, but six resampling blocks from one reused season
cannot rescue the development result. The replay conditions on both players
actually playing, so it does not test correlated absences or in-game scoring.
It also does not test legal-roster decision outcomes or win-odds accuracy.
Both splits reuse box outcomes (history look 15 and 2026 look 21 at run time,
16 and 22 in the merged ledger).
[Aggregate results and source hashes](../research/game_overlap/results.json).

Keep independent scoring draws in the forecast. If the exposure audit later
shows material swings in real matchups, register a new prospective test against
unchanged matchup v2.2 using frozen pregame lineups and realized fantasy margins.
