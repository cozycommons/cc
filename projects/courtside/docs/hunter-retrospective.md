# Hunter's final-add decision, November 15, 2026

The saved decision was close enough that a fixed injury-history sensitivity changes its winner.
That is a reason to test how we price final-add risk, not proof that another player would have
won this matchup. This is a descriptive case with already-seen outcomes. Nothing is promoted.

## What happened

We dropped Hunter for Edey on November 9. On November 14 at 11:51 PM Pacific, the verified
next-day transaction brought Hunter back for Cameron Johnson, using the seventh and final
matchup acquisition. Saturday's roster stayed unchanged; Hunter's start was for Sunday.

The injury archive first observed Sunday's hip designation at 4:21 PM Pacific, with ESPN's
item dated 4:18 PM. Hunter was Day-To-Day. The archive first observed OUT at 5:20 PM, with
the item then dated 5:16 PM. These are evidence arrival times, not injury onset times.
The day-wide acquisition lock had already passed. The last add was also already spent.
Learning the OUT designation faster would not itself have created a legal Sunday replacement.

The archive also records a distinct illness episode on November 6. Hunter's saved starting
lineup scored zero that day, and his November 8 start scored 16. Those establish an earlier
interruption; they do not establish that the later hip problem was clinically predictable.
The retained lineup table is partial, so this is not an exhaustive missed-start count.

## Reproduce the choice before judging it

The last saved plan before submission was captured at 11:38 PM Saturday, about 13 minutes
before the transaction. Its complete corrected cards, calendar, lineup slots, protections,
keep-cost inputs and one remaining add survive. The replay restores integer NBA team keys
from JSON and reproduces the saved Hunter gain of **19.36 credited points**.

The runner evaluates holding Cameron and every captured free agent for that same drop,
effective Sunday, through the existing legal-slot engine. Of 213 pool cards, 43 pass that
path's eligibility checks and 170 are refused. This is exhaustive for this captured drop and
date, not every roster strategy. A captured eligible card is not proof that a fresh ESPN
read, pending-offer review and execution would have passed thirteen minutes later.

| Alternative | Saved-basis marginal credited points | Relative-durability sensitivity |
| --- | ---: | ---: |
| Hunter for Cameron | +19.36 | +18.32 |
| Kuzma for Cameron | +17.97 | +18.33 |
| Hold Cameron, spend no add | 0.00 | 0.00 |

Each column uses its own identically adjusted hold baseline. All three preserve the shared
budget and legal slot matching; the two swaps each create nine Sunday credited starts
versus eight for holding. The table compares forecasts, not realized counterfactual points.
The 0.01-point sensitivity lead is numerical near-equivalence, not a meaningful advantage.

## The mechanism we missed in the explanation

Durability was already present in the decision inputs. Hunter's saved long-run share was
0.7313 and league-relative factor 0.9464. Keep-cost-v2 applies that factor to next-week keep
value. Both Hunter and Kuzma had zero retained keep cost in this case, so that channel did
not distinguish the final-add choice. Remaining-game production did not use those factors.
The earlier chat claim that durability was entirely display only was incorrect.

Hunter's card also contained a 1.2248 minutes multiplier, supported by his five saved played
games at 36, 38, 31, 34 and 42 minutes. That was real evidence for playing-time upside.
But the same card explicitly labeled missed games **unverified**. A history of played games
is not complete attendance evidence, and an absence of low-minute injury exits is not proof
of reliable availability.

The one fixed sensitivity multiplies each card's remaining-game projection by its own saved
league-relative durability factor, leaving unknown history neutral and keep cost unchanged.
It does not replace next-game probability with Hunter's 73% season share. The factor's use
at a one-game horizon is unvalidated, so the flipped winner is a research lead only.

## What this case establishes

Hunter was a defensible but fragile top choice: his original edge over the runner-up was
only 1.39 expected points. The engine could have shown the near alternative, attendance
coverage and the consequence of spending the final add together. The case does not show
that Hunter should always be avoided, that Kuzma would have won, or that saving the add
would have allowed a swap after the daily lock. Sunday alternatives were not graded from
final saved counting-player results in this pass; the matchup was still live.

A follow-up study should freeze final-add choices before news arrives and compare the
unchanged planner against one fixed, horizon-appropriate availability adjustment. Score
legal credited points, missed starts and acquisition use, including players whose adjustment
hurts. Preserve the same pools, locks and budget. Today's case can motivate that protocol;
it cannot supply its acceptance evidence or justify a threshold tuned to choose Kuzma.

## Rebuild and evidence

Run from the repository with its Python environment:

```sh
.venv/bin/python scripts/hunter_retrospective.py \
  --output "$HOME/.local/share/courtside/reports/hunter-retrospective-2026-11-15.json"
```

The database opens with `mode=ro` and `query_only`. Results must be written outside the repo;
the runner emits selected fields, not account payloads or credentials. The private JSON
contains the input hash, observation timestamps, all scored alternatives, refusals and
saved lineup coverage. Later runs may find later results; `outcomes_as_of` identifies them.
The comparison uses current pure scoring code, not a historical executable; reproducing
the saved gain is a necessary check, not proof that every historical code path is identical.

The [fixed scope](../research/hunter-retrospective/protocol.json) records two harness corrections:
the captured pool contained 213 cards, above an assumed 200-card cap, and JSON calendar keys
needed conversion back to integers. Neither failed run supplied candidate evidence. The
successful pass used one sensitivity with no fitted parameters. Synthetic tests check the
serialized calendar, neutral missing history, input immutability and locked-day refusal.
