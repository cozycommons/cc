# Jobs

The gear opens Settings and Jobs. Settings use captured ESPN `mSettings` and the
captured season opener; absent values remain unverified. The add counter is the
same verified matchup counter used by Streams. No settings are changed here.

`GET /api/jobs` lists six in-server workers (simulation, radar, breakouts, lab,
season, trades) and four launchd jobs (auto-lineup, nightly-report, publish-gist,
watchdog). Workers persist each wake/start, result and chosen next wake. Last is the latest
worker attempt, including a skipped age-gated wake; it is not a claim that a
fresh capture was produced. A wake can
skip when another capture is running or the saved report is still current.
Failure journals store only exception types or fixed messages, never ESPN text.

launchd inspection reads the installed job's calendar/interval and its loaded
state/last exit code. Last log activity is explicitly distinguished from a
verified process start. Calendar wakes are computed in Pacific time; launchd
interval timers do not expose their next wake, so that value stays unverified.
The API never returns command arguments, environment variables or log contents.
No real LaunchAgents are installed or modified by this change.

`POST /api/jobs/<name>/run` accepts an empty JSON object from the same allowed
local/Tailscale origin. Only the six read-only collection workers and `refresh`
(Home's Refresh now: radar, then simulation, with rereads of expiring ESPN
responses; [espn-reads.md](espn-reads.md#hard-refresh)) are allowed.
There are at most two manual jobs, one in-process capture per kind, a durable
120-second cooldown and a 30-minute crash lease. Season and Trades also share
the existing serialized capture lane and roster-refresh lease. Manual requests
bypass their normal six-/24-hour age gate, not the roster queue's safety bounds.
This endpoint cannot execute lineup changes, publishing, model news fetches,
launchctl commands, transactions or proposals.

The server's `roster_watch` checks league membership with one `mTeam`/`mRoster`
GET every four minutes, including before games. It uses the existing gateway,
60-second cache, normal read budget and circuit/auth guards; no critical reserve,
model call or ESPN write. Slot changes and scores do not trigger refreshes.
Startup takes a baseline and refreshes once. A changed membership invalidates
only the credential-scoped local read cache, queues Simulation, Radar, Lab and
Breakouts through `jobs.submit`, and records the membership through
`roster_versions.observe`, which queues Trades and Season on their existing
membership queue. The SQLite backlog drains every five seconds; capacity (two),
cooldown and busy capture lanes leave work pending instead of dropping it.
Interrupted requests recover after their existing 30-minute crash lease. Three
failed captures stop automatic retries until another roster change or manual
refresh; skipped captures remain pending. ESPN outages/budget exhaustion can
extend the target latency and leave the check visibly overdue.

Two things shorten the four minutes (owner 2026-11-10, a Plan tab still dropping a player cut two
minutes earlier). A verified move we made (`courtside swap --apply`, autopilot's paid, plan-mode
and free-move steps) writes a check request that the next five-second tick honors: one league GET,
pulled forward rather than added. While the app is open (its one-minute `/api/roster-sync` poll,
kept in memory only), the check runs every minute: at most three extra GETs per four minutes, none
when nobody is looking. A check that finds membership unchanged but Radar's saved roster for our
team different (a capture that raced the change) requeues Radar once per membership version.
A breaker-open or failed read spends the request and queues nothing.

Trades and Season keep their membership queue, its 30-second server drain,
serialized lane, 120-second spacing and 5-/10-minute retry backoff. The watcher
never force-submits them, so it cannot bypass that backoff or run a duplicate
capture. Their expensive captures may finish after Home. Normal hourly/daily
timers continue unchanged.

`GET /api/roster-sync` exposes the last successful check, due time and pending or
failed job names (including the membership queue's Trades and Season), and `roster_ids`, our team's
player ids from the last membership read, without credentials. `/api/plan` and `/api/radar`'s
`add_plan` carry the `roster_ids` Radar's snapshot was captured for; when they differ, Plan and
Home's plan card show "Roster changed, replanning" instead of the stale steps. The site polls saved
feeds every minute. Updated uses the **older** of the Odds and Roster capture
times, never a poll or job-attempt timestamp. Detected pending/failed Home
captures and an overdue/failed ESPN check are labeled late. A five-minute target
allows four minutes for detection plus capture and browser refresh time; it is
not guaranteed during a provider failure or a long-running capture.

The watcher is display only. Forecast calculations and season-v1 public snapshot/export code
are unchanged.

Local verification uses isolated SQLite and mocked runner/launchd metadata.
Do not start the production server or run scheduled jobs to test this page.

## Weekly private learning (template only)

`deploy/launchd/local.fantasy-lab-weekly-learn.plist` schedules
`.venv/bin/python -I scripts/weekly_learn.py` Monday 22:15, after Sunday ends,
on the Mac's Pacific calendar. Nothing installs it automatically. The script
requires locally archived finals for Sunday's matchup; otherwise it exits nonzero
without a completion heartbeat. It makes no ESPN or model calls, settles nothing,
and runs `courtside learn --save` against a read-only source database. Fits and
reports append only to private evidence/report files; no live value changes.

After the private report is saved successfully it records `heartbeat weekly-learn`
using the existing completion contract (this metadata write is separate from the
read-only analysis). The watchdog checks Tuesday 06:00 completion only when that
LaunchAgent plist is installed, starting November 3, 2026. A Monday-night
heartbeat satisfies the Tuesday deadline. Late finals/collection require a manual retry;
there is no polling, RunAtLoad, KeepAlive or paid job. Job installation and source
collector freshness must be verified during deployment. The job is not an API
manual-run allowlist entry. See [installation](../deploy/launchd/README.md) and
[parameter/evidence details](learned-parameters.md).

## Pundit watch (template only)

`deploy/launchd/local.fantasy-lab-pundit-watch.plist` runs `courtside pundits
poll` every 30 minutes. It does nothing outside 07:00–23:00 Pacific. The job is
not in the Jobs table or the manual-run allowlist. Its health appears through
the watchdog's `pundit-coverage` check and in Settings → Pundit takes. See
[pundit takes](pundits.md) and [installation](../deploy/launchd/README.md).
