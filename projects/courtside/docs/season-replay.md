# Synthetic 2025 league research

`python -m courtside.season_replay --format /private/format.json --out /private/new-directory`
is an explicitly invoked offline experiment. It reaches no live forecast,
server, job, public output or ESPN transaction. The format JSON contains a
sanitized read of league team count, slot counts, scoring and `season.py` rules.
The source season identifier is ESPN's ending year; our calendar-2026 league is
season 2027. No credentials are needed by the replay.
The real league has no previous seasons (`previousSeasons=[]`); its 2025 and
2026 reads return 404. This synthetic replay is its only historical league test.

The command reads only retained 2024 and 2025 player responses, their calendar
proof and the approved 2025 coverage overlay. It never loads runtime parameters
or held-out artifacts. It exclusive-creates mode-600 outputs in a new mode-700
directory outside git, freezes the specification before performance evaluation,
and retains source and implementation hashes. Fitted values stay private.

The snake draft ranks 2024 total fantasy points. Healthy roster capacity omits
the injury slot. Players without a scored 2024 prior are excluded. Static
eligibility from the retained 2024 catalog is a synthetic rule, not verified
historical eligibility. Five draft orders relabel the same greedy roster
bundles against one round-robin schedule; they are not five independent leagues.

E1, E2 and the strength split are refitted on 2024 only. The first 28 days supply
a frozen prior; later games supply disjoint form history. Earlier completed
one-week outcomes select E2 residual means. The smaller training prior's transfer
to a full-2024 prior is an assumption. D1 supplies a 2024 inferred-absence rate,
not injury evidence. The strength split is not identified latent strength.
The same 2024 availability rate applies in the current and future forecast
weeks; the standalone research call scopes and restores its process-local
override of the live helper's current-week constant. No live process is changed.

Each Monday cutoff freezes one horizon-specific E1 mean table for both
structures. Season-v1 uses its projection-mode team-strength and weekly-noise
law; season-v2 uses per-game availability, refitted E2 covariance, a shared
season-long player-mean draw and its replacement mechanism. The all-ACTIVE
scenario leaves OUT return behavior untested. This compares structures given
shared strengths, not their different native projection inputs.

Truth holds drafted rosters fixed, choosing daily legal starters from strictly
pre-day means and last-observed NBA teams. It has no injury news: absent
starters score zero only against complete boxes. Unknown points stay unknown.
The season-v2 replacement forecast has no transaction counterpart in fixed-roster
truth; the main comparison retains it as requested, and a replacement-off
comparison shows the mismatch's effect. No synthetic transaction is executed.
Only undrafted players with at least 20 scored prior-season games enter the
replacement pool, avoiding unsupported high means from tiny samples.

Reports score one week, four complete regular-season weeks and the remaining
regular season. Win Brier is per pairing, expected-wins MAE per team/horizon,
points MAE per team-week, and ROS coverage is the fraction of actual final
regular-season wins in each simulated 10th–90th percentile range. The opener's
partial week supplies completed history; scored cutoffs start the next Monday.
Full playoff forecasts reuse the `season.py` bracket and tie rules.

Paired moving four-week bootstrap samples use the same cutoff indices across
all orders. Reported differences are season-v2 minus season-v1; negative error
differences favor season-v2. Coverage differences have no automatic better/worse
sign; compare the absolute rates with the nominal 80%. The interval is
descriptive, especially for overlapping ROS outcomes. Win Brier is the declared
primary horizon verdict; an interval crossing zero is a tie/inconclusive.

This is a synthetic structural diagnostic with prior research exposure to 2025,
not untouched validation, prospective gate credit or a promotion decision.
The calendar deliberately follows `season.py`, including its lack of merged
All-Star weeks. Scoring uses current rules; historical rule identity is unverified.

## Calibration and component diagnosis

`python -m courtside.season_diagnosis --source /private/completed-replay --out /private/new-directory`
reuses the frozen 2024 parameters, draft, daily truth and shared mean tables.
Native v1/v2 and replacement-off scores must reproduce the earlier replay
exactly. A passive random-generator hook captures the full simulator's exact
availability-selected means without changing random draws. No live helper is
edited. Outputs retain the label **synthetic 2025 league** and private modes.

Leave-one-off arms remove ordinary availability, replacement, the E2/MoM block,
or the OUT return delay. The E2/MoM-off arm removes conditional game noise
and player-mean uncertainty while preserving exact availability-selected means.
A separate diagnostic adds the native v1 uncertainty law to those same means.
Removing availability also removes ordinary absence replacement vacancies;
these differences include interactions and cannot be added as contributions.

The ACTIVE scenario keeps OUT return untested. A separately labeled inferred-OUT
scenario marks a player OUT after three trailing complete-box team-game absences
strictly before the cutoff. Played rows clear the status; unknown or incomplete
boxes reset the streak. Pool players follow the same rule. This is inferred
absence, not injury evidence. Last-known NBA teams can be stale; counts retain
no-current-season-history and retrospective next-team-change flags. Primary
truth stays fixed to isolate forecast changes; a secondary truth has managers
also bench inferred-OUT players using only their pre-day information.

Native v2 follows the live season-v2 shadow's OUT law: the shared
`forecast_model.availability()` rule for every date, so an undated OUT player
misses the wait window and then plays at the hand-set later value, capped by
the 2024 absence rate in later weeks. ACTIVE and day-to-day play stay
substituted with that 2024 rate. `--out-rule legacy_weekly_half` reproduces
draws made before the shared rule (zero for the current week, then a weekly .5
return hazard) and exists only for that reproduction; it is not the deployed rule.

Reliability tables use fixed probability deciles, home-side pairing outcomes
and half-wins for ties. ROS tables reuse future weeks across forecast origins.
All orders share roster bundles and are dependent observations.
Full-window native diagnostics and aligned held-out reliability are separate;
calibrated curves are compared with native curves only on the later cutoffs.

No 2023 priors are retained, so the authorized fallback fits **one** weekly
margin-variance multiplier using only ACTIVE native-v2 one-week forecasts at
cutoffs 2–9 and their corresponding week outcomes. The Gaussian quasi-likelihood
estimate and its training block interval stay private. It is frozen before
scoring cutoff 10. High-confidence reliability and the training interval provide
an overconfidence diagnostic; the single unchanged candidate is reported even
if that evidence is weak or its later performance loses. Neither v1 nor the OUT
scenario gets another fitted parameter.

The multiplier rescales centered team-week draws, preserving point means and
the joint dependence across weeks. Scoring covers later cutoffs 10–19, with
10–16 for complete four-week horizons. Its transfer from a one-week fit to
four-week/ROS forecasts is an assumption. Paired moving four-week intervals
condition on the frozen scale and are descriptive on this short split. Earlier
2025 performance was already viewed; later-origin scoring is not untouched
validation. There is no other tuning or change to live forecasts.
