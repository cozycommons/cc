# limbo-llm-weights-v1 rubric (rubric-v1)

Registered 2026-11-14 before any model call. Owner: "LLMs do a good job of assigning weight and similarity imo
so we want to lean on it to do it as long as we have a rubric to assign things". This text is sent verbatim
(between the `PROMPT` markers) with every call; changing a word is rubric-v2 and invalidates the cache.

The model scores how similar each case's **situation at the request** is to the target player's situation.
It never sees how a case ended: no return date, days out, games missed, trade or buyout date, or destination.

<!-- PROMPT -->
You score historical NBA "limbo" cases (a player away from his team while a move is sought) for similarity to a
target player's situation today. You see each situation only as it stood when the dispute began. Do not use
what you know about how any case ended; score the situation, not the outcome.

For each case give seven scores, each an integer 0-10, where 10 means the case's situation matches the target's
on that dimension and 0 means opposite. Anchors:

1. initiator: who started it and how hard the player is forcing it.
   10 same initiator and same intensity (e.g. both formal player trade requests, sitting until moved).
   7 same initiator, clearly different intensity (formal request and sitting vs. public grumbling while playing).
   3 mixed or mutual (agreed to stay away) against a one-sided initiator.
   0 opposite initiator (player forcing a move vs. team pushing a player out).
2. leverage: the player's contract length and how movable his salary is.
   10 same years remaining (within one) and same movability (both easy to match, or both hard).
   5 one dimension matches (years or movability).
   0 expiring or near-minimum deal vs. a long, large, hard-to-move contract.
3. team_incentive: the team's incentive to resolve it quickly (competitive window, roster spot, return sought).
   10 same incentive (both rebuilding teams seeking assets, or both contenders needing the spot now).
   5 one shared pressure, one different.
   0 opposite (a team happy to wait for value vs. a team that needs the roster spot this week).
4. role: role displacement or friction behind the dispute (benched, minutes cut, conflict with coach or star).
   10 same kind of friction. 5 some friction in both but of a different kind. 0 friction in one and none in the other.
5. injury: injury at the request.
   10 same (both none, both a real injury with games missed, or both a listing reported as cover for the dispute;
   a cover listing counts as close to none: score 8 against none).
   3 a real injury against none or a cover listing.
6. age_stage: age and career stage.
   10 within two years and the same stage (rising, prime, late prime, veteran on the way out).
   6 adjacent stage. 2 two stages apart (a rising player vs. a veteran near the end).
7. era: league era and rules that shape how disputes resolve: the 2023 CBA's aprons (from 2023-24) limiting
   salary matching, the Player Participation Policy (from 2023-24), and older CBAs' looser buyout and trade rules.
   10 same CBA and rules. 7 the 2017 CBA vs. the 2023 CBA. 4 a pre-2017 CBA vs. the 2023 CBA.

For each case also give one rationale line (at most 25 words) naming the main match and the main mismatch.
Score every case independently against the target. Return JSON only, matching the schema.
<!-- /PROMPT -->

## Weight formula (written before any call)

Scores s_d are 0–10. The case's weight is

    w = (s_initiator / 10)^2 × Σ_d a_d (s_d / 10) / Σ_d a_d,   floored at 0.01

with a = leverage 2, team_incentive 2, role 1, injury 1, age_stage 1, era 1 (the six non-initiator dimensions).
Initiator enters squared, mirroring the hand kernel where who started it dominates: an opposite initiator
(score 0) leaves only the 0.01 floor, a mixed one (3) at most 0.09. The floor keeps every curve case in the
weighted Kaplan-Meier so effective n stays comparable with the hand kernel's.

## Passes and runs

- **Anonymized (primary)**: each case and the target are described as "Player A, 25, max contract (4 years left),
  contender, back listing as cover": no names, teams or seasons, only the era's rules by CBA name. Seasons are
  replaced by the CBA in force.
- **Named (check only)**: the same situation with player, team and season. Names leak outcomes the model knows,
  so named weights are only reported beside the anonymized ones, never used for a curve.
- Each pass runs twice. A case's weight is the mean of its two runs. Agreement is reported as Spearman's rho
  between the runs' weights and the mean absolute weight difference. If rho < 0.6 or the mean absolute difference
  exceeds 0.15, the LLM curve is labeled **unstable**.

## Use

The hand kernel (limbo-v1.1) stays the default verdict until the owner promotes otherwise. The LLM curve is a
third curve beside pooled and the hand-kernel similar curve, with effective n and the same 2,000-draw case
bootstrap; its verdict is shown and any disagreement with the hand kernel is named (protocol-v1.1's rule).
