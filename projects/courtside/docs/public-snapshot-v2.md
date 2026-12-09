# Public snapshot `public-v2`

Produced by `courtside publish`; rendered by cozycommons.dev/fantasy. Everything
here is public. It extends `public-v1` with team logos, players who scored on
observed days, and the season race. Build output field by field (allowlist).

```jsonc
{
  "version": "public-v2",
  "generated_at": "ISO-8601 with timezone",
  "captured_at": "ISO-8601 with timezone",
  "names": "real" | "abbrev" | "initials",
  "season_year": 2027,                            // optional; only with --with-extras
  "label": "Uncalibrated model estimates, not betting odds",
  "matchup": {"id": 1, "ends": "YYYY-MM-DD"},
  "teams": [
    {"id": 3, "name": "Team name", "abbrev": "ABC",
     "logo": "https://g.espncdn.com/…svg" | "data:image/png;base64,…" | null,
     "manager": "the owner" | null}                 // optional; only with --with-extras
  ],
  "matchups": [
    {"home": 10, "away": 3,                      // team ids from `teams`
     "scores": [h, a], "projected_totals": [h, a], "chance": 0–100,
     "range": [low, high], "margin_80": [low, high],
     "days": [
       {"date": "YYYY-MM-DD", "state": "final" | "live" | "projected",
        "actual": [h|null, a|null] | null,
        "expected": [h|null, a|null],            // null only on final days without a saved projection
        "games": [h|null, a|null],
        "players": [[{"id": 3202, "name": "Kevin Durant", "points": 45.0,
                      "expected": 42.5 | null,
                      "acquired": {"how": "draft", "round": 11, "pick": 130} | null}], […]] | null}
                                                // expected/acquired only with --with-extras
     ],
     "odds_history": [{"date": "YYYY-MM-DD", "chance": 0–100,
                       "at": "ISO-8601 UTC"}]}   // `at` only with --with-extras
    // or {"home": id, "away": id, "unavailable": true}
  ],
  "season": {                                    // omitted when no fresh season forecast exists
    "weeks_remaining": 19, "playoff_teams": 4, "trials": 10000,
    "modes": {"projections" | "balanced" | "hot": [
      {"team": 3, "record": [w, l, t], "expected_wins": 10.2,
       "playoff_pct": 0–100, "title_pct": 0–100, "place_pct": [12 numbers summing to 100]}
    ]},
    "history": {"balanced": {"3": [{"date": "YYYY-MM-DD", "playoff_pct": 0–100}]}},
    "form_active": false                         // true once any team has a completed week
  }
}
```

Rules:
- `season_year` is an optional integer from the saved simulation/account season
  (ESPN's ending year: 2027 means 2026–27). It is included only with
  `--with-extras`, in every name mode. `season` remains the existing season
  forecast object, with the same fields and freshness rules; it is not renamed
  or replaced by the year.
- `--with-extras` enables all optional fields below; `--with-managers` remains
  an alias. Both default off.
- `teams[].manager` is included only with `courtside publish --with-extras`.
  The flag defaults off to preserve the existing public-v2 field sets until the
  website validator accepts the optional fields. With the flag, every team has
  `manager`: the primary owner's first name only in `--names real` mode, or
  `null` for other name modes, missing names, or invalid names. Names are trimmed,
  at most 40 characters, and contain only letters, spaces, apostrophes, hyphens,
  and periods. A name must contain a letter. Never derive a first name from a
  display name or include last names, email addresses, member ids, or SWIDs.
  Capture reuses the existing `mTeam` league payload, matches `primaryOwner`
  (or the first `owners` entry when absent) to `members[].id`, and saves only
  the validated `members[].firstName` as `manager_first` in simulation league
  team entries. Existing saved reports without it publish `manager: null`.
- `players` only for `final` and `live` days, only counted starters, `points`
  is that player's actual fantasy points that day (live: so far). Never for
  `projected` days. No bench, IR, injury or lineup-plan data anywhere.
- `matchups[].days[].players[][].expected` (`players[].expected`) is optional
  and included only with `--with-extras`. Every observed-day
  player then has `expected`: a finite number or `null`. It uses the latest saved
  projection for that player and date captured before the game tipped off,
  otherwise ESPN's season projection per game (`appliedAverage`, the same source
  as `performance[].players[].expected`). Missing values are `null`, never zero;
  a genuine zero projection remains zero. Capture stores expectations alongside
  per-player actuals in league history, reusing already-fetched payloads. Old
  reports without player expectations publish `null`. Projected days still have
  no `players`.
- `matchups[].days[].players[][].acquired` is included only with
  `--with-extras`. Every observed-day player then has one of
  `{"how":"draft","round":11,"pick":130}`, `{"how":"add"}`,
  `{"how":"trade"}`, or `null`. Draft `round` is ESPN's `roundId`; `pick`
  is the overall draft pick number (`overallPickNumber`). Both must be integers
  greater than or equal to 1 (never strings, floats, or booleans).
  Capture adds `mDraftDetail` to its existing base league request, with no extra
  request, and reuses `draftDetail.picks` with each observed period's
  `teams[].roster.entries`. Only `acquisitionType: "DRAFT"` with a pick matching
  both the entry's `playerId` and its roster team id yields `draft`;
  `"ADD"` yields `add` (free agent or waiver), and `"TRADE"` yields `trade`,
  even if that player also has a draft pick. Other types, missing or invalid
  draft evidence, and old saved reports yield `null`; nothing is inferred.
  Capture saves only this validated metadata alongside per-player actuals in
  league history. Publish allowlists it again; no league or member ids or SWIDs
  are included. Projected days still have no `players`. Without the flag the
  output is unchanged.
- `odds_history` is one real saved estimate per Los Angeles date. With
  `--with-extras` it is instead the last saved estimate per UTC hour, each with
  its capture time `at` (UTC, seconds), at most 168 points. Hours without a
  saved estimate are simply absent; nothing is interpolated or backfilled.
  If the snapshot would exceed 240 KB, the oldest hourly points are dropped
  (longest histories first) until it fits.
- Allowed ids: ESPN team ids and NBA player ids (both public on ESPN). Never the
  league id, account id, SWID/cookies, file paths, or `estimated` notes.
- `logo`: ESPN `g.espncdn.com` HTTPS URLs pass through. Other logos (custom
  uploads need ESPN auth) are fetched with the stored session, resized to at
  most 96×96 PNG and embedded as a data URI ≤ 24 KB; otherwise `null`.
- Whole snapshot ≤ 240 KB. Days in date order with unique dates; matchups ≤ 20;
  team names ≤ 60 chars; player names ≤ 60 chars; ≤ 15 players per side per day.
