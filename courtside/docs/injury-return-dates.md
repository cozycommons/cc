# ESPN injury return dates (provisional)

Status: changed assumptions, not validated. Nothing here is an improved forecast
until it beats the default rule on saved pregame forecasts.

## Feed

`espn/injuries.py` reads the public
`site.api.espn.com/apis/site/v2/sports/basketball/nba/injuries` feed once per
capture through the shared read gateway (300 s cache, public host pacing, daily
budget, single flight, no cookies). Each row maps by ESPN athlete id (the
fantasy player id) to `status`, `details.type`, `details.returnDate` and `date`.
Unattributable rows are skipped; an unparseable `returnDate` keeps its raw text
and counts as undated. A failed read means the default rule for every player.

`courtside/injury_feed.py` stores each distinct normalized feed append-only in
`injury_feed_snapshots` (observation time, ESPN response timestamp, normalized
players, compressed raw body). A fetch whose normalized players match the newest
row is not stored again: its reference keeps its own observation time, feed
timestamp and raw hash, and `archive` points at the retained row (observation
time, normalized and raw hashes); `raw_retained` says whether that row holds this
fetch's exact body. `injury_feed.resolve()` reconstructs each capture's exact
forecast input from that row. If archiving fails, the reference says so and
carries the normalized reports inline; nothing claims saved evidence it lacks.

Each capture keeps its own reference beside its evidence: matchup captures in
`simulation:*`, radar results and `add_path_plans`, season-v1 and season-v2
inputs in `season_replays`, trades results, and per-player reports on
`free_agent_snapshots` rows. Matchup captures also freeze `injury_returns` (the
per-player plans used) and `p_play_default` for each affected player-game.

## Shared rule

`forecast_model.availability()` is the one per-game rule; `return_plan()` builds
its as-of inputs from a report and the player's known schedule. Fantasy status
gates the feed. Each result carries `availability_source` and
`availability_rule`.

| Fantasy status | Feed | Play probability | Source / rule |
|---|---|---|---|
| OUT / IR | valid `returnDate` (past or future) | 0 before it; DAY_TO_DAY (.60) at the first scheduled game on/after it, including after an off day; ACTIVE (.97) afterwards | `espn_return_date` / `return_date_before`, `_first_game`, `_after` |
| OUT / IR | `Personal`, no usable date | 0 for the next game only, then ACTIVE | `default` / `personal_next_game`, `personal_after` |
| OUT / IR | anything else | 0 next game or within two days, later .15 | `default` / `default` |
| DAY_TO_DAY | any (including a `returnDate`) | .60 for the next game and games within three days (`DTD_WINDOW_DAYS`), then ACTIVE (.97) | `default` / `default` |
| ACTIVE | any | .97 | `default` / `default` |

A passed `returnDate` keeps its dated plan. With the cached full NBA schedule
(`schedule_basis: season`: season forecasts, matchup v2, radar cards, stream
assessment, trade lenses) the first game back may already be behind us, so every
remaining game is ACTIVE. With remaining games only (`schedule_basis:
remaining`), the first remaining game is conservatively the first game back:
DAY_TO_DAY, then ACTIVE. A passed date never falls back to .15. A first game back
beyond the known schedule leaves every known game before the date at 0.

Only `availability_rule: default` is the fallback rule. The matchup v2 scenario
band varies its later OUT return (0/.3); a dated first game back shares the DTD
sensitivity (.4/.8); Personal and dated later games are never varied as .15.

## Reach

Reached:

- Matchup v2 (`simulation.projected_lineup`): our pairing, other league pairings,
  frozen player inputs and learned challenger replays share one capture's plans.
- Market schedule-swap-v1 scores, pickup assessment, stream assessment and the
  add-path-v1 planner, through radar player cards and `market.day_lineup`.
- Season v1, private basis (`season.private_weekly_expectations`, `private` in
  the saved result, the private season view and its `private:*` history rows):
  the public basis's rosters, values, legal-slot matching, calendar, form and
  trials, with every scheduled game weighted by `availability()` from the
  capture's feed. Completed dates treat every player as ACTIVE; private form uses
  `season_private_baselines`. `availability` lists each non-ACTIVE player's plan,
  source and next eight games.
- Trade odds: `trades.SeasonConfirmation` (send-out, edge and incoming-offer
  playoff odds) runs on the private season-v1 basis with the trade capture's own
  feed snapshot; the private health lens (`LineupValue` with health) reads the
  same reports.
- Season v2 (private): every date uses `availability()` with its pinned hand-set
  values. The unsupported weekly OUT hazard is gone; later weeks cap every player
  at the separately labelled historical new-absence rate.

Not reached, with reason:

- Season v1 public basis (`modes`, public history, `season_baselines`, publish):
  frozen so the public snapshot stays byte-identical; it still assumes OUT
  players return after the current matchup.
- Trade-search public and Market lenses (`LineupValue` without health): they
  model what partners see from ESPN projections, not our private health view.
- Scenario-v1 and `legacy_projected_lineup`: the frozen public matchup basis.
- `espn.lineup.plan_lineup`, the live lineup job: unchanged by policy.
- `opportunity.py`: a shadow with its own availability assumptions.
- Breakout scenarios: a separate capture without a feed read, so the default
  rule applies.
- `scripts/validate_forecast_v2.py` and older saved captures: no snapshot existed.

DAY_TO_DAY horizon (the owner, 2026-11-06): DAY_TO_DAY is a next-game designation,
and `dtd_play` is fit on next-game rows only. Applied to every date it valued a
questionable star at about .6x for a whole 28-day trade window, so trade ideas gave
him away. It now covers the next game and games within three days of as_of; later
games are ACTIVE. Changed assumption, not a fit: saved forecasts score DTD only at
horizons 0-1, so games four or more days out are unvalidated either way.

Known limit: undated OUT still has no horizon. Over a season it stays at .15 per
game on every date after the two-day wait. That was set for a matchup and is
unvalidated at season horizons; it is a changed assumption to evaluate, not a fit.

## Evaluation

`courtside injury-returns` opens the database read-only. For each (player,
`returnDate`) first seen before that date, the deadline is the team's first
scheduled game on/after the date that did not tip off before the report. Box
scores are matched by actual tipoff time: a game that started before the report
is never a prospective return.

- `on_or_before`: a locally retained box score shows him playing between the
  report and the deadline.
- `after`: every scheduled team game in that window has a dated DNP.
- `pending`: the deadline has not passed; `no_coverage`: any game in the window
  lacks a box score (listed in `missing_games`). A gap is never scored as a miss.

Fewer than 30 settled reports is labeled `insufficient_history`. Rates are
descriptive feed accuracy only; promotion still needs the paired comparison of
`p_play` against `p_play_default` on saved pregame forecasts.

The literal reported-date metric is separate: `on_or_before_rate`,
`return_date_counts`, and `return_date_outcome` use the calendar returnDate.
`deadline_on_or_before_rate` and `first_scheduled_game_rate` use the first
scheduled game. A return on Thursday after a Wednesday off-day returnDate is
late for the reported-date metric even if it meets the first-game assumption.

## Injury report (2026-11-07)

`courtside injuries [--refresh] [--team NAME] [--json]` joins the feed snapshot Radar's capture used to
fantasy owners (`tags.owners`) for our roster, this week's opponent and next week's (season v2.1's 4-week
matchups), and marks each row's change against the newest archived snapshot at least 20 hours older: new,
cleared, a status move or a moved return date. Display only (`injury_report.py`, imported by the CLI);
play chances stay in `forecast_model.availability()`.
