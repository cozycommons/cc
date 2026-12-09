# Private learned parameters v1

GPT-6.1 Sol implementation of the owner's learned-parameter brief. All evidence,
fits, candidates, approvals and reports remain private. No installation,
promotion, merge, deployment or ESPN write is part of this PR.

## Commands and storage

```sh
.venv/bin/courtside learn                       # source mode=ro; report only
.venv/bin/courtside learn --save                # append private candidate
.venv/bin/courtside learn --report VERSION      # subsequent frozen evidence
.venv/bin/courtside learn --as-of 2026-11-02T00:00:00Z
```

The source is `courtside.sqlite3`, opened with SQLite `mode=ro` and query-only.
The commands do not construct `SQLiteStore`, migrate/settle source rows, contact
ESPN or initialize credential files. `--save` writes only the separate
`learned-parameters.sqlite3` in `COURTSIDE_DATA_DIR`. `--store /private/path.sqlite3`
selects a different evidence destination for development. Without `--save`, a
missing parameter store is not created. A cutoff may be historical, never future;
`fitted_at` records actual fit time, separately from the exclusive settlement cutoff.

Parameter sets, approval events, matchup version pins, frozen game predictions,
frozen matchup predictions and backfills all reject UPDATE and DELETE via SQLite
triggers. Repeated identical imports are idempotent. Candidate records include
all values, unchanged/insufficient parameters, sample counts, capture bounds,
exclusive settlement cutoff, hash of the complete eligible input rows, git commit,
dirty flag, and a hash of backend/script Python sources. Values belong to one
account/season. No saved set is overwritten or edited after promotion.

The built-in champion is `handset-2026-11-01`: shrink prior 50, ACTIVE .97,
DTD .60, later OUT .15, CV .5 and cluster prior 50. Older captures are explicitly
`legacy-unversioned`; their prior cannot be inferred safely. New replay payloads,
private capture storage columns and lab payloads record parameter versions.
Backtest scores versions separately; if multiple versions occur, aggregate scores
and the aggregate 60-matchup count are withheld. Per-version counts remain visible.
Backfilled payloads are excluded, even if accidentally placed in source tables.

## Fitting contract

One `minutes-v1` row per player/scoring period is the primary horizon. Bench and
DNP rows can inform availability; only pregame ACTIVE starters who played inform
conditional production. A legacy zero actual is an inferred DNP when an explicit
played flag is absent, matching the shared fit's current convention. An absent
settlement, malformed timestamp, nonpositive baseline or nonfinite outcome is
excluded. Outcomes must settle **strictly before** the evaluated forecast capture.
No close-horizon duplicate is pooled with the primary horizon.

Each scored forecast refits on its own already-settled prefix. In that prefix,
shrink priors 0/20/50/100/200 compete on inner walk-forward conditional MAE;
ties prefer the current value. At least 100 conditional games and seven capture
days are required. The selected prior moves only `n/(n+200)` of the distance from
the champion value. CV uses squared relative production residuals, clamped to
.30–1.00, with the same pooling weight. ACTIVE/DTD use 100 pseudo-games at the
champion probability and require 30 games over seven days each. Insufficient
parameters keep the champion value, with their counts and reason reported.

OUT later-return probability is structurally insufficient: next-game OUT captures
do not identify a 3+ day return trajectory. It remains .15 until properly frozen
longitudinal return evidence exists. Next-game OUT zero, the two-day waiting rule,
IR exclusion and team scale .1 are not tuned.

Cluster prior fitting requires 300 eligible independent `player-cluster-v1` freezes
over 21 days, already settled at each fit. It compares the same prior grid on
inner walk-forward cluster prediction MAE, partially pooled by `n/(n+500)`.
Only captured cluster labels are trained; old games are never assigned retrospective
types. Once sufficient, a learned challenger enables cluster multipliers using
that prior and the current flat factor. Current roster role inputs determine its
prospective type using the existing fixed classifier. `player-cluster-v1` itself
retains its original prior/definition; this is a separate versioned challenger.
The separate historical cluster walk-forward report uses its original frozen
features; the minutes report remains a flat-production proxy.

The private report shows paired conditional MAE, a descriptive normal residual
log score (not the model's full mixture likelihood), and availability Brier.
The same day-block bootstrap as cluster-v1 supplies deterministic 90% ranges
(2,000 resamples). Selection on historical data is exploratory; these ranges do
not remove repeated-player dependence or validate the newest full-data fit.
After an earlier learned champion is promoted, historical evaluation excludes
captures before that champion was fitted, avoiding use of its future-trained values.

## Champion, challenger and approval

A fit does not change live values. The newest saved candidate fitted before a
capture freezes independent game predictions and first-day matchup predictions
in the private store. The oldest candidate still testing against the same champion also continues as
a fixed trial, for at most two active shadow versions. Otherwise weekly refits
would stop each version after six matchups, making a 60-matchup gate impossible.
Intermediate candidates retain their frozen evidence but stop getting new rows;
all scores stay per version. A champion change retires old-baseline trials. No retrospective freeze is manufactured.
Game predictions freeze at their own pregame timestamp, independently of an older
minutes row. Outcomes join by account/season/period/player, with settlement after
the shadow freeze. Production and availability are scored separately.

Matchup challengers rebuild legal lineup selection from the capture's already-fetched
rosters, preserving current/future selection, IR exclusions, banked-score rules,
seed, shared draws and trials. They add zero ESPN reads. Only first-day, zero-bank
captures before every scheduled tipoff can freeze a qualifying matchup challenger.
Frozen means, probabilities, cluster factors, CV, trials, seed and paired chances
are retained. Retries cannot replace the first candidate/pairing forecast.

Readiness requires **300 unseen eligible conditional games over 21 days**, the
paired MAE 90% upper bound below zero, **60 unseen first-day matchups**, and the
paired Brier 90% upper bound below zero, all against the champion version the
candidate was fitted against. No backfill contributes. A private readiness flag
never promotes anything. Readiness is necessary for first promotion; explicit
owner approval is also required:

```sh
.venv/bin/courtside parameters-promote VERSION --effective-matchup NEXT_ID --approved-by the owner
```

Run this only after the owner approves that exact candidate. It queues the next
matchup after the latest captured matchup, records actor/time, and refuses a
matchup already pinned by any capture. A SQLite immediate transaction serializes
approval against first capture. At first capture, a matchup pins one champion;
all subsequent captures and process restarts use it. Approval also requires a live
capture no more than two hours old and a still-unended current matchup calendar;
stale evidence cannot queue a promotion into an already-started week. An already approved version
or `handset-2026-11-01` can be selected with the same command to reverse a promotion
at the next uncaptured boundary. Pending changes can also be reversed before that
boundary. Approval history is append-only. An installed, fresh simulation collector
is required; the command does not invent a calendar boundary or contact ESPN.

The promoted values reach **private matchup v2 and its league pairings**: shrink,
availability, CV, and sufficient learned cluster multipliers. Its spread shadow
inherits those means/availability but retains its separate spread curve. Other
surfaces—Radar, breakouts, trade health/shrink, schedule-swap, opportunity shadow,
season v1 and the fixed cluster-v1 experiment—keep their existing assumptions in
this initial rollout. They are not silently opted into a promoted matchup model.
Public v1 basis, `publish.py`, `public-v2`, player benchmarks and the public snapshot
remain on their frozen independent path. Challenger data never enters result
objects, browser APIs or publishing. Tests compare live JSON and public bytes.

## November 1 read-only inventory and backfill

Bounded authenticated reads used the existing paced ESPN client. For the currently
connected league ID, the 2026 season segment endpoint returned HTTP 404. Its
`leagueHistory` endpoint returned 404 for 2026 and 2025. This does **not** prove the
league had no earlier history: an older league ID or different supported archive
route may be needed. No access controls or rate limits were bypassed.

One 2026 `get_players_for_period(1, limit=5)` request returned 1,129 players; ESPN
ignored the limit and returned daily actual splits across the season. No further
player requests or pagination were attempted. It contained 399 season-projection
blocks and **zero daily projection blocks**. A returned season projection is not
a verified old forecast, and the response cannot establish whether ESPN once
served per-day projections. The prior study's 24,972-game cohort is not replicated
by calling these results identical: this response yields a different cohort.

| Source | Provenance grade | Permitted use / limitation |
| --- | --- | --- |
| Current `minutes-v1`/cluster freezes | Verified pregame where captured before tipoff and settled afterward | Prospective fitting/scoring, subject to version and cutoff filters |
| League's 2025–26 / 2024–25 history | Unavailable (404), no grade assigned to missing data | No historical matchup or gate credit; verify old league IDs/archive access |
| Recovered ESPN 2025–26 daily actuals | After the fact | Retrospective spread/shape priors only; no availability or pregame accuracy claims |
| ESPN prior-season source-1 season projection blocks in returned/current caches | After the fact as retrieved; original generation time unverified | Inventory only; never relabeled as pregame, never scored as a daily prediction |
| Dated October 2026 snapshots/research | Verified current capture dates; not a prior-season forecast archive | Current-season context only; cached 2026 totals are retrospective |
| NBA.com historical box scores | After the fact | Candidate source for actuals/shape priors; NBA documents historical box scores; bulk retrieval and exact scoring coverage unverified |
| Plausibly pregame but without timestamped proof | No such source recovered | Could propose priors in a separately labeled experiment; no promotion, cluster or matchup gate credit |

NBA sources inspected read-only: [official historical coverage announcement](https://pr.nba.com/nba-stats-sap/)
and [box-score statistics](https://www.nba.com/stats/players/boxscores-traditional).
No public-source bulk scrape was run. Historical fantasy injury status, legal
rosters, projected minutes, and fantasy projection revision timestamps were not
recovered from these public results.

Repeatable import, using one permitted paced read or the retained response:

```sh
.venv/bin/courtside learn-backfill --season 2026 --fetch
.venv/bin/courtside learn-backfill --season 2026 --from-file /private/espn-2026.json --store /private/evidence.sqlite3
```

Only source-0 daily played actuals with GP and complete scoring fields are imported.
The current cached league scoring is frozen and hashed per row; prior-season rules
are **unverified**. Rows retain source hash, retrieval time, season/player/period,
scoring and explicit `backfilled=true`, `grade=after_the_fact`, `gate_eligible=false`.
The importer refuses pregame certification and never creates lab or replay rows.
Even verified pregame backfills would need a separately reviewed importer; none
can pass gates in v1. It never treats an end-season average as a prediction.

The development import into a separate private evidence store recovered **26,460
played games**. Descriptive log-SD/log-mean fitting among **431 players with 25+
games** gave `SD ≈ 4.25834 * mean^.34669`. This is a prior proposal, not a live
curve change or a held-out result. The returned splits' regular-season/playoff
coverage and historical scoring rules remain unverified. Reimport adds zero rows.
It added zero lab forecasts, zero replay forecasts, and zero gate observations.
Raw responses and the evidence SQLite file stay outside git in the private runtime
research directory; no public artifact is generated.

To backfill an honest pregame evaluation, obtain timestamped original daily
projections and statuses/role inputs before tipoff, old league IDs plus permission
and accessible matchup/roster history, historical scoring rules and final actuals,
and an independently verifiable capture/revision timestamp for every forecast.
Without those, earlier actuals help priors but cannot shorten prospective gates.

## Weekly learning schedule

The launchd template runs Monday 22:15 Pacific, allowing Monday simulation
captures to archive Sunday matchup finals. The installed-job watchdog expects
completion by Tuesday 06:00, starting November 3, 2026; a Monday-night heartbeat
satisfies that deadline. Missing finals still require a manual retry. See
[the job contract](jobs.md#weekly-private-learning-template-only).


## Isolated season-v2 shadow

See [season-v2](season-v2.md#pr2-private-season-v2-shadow). Its assumptions and
private training-only strength addendum reach only the new private season shadow,
freeze/display and report. The hand-set champion pin does not follow learned
promotions. Season-v1, trade odds, matchup v2, lineups/auto-lineup, Radar, pickups,
learned stores and public publishing retain their existing inputs and behavior.
The preseason gate stays failed and promotion is blocked.
