# Season calibration study: frozen decision rule

This is a research-only TUNE candidate-development rule. Freeze this document,
code hash, candidate definitions, scale bounds/grid, fold count, randomization
seed, calendar-block length, trial counts, exclusions and comparison list before
the pipeline computes candidate scores. No observed results or fitted values
belong here. Prior exploratory TUNE work is acknowledged; this registration
does not turn previously inspected TUNE outcomes into untouched evidence.

## Estimands and metrics

The primary metric is mean matchup **win Brier**, separately for each declared
horizon (one week, each longer fixed horizon, and ROS). Count each physical
pairing once per origin and horizon; an actual tie is 0.5. Unknown outcomes are
excluded identically across all compared arms and counted. Forecast origin and
overlapping horizons remain part of the estimand, not independent observations.

Secondary metrics are fractional Bernoulli log loss and ROS calibration:
randomized PIT histograms and central-interval coverage error. Use ten fixed
equal-width probability bins, retaining empty bins and counts, and report the
exact Murphy decomposition including its within-bin remainder. Log loss clips
probabilities at `1 / (2 * (trials + 1))` and its complement; report trial counts.
Use the same trial budget across arms where possible. A tie is a half-win target,
not a separately modeled tie class.

For ROS PIT use `F(y-) + U * P(y)` with preassigned independent uniforms per
league/origin/team, reused across arms. Report PIT deciles and sample counts;
do not attach an IID uniformity-test p-value to dependent team/origin samples.
The central interval has nominal coverage 0.80. Average each observation's
fractional inclusion probability at the discrete boundaries, then report both
signed error `mean(coverage) - 0.80` and absolute error. Do not average absolute
per-observation errors. Inclusive empirical-quantile coverage is a separate
descriptive diagnostic; higher coverage is not intrinsically better. Neither
finite-trial empirical calibration nor randomized boundaries remove dependence.

Report expected-wins MAE at all horizons, but it is **not a decision metric at
one week**. A change can improve that absolute error while worsening Brier.
Secondary metrics explain disagreements; they cannot rescue a failed primary
comparison or justify changing the primary metric after seeing results.

## Dispersion fitting

Center each week's matchup margins at that week's empirical mean and multiply
deviations by a common nonnegative scale. Preserve trial index across weeks
when deriving team win totals; reverse a matchup's margins for its other side.
This changes dispersion, not the empirical mean margin. Positive scales preserve
within-trial linear correlation; zero collapses variance and correlation is then
undefined. Never shuffle weeks independently or sum marginal win probabilities
as if they were a distribution of total wins.

Assign entire leagues to five deterministic SHA-256 folds using the module's
domain-separated hash. Fit separate scales for one-week and two-or-more-week
bands using Brier only on other folds. The latter fit pools its matchup rows,
explicitly weighting longer/overlapping horizons by their row counts. A ROS
window with only one supplied scheduled week uses the one-week band. Supply all
scheduled rows even if actuals are unknown. Use the fixed bounded grid from
the module (0.25 through 4.0, 151 equally spaced candidates, plus identity 1.0).
Resolve exact objective ties toward identity, then the smaller scale. The finite
grid is a bounded search, not a continuous optimum. Freeze any departure from
these settings before scoring; do not tune the search to held-out fold scores.

Score each row with its held-out fold's scale and report the per-fold scales,
training/held-out counts and OOF Brier/log loss separately by horizon. Keep a
frozen structural challenger distinct from a newly cross-fitted challenger.
Cross fitting over leagues holds out roster/pairing structure, not the common
NBA season, player outcomes or calendar shocks. It does not establish temporal
out-of-sample performance. Any all-TUNE refit for later evaluation is a separate
pipeline step after the candidate definition is frozen.

## Paired comparison and verdict

For every candidate and horizon, form input-aligned row losses against both
season-v1 and native season-v2 on the exact same observed cohort. Use 2,000 paired
bootstrap resamples. Sample whole leagues with replacement and moving blocks
of four calendar origin weeks with replacement, with the same week draw across
all leagues and both arms. Retain empty calendar slots and aggregate by total
loss divided by observed matchup count. Report separate league-only and
calendar-only intervals alongside the joint interval; use the **joint 90%
percentile interval** for the predeclared comparison. Count empty resamples and
report insufficient inference if no valid joint resamples remain. With very
short horizons/calendars, disclose the reduced effective block length.

Differences are candidate minus reference. A candidate is **better at a horizon**
only when the 90% paired intervals against **both v1 and native v2** sit entirely
below zero (upper endpoints strictly negative). Otherwise the decision is
**tie / inconclusive**; report any interval entirely above zero as evidence of
worsening, without relabeling the candidate better. Do not pool horizons into
one success declaration or choose a favorable horizon after inspecting results.

These are descriptive intervals conditional on the fitted OOF predictions.
The helper does not refit scales inside bootstrap replicates and therefore does
not include all fitting/selection uncertainty. ROS overlap can exceed the block
length; league clustering plus shared calendar blocks cannot recreate an
independent NBA season. All such limitations accompany results.

Multiple candidates, horizons, metrics and two reference comparisons create
multiple-comparison and selection risk. These pointwise 90% intervals have no
familywise guarantee. Keep the complete frozen comparison table, including
unfavorable results; exploratory additions require a new labeled specification.

## Boundaries

The scoring module consumes plain in-memory lists and has no live imports or
data access. This work reaches no live forecast, server, public snapshot, job,
ESPN transaction or promotion rule. TEST remains sealed; neither its archive,
keychain secret nor `heldout-2026.json` is an input. A TUNE comparison does not
authorize a held-out look or a production change. The pipeline owner freezes
candidate code and private parameters before seeking any separate TEST approval.

## Pre-registered TEST rule (2026-11-03)

Registered after the TUNE rerun under the shared season-v2 OUT rule and before
any TEST look; it may not change after inspection.

- **Candidate:** only the frozen `v2_no_replacement_crossfit`, with its frozen
  code, refit scales and candidate hash. No other arm, fallback winner or
  retuning after the look.
- **Pass:** at **both 4w and ROS**, the 90% paired interval upper endpoints are
  strictly negative against **both season-v1 and native season-v2** (Brier).
- **Guardrail:** at **1w**, the paired upper endpoint against native season-v2
  is below **+0.005** Brier (non-inferiority).
- Anything else is a fail, reported in full. TUNE results already showed that a
  simple mean-points correction explains only part of the dispersion gain and
  that the gain survives non-overlapping windows; those checks are exploratory
  and earn no credit here.
- Opening TEST still needs the owner's explicit instruction, and the look is
  recorded in `test-looks.jsonl`. A pass makes the scale a promotion candidate
  for a season-v2 shadow arm, not a live change.
