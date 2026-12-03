# Luck ledger (luck-neutral-v1)

Unproven, display only. Edge hunt, owner brief 2026-11-26 ([handoff](handoff/edge-hunt-1126.md)).

## The gap

[Strategy](strategy.md) bet 3 says "Fade luck, buy bad luck. Never rank on raw recent form." The value
autopilot ranks on, observed-v1.1, is raw FPTS: halfway between the last five and the season. Under this
league's scoring a made two is worth 4 FPTS more than a miss, a three 6 and a free throw 2, so makes over
expectation are the largest noise term in a five-game mean. Before this, shooting luck existed only as a
threshold flag ([fraud watch](fraud-watch.md) `shooting_luck`: z ≥ 1.5, add protection only) and a tag
(buy-low-v1). Nothing put luck in FPTS, both ways, for every player.

## The rule

Luck-neutral FPTS keep every attempt, rebound, assist, steal, block and turnover as played and replace only
the makes with expected makes at the player's own rate:

    FPTS − 4 × (2PM − p2 × 2PA) − 6 × (3PM − p3 × 3PA) − 2 × (FTM − pft × FTA)

The swings come from the league's saved scoring. Each rate is the player's makes over attempts in the two
earlier seasons (`luck_prior.json`, built by `scripts/luck_prior.py`) plus this season, shrunk toward last
season's league rate at 100 two-point, 300 three-point and 30 free-throw pseudo-attempts. The constants were
fixed before scoring and are not fitted. The **luck-neutral value** is observed-v1.1's own rule and constants
applied to those lines. `shift` is that value minus the shipped one; ±1.5 tags a row Lucky or Unlucky.

A **flip** is a row where the cold-slump test applies on one basis and not the other (a cold-shooting star
whose raw line is a slump and whose luck-neutral line is not). Its shift is the rule's threshold, not luck, so
it is marked and never tagged. On history the cold-slump domain gained nothing from the luck-neutral value
(+0.06 [−0.10, +0.22]): the cold rule is already a crude luck correction there.

## What was scored

Three protocols, each committed before its outcome (`research/luck/`). All history is reused box data.

| Protocol | Question | Bar | Result |
| --- | --- | --- | --- |
| [luck-neutral-v1](../research/luck/protocol-forecast.json) | Does observed-v1.1 on luck-neutral lines forecast the next 14 days better than on raw FPTS? 2020–25 dev, 2026 exposed, about 3,400 anchors a season | RMSE gain ≥ 0.25, dev lower bound > 0, 2026 positive | **Fail: significant, below the useful bar.** Gain 0.19 [0.17, 0.21], six of six seasons, 2026 +0.15 |
| [luck-neutral-sim-v1](../research/luck/protocol-sim.json) | In the league sim's shipped autopilot shape, do luck-neutral prices win points? 100 paired runs a season | 6 of 6 dev seasons one sign, 95% t excludes 0, ≥ +100 points, 2026 same sign | **Unclear.** +115 ± 170 points a season (+180 +180 +272 −113 +234 −63), weekly wins +0.7 ± 1.4 pp, adds 89 → 82. 2026 not opened (no dev passer) |
| [luck-ledger-v1](../research/luck/protocol-prospective.json) | On this season's live lines, is the luck-neutral value closer on tagged rows over the next 14 days? | Tagged gain ≥ 0.25 with lower bound > 0, 150+ rows, 60+ players, judged 2027-01-25 | **Pending.** `courtside luck --score` |

Descriptive, from the forecast pass (not verdicts):

| Slice (dev mean) | observed-v1.1 minus actual | luck-neutral minus actual | RMSE gain |
| --- | ---: | ---: | ---: |
| Last five carried ≥ +2 luck a game (27% of rows) | +1.90 | −0.56 | 0.34 [0.23, 0.45] |
| Last five carried ≤ −2 luck a game (24%) | −1.77 | +0.27 | 0.33 [0.25, 0.40] |
| Hot (last five ≥ 1.2 × trailing) | +1.16 | +0.13 | 0.29 [0.18, 0.40] |
| Cold-slump domain | +0.37 | +0.06 | 0.06 [−0.10, 0.22] |

**Persistence.** Of each FPTS per game of shooting luck in the last five, 5% showed up in the next 14 days
(slope 0.05). Of each FPTS of everything else above the season level (volume, minutes, rebounds, assists,
stocks), 29% did. Raw form mixes the two.

**This season, retrospective.** One implementation read of the prospective scorecard on the three origins
before registration (Oct 26, Nov 2, Nov 9; look 1 on live lines, seen by earlier studies): tagged rows
+0.77 [0.33, 1.24] RMSE on 418 rows (238 players), all rows +0.51 [0.22, 0.80]; observed-v1.1 ran 3.6 high
on lucky players and 2.2 low on unlucky ones. Early in a season the season mean is itself a few games of
luck, which may be why this is larger than the full-season history. That split by games played was **not**
scored on history; it is a hypothesis for a later protocol, not a result.

The first forecast pass kept All-Star weekend exhibition rows (the clean layer files them under
`season_type` 2; cold-slump-v1's runner has the same filter). One disclosed rerun on the corrected loader
gave 0.192 [0.171, 0.213], the same verdict; both outputs are in `research/luck/`.

## Surface

`courtside luck [NAME ...] [--score] [--json]`, read-only. It copies the box lines, scoring and saved Radar
and workbench into memory and closes the store.

- Free agents the raw number oversells and undersells, with each one's pool rank on the shipped value and on
  the luck-neutral one.
- Ours running lucky (the market sees the raw number) and unlucky (do not sell low).
- Rivals running unlucky and lucky (do not pay for it).
- Each row: last five raw = luck-neutral, a signed bar, luck per game split into twos, threes and free
  throws, the season's luck, and value shipped → luck-neutral.

`value` is observed-v1.1 recomputed from box lines, the rule's input before ESPN bias, minutes trend, fraud
watch and the other corrections. It is not autopilot's final price.

## Boundaries

No forecast, lineup, planner, autopilot, gate, trade or publish path reads `luck.py`. Fraud watch's
`shooting_luck` flag is unchanged. A tag authorizes nothing. `tests/test_luck.py` holds the
module's copy of observed-v1.1 to `autopilot.apply_realized` and to the research runner that was scored.

## Limits

- Skill rates use league-average priors, not shot location. A rookie rim-runner's 2P% is pulled toward the
  league rate for his first few hundred attempts; such rows are marked `thin history`, and on history that
  subset gained least (0.08).
- Luck here is makes only. Steals and blocks (4 FPTS each) are as noisy and are left as played.
- The sim has no fraud watch, so its +115 is an upper bound on what luck-neutral prices add beside the flag.
- A change to a constant or to the prior file's seasons is a new version and restarts the scorecard.
