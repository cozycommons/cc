# Shared ESPN reads

Every authenticated GET and public ESPN feed uses `espn.read_gateway.ReadGateway`.
The core imports no Courtside modules and takes its storage path, host classes,
clock, day boundary, budget, decoder, validation and TTL from callers. ESPN and
Courtside choices live in `espn/reads.py` and `courtside/read_cadence.py`.
No additional dependencies are required.

State is private under `$COURTSIDE_DATA_DIR/espn-reads` (default
`~/.local/share/courtside/espn-reads`), separate from the application database.
SQLite shares cache entries, token reservations, budgets, credential latches,
write invalidation epochs and counters across processes. A bounded set of 256
advisory lock files serializes fills across processes; Futures coalesce callers
inside a process. Locks release when a process exits. Network IO and rate-limit
waits never hold a SQLite transaction. Cookies and request headers are never
stored; credential scopes are HMACs using a local mode-0600 key.

## Pacing, errors and budgets

- Fantasy: 0.8 GET/s; public feeds: 1 GET/s; images: 0.8 GET/s. Each bucket has
  capacity one, including across CLI runs and worker clients.
- `nba-stats` (stats.nba.com, research store only, [nba-stats](nba-stats.md)):
  one GET per 1.75 s plus 0–0.5 s jitter, its own 200/day budget, and a six-hour
  circuit after three consecutive failures.
- `dataverse` (SportsDataverse files on GitHub, research store only): 0.5 GET/s,
  60/day, a six-hour circuit after three failures, never cached. Host
  policies (`HOST_POLICIES` in `espn/reads.py`) are optional per host; other hosts
  are unchanged. `espn_reads.hosts` reports per-host requests and budgets.
- Separate buckets (owner, 2026-11-12: "GitHub does not count against any budget"):
  a host with its own `budget` policy never draws from the shared one, so only ESPN
  (fantasy, public, image) spends the 4,000. A study may raise its own host's bucket
  for one Pacific day with `gateway().set_host_budget(host, n)`; it applies to every
  process that day and refuses ESPN hosts. Shared usage is today's network GETs
  minus own-bucket GETs, so this rule recounted 2026-11-12 (4,000 counted, of which
  2,231 were GitHub/stats.nba.com) to 1,769 without editing the ledger.
- 429 and 5xx open a shared host circuit. Retry-After accepts seconds and HTTP
  dates, bounded to one hour for malformed or excessive values. Without a longer
  Retry-After, exponential jittered cooldown caps at five minutes. Requests fail
  fast during cooldown; the gateway makes one attempt, never an automatic replay.
  Network/read/gzip failures enter the same breaker.
- Fantasy 401/403 and HTML login bodies latch the rejected credential scope.
  New credentials produce a new scope. Image failures cannot latch fantasy auth.
- ESPN's 4,000 actual GET attempts per Pacific day is a soft tracking target,
  not a cutoff. Settings, schedules, lineup and transaction prerequisites keep
  working beyond it. Cache hits do not spend it. Host pacing, cooldowns,
  authentication latches and separate non-ESPN host limits remain enforced.
- `/api/watchdog` exposes `espn_reads`: day, target, requests, per-endpoint and
  per-caller calls/cache hits/errors, own-bucket hosts, circuits and auth latches.
  `budget_enforced` identifies whether the shared daily target is enforced.
  `trend` compares actual shared GETs in the latest and previous 30-minute windows;
  minute counters retain three days. Inspection makes no ESPN requests.
- The watchdog sends a high-priority phone notification when the latest 30 minutes
  reach 120 requests and grow at least 50% over the preceding window (after an
  hour of observation), or reach 300 requests after 30 minutes of observation.
  Delivery is limited to one successful read-traffic page per Pacific day; failed
  delivery retries. Crossing the daily target alone does not page or block reads.
  Inspect the top callers and reduce nonessential collection later. Counters
  stay local and out of public exports.

## Freshness

Cache keys include canonical URL/query, JSON filter headers and credential scope;
accounts and leagues cannot share private responses. Responses request gzip and
have bounded compressed and decompressed sizes. Authenticated redirects are
refused. Successful raw bodies are stored, then decoded independently for callers.

- The common current league snapshot is shared for 60 seconds across simulation,
  radar, lab, breakouts, today and CLI dry runs. Noncurrent roster snapshots use
  15 minutes. Requests normalize the monitoring views to a shared view set.
- Today's dynamic league snapshot (`mTeam,mRoster,mMatchupScore,mScoreboard`) lives
  `LEAGUE_TTL` = 240 s for non-fresh readers. The roster watcher rereads and stores it
  (`get_league(..., refresh=True)`) every 240 s, every 60 s while the app is open, so
  workers reuse its read instead of each spending one (2026-11-12: league was 576 network
  reads a day, about 360 of them the watcher's). Its membership-change invalidation keeps
  settled permanent periods (`invalidate(scope, keep_permanent=True)`); write-path
  invalidation still drops everything. Fresh reads never see the snapshot.
- Only `settings` and `draftDetail` come from the daily static response. Status,
  scoring period and roster data come from the dynamic response.
- Past fantasy periods become permanent only when every game is explicitly final,
  at least 12 hours have passed since the last tipoff, and response season/period
  identifiers validate. This allows overnight fantasy corrections to settle.
  Until then they remain refreshable. Permanent data can still require deliberate
  cache removal if ESPN makes a later correction.
- Scoreboard days: all games explicitly completed/post = permanent; live or a
  scheduled game already past tipoff = 60 seconds; pregame = up to two hours,
  shortened to the next tipoff. Empty slates remain refreshable.
- Free-agent pages use 15 minutes (adds decide off them; 45 let a pickup go
  unseen for most of an hour, owner 2026-11-06); activity pages five minutes; role charts one
  hour; injuries five minutes; final box scores one hour (corrections remain
  refreshable). Historical acquisition artifacts retain their one-attempt gates
  and exact decoded response bytes/provenance.
- Workers run about every five minutes near lock or while live, and 30–60 minutes
  during dead hours. Radar caps at 15 minutes so the free-agent list stays current. Cadence considers the previous ET slate for late games.
  Unknown coverage keeps the fast cadence. Simulation also retains its separate
  deterministic-error backoff. Activity stops at a fully known newest page after
  initial coverage, and does a full bounded resync daily. Incomplete coverage is
  never promoted to complete.
- Browser feeds skip initial, interval, focus and explicit reads while hidden;
  visibility restoration refreshes them.

## Hard refresh

Home's **Refresh** button, beside the Updated time (owner, 2026-11-06), posts to
`/api/jobs/refresh/run`, the same same-origin route and allowlist as Settings'
Run buttons. The `refresh` job runs radar, then simulation, inside
`espn.reads.refreshed()`: in that thread every fantasy GET (league, free-agent
pages, activity) skips a cached body that can expire, rereads it under the fill
lock and stores the result, so the next worker capture cannot fall back to the
older fill. Permanent settled periods still hit the cache; public feeds keep
their TTLs (live scoreboards are already 60 seconds, injuries five minutes).
Role charts read in radar's worker pool are not refreshed.

- Bounds: the jobs cooldown (120 s between requests) and crash lease (30 min)
  apply. A request is refused once the day's actual GETs reach 3,000 of the
  4,000 budget, leaving workers the last 1,000. Refresh reads are never
  `critical`, so they cannot spend the 200-read transaction reserve.
- If a scheduled capture is already running, a step waits up to five minutes
  for it, then runs. The job row (`/api/jobs`, `refresh`) records the current
  step and each step's result; the button shows "Refreshing roster…", then
  "Refreshing odds…", reloads every feed when the run ends, and reads
  "Refreshed" (or "Refresh failed") until the cooldown ends.
- Read-only: the job imports no transaction path, and the gateway accepts GETs
  only. Transaction `fresh_reads()` inside a refresh stays fresh and critical.

## Transaction safety

The gateway accepts GETs only. POSTs retain their existing one-attempt transport,
approval, preview and reread rules. Live lineup runs and all swap previews/apply
runs enter `fresh_reads()`: every GET bypasses cached bodies, Futures and fill
locks. No pre-write in-flight request can satisfy verification. Cache invalidation
runs before and after each POST attempt; scope epochs prevent an old fill from
repopulating invalidated data. A blocked/failed verification retains the existing
unknown/failed outcome, never a cached confirmation. CLI lineup dry runs prefer
the cache; apply always replans fresh. Adds/drops still require exact owner approval.

The gateway changes input freshness on all forecast consumers (matchup v1/v2,
league forecasts, season v1/v2, radar, lab and opportunity views). It changes no
forecast math, availability assumptions, model versions or transaction authority.
Saved outcomes/golden forecasts remain checked. Protected source hashes are
refreshed only for the intentional wiring/cadence edits.

## Expected daily traffic

The audit estimated **7–8k fantasy + 6–7k scoreboard GETs/day**, or **13–15k**,
without a request log. A planning estimate after warmup is **1.5–2.8k fantasy +
0.3–0.7k scoreboard GETs/day**, about **1.8–3.5k total (roughly 75–85% fewer)**.
Other public role/box-score/image reads share the limit/budget and have separate
counters; the audit did not quantify their before volume.

Assumptions: one account, an always-visible today feed, a roughly six-hour live
window, up to six future periods, 4–8 free-agent pages, hourly cached CLI dry runs,
and normal successful refreshes. The current league snapshot has an upper bound
near 1,440/day; shared future periods add hundreds rather than thousands; static
views need about one/day; settled past periods need no repeat traffic. Live day
and monthly scoreboards still refresh, so no zero-traffic claim is made for them.
Cold cache, pagination depth, manual fresh reads, corrections and game timing
change these estimates. Compare actual `network` counts by endpoint over complete
Pacific days after updating the running server; do not label estimates measured.

Run `.venv/bin/python -m pytest`, and `cd frontend && npm ci && npm run build &&
npm test`. Gateway tests use isolated SQLite, frozen clocks and fake transports;
process tests exercise cache sharing without ESPN. Restart `courtside serve`
after updating its checkout to activate the new gateway; existing processes keep
their loaded code. Development does not restart LaunchAgents.

## Deep-reserve pool measurement (2026-11-14)

Radar now requests up to 1,000 available players in its existing single league-kona
GET. It saves the ownership top 100 plus players attached to a pro team with at least
five average minutes in ESPN's current-season last-seven-day actual split (split 1).
Unknown recent minutes and projections do not qualify a reserve. Ownership leaders
stay included regardless of minutes. This captures a newly used reserve without
requiring ownership to catch up, with no per-player request fanout. Add-path and
free moves consider the entire saved pool; add-path retains its existing ranked
target and node bounds.

A read-only probe with one account measured 100 players in the old response and
935 in the broader response; the selection saved 240, including Will Richard,
Charles Bassey and Gui Santos. JSON sizes were about 1.0 MB and 4.3 MB. Both calls
used one GET. Team coverage was identical (30 NBA teams plus team 0), so widening
added no depth-chart/injury-feed team coverage in this snapshot. At a continuous
15-minute cache cadence, the pool's daily request ceiling remains 96 GETs before
and after, not an observed full-day total. Manual hard refreshes and cache misses
can add reads; the shared 4,000/day ESPN budget is unchanged. A named whatif lookup
shares the same broader cache key, costing zero warm / one cold GET.
