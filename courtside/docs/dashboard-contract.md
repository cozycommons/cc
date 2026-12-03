# Matchup dashboard data contract

`GET /api/simulation` serves the saved `simulation:{account_id}` scenario. This
file defines the fields the matchup dashboard reads. Existing fields keep their
meaning; the additions below are optional for old snapshots and required for
new captures. `frontend/simulation-contract.js` checks the shape, and
`tests/fixtures/simulation-dashboard.json` is the reference example.

`performance[].projection` is the saved full-day pregame model projection, separate from counting-starter expectations. League entries retain `daily_projections.v1` and `.v2` by date; history exposes `projection` and `projection_v2` in home/away order. These values are captured before play starts, survive failed captures within the matchup, and are not invented for missing dates. The dashboard currently supports the active matchup only.

## Three different "expected" numbers

| Field | Meaning | When it exists |
| --- | --- | --- |
| `performance[].baseline` / `players[].pregame_expected` | Saved pregame prediction: the latest private model capture taken before the day's first tip-off | Only for dates a capture ran pregame. Never backfilled. |
| `performance[].players[].lab_expected` | Frozen Lab `minutes-v1` forecast (`opportunity`), captured within 24 hours before tip-off | Only players the Lab froze. Never backfilled. |
| `performance[].average` / `players[].expected` | ESPN season projection per game, read at the time of this capture | Always. For past dates this is retrospective, not a prediction. |

The dashboard must label these differently and must not substitute one for
another silently.

## Additions to `performance[]` (one entry per scoring date)

```jsonc
{
  "baseline_captured_at": "2026-10-23T16:16:12Z",   // or null when baseline is null
  "lab_coverage": [[7, 10], [0, 6]],                // [frozen Lab forecasts, counted starters] per side
  "players": [[{ "lab_expected": 44.1, "lab_captured_at": "2026-10-21T09:35:38Z" }], []],
  "lineup": [                                       // index 0 = us, 1 = opponent
    {
      "started": 10,                                // counted starter-games (= games[side])
      "left_out": [                                 // rostered players whose team plays but who do not count
        { "id": 1, "name": "Player", "reason": "bench", "expected": 27.0, "actual": 12.0, "game": { } }
      ]
    },
    { "started": 6, "left_out": [] }
  ]
}
```

- `reason` is `bench` (healthy, not in a starting slot), `ir` (in the IR slot) or
  `out` (ESPN injury status OUT, not in IR).
- `expected` is the season projection per game; `actual` is that player's ESPN
  fantasy points for the scoring period, or `null` for future, live-unknown or
  missing data. Missing data is never zero.
- Past dates use ESPN's actual starting slots. Future dates use the same
  optimized lineup as `days[].players`, so `left_out` shows congestion.

## New top-level `captures`

Append-only record of every saved win estimate for the current matchup, stored in
its own SQLite table rather than the preference blob. It resets with a new
matchup; `history` (latest estimate per date) remains for compatibility.

```jsonc
"captures": [
  { "captured_at": "2026-10-23T16:16:12Z", "scoring_date": "2026-10-23",
    "chance": 82.2, "low": 78.0, "high": 86.1,
    "projected_totals": [1210, 1061], "scores": [372, 384], "version": "scenario-v1" }
]
```

- `chance`, `low`, `high` are the whole-matchup estimate (`days[-1]`).
- A capture identical to the previous one in `chance`, `projected_totals` and
  `scores` is not stored again. Nothing is inserted for times when no capture ran.

## League

`league` lists head-to-head pairings in the current matchup period. Each entry has
`home` and `away` teams (`id`, `name`, `abbrev`), `ours`, live `scores`,
`projected_totals`, `chance`, sensitivity `low`/`high`, `margin_80` and central
`trials`. All pairs and win percentages use **home, away** order; `chance` is the
uncalibrated home win percentage (0–100). Our entry reuses the main forecast,
flipping its perspective when we are away. Other pairings use 5,000 central
trials and 2,000 per sensitivity scenario, with no additional ESPN calls.

Optional `history` contains `{date, actual: [home, away]}` for completed scoring
periods from this matchup's schedule. Missing side values remain null; our
pairing agrees with `performance` actuals, ordered home then away.

`days` contains `{date, expected: [home, away], games: [home, away]}`. Expected
values are full-game starter projections, and games counts scheduled starters,
including those already finished today. Remaining-clock fractions affect the
simulated remaining points and projected totals. Future dates use planned legal
non-IR lineups; OUT players are excluded. An unavailable pairing has a short
`error`, null chance/bounds, `[null, null]` numeric pairs and empty `days`; other
pairings still save. Old snapshots may omit `league`. Other pairings may value a
player without an ESPN season projection from recent averages; their names are
listed in `estimated`. Our matchup stays strict.

`league_captures` maps `"<home_id>-<away_id>"` to append-only rows for the current
account, season and matchup period, ordered by `captured_at`. Rows contain
`captured_at`, `chance`, `low`, `high`, `projected_totals` and `scores` in home/away
order. Identical chance, totals and scores skip insertion for that pairing;
failed entries are skipped, and prior rows are never updated, deleted or backfilled.

## Guarantees the backend must keep

- No backfill: saved predictions only come from captures that happened before
  the relevant tip-off.
- No ESPN writes, no network access in tests.
- Win estimates remain labeled uncalibrated scenarios.

## Season

`GET /api/season` reads `season:{account_id}` and SQLite daily history only.
It never collects data. No account returns `{}`; missing/failed/older-than-six-hour
forecasts are `stale`, with `error` and `refresh` (`reason`, `interval_seconds`).
The server worker and `courtside season` collect all three modes together.

The result has `version`, `season`, `captured_at`, `scoring_date`, `matchup_id`,
`trials`, `seed`, `weeks_remaining` (regular matchups including the current one),
`playoff_weeks`, `our_team_id`, `default_mode: "balanced"`, `headline`,
`assumptions`, `calendar` (`week`, `start`, `end`) and `schedule` provenance.
`modes` maps `projections`, `balanced`, `hot` to `{headline, teams}`.
Each team has `id`, `name`, `abbrev`, `record_now: [wins, losses, ties]`,
`points_for_now`, `expected_wins` (ties credit half), `playoff_pct`, `title_pct`,
`place_pct` (places 1 through league size) and `seed_pct` (seeds 1 through
the configured playoff field). All probabilities are percentages, 0–100.
`strength` gives `mean`, `sd`, and completed `weeks`; `form_evidence[team_id]`
lists each completed matchup's `actual`, `expected`, and baseline `source`.

`history[mode][team_id]` lists `{date, playoff_pct, title_pct}` in date order.
Only the current date's set can be replaced by a later capture; previous dates
are immutable, account/season scoped and never backfilled. Current live points
stay fixed; exact playoff ties advance the higher regular-season seed.


Private `scenario-v2` adds per-day `label`, full scheduled-roster `inputs`,
`shrink` fit metadata, seed and model assumptions. Remaining `days[].players`
freeze conditional `mean`, `p_play`, `status`, `source`, ID and date for replay.
`low`/`high` are an assumption scenario band. The private headline is integer-rounded.
The `league` collection and `league_captures` retain the independently computed
scenario-v1 public basis. Each pairing also carries a private `v2` object (or
`v2_error`) in home/away order, with `league_v2_captures` as its history. None of
the new private fields extend `public-v2`;
see [private model notes](forecast-v2.md).
