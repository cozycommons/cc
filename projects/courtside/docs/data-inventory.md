# Private data inventory

Baseline measured 2026-11-12, before this backfill. Season labels are end years. SQLite sizes exclude indexes; parquet rows include immutable snapshots.

| Family | Source | Dates / seasons | Rows | Bytes on disk | Gaps |
| --- | --- | --- | ---: | ---: | --- |
| raw | SQLite | ('2026-11-04T01:08:41.435807+00:00', '2026-11-12T20:00:28.059286+00:00') | 473 | 10878976 | Observed dates, not full-season coverage |
| pulls | SQLite | ('2026-11-04T01:08:41.435807+00:00', '2026-11-12T20:00:28.059286+00:00') | 473 | 45056 | Observed dates, not full-season coverage |
| errors | SQLite | ('2026-11-04T01:08:54.830892+00:00', '2026-11-08T23:30:10.448706+00:00') | 10 | 4096 | Observed dates, not full-season coverage |
| games | SQLite | ('2026-10-20', '2026-11-11') | 170 | 16384 | Observed dates, not full-season coverage |
| espn_shots | SQLite | ('', '') | 38515 | 4050944 | Observed dates, not full-season coverage |
| lines | SQLite | ('2026-11-04T01:08:41.435807+00:00', '2026-11-12T23:30:05.522406+00:00') | 384 | 65536 | Observed dates, not full-season coverage |
| nba_player_games | SQLite | (None, None) | 0 | 4096 | Observed dates, not full-season coverage |
| nba_shots | SQLite | (None, None) | 0 | 4096 | Observed dates, not full-season coverage |
| nba_player_day | SQLite | (None, None) | 0 | 4096 | Observed dates, not full-season coverage |
| props | SQLite | ('2026-11-04T02:41:47.418315+00:00', '2026-11-12T23:30:09.180784+00:00') | 259266 | 34287616 | Observed dates, not full-season coverage |
| injury_report | SportsDataverse | 2022,2023,2024,2025,2026,2027 | 1906932 | 5402305 | 16 snapshots; rows include repeated snapshots |
| player_box | SportsDataverse | 1999,2000,2001,2002,2003,2004,2005,2006,2007,2008,2009,2010,2011,2012,2013,2014,2015,2016,2017,2018,2019,2020,2021,2022,2023,2024,2025,2026 | 937926 | 17846397 | 28 snapshots; rows include repeated snapshots |
| player_stats_advanced | SportsDataverse | 1999,2000,2001,2002,2003,2004,2005,2006,2007,2008,2009,2010,2011,2012,2013,2014,2015,2016,2017,2018,2019,2020,2021,2022,2023,2024,2025,2026,2027 | 24786 | 5606784 | 39 snapshots; rows include repeated snapshots |
| player_tracking_catchshoot | SportsDataverse | 2022,2023,2024,2025,2026,2027 | 9341 | 406630 | 16 snapshots; rows include repeated snapshots |
| player_tracking_drives | SportsDataverse | 2022,2023,2024,2025,2026,2027 | 9326 | 583928 | 16 snapshots; rows include repeated snapshots |
| player_tracking_passing | SportsDataverse | 2022,2023,2024,2025,2026,2027 | 9326 | 445045 | 16 snapshots; rows include repeated snapshots |
| player_tracking_possessions | SportsDataverse | 2022,2023,2024,2025,2026,2027 | 9326 | 557684 | 16 snapshots; rows include repeated snapshots |
| player_tracking_pullupshot | SportsDataverse | 2022,2023,2024,2025,2026,2027 | 9341 | 387370 | 16 snapshots; rows include repeated snapshots |
| player_tracking_rebounding | SportsDataverse | 2022,2023,2024,2025,2026,2027 | 8987 | 820879 | 16 snapshots; rows include repeated snapshots |

SQLite file: 71,270,400 bytes. Total store: 103,327,422 bytes.

## What changed over time

Season labels are end years, so 2014 means 2013–14. These are file labels, not verified row-season coverage. Some historical player-box snapshots contain rows from other seasons; studies must filter the row-level season before pooling or joining. Raw files stay unchanged. File availability is not
proof of full observations. The per-family rows below list the actual downloaded
seasons and snapshot row counts; zero-row files and missing seasons must remain
missing in studies. Do not combine repeated season-to-date snapshots as independent
games, or silently combine ESPN athlete IDs with NBA person IDs.

| Families | Definition / coverage change to preserve |
| --- | --- |
| Boxes, season totals, schedules, standings | NBA bulk releases start at 1997; ESPN boxes extend to 1994. NBA's base statistics go back to 1946–47 on the official site, but the blocked endpoint was not bypassed to collect those earlier years. Lockout, bubble and shortened seasons have different schedules and exposure. |
| Shots and play-by-play | NBA shot files advertise 1997 onward; ESPN 2002 onward. Keep each source's coordinates and shot/action text separate. ESPN/hoopR coordinate equivalence is unverified. Changing three-point volume, shot selection and role mix make a pooled historical zone percentage an era-dependent quantity. Use season/role comparisons; no expected-FG% model was fitted here. |
| Tracking and defense | Most tracking families advertise 2014 onward. Catch-and-shoot/pull-up filenames extend earlier, which is not evidence of optical tracking in those years. Null/empty files and any reconstructed measures need inspection. Touches, drives, potential assists, speed/distance and defender measures are source definitions, not interchangeable box-score counts. |
| Hustle, synergy and matchups | Hustle and synergy advertise 2016 onward; matchups 2018 onward. Keep regular season versus playoffs and per-game versus totals distinct. Raw continuous player trajectories and complete defender-distance bins are not established by possession aggregates. |
| Lineups, possessions, impact, rolling windows, metric curves | Reconstructed possessions and provider-derived metrics preserve source/version and season. Lineup/league-dash coverage differs by family. Derived impact is research input, not an app value or validated projection. |
| Injuries and transactions | Official report files advertise 2019 onward, before the former 2022 cutoff. Raw `reason`, report date/status and matching method are retained. Diagnosis wording, reporting completeness, testing and medical practice change over time. A report listing is not an injury onset, severity measurement, IL placement or activation. No missing entry is inferred healthy; no unverified player match is created. The blocked transaction archive contributes zero matched and zero unmatched rows. |
| Rest and availability across all families | The NBA's 2017–18 resting policy was replaced by the Player Participation Policy in 2023–24. The 65-game award eligibility condition also changes incentives from 2023–24. Separate injury, illness (including the COVID period), rest and unknown reasons; observed absence rates do not establish changes in biological injury risk. |
| Betting lines and props | Bookmakers, covered players and markets change. Preserve provider, capture time, source update time, open/close fields and phase. Post-tip updated props are not pregame data. Historical final-game lines do not prove they were available to a contemporary strategy at a specific earlier time. |
| Rosters, crosswalks, groups, officials, draft/combine, player core/bio, team totals | These are dated source snapshots. Name, team, roster eligibility and identifier coverage change. Do not backdate a current crosswalk or roster; ambiguous identity stays unmatched. Combine/draft samples exclude undrafted/nonparticipating players. |

Sources: [NBA statistical coverage](https://www.nba.com/stats/help/faq),
[NBA participation policy](https://pr.nba.com/nba-board-of-governors-approves-player-participation-policy),
[NBA CBA summary](https://cms.nba.com/wp-content/uploads/sites/4/2024/11/2024-25-CBA-101.pdf),
and the frozen SportsDataverse release catalog under the private store's `catalog/`.

## Sources that stopped and owner decisions

- Pro Sports Transactions: `robots.txt` returned HTTP 403. No further request to that source,
  search-page scrape, login, or access workaround. Full diagnosis/placement/activation history
  remains unavailable. Report files are preserved without pretending they are transaction data.
- stats.nba.com: one 15-second single-date probe failed with `Read network error`.
  No retry. Bulk published SportsDataverse files are a separate public source.
- SportsDataverse: the original gateway response ceiling (16 MiB) stopped a large
  PBP file after 111 successful downloads. This was a local size limit, not a source
  throttle. The study now explicitly allows up to 256 MiB per response, with the
  40 GiB total-store and 50 GiB free-disk checks unchanged.
- Paid data (owner, 2026-11-12: "I do NOT want to pay for odds api. I want whatever is free"): no paid
  source, subscription or account. We collect our own market history going forward instead
  ([Our own odds history](#our-own-odds-history)). For the record, [The Odds API](https://the-odds-api.com/) advertises
  $30/month for 20,000 credits, $59 for 100,000, or $119 for 5 million (checked
  2026-11-12). [Historical coverage](https://the-odds-api.com/historical-odds-data/)
  starts June 6, 2020 for major markets and May 3, 2023 for props. Snapshots are
  five-minute intervals (ten-minute before September 2022). Historical request
  costs multiply by market and event, so the smallest subscription is not a promise
  of a whole-season backfill. Owner decision only; no subscription or account created.
- Scheduled capture: the three daily runs could not reach close to tip; see
  [Our own odds history](#our-own-odds-history) for the near-tip job.

## Collection snapshot (in progress)

Measured 2026-11-12 at 16:47 Pacific. The finite collector is still running; these
counts are a checkpoint, not completion. Catalog: 3,203 selected assets,
1,796,652,924 advertised bytes. The daily shared budget cannot finish the
remaining files today. No budget is reset or bypassed. The process writes its
final result and fresh inventory into `nba-stats/catalog/` on completion or
a handled stop; resume from the frozen catalog after the budget resets.

| Family | Source | Dates / season end years | Rows | Bytes on disk | Gaps / era |
| --- | --- | --- | ---: | ---: | --- |
| errors | SQLite | 2026-11-04T01:08:54.830892+00:00 → 2026-11-13T00:45:35.972617+00:00 | 12 | 4096 | Observed dates; not complete seasons |
| espn_shots | SQLite | 2026-10-20 → 2026-11-11 | 38515 | 4050944 | Observed dates; not complete seasons |
| games | SQLite | 2026-10-20 → 2026-11-11 | 170 | 16384 | Observed dates; not complete seasons |
| lines | SQLite | 2026-11-04T01:08:41.435807+00:00 → 2026-11-13T00:38:48.185339+00:00 | 399 | 65536 | Observed dates; not complete seasons |
| nba_player_day | SQLite | None → None | 0 | 4096 | Observed dates; not complete seasons |
| nba_player_games | SQLite | None → None | 0 | 4096 | Observed dates; not complete seasons |
| nba_shots | SQLite | None → None | 0 | 4096 | Observed dates; not complete seasons |
| props | SQLite | 2026-11-04T02:41:47.418315+00:00 → 2026-11-12T23:30:09.180784+00:00 | 259266 | 34287616 | Observed dates; not complete seasons |
| pulls | SQLite | 2026-11-04T01:08:41.435807+00:00 → 2026-11-13T00:42:13.110033+00:00 | 587 | 53248 | Observed dates; not complete seasons |
| raw | SQLite | 2026-11-04T01:08:41.435807+00:00 → 2026-11-13T00:42:13.110033+00:00 | 587 | 13180928 | Observed dates; not complete seasons |
| archive/espn_nba_depthcharts/depthcharts | SportsDataverse | 2027 | 64878 | 79497 | 1 files; snapshot totals; see era notes |
| archive/espn_nba_draft/draft | SportsDataverse | 2027 | 60 | 16436 | 1 files; snapshot totals; see era notes |
| archive/espn_nba_game_rosters/game_rosters | SportsDataverse | 2027 | 4566 | 68978 | 1 files; snapshot totals; see era notes |
| archive/espn_nba_injuries/injuries | SportsDataverse | 2027 | 5683 | 235108 | 1 files; snapshot totals; see era notes |
| archive/espn_nba_officials/officials | SportsDataverse | 2027 | 510 | 6317 | 1 files; snapshot totals; see era notes |
| archive/espn_nba_pbp/play_by_play | SportsDataverse | 2002,2003,2004,2005,2006,2007,2008,2009,2010,2011,2012,2013,2014,2015,2016,2017,2018,2019,2020,2021,2022,2023,2024,2025,2026,2027 | 14290678 | 440334821 | 26 files; snapshot totals; see era notes |
| archive/espn_nba_player_boxscores/player_box | SportsDataverse | 2027 | 4566 | 116355 | 1 files; snapshot totals; see era notes |
| archive/espn_nba_player_core/player_core | SportsDataverse | 2027 | 483 | 59647 | 1 files; snapshot totals; see era notes |
| archive/espn_nba_player_season_stats/player_season_stats | SportsDataverse | 2027 | 19666 | 78998 | 1 files; snapshot totals; see era notes |
| archive/espn_nba_rosters/rosters | SportsDataverse | 2027 | 521 | 70950 | 1 files; snapshot totals; see era notes |
| archive/espn_nba_schedules/nba_games_in_data_repo | SportsDataverse | unseasoned | 31311 | 2422681 | 1 files; snapshot totals; see era notes |
| archive/espn_nba_schedules/nba_schedule | SportsDataverse | 1994,1995,1996,1997,1998,1999,2000,2001,2002,2003,2004,2005,2006,2007,2008,2009,2010,2011,2012,2013,2014,2015,2016,2017,2018,2019,2020,2021,2022,2023,2024,2025,2026,2027 | 43562 | 4243238 | 34 files; snapshot totals; see era notes |
| archive/espn_nba_schedules/nba_schedule_master | SportsDataverse | unseasoned | 43109 | 3433577 | 1 files; snapshot totals; see era notes |
| archive/espn_nba_shots/shots | SportsDataverse | 2002,2003,2004,2027 | 618759 | 7208278 | 4 files; snapshot totals; see era notes |
| archive/espn_nba_standings/standings | SportsDataverse | 2027 | 660 | 15684 | 1 files; snapshot totals; see era notes |
| archive/espn_nba_team_boxscores/team_box | SportsDataverse | 2027 | 340 | 42755 | 1 files; snapshot totals; see era notes |
| archive/espn_nba_team_season_stats/team_season_stats | SportsDataverse | 2027 | 1380 | 18110 | 1 files; snapshot totals; see era notes |
| archive/nba_crosswalk/nba_player_crosswalk | SportsDataverse | 2027 | 490 | 34909 | 1 files; snapshot totals; see era notes |
| archive/nba_crosswalk/nba_schedule_crosswalk | SportsDataverse | 2027 | 1207 | 19208 | 1 files; snapshot totals; see era notes |
| archive/nba_crosswalk/nba_team_crosswalk | SportsDataverse | 2027 | 30 | 10964 | 1 files; snapshot totals; see era notes |
| archive/nba_current_impact/nba_current_impact | SportsDataverse | 2007,2008,2009,2010,2011,2012,2013,2014,2015,2016,2017,2018,2019,2020,2021,2022,2023,2024,2025,2026 | 284860 | 12069148 | 20 files; snapshot totals; see era notes |
| archive/nba_groups/nba_group_aliases | SportsDataverse | unseasoned | 66 | 3496 | 1 files; snapshot totals; see era notes |
| archive/nba_groups/nba_group_seasons | SportsDataverse | unseasoned | 445 | 4370 | 1 files; snapshot totals; see era notes |
| archive/nba_groups/nba_groups | SportsDataverse | unseasoned | 10 | 3158 | 1 files; snapshot totals; see era notes |
| archive/nba_groups/nba_player_aliases | SportsDataverse | unseasoned | 19875 | 110615 | 1 files; snapshot totals; see era notes |
| archive/nba_groups/nba_team_aliases | SportsDataverse | unseasoned | 152 | 6055 | 1 files; snapshot totals; see era notes |
| archive/nba_groups/nba_team_group_seasons | SportsDataverse | 2027 | 30 | 4850 | 1 files; snapshot totals; see era notes |
| archive/nba_player_impact/nba_player_impact | SportsDataverse | 2027 | 461 | 125613 | 1 files; snapshot totals; see era notes |
| archive/nba_player_impact/nba_player_impact_league_averages | SportsDataverse | 2027 | 1 | 3528 | 1 files; snapshot totals; see era notes |
| archive/nba_stats_coaches/coaches | SportsDataverse | 2027 | 298 | 11409 | 1 files; snapshot totals; see era notes |
| archive/nba_stats_draft/draft | SportsDataverse | 2027 | 60 | 7834 | 1 files; snapshot totals; see era notes |
| archive/nba_stats_draft_combine/draftcombinedrillresults | SportsDataverse | 2027 | 78 | 8373 | 1 files; snapshot totals; see era notes |
| archive/nba_stats_draft_combine/draftcombinenonstationaryshooting | SportsDataverse | 2027 | 78 | 14303 | 1 files; snapshot totals; see era notes |
| archive/nba_stats_draft_combine/draftcombineplayeranthro | SportsDataverse | 2027 | 78 | 10825 | 1 files; snapshot totals; see era notes |
| archive/nba_stats_draft_combine/draftcombinespotshooting | SportsDataverse | 2027 | 78 | 19306 | 1 files; snapshot totals; see era notes |
| archive/nba_stats_draft_combine/draftcombinestats | SportsDataverse | 2027 | 78 | 21200 | 1 files; snapshot totals; see era notes |
| archive/nba_stats_game_lineups/nba_lineups | SportsDataverse | 2027 | 88727 | 152214 | 1 files; snapshot totals; see era notes |
| archive/nba_stats_game_matchups/game_matchups | SportsDataverse | 2027 | 32470 | 868936 | 1 files; snapshot totals; see era notes |
| archive/nba_stats_game_rosters/game_rosters | SportsDataverse | 2027 | 1117 | 14719 | 1 files; snapshot totals; see era notes |
| archive/nba_stats_hustle/leaguehustlestatsplayer_playoffs_pergame | SportsDataverse | 2026 | 222 | 24867 | 1 files; snapshot totals; see era notes |
| archive/nba_stats_hustle/leaguehustlestatsplayer_playoffs_totals | SportsDataverse | 2026 | 222 | 20699 | 1 files; snapshot totals; see era notes |
| archive/nba_stats_hustle/leaguehustlestatsplayer_regular-season_pergame | SportsDataverse | 2027 | 454 | 36309 | 1 files; snapshot totals; see era notes |
| archive/nba_stats_hustle/leaguehustlestatsplayer_regular-season_totals | SportsDataverse | 2027 | 454 | 28639 | 1 files; snapshot totals; see era notes |
| archive/nba_stats_hustle/leaguehustlestatsteam_playoffs_pergame | SportsDataverse | 2026 | 16 | 10417 | 1 files; snapshot totals; see era notes |
| archive/nba_stats_hustle/leaguehustlestatsteam_playoffs_totals | SportsDataverse | 2026 | 16 | 10377 | 1 files; snapshot totals; see era notes |
| archive/nba_stats_hustle/leaguehustlestatsteam_regular-season_pergame | SportsDataverse | 2027 | 30 | 11881 | 1 files; snapshot totals; see era notes |
| archive/nba_stats_hustle/leaguehustlestatsteam_regular-season_totals | SportsDataverse | 2027 | 30 | 11418 | 1 files; snapshot totals; see era notes |
| archive/nba_stats_injury_report/injury_report | SportsDataverse | 2019,2020,2021,2022,2023,2024,2025,2026,2027 | 1350202 | 4553620 | 9 files; snapshot totals; see era notes |
| archive/nba_stats_leaguedash/lineups_advanced | SportsDataverse | 2027 | 8000 | 762059 | 1 files; snapshot totals; see era notes |
| archive/nba_stats_leaguedash/player_tracking_catchshoot | SportsDataverse | 2027 | 464 | 21358 | 1 files; snapshot totals; see era notes |
| archive/nba_stats_leaguedash/player_tracking_defense | SportsDataverse | 2027 | 462 | 17555 | 1 files; snapshot totals; see era notes |
| archive/nba_stats_leaguedash/player_tracking_drives | SportsDataverse | 2027 | 462 | 31129 | 1 files; snapshot totals; see era notes |
| archive/nba_stats_leaguedash/player_tracking_efficiency | SportsDataverse | 2027 | 462 | 27838 | 1 files; snapshot totals; see era notes |
| archive/nba_stats_leaguedash/player_tracking_elbowtouch | SportsDataverse | 2027 | 462 | 26586 | 1 files; snapshot totals; see era notes |
| archive/nba_stats_leaguedash/player_tracking_painttouch | SportsDataverse | 2027 | 462 | 29123 | 1 files; snapshot totals; see era notes |
| archive/nba_stats_leaguedash/player_tracking_passing | SportsDataverse | 2027 | 462 | 23271 | 1 files; snapshot totals; see era notes |
| archive/nba_stats_leaguedash/player_tracking_possessions | SportsDataverse | 2027 | 462 | 29172 | 1 files; snapshot totals; see era notes |
| archive/nba_stats_leaguedash/player_tracking_posttouch | SportsDataverse | 2027 | 462 | 25653 | 1 files; snapshot totals; see era notes |
| archive/nba_stats_leaguedash/player_tracking_pullupshot | SportsDataverse | 2027 | 464 | 20485 | 1 files; snapshot totals; see era notes |
| archive/nba_stats_leaguedash/player_tracking_rebounding | SportsDataverse | 2027 | 444 | 43040 | 1 files; snapshot totals; see era notes |
| archive/nba_stats_leaguedash/player_tracking_speeddistance | SportsDataverse | 2027 | 462 | 24013 | 1 files; snapshot totals; see era notes |
| archive/nba_stats_pbp/nba_play_by_play | SportsDataverse | 1997,1998,1999,2000,2001,2002,2003,2004,2005,2006,2007,2008,2009,2010,2011,2012,2013,2014,2015,2016,2017,2018,2019,2020,2021,2022,2023,2024,2025,2026,2027 | 19059316 | 483550437 | 31 files; snapshot totals; see era notes |
| archive/nba_stats_schedules/nba_schedule | SportsDataverse | 1997,1998,1999,2000,2001,2002,2003,2004,2005,2006,2007,2008,2009,2010,2011,2012,2013,2014,2015,2016,2017,2018,2019,2020,2021,2022,2023,2024,2025,2026,2027 | 42235 | 700070 | 31 files; snapshot totals; see era notes |
| archive/nba_stats_shots/shots | SportsDataverse | 1997,1998,1999,2000,2001,2002,2003,2004,2005,2027 | 1786622 | 27655801 | 10 files; snapshot totals; see era notes |
| dataverse/injury_report | SportsDataverse | 2022,2023,2024,2025,2026,2027 | 1906932 | 5402305 | 16 files; snapshot totals; see era notes |
| dataverse/player_box | SportsDataverse | 1999,2000,2001,2002,2003,2004,2005,2006,2007,2008,2009,2010,2011,2012,2013,2014,2015,2016,2017,2018,2019,2020,2021,2022,2023,2024,2025,2026 | 937926 | 17846397 | 28 files; snapshot totals; see era notes |
| dataverse/player_stats_advanced | SportsDataverse | 1999,2000,2001,2002,2003,2004,2005,2006,2007,2008,2009,2010,2011,2012,2013,2014,2015,2016,2017,2018,2019,2020,2021,2022,2023,2024,2025,2026,2027 | 24786 | 5606784 | 39 files; snapshot totals; see era notes |
| dataverse/player_tracking_catchshoot | SportsDataverse | 2022,2023,2024,2025,2026,2027 | 9341 | 406630 | 16 files; snapshot totals; see era notes |
| dataverse/player_tracking_drives | SportsDataverse | 2022,2023,2024,2025,2026,2027 | 9326 | 583928 | 16 files; snapshot totals; see era notes |
| dataverse/player_tracking_passing | SportsDataverse | 2022,2023,2024,2025,2026,2027 | 9326 | 445045 | 16 files; snapshot totals; see era notes |
| dataverse/player_tracking_possessions | SportsDataverse | 2022,2023,2024,2025,2026,2027 | 9326 | 557684 | 16 files; snapshot totals; see era notes |
| dataverse/player_tracking_pullupshot | SportsDataverse | 2022,2023,2024,2025,2026,2027 | 9341 | 387370 | 16 files; snapshot totals; see era notes |
| dataverse/player_tracking_rebounding | SportsDataverse | 2022,2023,2024,2025,2026,2027 | 8987 | 820879 | 16 files; snapshot totals; see era notes |

Store total (including raw data and indexes): 1,230,985,997 bytes.


Historical market probe: five 2012–13 games contributed 15 lines (three providers).
Fifty 2025–26 games contributed no lines and 50 props 404s. Two 2001–02 games
contributed no lines and two props 404s. Those are samples, not a full historical
market backfill. Existing 2026–27 props retain their pregame/closing/in-game labels.

To inspect or resume the finite download:

```sh
cat ~/.local/share/courtside/nba-stats/catalog/breadth-run.log
cat ~/.local/share/courtside/nba-stats/catalog/breadth-run.pid
# Only resume after the previous process has exited and the relevant budget permits it.
~/repos/courtside/.venv/bin/python scripts/nba_archive_collect.py --collect \
  --catalog ~/.local/share/courtside/nba-stats/catalog/nba-releases-2026-11-12.json
~/repos/courtside/.venv/bin/python scripts/nba_data_inventory.py
```

Representative checks: the 1996–97 NBA shot file has 199,540 attempts across 443
players, all with `x_legacy`, `y_legacy` and `shot_result`. Its coordinates span
x −248 to 250, y −48 to 836, with 25,413 distinct pairs. These are actual
locations, not a column filled with zeros. The current passing file has 462
players and non-null `potential_ast` for all 462. Zone boundaries and coordinate
conversion across providers remain unverified; no expected-FG% model is claimed.

## Injury diagnoses: accepted limit (owner, 2026-11-12)

Diagnosis-level injury data (the official report's raw `reason`) starts with the 2018-19 report
files (first report 2018-12-17, file label 2019). That is accepted: no further attempts on blocked
archives (Pro Sports Transactions, stats.nba.com, transaction scrapes) and no inferred diagnoses
for earlier seasons. Owner: "we don't have to go super far before 2019 it's not that important
we can use more recent data".

## Clean layer

`courtside stats clean [--from-season 2020]` rebuilds `nba-stats/clean/` from the raw store in about
a minute (2026-11-12: 60 s, 1.9 GB peak memory, **320 MB** on disk). Raw parquet is only read;
`stats.sqlite3` is opened `?mode=ro`. Archive files are read only after their `.manifest.json`
exists, so a running collector's files are skipped until complete. A build writes
`clean.partial-<pid>/` and swaps it in; a failed build keeps the previous layer. Each table is
`clean/<table>/season=<end year>/part.parquet` (read with `hive_partitioning=true`).
`clean/quality.json` and `clean/QUALITY.md` hold the full per-season report. Code:
`backend/nbastats/clean.py`; tests: `tests/test_nba_clean.py`. Research only: no forecast,
lineup, autopilot, trade gate or publish path reads it.

Rules, applied to every family:

- **Season** is the end year of the season containing the game date: August onward is the next
  season, except the 2020 bubble restart (August to October 2020 is 2019-20). The file label is
  only provenance. Tracking files have no game date and use their own `season` column.
- **Duplicates**: exact duplicate rows, after dropping file provenance, are removed (most are the
  same season saved in both `archive/` and `dataverse/`, or unchanged season-to-date snapshots).
  Rows sharing a key with different content keep the newest snapshot and count as key conflicts.
- **Ids**: canonical ids are NBA person, team and game ids. ESPN ids map only through
  SportsDataverse crosswalk pairs with `match_method = exact_name` that are unique on the ESPN
  side (2,566 players; 216 ESPN athletes fuzzy or unmatched upstream stay unmapped). Team ids map
  per season (ESPN team 3 was Charlotte in 2002, New Orleans later). Original ESPN ids stay beside
  the canonical ones; unmatched rows are counted, never guessed.
- **Injury reports** collapse to `injury_intervals`: one row per player, team and run of identical
  status and reason, with first/last report seen, first/last game date, reports and games. A run
  also ends when the player is absent from his team's next listing. Unmatched names keep a
  `name:` key. A listing is not an onset, IL placement or activation.
- **Shots** (`shots`, both sources in one table, `source` = `espn` or `nba`): feet from the basket
  centre, x across the court with NBA's legacy sign, y toward half court. NBA: `x_legacy/10`,
  `y_legacy/10`. ESPN: `coordinate_x_raw − 25`, `coordinate_y_raw` (whole feet). Free throws are
  excluded. Some ESPN seasons lack `points_attempted`; there it comes from play text
  (`points_from_text`). Attempts present in both sources (same NBA game, period, clock to 0.1 s and
  player, unique on both sides) carry `source_gap_ft`; `sources_disagree` is a gap over 3 ft.
  Checks per season: 3PA with y < 8 ft lie at |x| ≥ 21.5 ft (corners); 2PA there lie inside
  |x| < 22.5; 3PA lie ≥ 21.5 ft from the rim; nothing off court.
- **Lines and props** come from `stats.sqlite3` with `minutes_before_tip`, ET game date, NBA game id
  and (props) NBA person id. Phases are unchanged: `in_game` is never pregame.

| Family | Seasons | Rows in | Rows out | Fixed | Holes left |
| --- | --- | ---: | ---: | --- | --- |
| Schedules (ESPN, NBA) | 2020–27 | 10,205 / 10,624 | same | 19 ESPN schedule rows with an unmapped team (all-star, exhibition) | — |
| Box scores (ESPN) | 2020–27 | 471,476 | 238,021 | 233,455 exact duplicates (archive and dataverse copies); 249 rows unmatched player, 266 unmatched team (all-star teams) | No completed game missing |
| Play-by-play, ESPN | 2020–27 | 4,296,885 | 4,296,885 | 1,955 unmatched player rows, 3,745 unmatched team rows | 7 games: 2020-02-24..25, 2020-02-29..03-01, 2026-01-20 |
| Play-by-play, NBA | 2020–27 | 4,697,858 | 4,697,858 | Dates from NBA schedule; nothing removed | No completed game missing |
| Shots | 2020–27 | (from PBP) | ESPN 1,608,571; NBA 1,682,512 | 1,548,729 attempts matched across sources, mean gap 0.46 ft, 358 disagree > 3 ft | Corner checks ≥ 99.2% every season (ESPN's 1-ft rounding at the corner line); no off-court shots |
| Injury reports | 2020–27 | 3,225,231 | 1,318,249 rows; 305,071 intervals | 1,906,936 exact duplicates (repeated files); 46 key conflicts; 322 preseason/Summer League rows moved to the coming season; 15,589 rows with no NBA person id | Reports exist from 2018-12-17 |
| Tracking (12 measures) | 2020–27 | 126,893 | 79,584 states | 47,309 unchanged snapshot rows | Season totals only; per-day values need differencing |
| Lines | 2027 | 384 | 384 | — | Pregame rows only from 2026-11-04 (see below) |
| Props | 2027 | 259,266 | 259,266 | All athletes mapped | As above |

Rows from seasons before 2020 in these files (for example 65,970 box rows and 15 historical probe
lines) are counted in `quality.json` and not written. `--from-season 2002` would include them; that
was not run.

The box-score backtest (`research/backtest/run.py`) still reads `dataverse/player_box_*` with its
own season filter: it pools 1999–2026, and the clean layer starts at 2020. Pointing it at the clean
layer needs a `--from-season 1999` build and a new frozen run; that is a follow-up, not done.

## Our own odds history

Owner, 2026-11-12: free data only; collect our own. ESPN's public scoreboard odds and DraftKings
props (via ESPN's core API) are captured through the existing gateway, budgets and breaker.

- Schedule: the installed `nba-stats` job (06:00, 12:00, 15:30 Pacific) plus
  `local.fantasy-lab-nba-lines` (`courtside stats lines --due`, every 10 minutes; template and
  install steps in `deploy/launchd/README.md`, not installed by development). The due job takes
  each game once in each slot: 3-8 hours, 40-80 minutes and 0-20 minutes before scheduled tip.
- Capture reads go past the gateway cache (`refresh`): props were cached an hour and a pregame
  scoreboard until the first tip, so a cached body could carry a later capture time.
- Every read is a `market_captures` row (event, capture time, tip, slot, lines present, props
  state) even when no number moved; `lines` and `props` keep only changed numbers.
- `courtside stats coverage` (read-only) counts final games with a pregame observation per band.

Coverage on 2026-11-12, before the near-tip job: 170 final games since 2026-10-20, all with a
closing line. The 107 games through 2026-11-02 have no pregame observation (capture started on the
2026-11-04 slate). Of the 63 games since, every one has a pregame line and props.

| Before tip | Games with a pregame line | Games with pregame props |
| --- | ---: | ---: |
| 8h+ | 61 | 61 |
| 3-8h | 62 | 62 |
| 80m-3h | 31 | 33 |
| 40-80m | 6 | 8 |
| 20-40m | 11 | 12 |
| 0-20m | 0 | 0 |

ESPN also returns `open` numbers for game lines and props, stored as `open_*`, so each captured game
has an opening and a closing game line even without a morning snapshot. ESPN's per-provider
movement endpoint (`odds/100/history/0/movement`) returned no items for DraftKings on 2026-11-12.

### Free sources surveyed (2026-11-12)

No new collector: none clearly permits automated reads.

| Source | What it has | Verdict |
| --- | --- | --- |
| ESPN core odds, movement history | Open/current/close only; movement list empty | Already captured; nothing more to add |
| NBA.com / cdn.nba.com live odds JSON | Today's game odds, no login | Rejected: NBA terms limit statistics to private non-commercial use and bar use "in connection with" a database without consent; robots.txt fetch timed out |
| Sportsbook public JSON (DraftKings, FanDuel, Action Network) | Lines and props | Rejected: undocumented endpoints, terms prohibit automated access, some geo-gated |
| Covers, OddsShark, SportsOddsHistory | HTML odds pages | Rejected: scraping HTML; terms prohibit automated access |
| The Odds API free tier, SportsDataIO, BigDataBall | Historical odds | Rejected: account or payment required |
| SportsbookReviewsOnline spreadsheets | Historical closing lines (older seasons) | Not added: current availability and terms unverified |

ESPN itself is governed by Disney's terms, which bar automated extraction to build a data set. The
existing ESPN collection predates this work; the near-tip job adds about three reads per game.
Whether that stays acceptable for this private store is the owner's decision.
