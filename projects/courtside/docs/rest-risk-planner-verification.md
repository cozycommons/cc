# Rest-risk planner verification, 2026-11-10

Verified against a SQLite online backup of production captured at Radar
`2026-11-10T17:08:18.099352+00:00`, saved rest run `2026-11-10T17:05:54.216870+00:00`.
The verification connection opened the backup with `mode=ro`; socket connections raised an error.
The switch was overlaid in memory, without changing production preferences or accessing ESPN.
Artifacts: `/tmp/courtside-rest-planner/check.py` and `check2.txt` on the Mac mini.

## Wiggins for Henderson, next day

Saturday 2026-11-14, in both cases 4 → 5 starts, Wiggins fills SF:

| Switch | Before points | After points | Saturday gain | Matchup gain |
| --- | ---: | ---: | ---: | ---: |
| off | 124.3 | 145.2 | +20.9 | +3.7 |
| on | 100.8 | 118.9 | +18.0 | +2.4 |

These are scenario prices, not transaction recommendations or authorizations.
The main totals carry the discount; CLI keeps the saved rest-risk notes.

## Week plan from the saved snapshot

Off retains the saved plan, +53.77 points:

1. November 12: Oso Ighodaro for Scoot Henderson.
2. November 13: Andrew Wiggins for Oso Ighodaro.
3. November 15: Kyle Kuzma for Andrew Wiggins.

On rebuilds the same snapshot with date factors, +52.22 points:

1. November 12: Oso Ighodaro for Scoot Henderson.
2. November 14: Cameron Johnson for Oso Ighodaro.
3. November 15: Aaron Nesmith for Cameron Johnson.

The engine is a bounded search; these gains do not establish an optimum.

## Hold costs

Both runs price Henderson, Gafford, Green, Anunoby and Peterson at +0.00 release cost.
McCain stays guarded and unpriced. The other seven players remain outside the lowest-six
release search and unpriced. The saved-plan basis changes from +53.77 off to +52.22 on.
Per-game values and the 22.89 hold bar are unchanged. Missing saved hold reasons remain unknown.
