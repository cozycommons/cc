# Backtest data

The backtests run on a clean layer (`nba-stats/clean/`) built from public SportsDataverse release files
(MIT, [sportsdataverse-data](https://github.com/sportsdataverse/sportsdataverse-data)). Anyone can rebuild it:

```sh
courtside stats fetch                  # pinned core files from 2019-20 on: 370 files, about 410 MB
courtside stats fetch --from-season 2002   # the same families back to 2001-02: 1,000 files, 1.2 GB
courtside stats fetch --all            # every archived family (about 560 MB from 2019-20; 1.6 GB for all seasons)
courtside stats clean                  # build clean/ and QUALITY.md (needs the DuckDB CLI)
```

## What the archive holds

Seasons are end years (2026 is 2025-26). The pin covers every season SportsDataverse publishes for each family;
`fetch` takes the core families from `--from-season` on (default 2020).

| Family (release tag) | Seasons | Files | Size |
|---|---|---:|---:|
| ESPN player box scores (`espn_nba_player_boxscores`) | 1994-2027 | 35 | 20 MB |
| ESPN schedules (`espn_nba_schedules`) | 1994-2027 | 37 | 10 MB |
| NBA play-by-play (`nba_stats_pbp`) | 1997-2027 | 31 | 484 MB |
| NBA schedules (`nba_stats_schedules`) | 1997-2027 | 32 | 1 MB |
| NBA league dashboards, incl. tracking (`nba_stats_leaguedash`) | 1996-2027 | 869 | 306 MB |
| ESPN play-by-play (`espn_nba_pbp`) | 2002-2027 | 27 | 440 MB |
| ESPN/NBA id crosswalks (`nba_crosswalk`) | 2002-2027 | 82 | 2 MB |
| Official NBA injury reports (`nba_stats_injury_report`) | 2019-2027 | 9 | 5 MB |

`--all` adds 37 more families (shots, lineups, matchups, hustle, officials, draft and combine, rosters): 2,164
files, 1.6 GB in all. Tracking measures exist from 2013-14 on even where file names start earlier
([data inventory](data-inventory.md)).

| Study | Seasons it reads | Fetch |
|---|---|---|
| Box-score form (box-form v2) | 2002-2026, 2026 held out | `--from-season 2002` (1,000 files, 1.2 GB) |
| League sim and autopilot settings | 2020-2025 dev, 2026 holdout, 2017-2019 priors | `--from-season 2017` |
| Matchup replay (matchup-moments) | 2020-2025 dev, 2026 holdout | default |
| Absence stopping rule (limbo) | injury reports 2020-2023 fit, 2024-2026 test | default |

`research/data/nba-archive-manifest.json` pins every file: release tag, asset id, URL, size and SHA-256.
`courtside stats manifest` re-pins it from a local archive. `fetch` prints a dataset id, a hash of the files it
holds: two backtests are comparable only when their dataset ids match.

SportsDataverse replaces files in place, so a fresh fetch can differ from the pin. A changed file is kept beside
the pinned path, listed as `drifted`, and changes the dataset id. The current season always drifts. On a fresh
fetch of 2025-26 and 2026-27, the finished 2025-26 season's NBA play-by-play and schedule had also been
replaced, yet its clean tables matched this store's exactly (box 34,883, ESPN play-by-play 642,472, NBA
play-by-play 707,440, injury reports 376,069 rows).

Not in the public pin: this store's own timestamped captures (daily SportsDataverse snapshots of the current
season, pregame lines and props, ESPN projections, pundit takes) and league data. Those are as-of evidence that
cannot be downloaded again later; see [backtesting](backtesting.md) for why as-of timing matters.
