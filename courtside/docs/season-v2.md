# Season-v2 private live forecast and research

Opus supplied the revised plan and checkpoint amendments; GPT-6.1 Sol implements
the historical analysis. The **historical preseason gate failed**. Retained ESPN
projection blocks have no verified preseason generation or revision timestamps.
Nothing here is preseason forecast validation or a claim that season-v2 is more
accurate. **D3 — the owner, 2026-11-02:** “I want to actually avoid being so
skeptical, I just want to use it now to get a competitive advantage.” This
supersedes the earlier conditional approval: season-v2 is promoted to private
live season headline numbers now. The impossible held-out preseason conjunct is
waived. Look 2 of the actuals-only backtest passed; no further held-out looks
are needed or allowed by this change. The public snapshot stays frozen on
season-v1. The simulated-league structural diagnostic is also deferred.

## season-v2.1: the private season forecast (2026-11-03)

**the owner, 2026-11-03**, after the sealed TEST look `test-look-1-225a5a91f41b599e`
passed all five pre-registered conditions (`docs/season-calibration-decision-rule.md`),
promoted the scaled shadow arm as **season-v2.1**: the frozen
`v2_no_replacement_crossfit` candidate with scales 1w 1.325 and 2w+ 1.9 from the
private `dispersion-tune-2025.json`. It supersedes D3's native season-v2 headline
below. Evidence and its limits: the ROS gain over season-v1 and native season-v2
is clear, and the 4w gain over season-v1 is clear. 4w against native season-v2
is about a tie (−0.00034 TEST, +0.00002 TUNE rehearsal). The 1w guardrail passed.

Switched to season-v2.1 (4w and ROS outputs):

- The private Season view (`/api/season` `forecast`, `SeasonRace`): expected wins,
  80% wins range, finish, playoff and title odds from the ROS arm, plus our next
  four matchups' expected wins from the 4w arm. Private season-v1 moves into the
  collapsed **Season v1 (previous)** comparison.
- Private trade odds built on the season private basis: trade-board confirmation
  (`trades.SeasonConfirmation`, `trades-v5`) and incoming-offer odds (`incoming.py`,
  both the Courtside and ESPN lenses). These ROS playoff odds decide `confirmed`
  and the offer verdicts. Each team draws from its own seed, so a swap redraws
  only the changed teams.

Not switched, with the reason:

- season-v1's frozen public basis, `publish.py` and the public snapshot: frozen by
  design; tests prove byte identity with a promotable freeze present, absent and
  under either switch setting.
- 1w consumers (matchup v2, lineups, the current-matchup points in trade and offer
  rows): the brief keeps the 1w horizon as is, and season-v2.1's 1w gain was only
  a guardrail pass.
- Points fields on trades and offers (`ros_points_*`, `matchup_points_*`) and the
  private season-v1 history series and baselines: points, not odds; season-v2.1
  publishes no points forecast.
- The capture worker, saved freezes, `/api/season-v2` (native season-v2 display)
  and the frozen parameters: unchanged.

Identity: only the approved candidate may be labeled season-v2.1. Both paths
check the arm (`SEASON_V2_DISPERSION_ARM`), the pinned candidate hash
(`SEASON_V21_CANDIDATE_SHA256`) and the scales (`SEASON_V21_SCALES`) in
`forecast_model.py`. Any other frozen candidate falls back to season-v1 with
the reason. Freezes saved before the arm was recorded still need the pinned hash
and scales.

Selection: `/api/season` prefers a season-v2 freeze whose `captured_at` and
`roster_version` match the live season-v1 capture and whose `v2_scaled` arm is
the approved candidate. Each freeze must prove it was captured before its
scoring day's first tipoff, with no current-day points or locks.

**the owner, 2026-11-04:** after tipoff, retain the most recent valid pregame
season-v2.1 freeze for the current matchup and current roster. A later failed
capture cannot erase it. The retained shadow must still match its own archived
capture timestamp, roster version and scoring date, and pass the same candidate
hash and scale checks. Its label includes the Pacific capture date/time and
`pregame`; `forecast.captured_at` is that freeze's time and `held_pregame` is
true. Never carry a freeze into a later matchup, including when the live job is
stale. No in-progress season-v2.1 simulation is computed. Without a qualifying
freeze, return a labeled season-v1 fallback. The owner rollback still wins.

Trade odds use a separate live calculator for hypothetical rosters, rather than
the saved headline selection path. They still fall back after tipoff; retaining
baseline headline odds cannot value a proposed swap. The trade payload's
`season_forecast` and each offer's `odds_forecast` carry the label.

Failure evidence retains the exception type and a short `season_v2_failure_message`
using the job-failure scrubber (URLs, cookies, headers and long tokens removed).
The worker logs the scrubbed reason and `/api/season` includes it when no valid
freeze exists. Subprocess failures describe the timeout or exit status without
including the command. Existing immutable replay rows remain unchanged.

**Rollback (owner switch):** `courtside season --forecast season-v1` moves the
private Season view and trade odds back to private season-v1;
`courtside season --forecast season-v2.1` restores the promotion. It writes the
`season_forecast:<account>` preference and runs no capture. Trade boards pick it
up on their next generation.

**Demotion tripwire:** `season_v2_backtest.report` (from #71) now scores the
`v2_scaled` arm against season-v1 on saved pregame freezes with the same
conditions: 60 finished matchups per horizon from one frozen version, strict 4w
and ROS wins in both Brier and expected-wins MAE, 1w Brier within +0.005, and ROS
80% coverage within 0.70–0.90. `gate_result: fail` sets
`owner_review_required`; the owner decides whether to run the rollback. Version
identity hashes `season_v2.py` and `forecast_model.py`, so code churn splits the
record; the report then adds `pooled` (every version together, descriptive, no gate
credit), which About → Track record shows. A version
captured without the scale file reports `not_applicable`. Nothing reverts
automatically.

## Season v3 shadow arms (2026-11-04, not promoted)

Every capture also saves three private shadow arms beside season-v2.1. None
is promoted, and none reaches the Season view, trade odds or the public
snapshot. The arms are registered in `forecast_model.SEASON_V3_ARMS`; the first
two carry values copied from the research shortlist
(`SEASON_V3_SHORTLIST_SHA256`) without a refit.

- `v3_offset_bands` (C3a): season-v2.1's no-replacement draws. Each matchup's
  margin draws are widened about their weekly mean by the band of its week
  offset `k = week − current + 1`: k = 1, 2–4 or 5+. ROS wins use the
  trial-aligned scaled margins. Points-for and playoff rounds stay raw. Every
  horizon slices the same per-matchup probability.
- `v3_x1` (exploratory, X1 addendum): its own k-band scales, plus a mean shift
  of γ·(act_a − act_b) with γ = 25 points per add per week. `act` is the
  number of completed FA/waiver adds (`activity.manager_profiles` over the
  archived `league_activity` feed) made strictly before the current matchup's
  first Pacific midnight, divided by the number of elapsed matchups and centred
  within the league. The capture saves it as `season_v2_inputs.activity`; it
  makes no new ESPN read. It is zero in matchup 1, and the arm is null when
  the feed is missing. The shift applies to the current week's full margin even
  for a mid-week capture, because TUNE saw only Monday origins.

- `v3_minutes` (2026-11-04, the season v3 climb's one accepted step,
  [season-v3-climb.md](season-v3-climb.md)): season-v2.1 on the live inputs
  (ESPN-projection priors, form on) with each player's mean scaled by
  clamp(m̂ / m_E1, 0.5, 1.5). m_E1 blends the prior-season mean minutes with this
  season's trailing minutes by E1's ROS weight; m̂ moves it toward the last five
  games by a slope fitted on 2024-25 only. Five played games this season are
  required, and prior and actual-to-date scale together so every horizon's E1
  mean moves by the ratio; daily lineups still order starters by the unadjusted
  E1 means, as the climb's truth manager did, and availability is untouched. The
  slope and the prior-season minutes table are frozen in the private
  `minutes-slope-2025.json` beside the evidence files (`season_v2.load_minutes`;
  its hash joins the parameter sources, so its captures form their own backtest
  version). This season's minutes come from the saved public box lines
  (`breakout_games`) observed at or before the capture, joined per rostered
  player at capture time as `season_v2_inputs.minutes`; no ESPN read. Without
  the file or the box-line table the arm is null. Its TUNE gain was measured on
  the replay basis (prior equal to mean, form off), not this one, and its TEST
  look failed at 4w: this prospective record is the only evidence it can earn.

Tuning on the first two arms is stopped ([eye-test.md](eye-test.md)): one league
cannot resolve their TUNE-sized differences from season-v2.1. `promoted()` passes
every arm's allowlisted team odds (`shadows`) to the Season card's eye-test table
only.

All three arms are scored by the #71 report under `shadow_gates`, which applies the
same conditions against season-v1 and against season-v2.1. Those results are
descriptive only. A pass promotes nothing, a fail requires no review, and the
season-v2.1 tripwire ignores them. A truncated 4w window is skipped, as it is
for season-v2.1.

## Running privately

```sh
.venv/bin/courtside season-backtest
.venv/bin/courtside season-backtest --fetch-missing
.venv/bin/courtside season-backtest --out /private/new-research-directory
```

Default input storage is `COURTSIDE_DATA_DIR/research/season-v2-inputs/`.
Reuse the retained `learned-parameters-2026-11-01/espn-2026-player-response.json`.
The optional fetch flag allows exactly one historical read for each missing
2024/2025 file, after a jittered wait and through the existing paced client.
No other season can be fetched. An exclusive durable attempt record precedes
each request; failures remain insufficient on subsequent invocations, with no
retry or pagination. Missing data cannot silently become a default estimate.

Only cached current scoring rules and, for an explicitly requested missing-file
fetch, the existing account are read from SQLite `mode=ro` with `query_only`.
The command never constructs a writable store, runs collectors, promotes
parameters, settles evidence, changes jobs, restarts the application or deploys.
Credentials and raw server exceptions never appear in command output.

Results go to a new `research/season-v2-backtest-<UTC>/` directory, or `--out`.
Directories are mode 700 and files mode 600. Outputs inside a git checkout and
overwriting an existing output directory are refused. Stdout contains only paths
and pass/insufficient status. **No fitted values belong in commits, documentation,
PRs or logs.** Raw responses, manifests, sufficiency details, fits, diagnostics and
evaluation metrics remain outside git. No result is uploaded.

## Observations and sufficiency

Use historical game results only: source 0, daily split 5, explicit positive GP,
nonempty finite stats, an NBA game ID and team ID. Empty blocks, missing rows,
source-1 projections and retrieval-time injury/ownership fields are excluded.
An empty row is never a missed game, DNP, injury or zero-point outcome.
Real negative fantasy scores remain valid. Scoring uses the explicit cached
league rule set, with the label **“current rules; prior-season rules unverified”**.

`sufficiency.json` retains pass/insufficient and reasons for:

- T0: matching after-the-fact source, retrieval timestamp and SHA-256; grade
  never upgrades to pregame.
- T1: schedule from played rows only, two teams and one day per game ID, one
  game per team-day, 30 teams and 82–83 games per team. Conflicting played rows
  and malformed game identifiers make the source insufficient.
- T2: at least five played players and 235 minutes per team-game; at least
  99% complete. Incomplete team-games do not enter outcomes or historical means.
- T3: every scoring stat is present and finite; missing scores stay unknown.
- T4: approved dated opener anchors, two opening-day games and a February gap
  of at least four days. Only on failure, `--fetch-missing` permits one public
  `proTeamSchedules` request for that season, with a durable claim and no retry.
  Every retained game ID/date must agree; unexpected shapes or conflicting
  dates stay insufficient. Without the flag, only a retained calendar is read.
- T5: at least 200 players with ten prior played games at twenty weekly cutoffs.
- T6: at least 150 players with twenty-five played games.
- T7: eligible-slot drift across retained responses, labeled retrieval-time
  metadata. It is never a historical feature. A current-response comparison
  is unavailable if not retained; no extra current-season request fills it.
- T8: conflicting played player-days and played-team changes. A horizon
  crossing a change is excluded identically for all compared forecasts. This
  outcome exclusion is retrospective; it does not predict transactions.

Availability, historical injury statuses, injury duration, OUT return hazard,
historical fantasy rosters and transactions are not identified. PR1 neither fits
them nor chooses their defaults. A dependent estimand stays insufficient when its
required source or test fails.

## Leakage-safe conditional-production analysis

Fit on season 2025 using 2024 played-game means as the prior. Freeze that fit
before opening the held-out 2026 file; the held-out prior is 2025 actuals. Files
may be read retrospectively, but every feature uses only same-season rows
strictly before its Monday cutoff and the already-finished prior season.
No current-season final average, final GP, retrieval-time status or eligibility
defines a feature. Cohort membership uses pre-cutoff played games, the preceding
fourteen observed team games, and the prior-season sample only.

E1 compares a prior-only mean, trailing played-game mean and a pooled blend.
Training selects prior weight and trailing window separately for one-week,
four-week and rest-of-season horizons. All comparisons share the same players
and played outcomes; no absence becomes a zero. No played games means an unknown
conditional outcome. Future windows overlap, especially the rest-of-season windows.
Transferring weights trained with an actuals prior to an ESPN projection prior
would be an unsupported assumption requiring explicit labeling in PR2.

E2 fits conditional residual SD against pre-cutoff predicted means and measures
within-player-week residual correlation. Training residuals use expanding
selection: only earlier, fully completed weekly outcomes select each forecast's
weight/window. Existing `SPREAD_*` constants and their full-season-mean regression
are not reused. Holdout reports Gaussian log score, PIT deciles and 80% conditional
game-point coverage. Gaussian residuals allow negative real scores.

E3 records online held-back mean-error dispersion. It includes remaining
production noise and **does not identify pure latent player strength**. PR1
does not insert this dispersion into a forecast or claim such a draw is validated.

E1 reports played-game-weighted MAE/RMSE and paired MAE gaps against both
baselines. Deterministic 2,000-resample player-cluster and moving four-week-block
bootstraps give separate descriptive 90% ranges. Neither accounts for every
dependency; repeated players and overlapping horizons are explicit limitations.
There are no simulated independent leagues in PR1.

`fit-2025.json` is exclusive-created and fsynced before a held-out look. It
records source hashes, fit cutoff definition, implementation hash, git commit
and dirty state. An append-only, locked `season-v2-inputs/heldout-runs.jsonl`
reserves every attempted 2026 evaluation **before** opening the file, including
failed attempts. Completed/failed events retain the frozen fit hash. Total and
per-spec look counts are separate. Method/scoring/resampling changes produce a
new spec hash. Earlier informal source inventories are acknowledged and are not
misrepresented as previously untouched data or counted program evaluations.

## D1: diagnostic only

The required label is **“inferred absence from a complete box score; not DNP or
injury evidence”**. D1 feeds no fit, default, model, forecast or promotion test.
Its only possible later use is discussion of PR2's availability assumptions.

A candidate game must have a complete team box under T2. The player must have
played rows on that same team both strictly before and strictly after the game,
with no observed team change or ambiguous played day in between. Their last ten
played games strictly before that date must average at least fifteen minutes.
Fewer than ten prior games is insufficient role evidence. Empty blocks never
establish a team, bracket, role or absence.

The denominator includes all bracketed team-games satisfying those same tests,
including played games; the numerator includes only qualified games without a
played row. Unknown boxes or failed brackets/role checks interrupt spells.
Team off-days do not become games. Report the per-game rate and spell-length
counts/CDF ranges from whole-player cluster resampling. Spells count consecutive
eligible scheduled team-games, with calendar span reported separately.
**Bracketing excludes season-ending and end-of-season absences; durations are a
lower bound**, not a medical return-time estimate.

## PR1 boundaries and promotion

Superseded in part by season-v2.1 above: the private headline, trade odds and the
tripwire arm now use season-v2.1; the rest of this section is the D3 record.

Original PR1 scope: only the explicit private research command and its local reports.
D3 below adds private display promotion; the historical command stays read-only.
Unreached: season-v1 expected wins/playoff/title odds, trade odds, matchup v2 and
its shadows, lineups/auto-lineup, Radar/pickup rankings, opportunity and cluster
shadows, learned champion/challengers, UI/API, `publish.py`, and the public
snapshot. None imports or consumes this research. Public-output byte identity
is tested with research files present and absent.

Season-v1's frozen public basis and the public season-v1 snapshot remain
unchanged. **D3 — the owner, 2026-11-02** promotes season-v2 to the private Season
view now, superseding the earlier “Yes you can replace them once we pass some
backtesting” conditional approval. The held-out-2026 preseason conjunct is waived
because no verified preseason ESPN projections exist.

A season-v2 freeze supplies expected wins, the 80% wins range, playoff odds and
title odds only when both `captured_at` and `roster_version` match the live
season-v1 forecast. It is labeled **Season v2**. Season-v1 moves into a collapsed
**Season v1 (previous)** comparison. Missing or mismatched freezes use season-v1
with a one-line fallback label. The API payloads, capture worker and saved
freezes retain both forecasts; no forecast parameters are changed.

`season_v2_backtest.report` remains an ongoing prospective check:

1. At least `SEASON_V2_MIN_MATCHUPS` (60) unique finished matchups at **each**
   scored horizon (1w, 4w, ROS), from one frozen parameter version. Mixed
   versions receive no aggregate gate credit.
2. At both 4w and ROS, season-v2 strictly beats season-v1 on **both** win Brier
   and expected-wins MAE.
3. At 1w, season-v2 win Brier is no worse than season-v1 + 0.005.
4. ROS season-v2 80% wins-range coverage is inclusively between 0.70 and 0.90.

The report records `promotion: promoted by owner 2026-11-02` and
`historical_conjunct: waived by owner 2026-11-02`. Its separate `gate_result` is
`insufficient` below the sample threshold, then `pass` or `fail`, with a
per-condition breakdown. A fail triggers revisiting the owner's decision; it
does not auto-revert. `owner_review_required` flags any failing version, even
when mixed versions leave the aggregate gate insufficient. Implementation byte
hashes remain part of frozen version identity; this change starts a new version
and never pools earlier freezes. Review the separate per-version gate results.
**No automated promotion or reversion.** Look 2 of the
actuals-only backtest already passed; no further held-out looks are needed or
allowed by this change.

Still reading season-v1: the public snapshot, `/api/season` and its stored
history/headline, the private previous comparison and fallback, trade odds and
their Trades/Radar displays, and the prospective v1 baseline. Matchup v2,
lineups, Radar and trade gates are unchanged. The private Season table is the
only season-odds UI outside the exempt Trades and Radar surfaces.

## Separate historical coverage patch

The retained fantasy-player catalogs omit some athletes who played historical
NBA games. Repair is limited to the originally incomplete 2025/2026 games;
2024 is unchanged. T2 remains **at least five played rows AND 235 minutes per
team-game, at least 99% complete**. T3 still requires every current scoring
stat; neither test is relaxed.

Acquisition requires explicit approval. The approved procedure selects the
lowest affected game ID in each season for two public final-summary pilots.
Both teams, game identity and final status must agree. Every retained played
athlete must have exactly the same minutes after parsing the representation,
without rounding or tolerance; the shortfall must be fully explained by played
athletes absent from the retained player catalog. Both summary teams must reach
235 minutes. Both pilots must pass before fetching the remaining affected IDs.
One public GET per game, jittered 20–60 seconds, no credentials, redirects,
retries, substitutions or other seasons/games. Exclusive, fsynced private
request claims survive interrupted or failed attempts. Stop on a fetch failure.
`season_coverage.fetch_summary_once` supplies the bounded transport; it is not
wired to a CLI, job or collector and never supplies acquisition approval.

The offline report command reads only retained files and cached scoring:

```sh
.venv/bin/courtside season-coverage --summaries /private/retained-summaries \
  --out /private/new-coverage-report
```

It creates a new mode-700 directory outside git with exclusive mode-600 reports.
SQLite is `mode=ro` and `query_only`; no store constructor, credentials, live
writes, network, fit, evaluation or heldout-ledger append occurs. Original raw
responses, provenance and prior result directories remain immutable. Reports
retain every game/athlete overlap, exact scoring disagreement, unresolved minute
row, missing game and conflict. Summary rows carry separate source labels,
raw SHA-256, game IDs, retrieval timestamps and the retained-source hash.
Conflicting games are quarantined; no source silently overwrites another.

Only explicit summary stat rows with positive parsed minutes can add a new
played observation. Zero-minute rows may corroborate an existing explicit
fantasy GP>0 observation, but cannot establish a new one. Empty, unreadable,
missing and DNP rows never establish played status, absence, injury or a team
change. Retrieval-time ownership, eligibility and injury fields are unused.

Each current scoring ID, including zero-weight rules, must map to an explicit
finite summary statistic. All overlapping played rows must match those stats
exactly. This gate is checked across the entire overlay; an unmapped or missing
stat makes supplemental rows completeness-only, with `points=null` and
`scoring_eligible=false`. Such rows may repair T2 but remain outside played
history, features, cohorts,
outcomes, E1/E2 points, prior means and D1 role/bracket/spell creation. Their
minutes are retained only in coverage metadata and box totals. Actual stat
disagreements quarantine the game.

The overlay reports this gate separately as `coverage.supplemental_scoring`,
with pass/insufficient and reasons. Season T3 retains its original meaning for
raw rows and scoring-eligible imported rows. Completeness-only rows carry no
points by design and do not count as missing scoring or flip season T3. An
insufficient supplemental gate keeps every imported row in that season
completeness-only; it does not block correctly scored original observations.

A **separately approved** research rerun may explicitly opt in with
`season-backtest --coverage-summaries /private/retained-summaries`. The default
still uses only the original fantasy sources. The opt-in loader repeats the
coverage/scoring checks, excludes completeness-only points, and includes source
hashes in the frozen research provenance. It never edits original input files.
This command still fits and evaluates: **merge approval is not rerun approval**.
A rerun must use a new immutable result directory and reserve the next heldout
look before evaluation; it must never replace the original look or result.

This patch reaches only the private coverage report and explicitly selected
historical research loader. All live forecast surfaces, trade gates, matchup,
Radar, lineups and public snapshots remain unchanged. The preseason gate remains
**FAILED / unverified_stop** as historical evidence. D3 above waives that
conjunct for promotion; it does not validate the missing preseason projections.


## PR2: private season-v2 shadow

Opus supplies the plan and amendments; GPT-6.1 Sol implements it. The original private
shadow is now promoted under D3 above: the private season display headlines
**Season v2** for matching capture timestamps and roster versions, otherwise
falling back to season-v1. Older immutable freezes may retain the former shadow
label in their API metadata; the private UI always labels a matching freeze
Season v2. `/api/season-v2` exposes only display results, never
private fit values, paths or hashes. `/api/season` and its season-v1 JSON are
unchanged. The range is **80% range of final wins (10th–90th percentile of
simulated seasons)**, not a confidence interval.

`season.py` is byte-identical. Its existing `saved_evidence.season_capture` hook
runs after the live season-v1 result is saved. The hook freezes sanitized inputs
and starts an isolated child process synchronously. The job waits for completion
or termination, after season-v1 has been committed. The child has a
**150-second wall-clock budget** (90 until 2026-11-04),
kills an overrun, and appends one `season_replays` row with `season_v2` either
complete or null. A failed shadow records its exception type and scrubbed short message. Fitted values
travel through mode-600 private files, never stdout; temporary files are removed.
No store constructor or migration runs in the sidecar. No replacement transaction
or ESPN request occurs. Repeated completed capture attempts cannot overwrite a
replay. The replay write waits at least 30 seconds for a database lock, or longer when the parent store
uses a longer timeout. If it still fails, one fallback through the parent
connection retains season-v1 evidence with a null shadow and the failure type.
Both archive attempts preserve connection timeouts and log exception types only. The
child calculation budget excludes these bounded archive waits.

The foreground retains the complete daily schedule, slot counts, records,
rosters, eligibility, status, projection priors, actual season-to-date averages
and explicit games played from source-0/split-0 blocks as captured. Missing
actuals or GP turn form off for that player, with a reason. A missing ESPN prior
makes the shadow null; season-v1's recent/retrospective fallback is never used.
The archive also retains the latest provably pregame pool, its coverage and hash,
known current acquisition use, first-tipoff proof, seed, trials, weekly means,
pairing probabilities, sensitivity results and every parameter source path/SHA.
Prior freezes remain immutable. In-memory development stores archive null.

All `SEASON_V2_*` assumptions live in `forecast_model.py`; an AST test forbids
numeric module constants in `season_v2.py`. The shadow is pinned to
`handset-2026-11-01`, independent of promoted learned parameters.

- Every date uses the shared `forecast_model.availability` rule with the
  hand-set values (ACTIVE .97, DTD .60, later OUT .15) and ESPN return dates;
  see [injury-return-dates.md](injury-return-dates.md). Current IR slots
  are not automatically activated. Later weeks also cap every player at the
  historical new-absence rate (2026 D1 point estimate). Sensitivities use the
  lowest lower bound and highest upper bound of the season cluster ranges across
  2024–2026. Label: **historical inferred-absence rate (lower bound; not injury
  evidence)**.
- There is no separate OUT/IR return hazard. Undated OUT keeps the default rule
  (.15 per later game) on every remaining date, with 0 and .3 sensitivity runs
  (the matchup v2 band's grid); DTD keeps .60. Both are matchup-horizon rules,
  unvalidated at season horizons. Each team's `availability_inputs.sources`
  records every non-ACTIVE player's status, source and rule. The dated, sourced
  manual season-ending list starts empty.
- E1 weights come from the private look-2 fit, using the horizon-specific blend
  of point-in-time to-date actuals and the ESPN projection. Transfer from an
  actuals prior to an ESPN prior is explicitly an assumption. E2 supplies
  conditional per-game noise and within-player-week covariance; absent correlation
  means labeled independence. No `SPREAD_*` constant is reused. Four-week and
  rest-of-season interval coverage remains unmeasured.
- Availability is a per-player, per-game Bernoulli vector in every trial.
  Sampling its exact joint law is equivalent to separate independent draws.
  Each realized available set rebuilds legal daily slot matching with the
  unchanged shared engine; memoization reuses identical decisions. Noise is
  summed analytically conditional on credited starts, preserving E2 covariance.
- Player-mean error is drawn once per player per simulated season. An optional
  private training-only addendum estimates a method-of-moments variance from
  2025 ROS mean errors, subtracting each row's E2 game variance divided by played
  games and flooring at zero. It reuses frozen E1/E2 without refitting. This
  in-sample, overlapping-horizon split is a labeled assumption, **not identified
  latent strength**; its simple noise subtraction omits within-week covariance.
  Without a valid addendum, strength is zero with the exact output label:
  **player-mean uncertainty omitted; 80% wins range likely too narrow**.
- Replacement is an assumption: the mean projection of eligible pregame free
  agents ranked 8–12, centered on rank 10, shared by every team. The generic
  replacement has only the position eligibility common to all five players.
  It can fill a compatible slot vacated by an absence, never ordinary schedule
  or eligibility gaps, and is held through that matchup. One generic hold uses
  one acquisition; it cannot exceed seven minus known current use. Missing use
  gives no current replacement credit. This conservative single-hold model does
  not spend the entire ceiling or model streaming. Future availability and
  compatible vacancy games are conditional assumptions.

Private runtime inputs come from `COURTSIDE_DATA_DIR/research/` under
`season-v2-backtest-look2-7b47b549-20261102/`: `fit-2025.json`,
`absence-diagnostic.json`, `heldout-2026.json`, and optional `strength-2025.json`.
Missing/insufficient required evidence makes the shadow null. The optional
addendum must match the frozen fit/spec/source hashes. Create it explicitly with
`courtside.season_v2_strength.create_addendum(fit_path, output_path)`; it accepts
only the frozen 2024 prior and 2025 training paths, verifies retained coverage,
exclusive-creates a private output outside git, and never opens 2026 or appends
the held-out ledger. Tests forbid held-out reads and E1/E2 refits. This PR's
approved addendum was generated privately; its values are not in this repository.

Pregame day simulation requires retained tipoffs for every NBA team scheduled
that day, already available at capture. Started days, incomplete proof, missing
schedules, unknown statuses/eligibility and playoff captures fail closed to null.
The latter awaits a shadow-specific observed-round conditioning implementation.
No historical input is reconstructed. A read-only timing audit found matchup 2
had four saved captures, two before their scoring-day first tip, and no first-day
capture; matchup 3 had five, all first-day pregame captures. The job does land
pregame; no LaunchAgent change was made. Existing older replays omit eligibility
and point-in-time actuals/GP, so an offline season-v2/v1 comparison for our team
and the league leader is unavailable. It must come from a complete post-deploy
capture; summarized inputs are not filled in retrospectively.

Central runs retain the usual 10,000 trials. Each sensitivity uses at most 1,000,
records its own count and labels Monte Carlo error (worst-case binomial standard
error 1.6 percentage points at 1,000). The season job's usual six-hour interval
means four captures per day; the 150-second shadow limit (90 until 2026-11-04) caps added calculation
at ten minutes per day, excluding explicitly requested captures. No schedule,
worker restart, collector run, deployment or live-database write was performed
during development.

`courtside backtest` includes private matched v1, v2, ESPN-only (form off) and
record-only comparisons at one week, four weeks and ROS. Only the earliest
first-day, zero-bank freeze with retained pregame proof can enter; every pairing
in its horizon must have saved finished outcomes observed after the freeze.
Points MAE, win Brier, horizon expected-wins error and available ROS wins-range
coverage stay null below **60 distinct finished pairings per parameter version**.
Record-only has no point forecast. Versions never pool gate credit. Overlapping
horizons and repeated teams remain dependent observations. A separate prospective
OUT/IR spell report uses censored Kaplan–Meier survival, with no estimate below
30 completed spells; roster exits censor spells. Neither report updates parameters.

D3 above promotes the private display now. The private report continues evaluating
the four prospective conditions; failure triggers owner review without automatic
reversion. The historical conjunct is waived. No automated promotion.

Reached: private season-v2 forecasts, append-only freezes, the private display
and endpoint, and its private backtest/spell report. Unreached: season-v1 expected
wins/playoff/title odds, trade odds/gates, matchup v2 and its shadows, lineups,
auto-lineup, Radar, pickups, opportunity/cluster models, learned champion and
challengers, `publish.py` and the public snapshot. Their source bytes are pinned;
live season JSON has a fixed-seed golden and public output has byte-identity tests.

## Scaled shadow arm (TUNE dispersion candidate)

The TUNE calibration study (`docs/season-calibration-study.md`) found season-v2
matchup margins overconfident at 4w and ROS. When the private
`dispersion-tune-2025.json` sits beside the evidence files, each capture adds a
`v2_scaled` arm: the frozen `v2_no_replacement_crossfit` candidate, meaning
season-v2 without the replacement pool, with each matchup's margin draws widened
about their mean by the frozen 1w or 2w+ scale (`season_calibration.scale_margins`).
`horizon_forecasts[h]['v2_scaled']` holds its win probabilities, and
`v2_scaled['teams']` its ROS wins, range and playoff odds. Points-for tiebreaks
and playoff rounds stay raw, so the playoff odds are unvalidated.

Native season-v2 output is unchanged; the arm costs one extra full-trial
simulation. Without the file, `v2_scaled` is null. The file's hash joins the
parameter sources, so its captures form their own backtest version.
`courtside backtest` scores `v2_scaled` beside v1 and v2 on saved pregame
freezes under the same 60-pairing gate. The arm is now **season-v2.1** (see
above): it leads the private Season view and private trade odds and reaches no
lineup job or publication.

## Unpublished Cup-window games

`season.load_schedule` is the one NBA schedule every season, trade and March read uses. Before the NBA Cup
knockout round the scoreboard lists 80 games per team and only placeholder teams (negative ids) on the knockout
dates. `fill_unscheduled` gives each team short of 82 its missing games on the open dates between the placeholder
dates (game k in the k-th group, teams alternating so each open date holds about half the league), drops the
placeholders and lists the filled dates under `estimated`. Once the NBA publishes the real dates the fill finds no
placeholders and changes nothing. Before this, every forward total read the window as a week with no games.
