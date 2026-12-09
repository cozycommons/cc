# Limbo v1 and v1.1

`backend/courtside/limbo.py`, version `limbo-v1`. Owner, 2026-11-14: "do the math and build it in ...
refine the model and identify when we need to pivot and make sure we have empirical evidence for this
bar. Never results based only statistical based and probability".

**Unproven and display only.** No forecast, lineup, gate, autopilot, keep-cost or publish path reads it.
`publish.py` loads none of it (publish-privacy list in `tests/test_boundaries.py`). Promotion is the
owner's call.

## The question

For a player away from his team with no injury timeline (trade request, holdout, personal reasons, not
with team, suspension): how long until he plays again, what is he worth afterwards, and when should we stop
holding him? Every number below comes from named cases: the official-report spells (`research/limbo/results.json`
lists every spell over 14 days by name) and 20 curated star cases ([cases.json](../research/limbo/cases.json)),
each verified against our box archive.

Preregistered in [research/limbo/protocol.json](../research/limbo/protocol.json) (commit 51d0a06a) before any
spell outcome was computed. Runner: `scripts/limbo_study.py` (`--check` builds without opening the test split).

## Step 1: the cases

### Official report, 2020–2026 (rotation players)

A limbo spell is absence-v1's spell (Out listings sharing the same next played game) with any listing for
Personal Reasons, Not With Team or a suspension (COVID, isolation and reconditioning excluded). Rotation:
3 of the team's last 5 games, or 20+ games at 15+ minutes last season when the season is younger.

| Category | Spells (players) | Median days back | Back ≤7d | Back ≤14d | Not back that season | Traded ≤60d | Post/pre FPTS |
| --- | --- | --- | --- | --- | --- | --- | --- |
| away (personal, not with team) | 447 (296) | 5 | 57% | 72% | 55 | 28% | 0.975 (n 332) |
| suspension | 88 (72) | 3 | 71% | 81% | 4 | 8% | 1.05 (n 73) |

Most of these are short: a birth, a funeral, a one-game suspension. The long tail is where trades and
buyouts live (2024–26 away spells: 34% traded within 60 days).

### Curated star cases (box-verified)

Days and team games missed are computed from the ESPN box archive; request, trade and buyout dates are from
the sources in `cases.json` (unconfirmed fields are marked there). "Days" run from the first game missed to
the next game played for anyone.

| Case | Mode | Mechanism | Out from | Back | Days | Games missed | How it ended |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Ben Simmons 2021-22 | sitting | trade request | 10-20 | never | — | 82 | traded at the deadline (02-10), did not play for BKN |
| John Wall 2021-22 | sitting | team-agreed away | 10-20 | never | — | 82 | no trade; bought out in June |
| Kawhi Leonard 2017-18 | sitting | quad label, rift | 01-15 | never | — | 38 | traded in July |
| Carmelo Anthony 2018-19 | sitting | sent away | 11-10 | never | — | 71 | traded 01-22, waived 02-01 |
| Chris Paul 2025-26 | sitting | sent home | 12-03 | never | — | 61 | waived |
| Jae Crowder 2022-23 | sitting | team-agreed away | 10-19 | 02-24 | 128 | 60 | traded at the deadline (02-09) |
| Andre Iguodala 2019-20 | sitting | team-agreed away | 10-23 | 02-09 | 109 | 52 | traded deadline week (02-05) |
| Kevin Porter Jr. 2020-21 | sitting | personal, conduct | 12-23 | 03-11 | 78 | 35 | traded 01-22, G League first |
| Andre Drummond 2020-21 | sitting | benched for a trade | 02-14 | 03-31 | 45 | 20 | no trade; buyout |
| Blake Griffin 2020-21 | sitting | team-agreed away | 02-14 | 03-21 | 35 | 15 | buyout |
| LaMarcus Aldridge 2020-21 | sitting | team-agreed away | 03-02 | 04-01 | 30 | 15 | buyout |
| Jonathan Kuminga 2025-26 | sitting | request while benched | 01-25 | 02-24 | 30 | 12 | traded deadline eve (02-05) |
| Kyle Lowry 2023-24 | sitting | traded into limbo | 01-24 | 02-22 | 29 | 13 | buyout |
| Jimmy Butler 2024-25 | sitting | request, suspensions | 01-23 | 02-08 | 16 | 8 | traded deadline week (02-05) |
| Russell Westbrook 2022-23 | sitting | traded into limbo | 02-09 | 02-24 | 15 | 4 | buyout |
| James Harden 2023-24 | sitting | trade request | 10-26 | 11-06 | 11 | 5 | traded 10-31 |
| James Harden 2020-21 | playing | trade request | | | | 1 of 9 | traded 01-14 |
| Jimmy Butler 2018-19 | playing | trade request | | | | 3 of 13 | traded 11-10 |
| Anthony Davis 2018-19 | playing | trade request | | | | 17 of 32 | not traded in season; sat often |
| Kyrie Irving 2022-23 | playing | trade request | | | | 1 of 1 | traded 02-05/06 |

**H1 (sitting cases return only through a move): held in every case.** 16 sitting cases, 0 returned to the
old team that season, 11 returned only after a trade, buyout or waiver, 5 never came back that season.
Trade requests were resolved at the deadline or by a buyout, never by the player relenting. Players who kept
playing while asking out (Harden 2021, Butler 2018, Irving) missed a game or three before the trade.

## Step 2: the hold value

- **P(back by d | out t days)**: Kaplan-Meier of days until the next played game, censored at season end,
  per category; past the last day with 5 at risk it continues at the pooled hazard of days 14+. A player
  whose news-watch class is away_from_team with "trade" in its summary uses the curated **sitting** curve
  (n 16, 11 returned): 0% back within 7 days, 6% within 14, 38% within 30, 50% within 60, 56% within 90.
- **Value after return**: the hold list's corrected value × m. m = 0.93 for official-report spells (post
  30 days over pre 30 days, rosterable spells, fit 2020–23, n 98); 1 for the sitting curve (too few windows).
- **H(t)**: the best expected points from keeping him, over every later give-up day; **C(t)**: replacement
  level × 0.473 games a day for every day left. In an IR slot nobody needs, C = 0, so the verdict is **hold**.
  On the bench, the **pivot** is the first day H − C ≤ 0.5 points.

## Step 3: the test

Fit 2020–23, scored once on 2024–26 rosterable spells (pre value ≥ that season's replacement level), bench
case. **Look 1 of `limbo:2024-2026`, reused** (absence-v1 and the 11-08 severity-word study saw overlapping
official-report spells). Realized points per roster spot per spell, his actual FPTS while held plus
replacement × games a day after a drop, through his team's last regular-season game.

| Policy | Mean points per spell (111 spells, 79 players) |
| --- | --- |
| always hold | 861.9 |
| drop after 14 days | 897.1 |
| limbo-v1 | 952.1 |

Gaps (player-cluster bootstrap, 2,000 draws): vs always hold **+90.2 [+53.3, +134.3]**, vs drop-14
**+55.0 [+28.6, +85.9]**. **Preregistered bar: pass.**

**But the pass is mostly not limbo timing (post-hoc diagnosis, same look).** The policies differ on 49
spells. 35 are day-0 pivots on players whose pre value × 0.93 is under replacement (Miles McBride,
Anfernee Simons 2026, Clint Capela, Jusuf Nurkić): the scoring credits a replacement with every team game,
no missed games, so dropping a near-replacement player wins on paper. On the 14 spells where limbo-v1 timed
a pivot (day 3+), it is **+2.7 points per spell vs drop-after-14, a wash**: it wins on long spells (Norman
Powell, RJ Barrett, Coby White, Isaiah Stewart) and loses on stars back within 6–8 days (Damian Lillard,
Immanuel Quickley, Andrew Wiggins) or dropped before a late return (Paul George, Trae Young, Anthony Davis).
Read it as: the evidence supports "don't bench-hold a near-replacement player in limbo", not a better
timing rule than 14 days. A fix (replacement credited at a realistic play rate) would be a new look on a
reused split; not run.

Curated sitting cases walk forward (each scored on a curve from earlier cases only, descriptive): limbo-v1
pivots on day 0 in all 8 scoreable cases. That beat holding for Griffin, Drummond, Aldridge, Lowry,
Kuminga and Chris Paul and lost for Butler 2025 (back in 16 days at 35 FPTS/g: 1,176 held vs 897) and
Westbrook (back in 15 days).

## v1.1: the similarity curve (owner, 2026-11-14)

Owner: "Ok great update it", then "more examples if there are any to harden the data" and "what about if there
are injuries and ask for out". v1's sitting curve weights every case equally, so it mixes players who asked out
(the team wants value back) with veterans a team pushed aside on the way to a buyout. Murray asked out.

**Unproven and display only**, same boundaries as v1. Registered in
[protocol-v1.1.json](../research/limbo/protocol-v1.1.json) (commit 5cbc8983) before any weighted number existed.
Runner: `scripts/limbo_study.py --v11` (box and player archives only; it never opens the official-report split
or its look counter). Results: [results-v1.1.json](../research/limbo/results-v1.1.json).

### The weighting rule (written before looking)

w = initiator × age × salary × team × injury × era, each 1 when the case matches the live player:

| Feature | Match | Mismatch | Unconfirmed |
| --- | --- | --- | --- |
| initiator (player / team) | 1 | 0.1 | case kept out of the curve |
| age band (<26, 26–31, 32+) | 1 | 0.7 adjacent, 0.5 two apart | 0.75 |
| salary tier (share of cap: <10%, <25%, more) | 1 | 0.8 adjacent, 0.6 two apart | 0.8 |
| team motivation (old team's record: ≥ .600 contender, ≤ .400 rebuilding; last season under 10 games) | 1 | 0.8 | 0.9 |
| injured at request (real vs none/listed; a cover listing counts as none) | 1 | 0.8 | 0.9 |
| era: season before 2019 | — | × 0.75 | — |

The smallest same-initiator weight (0.144) beats the largest other-initiator weight (0.1), so who started it
dominates. The curve is a weighted Kaplan-Meier (at-risk and events are weight sums; the 5-cases-at-risk cut-off
and the days-14+ tail are v1's). Effective n is Kish's (Σw)²/Σw². Bands: 2,000 bootstraps over cases (seed 1114),
2.5th–97.5th percentiles, for P(back) and for the bench pivot day. The conservative date is the pivot on the
band's low edge (pointwise 2.5th-percentile P(back)). The curves disagree when the bench verdicts differ in kind
or their pivot dates are more than 7 days apart.

### The cases (36: 28 sitting, 27 in a curve)

Added 16 cases: in the curves, **7 player-initiated** (Bledsoe, Iverson 2006-07 and 2009-10, Artest, Okafor,
Dragić, J.R. Smith) and **4 team-initiated** (Marbury, Odom, Kemba Walker, Cousins); Kanter 2018-19 is shown
but kept out (no formal request: "get me out of here", then a denial); 4 playing cases (Carmelo 2010-11,
Stephen Jackson, Vince Carter, De'Aaron Fox). Every date is checked against the ESPN box archive, which reaches
back to 2002 (so pre-2019 cases are box-verified, not just sourced). Each case's sources, salary source and
initiator reason are in [cases.json](../research/limbo/cases.json); candidates left out, with why, are under
`excluded` there (Lillard 2023 and George 2019: offseason requests with no in-season games; Ingram 2024-25: no
request, a real ankle injury; Morant: discipline; Beal, Siakam, LaVine, Grant: no in-season request found).

Reclassified from the brief, from sources: **Kevin Porter Jr. is team-initiated** (Cleveland told him to clear
his locker after an outburst at the GM and moved on; he made no request). **Iguodala is player-initiated** (he
agreed not to report, Memphis refused a buyout and wanted assets, and he was ready to sit the season unless traded
to an approved team). **Kawhi is player-initiated** with a **real** injury (his camp's rift over the quad's handling;
formal request 2018-06-15).

| Case | Mode | Initiator | Age | Salary | Team | Injury at request | Days | Games missed | In curve |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Ben Simmons 2021-22 | sitting | player | 25 | high | contender | listed | not back | 82 | yes |
| James Harden 2023-24 | sitting | player | 34 | high | contender | none | 11 | 5 | yes |
| Jimmy Butler 2024-25 | sitting | player | 35 | high | neutral | none | 16 | 8 | yes |
| John Wall 2021-22 | sitting | team | 31 | high | rebuilding | none | not back | 82 | yes |
| Jae Crowder 2022-23 | sitting | player | 32 | low | contender | none | 128 | 60 | yes |
| Andre Iguodala 2019-20 | sitting | player | 35 | mid | neutral | none | 109 | 52 | yes |
| Carmelo Anthony 2018-19 | sitting | team | 34 | low | rebuilding | none | not back | 71 | yes |
| Blake Griffin 2020-21 | sitting | team | 31 | high | rebuilding | none | 35 | 15 | yes |
| Andre Drummond 2020-21 | sitting | team | 27 | high | rebuilding | none | 45 | 20 | yes |
| LaMarcus Aldridge 2020-21 | sitting | team | 35 | mid | neutral | none | 30 | 15 | yes |
| Russell Westbrook 2022-23 | sitting | team | 34 | high | neutral | none | 15 | 4 | yes |
| Kyle Lowry 2023-24 | sitting | team | 37 | mid | neutral | none | 29 | 13 | yes |
| Kawhi Leonard 2017-18 ¹ | sitting | player | 26 | mid | contender | real | not back | 38 | yes |
| Jonathan Kuminga 2025-26 | sitting | player | 23 | mid | neutral | real | 30 | 12 | yes |
| Chris Paul 2025-26 | sitting | team | 40 | low | rebuilding | none | not back | 61 | yes |
| Kevin Porter Jr. 2020-21 | sitting | team | 20 | low ² | rebuilding | none | 78 | 35 | yes |
| James Harden 2020-21 | playing | player | 31 | — | contender | none |  |  | no |
| Jimmy Butler 2018-19 | playing | player | 29 | — | neutral | none |  |  | no |
| Anthony Davis 2018-19 | playing | player | 25 | — | neutral | real |  |  | no |
| Kyrie Irving 2022-23 | playing | player | 30 | — | contender | listed |  |  | no |
| Eric Bledsoe 2017-18 (new) ¹ | sitting | player | 27 | mid | rebuilding | none | 18 | 9 | yes |
| Allen Iverson 2006-07 (new) ¹ | sitting | player | 31 | high | rebuilding | none | 14 | 6 | yes |
| Ron Artest 2005-06 (new) ¹ | sitting | player | 26 | mid ² | neutral | none | 50 | 22 | yes |
| Jahlil Okafor 2017-18 (new) ¹ | sitting | player | 21 | low | contender | none | 36 | 17 | yes |
| Goran Dragic 2021-22 (new) | sitting | player | 35 | mid | neutral | none | 103 | 45 | yes |
| J.R. Smith 2018-19 (new) | sitting | player | 33 | mid | rebuilding | none | not back | 67 | yes |
| Allen Iverson 2009-10 (new) ¹ | sitting | player | 34 | low | rebuilding | none | 30 | 14 | yes |
| Stephon Marbury 2008-09 (new) ¹ | sitting | team | 31 | high | rebuilding | none | 121 | 57 | yes |
| Lamar Odom 2011-12 (new) ¹ | sitting | team | 32 | mid | neutral | none | not back | 9 | yes |
| Kemba Walker 2021-22 (new) | sitting | team | 31 | low ² | neutral | none | not back | 23 | yes |
| DeMarcus Cousins 2020-21 (new) | sitting | team | 30 | low | rebuilding | none | 43 | 22 | yes |
| Enes Kanter 2018-19 (new) | sitting | unconfirmed | 26 | mid | rebuilding | none | 18 | 6 | no |
| Carmelo Anthony 2010-11 (new) ¹ | playing | player | 26 | — | contender | none |  |  | no |
| Stephen Jackson 2009-10 (new) ¹ | playing | player | 31 | — | rebuilding | none |  |  | no |
| Vince Carter 2004-05 (new) ¹ | playing | player | 27 | — | neutral | unconfirmed |  |  | no |
| De'Aaron Fox 2024-25 (new) | playing | player | 26 | — | neutral | none |  |  | no |

¹ Season before 2019: × 0.75. ² Salary tier inferred from a sourced contract (rookie scale, a six-year
extension, a two-year deal) because the exact season figure was not fetched; no plausible figure crosses a tier.
Age is at onset from the ESPN player-core archive; team is computed from the old team's box record.

### Kernel sensitivity (limbo-sensitivity-v1, owner 2026-11-14)

The v1.1 kernel is hand-set and 27 cases are too few to fit it, so the weights stay as they are. Instead: does the
verdict depend on them? **Descriptive, unproven, display only**; it changes no weight and promotes nothing. Grid
written down first in [protocol-sensitivity-v1.json](../research/limbo/protocol-sensitivity-v1.json) (commit
7b787a3f), full grid, 3^6 = 729 settings:

| Factor | Levels (as-is in bold) |
| --- | --- |
| initiator mismatch | **0.1**, 0.3, 1.0 |
| age (adjacent / two apart) | off 1/1, **0.7/0.5**, strict 0.5/0.25 |
| salary (adjacent / two apart) | off 1/1, **0.8/0.6**, strict 0.6/0.36 (age's rule: adjacent takes as-is two-apart, two-apart its square) |
| team motivation mismatch | 1.0, **0.8**, 0.5 |
| injury mismatch | 1.0, **0.8**, 0.5 |
| pre-2019 | 1.0, **0.75**, 0.5 |

An unconfirmed feature takes halfway to that setting's worst mismatch (as-is reproduces 0.75/0.8/0.9/0.9). Everything
else (cases, weighted KM, tail, PIVOT_SLACK, g, value, replacement) is v1.1's. Per setting: P(back) at 14/30/60 days
and by the deadline, effective n, IR verdict (H vs C = 0), bench verdict and pivot date. A factor's influence is the
pivot-day range across its three levels with the other five fixed, averaged over the 243 slices; it is named only when
it leads outright. No bootstrap per setting: the whole grid takes about 0.3 s, memoized with the rest of the panel.


### LLM rubric weights (limbo-llm-weights-v1, owner 2026-11-14)

Owner: "LLMs do a good job of assigning weight and similarity imo so we want to lean on it to do it as long as we
have a rubric to assign things". **Unproven and display only; the hand kernel stays the verdict until the owner
promotes otherwise.**

- **Rubric** ([rubric-v1.md](../research/limbo/rubric-v1.md), written before any call, sent verbatim, hash-checked):
  seven 0–10 scores with anchors (initiator and how hard he forces it; leverage: contract years and movability;
  the team's incentive to resolve it; role friction; injury at request; age and stage; era and rules: the 2023
  CBA's aprons and the Player Participation Policy), one rationale line each. Weight =
  (initiator/10)² × weighted mean of the other six /10 (leverage and team incentive count double), floor 0.01.
- **No outcomes sent.** Each case goes as its situation at the request
  ([limbo_situations.json](../backend/courtside/limbo_situations.json): intensity, contract, movability, friction
  plus the model's age, salary tier, team and injury); no return date, days, games missed, trade date or
  destination. Contract years and movability were written from knowledge on 11-14, unverified against a salary
  source. Two passes: **anonymized** (primary; no name, team or season, only the CBA in force) and **named** (a
  check, since names leak outcomes). Each pass runs twice with labels and order reshuffled.
- **Calls**: `courtside limbo --score-similarity [--player NAME] [--study]`, CLI only (`limbo_llm.py`; the server
  reads saved rows by SQL). Codex `gpt-6.1-terra`, read-only sandbox, empty private directory, strict output
  schema, no web search; fallback `claude -p` Sonnet with no tools under $2.00 a Pacific day. Cached per (target,
  case, rubric version, pass, run, snapshot hash) in the append-only `limbo_llm_scores`; a news-watch class or
  team change alters the target's hash and rescores, nothing else does.

Murray as of 11-14 (away from team, the study's fixed inputs; `scripts/limbo_study.py --llm` rebuilds
[llm-weights-v1.json](../research/limbo/llm-weights-v1.json) from the cache, byte-identical):

| Agreement | Spearman | Mean abs. weight diff |
| --- | --- | --- |
| anonymized run 1 vs run 2 | 0.979 | 0.025 |
| named run 1 vs run 2 | 0.994 | 0.022 |
| named vs anonymized (means) | 0.987 | 0.018 |

Stable (the bar is ρ ≥ 0.6 and diff ≤ 0.15), and names barely move it.

| P(back) from today | Pooled v1 (n 16) | Hand kernel (eff. 16.3) | LLM rubric (eff. 14.2) |
| --- | --- | --- | --- |
| 14 days | 12% [0–31] | 14% [0–34] | 13% [0–35] |
| 30 days | 38% [12–62] | 41% [16–65] | 47% [19–71] |
| 60 days | 50% [25–83] | 56% [31–81] | 60% [33–85] |
| NBA deadline | 56% [31–91] | 56% [32–83] | 60% [33–87] |

All three: IR hold, bench **pivot now** (LLM range 11-14 to 12-20). The LLM weighting flips no verdict in the
sensitivity summary. Where it differs from the hand kernel: it ranks Butler 2024-25 (0.61) and Harden 2023-24
(0.56) highest (same initiator, same rules, formal request) and Bledsoe (0.51) and J.R. Smith (0.54) lower than
the kernel's era/age match did, and it nearly zeroes every team-initiated case (0.01–0.08).

**Walk-forward** (each curve case against earlier cases only, anonymized run 1; look 1 under this variant, reused
data): 18 scored, pooled 18,490, hand 18,312, LLM 18,284 points (LLM − hand −28). Pivots differ in one case,
Kawhi 2017-18 again (LLM held to day 64, hand 61, pooled 42; he never came back). No evidence either way.

Cost: 28 Codex calls (4 Murray, 24 walk-forward), 0.68M input and 31k output tokens, $0 (plan quota),
23 s mean and 10.7 min of model time in total; the wall clock was longer while the shared database was busy. No Claude fallback was used.

### Walk-forward (descriptive, tiny n)

Each curve case scored on curves built only from earlier cases (≥ 3), bench case, limbo-v1's realized-points
rule, its own pre value. **Look 1 of this walk-forward under v1.1, on reused data** (v1's walk-forward looked at
the 16 v1 cases on 11-14; every outcome here is public knowledge). Not evidence for the official-report bar, which
is untouched.

| Set | Scored | Pooled | Similar | Always hold | Drop at 14 | Pivots differ |
| --- | --- | --- | --- | --- | --- | --- |
| all 27 curve cases | 18 | 18,490 | 18,312 | 8,149 | 16,289 | 1 |
| v1's 16 cases only | 8 | 7,521 | 7,521 | 4,147 | 6,307 | 0 |

The curves pivot on day 0 in 17 of 18 cases (most pre values sit near replacement). The one difference is Kawhi
2017-18: the similarity curve, leaning on Iguodala-, Crowder- and Dragić-type long returns, held to day 61 where
pooled pivoted at day 42; he never came back, so similar lost 178 points. One case; read it as no evidence either way.

### Injury at request (descriptive)

| Question | Answer | n |
| --- | --- | --- |
| Does a real injury lengthen time to return? | Kawhi never came back; Kuminga back in 30 days against a median of 36 for no-injury cases. Can't tell. | 2 vs 24 |
| ... after the trade? | Kuminga's new team held him 19 days after the trade; no-injury cases debuted a median ~4.5 days after the move (0–48). Ingram 2024-25, outside the set (no request), never played for Toronto. Points the expected way. | 1 (+1 reference) vs 18 |
| Does a listed injury behave like none? | Simmons (listed) never played that season; a real back injury after the trade kept him out at Brooklyn. Kyrie (playing, listed calf) missed one game. | 1 sitting |
| Value after return, real vs not | Kuminga 0.88 of pre; no-injury median 1.06 (13 cases). | 1 vs 13: too small |

For Murray the injury reading barely matters (effective n 16.3 vs 16.0, same verdicts) because only two curve
cases carry a real injury.

## Display

`courtside limbo [--json]` (read-only). Eye test's `players[id].limbo_hold` puts the panel on the player sheet;
`/api/plan` carries `limbo` for the Plan tab's Limbo card. For a trade request (category `sitting`) it shows
limbo-v1.1: per checkpoint (14, 30, 60 days, NBA deadline) the similar-cases and pooled v1 curves as a 95% band
with a tick at the point, each curve's n and effective n, the verdict text (IR hold, bench pivot with its range
and conservative date, whether the pooled curve agrees, the other injury reading), the kernel-check line and
every curve case trait by trait behind a toggle (limbo-sensitivity-v1, above). With saved LLM scores a third curve,
"LLM rubric weights", joins the bars, the table gains an LLM weight column with the rubric scores and rationale
on tap, and the verdict text says whether the LLM curve agrees with the hand kernel. Other categories (official-report `away`, `suspension`) show their pooled curve
without a band, and the most similar cases as before. Colors are `--cs-limbo-*` in `frontend/design/tokens.css`.
The bootstraps run in process (about 2.5 s) and are memoized per player and day. Inputs read by SQL only: the newest absence-v1 run (36 hours), news-watch's
newest classification, autopilot's newest saved hold list (value and replacement level). A missing value
or replacement shows `unknown`.

## Limits

- The official report says "Personal Reasons" for births, funerals and holdouts alike; the curated set is
  how trade requests enter, and it is small (16 sitting cases) and public knowledge, so not a holdout.
- Days are counted from onset, not from the deadline. Murray's onset is later than the preseason holdouts',
  so "56% by the deadline" leans on cases whose deadline was day 100+.
- Buyout cases (Griffin, Drummond, Aldridge, Westbrook, Lowry) were veterans on expiring deals; Murray has
  a contract through 2027-28, so a buyout path is less likely and the sitting curve may be optimistic early.
- A dropped player is assumed gone; credited starts after positional displacement are ignored on both sides.
- 2020 bubble spells (onset after 07-29) are in the fit; the protocol excluded only spells touching the
  shutdown.
- Deviation, fixed before scoring: games a day excludes the 2020 shutdown and bubble days (0.387 → 0.473);
  the first computation divided by a calendar span that included the four-month stop.
