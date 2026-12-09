# Backtesting Courtside rules

A historical win earns a prospective test, not a pricing change. The current
experiment is **box-form v2**: [protocol](../research/backtest/protocol-v2.json),
[summary](../research/backtest/summary-v2-2026-11-12.md),
[rows](../research/backtest/results-v2-2026-11-12.json). It replaced v1
([protocol](../research/backtest/protocol.json),
[summary](../research/backtest/summary-2026-11-12.md)) after the owner's audit the same day;
v1 stays on record. Every scoring pass is in the [trial ledger](../research/backtest/ledger.jsonl).
The box-score data is public and pinned: [backtest data](backtest-data.md) rebuilds it in two commands.

The harness tests **box-score form**, not ESPN projections, which were not
archived. v2 scores fantasy points per **team** game, with zeros for games the
player missed, because that is what a rostered player delivers. v1 scored points per
**played** game and required future games, which hid missed games: players under
20 FPTS looked under-predicted per played game and are over-predicted per team game.
A smaller prediction error still establishes nothing about legal roster starts,
transaction cost or partner perception.

## Which backtest when

Pick by the question, not the data at hand. Every method below promotes nothing on its own; the
[data-use rule](experiments.md#data-use) and the [trial ledger](../research/backtest/ledger.jsonl) apply to all.

| Question | Method | Limits | Bar and looks |
|---|---|---|---|
| Is a number right? (points, minutes, play rate) | As-of walk-forward on box scores (`research/backtest`, `asof.py`), then a prospective freeze | No archived ESPN projections or injury news; box absence is not injury | Protocol and bar committed first; holdout season once; recent era must pass |
| Are probabilities honest? (win odds, play chance) | Live moments: `courtside backtest --moments`. Volume: league-sim moment replay (`research/matchup_moments`) | Live: one cluster per matchup, weeks share nights, ~6 matchups a week. Replay: projection, status and eligibility substitutes | Reliability per band and Brier vs a fixed baseline on identical events; one forecast per matchup per bucket; cluster bootstrap |
| Does a decision rule win? (adds, streams, drafts, holds) | League-sim seasons ([league-sim](league-sim.md)), the decision replay below, then frozen choices scored on credited points | Robot league-mates, modeled pools, no news or trades | Seasons are the units; dev then holdout once; owner promotes |
| Do jobs protect starts? (timing, locks, retries) | Ops-sim and resilience scenarios ([ops-sim](ops-sim.md), `tests/test_resilience_scenarios.py`); lost-starts ledger as the scoreboard | Replays failure shapes we have seen, not unknown ones | Every job or lane change adds a scenario; pass/fail asserts, no statistics |
| Rare events and regimes (long injuries, pile-ups, March, rule changes) | Wide history with prespecified eras ([games-missed walk-forward](games-missed-walkforward.md)) | Few events; regimes drift; coverage changes by era | Eras declared first; the recent era must agree; descriptive until prospective |
| What went wrong on one day? | Controlled replay of saved rosters and pools ([lost-starts hindsight](experiments.md#empty-starts-versus-planner-choices-hindsight-replay-2026-11-13)) | One case, not a rate | No bar; explains, never promotes |

## The league's ruler

The read-only `espn-league-latest` saved snapshot verified these weights on
November 12, 2026:

`FPTS = PTS + REB + 2 AST + 4 STL + 4 BLK - 2 TO + 2 FGM - FGA + FTM - FTA + 3PM`.

LeBron James's measured October 22, 2024 box in `player_box_2025` has 16
points, 5 rebounds, 4 assists, 0 steals, 2 blocks, 2 turnovers, 7/16 shooting,
1/1 free throws and 1 three. Its score is
`16+5+8+0+8-4+14-16+1-1+1 = 32 FPTS`. Below, formulas use this league's
units; explicitly hypothetical examples illustrate choices not observed wagers.

## Fit on the past, judge on the future

In-sample data chooses a rule; out-of-sample data judges choices already made.
Walk-forward validation repeats that separation in calendar order.

For an expanding fit, `train(t) = all labels completed before t`; a rolling fit
uses only `t-W <= label start < t`. For example, predicting the 2026 season with
an expanding history uses eligible 1999-2025 labels, while our recent fit uses
roughly five prior seasons; both are tested on the same 2026 anchors. A fitted
shrinkage constant minimizing past squared error may still lose on future MAE.
This bites when we choose N after seeing the test leaderboard: that leaderboard
has become training data. The last season is a once-only holdout for a fixed
algorithm, including its rule for refitting each year; it is not a second tuning
set. Source: [Bailey et al., Probability of Backtest Overfitting](https://www.davidhbailey.com/dhbpapers/backtest-prob.pdf).

## Purge overlapping outcomes; leave time between folds

A feature must exist at the forecast time, and training outcomes must finish
before the test begins. Purging removes overlapping label intervals; an embargo
keeps nearby observations out when their information can carry across a fold.

For label interval `[s_i,e_i]` and test interval `[a,b]`, overlap means
`s_i <= b AND e_i >= a`. In our 2025 parquet, LeBron played January 2, then January 3, 5, 7, 13 and
15. His January 2 next-five label ends January 15, so it cannot train a January
13 prediction even though its row is dated January 2.
Our past-only splitter requires `e_train < a - 7 days` **across all players**;
it never trains on future rows, so a conventional post-test embargo has nothing
to exclude. The seven-day pre-test gap is additional separation, not a proof
that all serial dependence vanishes. The next-five label uses its actual end
date, up to 45 days, rather than assuming five games means seven days.
This bites when the same realized games appear in both train and test averages.
Source: [López de Prado, Advances in Financial Machine Learning (2018), chapter 7](https://www.wiley.com/en-ca/advances-in-financial-machine-learning-p-9781119482086).

## Rows are not independent evidence

One player's consecutive forecasts share role, health and often target games;
players on the same dates share the basketball environment. Resampling whole
players and date blocks preserves more of that dependence than shuffling rows.

An IID standard error is `s/sqrt(n)`; with average cluster size m and within-cluster
correlation rho, a rough design effect is `D=1+(m-1)rho`, giving `n_eff≈n/D`.
For 10,000 player-weeks, m=20 and rho=.2 give D=4.8 and only about 2,083 effective
observations. These are assumed correlations, not measured Courtside parameters.
The harness separately bootstraps complete players and nonoverlapping 28-day
calendar blocks, then uses `SE=sqrt(var_player+var_block)`. This conservative
crossed-cluster approximation double-counts the intersection; it is **not** the
exact pigeonhole bootstrap. Its normal intervals need enough clusters, and the
synthetic crossed-shock coverage test is a check, not a universal guarantee.
Report players and date blocks beside row counts. Source for crossed dependence
and separate resampling: [Owen, The pigeonhole bootstrap](https://artowen.su.domains/reports/pbs2.pdf).

## Count every attempt

Family-wise error rate (FWER) controls the chance of even one false rejection;
false discovery rate (FDR) controls the expected false fraction among rejections.
Use FWER for promotion decisions and FDR for a clearly labeled exploratory list.

Bonferroni uses `p_adj=min(1,m*p)`. Holm sorts p-values and uses
`p_adj(i)=min(1,max[j<=i]((m-j+1)p(j)))`; it controls FWER under arbitrary dependence
if the input p-values are valid. For three rule p-values .01, .03, .2, Holm gives
.03, .06, .2: only the first clears .05.
Benjamini-Hochberg uses `q(i)=min[j>=i](m*p(j)/j)`, capped at 1: here .03, .045,
.2. Standard BH guarantees require independence or appropriate positive dependence;
our overlapping candidates need that caveat. v1 applied Holm to all 620 reported
rows, including byte-identical duplicates and slices that cannot promote anything,
and tested "mean = 0" when the claim was "mean ≥ bar". v2 declares a 36-row
promotion family (one row per experiment × candidate), tests each one-sided against
its bar, and applies Holm only there; era, tier and horizon rows are descriptive.
The ledger counts experiments across days, which a per-run correction cannot.
This bites whenever we report only the winning N or slice. Sources: [Holm (1979)](https://www.ime.usp.br/~abe/lista/pdf4R8xPVzCnX.pdf),
[Benjamini and Hochberg (1995)](https://onlinelibrary.wiley.com/doi/full/10.1111/j.2517-6161.1995.tb02031.x).

## Test the winner against the search

White's Reality Check tests whether the best candidate beats a benchmark after
accounting for the search; Hansen's Superior Predictive Ability (SPA) test
studentizes differences and reduces the drag of poor alternatives. Both need
joint, dependence-preserving resampling of the entire candidate panel.

Write paired gains as `d_tk = loss_baseline,t - loss_candidate,t,k`.
A Reality Check statistic is `max_k sqrt(T)*mean(d_k)`; compare it with maxima
from appropriately centered block-bootstrap draws under the null. If nine form
rules' gains were .00 through .08 FPTS/game, .08 must beat the **maximum null
noise**, not nine separate unadjusted tests. SPA uses scaled differences and a
consistent null recentering rule; it is not merely taking the smallest p-value.
This bites when many similar losing rules accompany one noisy winner. Reality Check
and SPA are not implemented. v2 reports the closely related **Romano-Wolf stepdown**
(studentized `(effect - bar)`, joint bootstrap of the whole candidate panel) beside
Holm for A's 12 and D's 13 correlated candidates; Holm stays the promotion rule. Sources: [White (2000)](https://users.ssc.wisc.edu/~behansen/718/White2000.pdf),
[Hansen (2005)](https://bashtage.github.io/kevinsheppard.com/files/teaching/mfe/advanced-econometrics/Hansen.pdf).

## A high gain-to-noise ratio can also be selected noise

In Courtside terms, a Sharpe-like ratio is mean gain per decision divided by its
standard deviation, with no annualization. The deflated Sharpe ratio compares
that ratio with a selection-adjusted benchmark and accounts for non-normality.

`SR=mean(d)/sd(d)`; .5 FPTS/game mean gain with SD 5 gives SR=.1.
A probabilistic Sharpe approximation is
`Phi((SR-SR*) sqrt(T-1) / sqrt(1-skew*SR+(kurtosis-1)*SR²/4))`, where kurtosis
is raw, not excess. Deflation chooses `SR*` from the expected best null ratio
across the attempted strategies, rather than assuming zero; dependent weekly
rows cannot simply supply T. This bites when “best Sharpe” hides the trial count.
Source: [Bailey and López de Prado (2014), Deflated Sharpe Ratio](https://doi.org/10.2139/ssrn.2460551).

Probability of backtest overfitting (PBO) asks how often an in-sample winner ranks
below the out-of-sample median across complementary splits. If the selected
form rule lands below the median in 7 of 10 admissible splits, estimated PBO is
`7/10=.7`; these splits must respect our temporal information boundaries.
This is a search diagnostic, not a replacement for chronological validation.
[Bailey, Borwein, López de Prado and Zhu](https://www.davidhbailey.com/dhbpapers/backtest-prob.pdf)
develop combinatorially symmetric cross-validation for this purpose.
[Harvey, Liu and Zhu (2016)](https://people.duke.edu/~charvey/Research/Published_Papers/P118_and_the_cross.PDF)
argue that extensive factor searches require a higher bar than the familiar
`t≈2`, with a t-statistic above 3 for new factors in their setting. For our .5
edge, SE .2 gives t=2.5: plausible evidence before search adjustment, not a
universal promotion threshold. Neither DSR nor PBO is computed in this run.

## Meaningful size, power and a small p-value are different

An effect can be precisely nonzero and too small to matter; a useful edge can
also be unresolved because the interval is wide. Set the useful difference and
the desired power before looking at the outcomes.

For paired independent player-weeks, approximate required sample size is
`n=((z(1-alpha/2)+z(power))*sigma_d/delta)²`.
At alpha=.05, power=.8, delta=.5 and assumed paired SD 5 FPTS/game,
`n=((1.96+.842)*5/.5)²≈785` independent player-weeks. With the illustrative
D=4.8 above, budget roughly 3,769 correlated rows; multiplicity raises this
again. The report's `mde_80=2.802*cluster_SE` is an unadjusted sensitivity
summary, not retrospective “observed power” or proof of equivalence. Our A bar
is .5 FPTS/game MAE improvement, B bar .5 absolute bias, C bar 3 retained minutes.
This bites when a non-significant result is called “no effect.” Source:
[paired sample-size derivation](https://www.sjsu.edu/faculty/gerstman/StatPrimer/paired.pdf).

## Score honest probabilities

A probability forecast deserves credit for calibrated uncertainty, not just
picking the more likely outcome. Brier score and log loss are proper scores:
in expectation, truthful probabilities minimize them.

`Brier=mean((p-y)²)`; `logloss=-mean(y log(p)+(1-y)log(1-p))`.
If our play probability is .8 and the player sits, Brier is .64 and log loss is
`-log(.2)=1.609`; if he plays they are .04 and .223. Reliability bins compare
`mean(p)` with `mean(y)`: if 100 forecasts near .8 produce 65 appearances, the
observed gap is .15, with clustered uncertainty still required. For win odds,
score one resolved matchup per forecast horizon; repeated in-game updates are
not independent matches. Compare against a fixed baseline on identical events;
calibration alone can favor an uninformative constant. This bites when we judge
.51 and .99 as equally good winning picks. Source:
[Gneiting and Raftery (2007)](https://sites.stat.washington.edu/people/raftery/Research/PDF/Gneiting2007jasa.pdf).

## Basketball changes; old seasons are not interchangeable

Pace, three-point volume, minutes concentration and load management change the
relationship between past production and future production. Injury types and
reporting also change, so a model fitted on 1999-2010 need not describe today.

A recency-weighted loss is `sum(lambda^age * loss)/sum(lambda^age)`;
a five-season half-life gives `lambda=2^(-1/5)=.871`, so a ten-year-old label
gets .25 of a current label's weight. This is an illustrative alternative,
not another fitted candidate silently tried in this run. Our measured
[seasonal drift table](../research/backtest/summary-2026-11-12.md) shows minutes
per played row and three-point attempt share for the actual source files.
For example, measured three-point attempt share is .1683 in the 1999 file
and .4151 in 2026: .4151/.1683=2.47 times as large. Mean minutes per played
row shifts from 23.500 to 22.364, a -1.136 minute change; coverage differences
mean neither should be read as an official league total. We report four
predeclared eras and five-season versus expanding training.
A pooled win cannot count as supported unless the 2020-2026 era also passes.

Structural-break tests compare a stable parameter model against segmented
parameters, e.g. `loss_t=a+b*I(t>=break)+error_t`; a measured b different from
zero suggests instability, not its cause. Searching many break dates also
requires adjustment. Prefer prespecified era reports first; rolling windows
adapt faster but sacrifice sample size, while expanding windows stabilize
estimates at the cost of stale regimes. Source:
[Bai and Perron (1998)](https://www.columbia.edu/~jb3064/papers/1998_Estimating_and_testing_linear_models_with_multiple_structural_changes.pdf).
Box-score absences alone cannot measure injury-type drift: these files do not
reliably separate injury, rest, suspension and missing coverage. Do not label
that proxy “injury caused.”

## Freeze first, then watch real decisions

Paper trading records a proposed action and baseline before the outcome exists.
It is the final gate because historical data cannot reconstruct every fact the
app would actually know or every transaction it could execute.

For each frozen choice save `d=credited_points_candidate-credited_points_baseline`
on the same horizon, legal starts and acquisition budget. If a pickup scores
30 before acquisition and 20 after, its credited contribution is 20, not 50.
Courtside already freezes shadow plans and scores future results; retain exact
capture times, roster/hold constraints, source coverage and model versions.
This bites when retrospective averages ignore displaced starts or unavailable
free agents. Local sources: [strategy contract](strategy.md),
[roster composition](roster-composition.md), [next-week freezes](next-week.md).
The owner still decides promotion, and this study changes no runtime rule.

## Budget uncertainty, not just expected points

Kelly sizing maximizes expected log wealth under known odds and repeated
betting; fractional Kelly reduces exposure when estimates are uncertain.
Our seven-add ceiling is an irreversible opportunity budget, not divisible cash,
so the mapping is a risk discipline rather than a literal optimizer.

For a binary opportunity with win probability p and gain/loss ratio b,
`f*=(b*p-(1-p))/b`. With assumed p=.6 and b=1, full Kelly is .2 of the budget,
roughly 1.4 of seven adds; quarter Kelly is .05, roughly .35 adds. That fractional
answer does not authorize rounding up or spending: for an unproven rule, keep
it shadow-only until prospective evidence and owner approval exist. Reserve
needs, correlated adds and long-term drop costs override a naive calculation.
This bites when a tiny uncertain mean gain is used to spend the entire weekly
budget. Source: [Kelly (1956)](https://homepage.sns.it/marmi/esameIUE/kelly.pdf);
the add-budget translation is our analogy, not Kelly's claim.

## One-page experiment protocol

1. Write the question, intended decision and data availability time. State what
   the experiment cannot answer, including projection versus form and causal claims.
2. Save protocol JSON **before scoring**. Fix the baseline, primary metric,
   minimum useful effect, candidate family, search grid, eras, fit windows,
   alpha, bootstrap units and resource budget. Count informal attempts too.
3. Audit scoring weights, missing fields, duplicates, game dates, season-end
   censoring and historical coverage. Freeze source names and hashes.
4. Use chronological expanding and recent-window fits. Fit every parameter on
   training data only, purge actual label intervals, and leave the declared gap.
   Tier players using as-of data, never final-season ranks.
5. Inspect one representative prediction/label. Test no overlap and validate
   false-positive behavior/power with planted null and real edges.
6. Report paired effect sizes, baseline errors, players, dates, block counts,
   clustered intervals and detectable effect. Break out every era and tier.
7. Apply the declared multiple-testing correction to the full reported family.
   If using Reality Check/SPA, preserve the joint candidate panel in resampling.
8. Touch the final holdout once for a clean result. Seal the output. A harness failure
   before any outcomes are scored may be repaired; record it rather than inventing a new
   win. A later pass is allowed under the [data-use rule](experiments.md#data-use): it is
   stamped with its look count and labeled weaker evidence, never a clean pass.
9. Require the recent era to pass as well as pooled history. Label supported,
   not supported or underpowered against the fixed bar. Separate exploratory
   suggestions from acceptance criteria.
10. Freeze the chosen candidate prospectively against the unchanged baseline.
    Evaluate legal starts and budget use before asking the owner to promote it.

## Reproduce and scope

From the repository root, with existing research NumPy/SciPy extras and DuckDB
CLI on PATH:

```sh
COURTSIDE_DATA_DIR=$(mktemp -d) ~/repos/courtside/.venv/bin/python -m research.backtest.run --output research/backtest/results-v2-YYYY-MM-DD
```

The runner refuses to score unless `protocol-v2.json` and the harness code are
committed and clean, refuses a second pass under the same protocol hash (each pass
opens the sealed 2026 holdout, and that is logged in the ledger *before* outcomes
are computed), and refuses to overwrite a results file. `--reuse` scores an opened
holdout again: the ledger entry and results carry `look_count` and `reused: true`, and
the look is appended to `research/looks.jsonl` ([experiments](experiments.md#data-use)).
A new idea needs a new protocol file and is a new experiment. It reads the newest snapshot per file label
by its parsed date (not file-name order) and records each SHA-256. No application
module imports the harness. No model call, collection job or database write.

Source titles and links above were verified by web search on November 12, 2026;
examples are our translations. The Wiley page verifies the book and edition;
chapter details were not verified against the paid full text. Normal-cluster
inference remains approximate, and era boundaries are prespecified descriptive
cuts rather than fitted structural breaks.

## Data audit and first-run correction

The source filenames do not guarantee row seasons. The first run found that
`player_box_2000` contained both 1999 and 2000 records. Its output was invalidated
and hashed in [data-correction.json](../research/backtest/data-correction.json);
the repaired reader filters the actual `season` field. The earlier SQL parser
failure happened before any scoring. No candidate or bar changed after viewing
the invalid output. The corrected result is a repaired historical evaluation,
not a pristine never-seen holdout; prospective freezes carry extra weight here.

v1's annual folds used July 1 calendar boundaries. The COVID-delayed 2020 games can
fall into the following calendar fold; purging uses actual dates and remains
past-only, while era summaries use the source season label. First played-game
anchors are evaluated after that game closes, for outcomes on strictly later
dates. These are not morning-of-game predictions. Played-row minutes drift is
not games-played share or minutes concentration, and neither establishes an
injury mechanism.

The form study requires 13 prior played games. Its fallback-price comparison
is on established players, not a validation of rookies or the exact missing-ESPN-
projection population; those need separately frozen evidence.

## v2: what a decision sees, and what it gets

**As-of loader.** [`research/backtest/asof.py`](../research/backtest/asof.py) is the one
door to box rows for every experiment and for the league simulator: a decision at
timestamp `t` sees only games dated strictly before `t`'s date. Outcomes come from a
separate `Outcomes` object, so a ranking cannot read them by accident. A test draws random
decision times and checks that no later row comes back. Season is assigned by game date
(August onward is the next season; August-October 2020 is the bubble), and must match the
source column.

**Anchors and targets.** Every Monday is a decision, as the matchup week starts. Eligible
players have 13 games this season and one in the last 14 days; nothing about the future is
required. `team7` is FPTS in the Monday-Sunday week divided by the team's games, zeros for
missed games. The baseline is the season mean shrunk toward the player's minutes-bucket mean;
every rule's per-game value is multiplied by the same play rate `(g+4)/(G+5)`.

**Loss.** Points add up, so a forecast is a mean and squared error is its loss. Every fit and
every promoted accuracy test uses it; v1 fitted on squared error and judged on absolute error.
A's bar is a 0.5 FPTS reduction in RMSE, tested as the matching drop in mean squared error.

**Decision replay.** Accuracy over every player-week is not the add decision, which picks the
best of a pool. Each Monday the replay forms a proxy free-agent pool (as-of ranks 151-300 by the
shrunk baseline), lets each rule pick its top 1 and top 3, and scores realized points per team
game that week, paired against the baseline's picks and against a random pick. A budgeted
version spends K = 1, 3 or 7 adds per week in one slot, each held at least its own scoring day.
It cannot see real league pools, positions, league-mates claiming first, ESPN projections,
injury news, waivers or the games-count edge.

**Gate.** For each of the 36 rows, H0 is "effect ≤ bar" (for bias, "|bias| ≤ bar"). Pooled
2002-2026 and 2020-2026 must both reject: an intersection-union test, whose p value is the larger
of the two and needs no further correction for the "and". Holm across the 36. Labels:
**supported** (Holm p < .05 and a near-identical horizon also clears the bar), **not supported
(knife-edge)** (passes, but the near-identical horizon does not), **ruled out** (the 95% upper
bound is below the bar in pooled or recent data), **underpowered** (anything else).

## Trial ledger

[`ledger.jsonl`](../research/backtest/ledger.jsonl) is append-only and committed. Each scoring
pass records date, protocol hash, commit, candidates counted, data snapshot hashes and verdicts;
earlier experiments are backfilled (games-missed v2, its 2026 check and correction, trade value,
games-missed v3, and box-form v1 including its invalidated first run). Every report prints the
cumulative candidate count. **Proposed, not applied:** a promotion needs one-sided
`z ≥ Φ⁻¹(1 − .05/M)` with M the ledger's cumulative count, which is 3.21 at M = 75 and grows
slowly (3.29 at 100, 3.48 at 200). It is a Bonferroni bound over our whole search, the same
spirit as Harvey, Liu and Zhu's t > 3. The owner decides whether to adopt it.

## Read live freezes once, at their grading date

**Rule: each freeze states its grading date or sample size up front and is judged only then.**
Prospective scorecards (tags, wire watch, snipe board, minutes-trend) are read daily. Reading a
noisy running average every day and acting the first time it crosses a line is called
*peeking*: each look is another chance for noise to cross, so a test with a 5% false-alarm rate
at one look has a far higher rate over 30 looks. Two standard fixes:

- **Alpha spending.** Decide the looks in advance (say weekly) and split the 5% across them,
  spending little early (O'Brien-Fleming style) so early looks need overwhelming evidence.
- **Confidence sequences.** Intervals built to hold at every look simultaneously (anytime-valid).
  They are wider than a one-look interval, and in exchange you may check daily and stop whenever
  one excludes zero.

Until a scorecard uses one of these, its daily number is display, and only the stated grading
date counts. Sources: [O'Brien and Fleming (1979)](https://doi.org/10.2307/2530245),
[Howard, Ramdas, McAuliffe and Sekhon (2021)](https://doi.org/10.1214/20-AOS1991).

## Minutes-trend tripwire replay (owner decides; nothing changed)

The live tripwire (docs/autopilot.md) demotes minutes-trend-v1.1 when the trailing 7-day paired
error gap over 100+ rows has any positive mean, and re-arms the moment it is not positive. Rows
share players and days, so the mean wanders around zero by chance. The read-only
[`tripwire_replay.py`](../research/backtest/tripwire_replay.py) replays saved freezes against a
player-clustered alternative: demote only when the 95% lower bound is above zero, re-arm only when
the upper bound is below zero, otherwise hold. Its numbers match the journal's at 19 of the 21
runs that recorded a tripwire (the other two include box lines observed after the run).
[Output](../research/backtest/tripwire-2026-11-12.json), November 12:

| | Current rule | Player-clustered rule |
|---|---|---|
| Demotions in real history (30 runs, 195 hourly checks) | 0 | 0 |
| Placebo, each player's gap sign flipped at random (true mean 0), 200 draws: mean demote + re-arm events | 2.5 | 0.15 |
| Placebo histories with at least one false demotion | 88.5% | 15% |

Today's gap is −0.40 FPTS per game on 832 rows (minutes-trend better), player-clustered interval
[−0.64, −0.15]. Neither rule has fired. On noise the current rule flaps; the clustered rule rarely
does, though 15% over 195 looks is itself the peeking problem above. Switching rules changes an
autopilot guard and needs the owner's explicit yes.
