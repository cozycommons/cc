# NBA stats research store

`backend/nbastats/` builds a private, game-level basketball store for edge
research: does a signal predict the miss in ESPN's fantasy projection? It is
read-only and token-free, and it is separate from the fantasy `EspnClient`.
**No decision reads it.** No forecast, lineup, autopilot or publish path reads
`nbastats`; importing `publish.py` never loads it (`tests/test_boundaries.py`). A signal found here has to earn a stat
build and a walk-forward test before it touches any decision.

## Sources

All requests go through the shared read gateway ([espn-reads](espn-reads.md)).
Each one is a single attempt with no retry loop.

1. **ESPN public game summary** (`summary?event=`, endpoint `stats-summary`,
   public host): one read per final game.
   - Shooting plays go to `espn_shots`: shooter, assister or blocker, shot type,
     made/missed, points attempted and court coordinates. Free throws are kept
     with null coordinates.
   - `pickcenter` gives the provider's spread, total, moneylines and juice, with
     ESPN's open numbers. This is stored as the **closing** line.
2. **ESPN scoreboard odds** (endpoint `scoreboard`, the same cached response the
   other workers read). Pregame scoreboards carry the same odds block, so
   `courtside stats lines` captures pregame lines from the cache without extra
   reads in most runs. Final scoreboards drop the block. On 2026-11-03, 11 of the
   14 games on 2026-11-04 already had DraftKings lines.
3. **ESPN player props** (core API `events/<id>/competitions/<id>/odds/100/propBets`,
   endpoint `stats-props`, public host): one read returns every DraftKings prop for a
   game. Only player props are kept (`props`). ESPN does not say which item of a pair
   is the over: `side_index` keeps the API order (0, 1) and claims nothing more. The
   line itself (`target`) is the signal. See [Prop labels](#prop-labels).
4. **SportsDataverse** (public GitHub release files, host `dataverse`, free, data
   CC BY 4.0, credit `sportsdataverse/sportsdataverse-data`): parquet files saved as-is.
   See [SportsDataverse files](#sportsdataverse-files).
5. **stats.nba.com** (unofficial, host `nba-stats`), **off by default**: only
   `courtside stats pull|backfill --nba-stats` calls it. These are league-wide,
   single-date bulk reads only, nine per date, never per player:
   `leaguegamelog` (player game logs), `shotchartdetail` with `PlayerID=0`,
   `leaguedashplayerstats` Advanced (usage), and `leaguedashptstats` for
   Possessions (touches), Drives, CatchShoot, PullUpShot, Passing (potential
   assists) and Rebounding (rebound chances). See [stats.nba.com from this Mac](#statsnbacom-from-this-mac).

## Which source for which stat

| Stat | Source | Notes |
| --- | --- | --- |
| Box lines, minutes, starters, DNP reasons, shot x/y | ESPN summaries | This season, per game |
| Game lines (spread, total, moneyline) | ESPN scoreboard and summary | Pregame snapshots and closing |
| Player props | ESPN core API | Pregame snapshots from now on; backfilled games are mostly `in_game` |
| Official NBA injury reports (every report, status and reason) | SportsDataverse `injury_report` | Full history for 2025-26 and this season; ESPN's own feed is archived only since 2026-11-03 |
| Tracking (touches, drives, catch-and-shoot, pull-ups, potential assists, rebound chances) | SportsDataverse `player_tracking_*` | Season-to-date totals; difference consecutive files for per-day values |
| Usage and advanced rates | SportsDataverse `player_stats_advanced` | Season-to-date, as above |
| Prior seasons' ESPN box lines | SportsDataverse `player_box` (history only) | |
| Per-date tracking before 2026-11-03 | stats.nba.com through Chrome, one-off | Not scheduled; see below |

Rows from different sources are never merged. NBA person ids (SportsDataverse) and ESPN
athlete ids are not joined yet; join on name and team when research needs it.

## Line labels

`lines.phase` comes from the capture time and the event state at capture:

- `pregame`: the event was `pre` and the capture came before its scheduled tip.
- `closing`: the event was final. ESPN's `close` block is the closing number.
- `in_game`: anything else, including a `pre` state after the scheduled tip.
  This label is never treated as pregame.

`captured_at` is always stored. A new pregame row is kept only when a number
moved since the last pregame snapshot for that event and provider.

## Prop labels

ESPN keeps updating props during the game, so a final game's props are not closing
lines. `props.phase` is set per row:

- `pregame`: captured before the scheduled tip (`courtside stats lines` and `daily`).
  A new snapshot of an event is kept only when a number moved. Props are often posted
  only on game day; a 404 before tip is `not_posted` and the next run tries again.
- `closing`: captured after tip, and the row's own `last_updated` is before tip.
- `in_game`: captured after tip and updated after it. Never treat it as pregame.

A final game whose props return 404 is marked done with no rows (`props_missing`).
Props gaps never hold back `complete` or the heartbeat.

The 2026-11-03 backfill of 107 games stored 43,672 prop rows: 15,410 `closing`,
28,262 `in_game`. True pregame snapshots start with the 2026-11-04 slate.

## SportsDataverse files

`courtside stats daily` reads one `timestamp.json` per release tag and downloads a file
only when its stamp is new. Each stamp is saved as its own file,
`$COURTSIDE_DATA_DIR/nba-stats/dataverse/<dataset>_<season>@<stamp>.parquet` (directory
0700, files 0600, create-only); `raw` holds its URL, stamp, sha256 and size. Seasons are
named by end year: 2026-27 is 2027. The daily set is `injury_report`, six
`player_tracking_*` measures and `player_stats_advanced`.
`courtside stats dataverse --season 2026` imports a past season, adding `player_box`.

Query the files with the DuckDB CLI (`brew install duckdb`); the job itself does not
need it:

```sh
cd ~/.local/share/courtside/nba-stats/dataverse
duckdb -c "SELECT * FROM read_parquet('player_tracking_drives_2027@*.parquet', filename=true)"
```

Parquet is about 60 times smaller than the same rows in SQLite: the 2025-26 injury
report is 376,069 rows (every listed player on each of 3,439 reports) in 0.9 MB. A
season of daily files is roughly 100 MB.

## Gateway limits for `nba-stats`

- Pacing is 1.75 seconds plus 0–0.5 seconds of jitter between GETs, shared
  across processes.
- The budget is 200 GETs per Pacific day, its own bucket outside ESPN's 4,000;
  `/api/watchdog` `espn_reads` shows them under `hosts` and the `nba-stats-*` endpoints.
- Three consecutive failures (timeouts, network errors, 429 or 5xx) open the
  host circuit for six hours. One failure stops the rest of that run's
  stats.nba.com reads. ESPN reads continue.

## Gateway limits for `nba-official`

absence-v1 reads the NBA's official injury report from official.nba.com: the index page and the newest PDF,
one each per pundit-watch run (every 30 minutes, 07:00–23:00 Pacific). 0.5 GET/s, 80 per Pacific day in its
own bucket (never ESPN's 4,000), never cached, a six-hour circuit after three failures. Reachable without a
browser or cookies as of 2026-11-13, unlike stats.nba.com. See [absence](absence.md).

## Gateway limits for `dataverse`

0.5 GET/s, 60 per Pacific day in its own bucket (never ESPN's 4,000), never cached, and a six-hour
circuit after three failures. A daily run makes at most 10 reads (two stamps, eight
files) and later runs only the two stamps. A past-season import is 12.

## Storage

Private SQLite at `$COURTSIDE_DATA_DIR/nba-stats/stats.sqlite3` (mode 0600,
directory 0700). It is append-only: `INSERT OR IGNORE` keyed by event id or
date plus endpoint. Nothing is ever updated or deleted. Raw payloads are kept
zlib-compressed in `raw`. They are never served, published or read by
`publish.py`.

| Table | Key | Contents |
| --- | --- | --- |
| `games` | ESPN event id | slate date, teams, final score, season type |
| `espn_shots` | event, play id | ESPN shooting plays |
| `lines` | event, provider, phase, captured_at | spread, total, moneylines, juice, open numbers |
| `props` | event, provider, athlete, type, target, side_index, captured_at | prop line, price, open line and price, ESPN update time, phase |
| `nba_player_games` | NBA game, player | box-score line from `leaguegamelog` |
| `nba_shots` | NBA game, event | `shotchartdetail` zone, distance, location, made |
| `nba_player_day` | date, measure, player | one tracking/advanced row as JSON |
| `market_captures` | event, captured_at | one row per pregame market read: tip, slot, lines present, props state |
| `pulls` / `errors` | source, key, endpoint | completion marks; append-only failure log |

ESPN event ids and NBA game ids are not joined yet. Join them on date and team
abbreviations when research needs it. A finished date uses about 1.2 MB in SQLite,
plus about 0.7 MB of props.

## Commands

```sh
courtside stats pull --date 2026-11-02 [--nba-stats]   # one date; exit 1 until complete
courtside stats backfill --from 2026-10-20 --to 2026-11-02 [--nba-stats]
courtside stats lines [--date 2026-11-04] [--due]  # pregame lines and props read fresh; --due: untaken slots only
courtside stats coverage [--since 2026-10-20]      # games with pregame line/props observations by time before tip
courtside stats clean [--from-season 2020]         # rebuild the derived clean layer and its quality report
courtside stats dataverse [--season 2026]          # new SportsDataverse files, default this season
courtside stats daily                              # yesterday's pull, today's lines, new files; heartbeat
```

Backfill covers only the current season, from October 1 through yesterday. It
runs oldest first and skips stored games, props and endpoints, so a stopped run
resumes where it left off. With `--nba-stats`, nine NBA reads per date means the
200 budget covers about 22 dates per day. Output is counts only.

The daily LaunchAgent, `deploy/launchd/local.fantasy-lab-nba-stats.plist`, runs
`courtside stats daily` at 06:00, 12:00 and 15:30 Pacific. The two later runs
mostly capture pregame lines and props closer to tip, about ten props reads each. The heartbeat `nba-stats-pull` is
recorded when yesterday's ESPN games are all stored, by `daily` or by
`courtside stats pull --date <yesterday>`. A SportsDataverse failure does not
block it: it shows as `dataverse.status` and `complete: false`, and the command
exits 1. Once the plist is installed, the watchdog alerts at 09:00 if no
heartbeat has been recorded since Pacific midnight after a slate with games. Install steps are in
[deploy/launchd/README.md](../deploy/launchd/README.md).

## First real pull (2026-11-03, this Mac)

`courtside stats pull --date 2026-11-02` made 14 ESPN network reads (one summary
was already cached) and stored 15 games, 3,346 shooting plays and 15 closing
lines in 13.7 seconds. A rerun took 0.1 seconds with no reads. stats.nba.com did
not answer from this Mac. Three probes timed out (about 18, 18 and 30 seconds:
default urllib, then keep-alive, then nba_api-style headers). That tripped the
six-hour breaker, so the pull made no NBA request. The NBA tables stay empty
until a later run gets through. If the host keeps stalling, the next step is a
deliberate probe (for example over HTTP/2) with the owner's approval, not
retries.

## stats.nba.com from this Mac

On 2026-11-03 three Python probes and one `curl --http2` with browser headers timed out:
TCP and TLS connected in 35 ms, then no byte came back for 20 seconds. The same
single-date `leaguegamelog` and `leaguedashptstats` Drives reads, run as `fetch` from an
nba.com page in Chrome on this Mac, returned 334 rows each in 1.4 s and 0.5 s. The
IP (a residential ISP, no VPN or exit node) is not blocked; Akamai stalls non-browser
clients. That is why the scheduled job uses SportsDataverse instead.

Per-date tracking before SportsDataverse snapshots began (2026-10-20 to 2026-11-02)
exists only on stats.nba.com. A one-off pull through Chrome is about 100 requests
(14 dates, seven endpoints); it is manual and must stay single-date and league-wide.

## History before this season

`courtside stats dataverse --season 2026` and `--season 2025` import past seasons from
SportsDataverse, as above. hoopR play-by-play (`espn_nba_pbp`, about 22 MB a season)
and ESPN shot files (about 4 MB) are in the same releases and can be added to
`dataverse.assets` when research needs them. hoopR may rescale ESPN coordinates;
compare one game present in both before mixing them (unverified). Historical
game lines are not in SportsDataverse. The Kaggle nba_api databases are not needed.

## Breadth backfill (2026-11-12)

The measured baseline and subsequent coverage are in [data-inventory.md](data-inventory.md).
`scripts/nba_archive_collect.py --collect` discovers **every NBA release** in
SportsDataverse's published catalog and saves every family and season. Parquet
is preferred to duplicate CSV/RDS serializations. Other unique published CSV,
JSON, RDS and ZIP assets are retained too. Catalogs, immutable files and SHA256
manifests live only under `nba-stats/catalog` and `nba-stats/archive/<release>/`.
This includes NBA and ESPN shots/PBP, boxes, schedules, rosters, tracking,
hustle, synergy, matchups, lineups, usage, officials, draft/combine and crosswalks.
NBA boxes/shots start at season end 1997; ESPN boxes start at 1994.
These are advertised ranges, not assertions that every file contains observations.

The one-off named `nba-breadth-2026-11` study raises that day's Dataverse bucket to
3,500 GETs (`set_host_budget`, never ESPN's 4,000; on 2026-11-12 it shared ESPN's
budget and exhausted it, see [espn-reads](espn-reads.md)), with the existing breaker, at the existing
0.5 GET/s plus a two-second pause. It never retries a failed request. Normal
jobs retain the 60/day Dataverse budget. The collector checks a 40 GiB **total**
store limit and 50 GiB free-disk reserve before starting and before each file.
A stopped run resumes with `--catalog PATH` pointing at a frozen combined catalog.
Changing upstream assets get separate files; existing bytes are never replaced.
`python scripts/nba_data_inventory.py` reads SQLite in read-only mode and parquet
footers with the DuckDB CLI, printing row counts and sizes without network access.

`scripts/nba_markets_collect.py --season 2026 --max-events 100` backfills ESPN
lines from saved schedule IDs. It no longer asks for props: on 2026-11-12 all 57
finished games returned 404, one wasted ESPN read each; pregame props come only
from `stats lines`. Its explicit event limit bounds each
batch; repeat to resume. Historical 404s are recorded as absent. Other failures
stop the source immediately. Raw responses and captures go to the research
store only. ESPN's post-tip prop updates remain `in_game`, never relabeled
as historical pregame observations. SportsDataverse schedules do not supply
historical betting lines. `stats lines` now also saves a per-event coverage
record (`raw`, endpoint `market-coverage`) with tip, capture timestamp, line
availability and props availability/error, so empty responses remain visible.
A successful collection command is not proof every provider posted a market.
`local.fantasy-lab-nba-lines` (`stats lines --due`, every 10 minutes) adds a
3-8 hour, 40-80 minute and 0-20 minute snapshot per game, read past the gateway
cache, and records every read in `market_captures`; see
[data-inventory.md](data-inventory.md#our-own-odds-history). The clean, deduplicated,
id-mapped layer over all of this is described in
[data-inventory.md](data-inventory.md#clean-layer).

Pro Sports Transactions returned HTTP 403 for `robots.txt` on 2026-11-12;
collection stopped before fetching search pages. No transaction archive was
scraped or diagnoses inferred. SportsDataverse provides injury reports from
season end 2019, retaining report datetime, raw `reason`, status, source matching
method and person id; a report date is **not** a placed/activated transaction date.
A stats.nba.com single-date probe again timed out; no repeat, identity changes,
proxy or browser workaround was attempted.

All added families are private research data. No forecast, lineup, autopilot,
gate or publish path reads these archives. Collection does not open the app DB.
