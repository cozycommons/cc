# Teammate out v1

Pre-registration, 2026-11-13, before implementation or scoring. One fixed
candidate, no threshold search. UNPROVEN, private, token-free, display only.
Question: does a long absence of a high-volume teammate predict a useful increase
in minutes and fantasy points? This is association, not an injury causal effect.

Eligibility: saved ESPN Out, return at least 14 days after the first observation
of the current Out spell, or unknown. High usage proxy: at least 15 mean FGA and 28 median
minutes in five pre-spell played games. Eligible beneficiaries are active players
in Radar's saved roster/pool and saved workbench rosters (including rival pickups).
The injury feed is read locally; no network or model calls.

Baseline: last ten played games strictly before the first saved Out observation
(or the feed's earlier announcement timestamp), minimum five. Freeze that baseline
for the entire spell, not a rolling post-injury mean. Estimate same-star/team/season
with-minus-without differences from clean regular-season boxes since 2019-20,
minimum five played games in each group. Otherwise use comparable high-volume
absences, matched to beneficiary minutes buckets (0–15, 15–25, 25+), with at least
five paired player/star/season comparisons. Half-shrink differences toward zero;
show positive FPTS and minutes opportunities only (at least +1 FPTS and +1 minute).
No position matching or claim that every teammate inherits equal opportunity.

Historical absence proxy: missing/zero-minute star inside his first/last played
game on that team that season. This can include rest, suspension and coverage
gaps. It misses season-ending absences. Report COVID seasons 2020/2021 separately.
Differences are descriptive, look 1 for this signal, reused NBA outcomes already
examined in other studies. They promote nothing. No fitted or selected variants.

Prospective: first daily evaluation is append-only; repeat daily freezes retain
the spell's original baseline and prediction. Score each unique player/star spell
once, using played games after its first freeze and before the first saved
non-Out report or first star appearance, capped at 28 days. At least three
beneficiary appearances; fewer are insufficient, never a zero. Hit: realized
FPTS increase >= 2 and minutes increase >= 2. Report actual minus baseline,
prediction errors, and squared-error improvement against the zero-bump baseline.
Include untagged same-team candidates as controls. Daily results are descriptive.
Judgment: 2026-12-15, minimum 30 unique player/star spells across 10 stars;
otherwise underpowered. Useful effect: >= 0.5 FPTS RMSE improvement vs zero bump,
with star-clustered uncertainty required before any promotion request. Owner alone
promotes. Repeated daily rows are never independent evidence.

Fraud watch's `borrowed_role` uses its existing shrunk minutes baseline and
observed +4 minute rise, with stronger concern near return. Playbook fliers
reject a role borrowed for less than 14 days. Teammate out estimates the longer
opportunity before that rise; it neither clears fraud protection nor promises a
lasting post-return role. It reuses minutes-trend boxes and fraud-watch scoring,
team resolution and saved roles rather than changing either estimator.

Collection rides pundit-watch after tags. `courtside teammate-out` opens the app
DB read-only; the eye-test API and tag evidence show the saved daily report and
scorecard. No forecast, lineup, autopilot, trade gate or publish reader.

Pre-scoring implementation correction: star eligibility uses median minutes,
so an injury-exit game does not exclude the high-volume player whose absence is
being measured. Curry's ten-game mean was 26.5 after a six-minute exit. No
outcomes or candidate estimates had been inspected before this correction.

## Historical sanity, look 1 (2026-11-13)

Reused outcomes; descriptive only. Cutoff 2026-11-12 UTC. Paired rows require
five played games with and five without the star; only regular season, inside
the star's same-team stint. No causal absence labels. Net share sums covered
teammates' unshrunk differences, divided by one star's mean volume per
star/team/season. Unequal teammate exposure means this is not a conservation
identity; missing players and team pace can move the share above or below 100%.

| Seasons | Paired teammate/star seasons | Star/team seasons | Mean teammate minutes / FGA gain | Net vacated minutes / FGA share |
| --- | --- | --- | --- | --- |
| 2019-20 (COVID) | 293 | 26 | +2.76 / +1.68 | 94.2% / 104.6% |
| 2020-21 (COVID) | 452 | 40 | +2.62 / +1.55 | 87.8% / 98.6% |
| 2021-22 onward | 2,550 | 219 | +2.88 / +1.64 | 98.8% / 106.2% |

Current same-Curry history: Podziemski +3.76 FPTS, +2.81 minutes,
+1.61 FGA (162 with / 56 without games over three seasons); Melton +0.47
FPTS, +1.10 minutes, +1.53 FGA (25 / 24, one season), below tag threshold.
These are half-shrunk historical differences, not added to any forecast.
Green -1.62 FPTS, +0.38 minutes: no positive-opportunity tag.

Reproduce the fixed descriptive summary (no network or database writes):
`COURTSIDE_DATA_DIR=$(mktemp -d) ~/repos/courtside/.venv/bin/python scripts/teammate_out_sanity.py --source-data ~/.local/share/courtside`.
The original look is recorded in `research/looks.jsonl`; rerunning this summary
is a reproduction of the same look, not new promotion evidence.

Before the first daily freeze (or when it is older than 36 hours), read-only
surfaces compute a preview from saved inputs (`frozen: false`). It enters no
scorecard until pundit-watch freezes it. Ended spells are removed on the next
read, including an observed return game before ESPN clears the Out listing.
