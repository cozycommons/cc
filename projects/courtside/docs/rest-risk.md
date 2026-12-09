# Rest risk (rest-risk-v2)

Rest risk is an unproven, private, token-free shadow. It predicts both nights of a back-to-back,
with a same-player/group non-back-to-back baseline. Owner-approved planner scaling (the owner, 2026-11-10) discounts each saved back-to-back date by
`1 - P(sit)`. The estimator remains unproven. Whatif and Plan retain rest-risk notes beside
the main, discounted totals; there is no separate rest-adjusted total.

## History import

The offline importer reads the existing SportsDataverse parquet files with the installed DuckDB
CLI, following `scripts/injury_severity_study.py`. It adds no package dependency or network call.
Run against a SQLite backup, from this checkout:

```sh
PYTHONPATH=backend ~/repos/courtside/.venv/bin/python scripts/rest_risk_history.py \
  --source ~/.local/share/courtside/nba-stats/dataverse \
  --db /tmp/courtside-rest-risk-v2/courtside.sqlite3
PYTHONPATH=backend COURTSIDE_DATA_DIR=/tmp/courtside-rest-risk-v2 \
  ~/repos/courtside/.venv/bin/python -m courtside rest-risk --json
```

The importer replaces only `rest_risk_history` and `rest_risk_history_summary` in the destination.
It refuses the default production path. Production installation of that compact history is a
separate operation; this implementation does not mutate production. Out-starter reads the compact
table and current-season settled boxes on each scheduled save. Without an import, CLI explicitly
warns that only current-season evidence is available. No runtime path reads parquet or imports
`nbastats`.

History uses regular-season player boxes for seasons 2022–2025 and injury reports for 2022–2027.
Box IDs are ESPN IDs. Official-report IDs are NBA IDs, so report names are normalized (including
`Last, First`) to box names. Season ages come from the saved advanced-stats parquet, with unknown
age retained as its own cell. Current-season ages use cached birth dates. Historical minutes role
uses the previous five played games, never the target game's minutes.

Team dates come from all box scores. A missing player box counts as a sit, not a missing outcome.
The rest panel conditions on playing the preceding team game. A team's next game after a player's
last box is included, so an absence at the end of his observed run is not lost. Subsequent ongoing
absences are excluded from the rest panel. First night means a team game tomorrow, second night
means a team game yesterday; second takes precedence if both apply. All other games form the
non-back-to-back baseline. Current-season rows reuse cached schedules, settled boxes and read-only
stats event-team intersections, as v1 did.

## Model

`rest_risk_model.Model` fits separate league, age × minutes-role and player posteriors for first,
second and other nights. Ages: under 30, 30–31, 32+, unknown. Minutes: under 20, 20–30, 30+, unknown.
Weights are `0.8 ** abs(target_season - observed_season)`: this season 1, previous season .8,
two seasons ago .64, and so on. A pooled cell gets 20 weighted pseudo-games at the empirical league
rate. Each player's record gets eight weighted pseudo-games at his cell rate. Empty league data
falls back to the live ACTIVE sit constant (3%). Raw and weighted counts are available in JSON.
The player's history includes all minutes roles; the handoff's 28+ first-night-minute subset is a
separate reproduction diagnostic.

Month offsets capture time of season. Rest/injury-management listing within 14 days,
return from three or more missed team games within seven days, and questionable/day-to-day status
get separate pooled log-odds offsets. Each needs ten eligible observations. Unsupported offsets
are omitted and named. Offsets fit residuals after the posterior baseline, month, and earlier
status offsets, with ridge gradient `5 × offset` (20 neutral pseudo-observations at probability .5).
This limits double counting correlated status evidence; it is not a causal model.

Historical official reports must precede midnight of game day. Same-day reports are excluded to
avoid post-tip status leakage. Current questionable status requires a report for the target game;
recent rest uses report timestamps. A return is recognized only after a played game following three
misses, not retroactively on the return game. Current-season feed terms use only observations
available at capture. Upcoming dates condition on today's status and role, including next week:
a future percentage is not a claim that today's injury designation will persist. Refresh daily.

No season trend term was retained. The four heavy-minute second-night rates are 9.85%, 11.58%,
9.95%, 10.96%, with no steady increase. Rotation-player absences, a different denominator, are
reported separately. The model remains unproven, including its status extrapolation.

## Score and displays

`courtside rest-risk --score` includes leave-one-season-out Brier and P(play) calibration for v2,
the v1 estimator and the live status constants. Each v2 fold excludes the entire held season;
later seasons may train an earlier fold, so this is retrospective validation. The current partial
season is an additional fold, labeled by its own season. Each fold reports paired v2-minus-live
and v2-minus-v1 gaps with 1,000 fixed-seed player-cluster bootstrap draws. The v1 comparator replays
its original 3%/20/20/8 posterior and maximum status-cell formula, training on earlier second nights
within the held season. For first nights v1 supplies no adjustment, so it uses the live rule.
Comparators share the imported pregame features; this is an estimator comparison, not a byte-for-byte
replay of v1's old feed coverage. A legacy current-season v1 walk-forward score remains available.

Append-only run and next-day freeze tables are unchanged; first prediction per account/season/
player/date still wins. New freezes include their version. Old freezes remain intact. The
prospective aggregate retains the original saved probability and comparator, including v1 freezes;
no settled prospective v2 outcomes were available at verification. Replay does not promote v2.

Plain CLI output has one line per roster game: night, percentage, non-B2B baseline, a short record
and status reason, plus any omitted terms. `--json` includes detailed offsets, counts, pool players
and points at risk. Existing whatif and Plan SQL readers require matching account/season and a run
no older than 36 hours. Their single-sit loss uses the legal daily lineup engine with bench cover;
summing these losses is a sensitivity approximation, not a joint absence simulation.

## Decision boundary

Owner, 2026-11-10: "Ok fix it. I don't see why you wouldn't fix it. This denylist thing is messing
up our code." Approval covers the per-date rest-factor edit to `market.py`. (The byte pins were removed
the same day; readiness-v2 no longer resets on `market.py` edits.)

`courtside autopilot --rest-risk on|off` defaults to **on**. Off restores constant daily pricing;
`--status` reports the switch and saved run age. The switch is in the config fingerprint.
`autopilot.rest_read` reads the latest `rest_risk_runs` row by SQL, matching account and season.
Missing tables, players, dates, malformed evidence, future runs and runs older than 36 hours
supply no discount. Only saved `first` and `second` back-to-back nights carry factors.
Both roster and pool cards carry optional `rest_factor` maps. `market.scheduled_day` applies them
after shrink and availability, without changing per-game projections. Autopilot reads the research
modules' saved runs by SQL, never the modules.

The lineup's start values (owner, 2026-11-14: "We want to optimal based on our projections not espn")
read the same saved run through `autopilot.rest_read` and multiply P(play) by 1 − p_sit on that
player's date, so a high-sit-risk second night can lose a crowded-day start (`lineup_values.py`,
docs/resilience.md#start-values). The same switch turns it off. Forecasts and hold values are unchanged.

Surfaces reached:

- Radar add-path and pickup assessment via `autopilot.planner_basis`.
- Autopilot's gathered decision cards, plan evaluation and fresh pre-POST step valuation,
  including the free lane's shared day-pricing engine. No execution guard changes.
- Whatif day lines, totals, explicit `--sits` scenarios and positional needs.
- Plan's this-week and next-week searches and hold-cost release scenarios. Saved baselines
  are validated on their captured factors before repricing from the current saved run/switch.

Surfaces unchanged:

- Hold membership, hold bars and all per-game values: factors are date metadata only.
- ESPN lineup job: it never receives the planner cards; `espn/lineup.py` is untouched.
- Matchup v2 odds, public/private season v1, season v2.1 and trade odds: their forecast
  paths do not receive these cards. No shared forecast assumption changes.
- Rest-risk history, prediction model, prospective freezes and scores: no estimator changes.
- Transaction guards and authorization: a discounted plan grants no new permission.

## Verification

See [rest-risk-v2 verification](rest-risk-v2-verification.md) for the reproduced handoff table,
roster percentages, leave-one-season-out scores, calibration and rotation absence denominators.
All verification uses SQLite backup copies under `/tmp/courtside-rest-risk-v2`, no ESPN access.
