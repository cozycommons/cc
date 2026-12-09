# Local lineup and watchdog jobs

Merging to main deploys automatically on the Mac mini; agents do not rebuild prod by hand.

## Automatic deployment

`local.fantasy-lab-deploy` runs at load and every 60 seconds while the Mac is awake
and logged in. It fetches origin, requires a clean main checkout, and fast-forwards
only. Dirty, locally ahead, diverged or off-main checkouts remain untouched and
raise a persistent `deployment` watchdog alert. It never resets or stashes.
The template puts fnm's default Node alias on PATH for both `node` and `npm`;
launchd does not load the interactive shell's fnm setup.

Frontend changes build in an ignored temporary directory, then macOS atomically
exchanges it with `frontend/dist`. A failed build retains the old dist and retries
on the next tick. `npm ci` runs when the lockfile changed, dependencies are missing,
or on the first deployment. Backend changes restart only `local.fantasy-lab`,
deferring while a tracked capture started within the last 30 minutes is running.
The journal is advisory, so a capture that starts after the check may be interrupted.
Other LaunchAgents, including lineup and autopilot, are never restarted.

`~/.local/share/courtside/deploy.json` records the successful SHA/time, fetched
origin SHA, pending-since time and last check/error. `/api/jobs` exposes that state
read-only under `deployment`. The watchdog alerts immediately on deployment errors,
after ten minutes behind origin/main, or after ten minutes without a completed check.
The deploy job persists its own alert each tick; the scheduled watchdog also checks
it offline, including outside the NBA season. An OS file lock prevents overlap.
Each tick also caps the job logs (`*.log` in the data directory and `logs/`) at 20 MB: an oversized
log is copied to `<name>.1` and truncated in place (`courtside/log_rotate.py`; launchd appends, so
long-running writers keep working).

Install from the updated main checkout (the owner explicitly authorized this job's
installation). The first run builds and restarts once to establish a known baseline:

```sh
cd /Users/you/repos/courtside
mkdir -p "$HOME/.local/share/courtside/logs" "$HOME/Library/LaunchAgents"
plutil -lint deploy/launchd/local.fantasy-lab-deploy.plist
cp deploy/launchd/local.fantasy-lab-deploy.plist "$HOME/Library/LaunchAgents/local.fantasy-lab-deploy.plist"
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/local.fantasy-lab-deploy.plist"
launchctl print "gui/$(id -u)/local.fantasy-lab-deploy"
cat "$HOME/.local/share/courtside/deploy.json"
```

For replacement, boot out only `gui/$(id -u)/local.fantasy-lab-deploy` first.
Stop automatic deployment with `launchctl bootout "gui/$(id -u)/local.fantasy-lab-deploy"`.
Fix the reported checkout/build problem and let the next tick retry. Do not hand-build
dist or advance the deployment record. Private serving remains at
https://courtside.example.ts.net:8444/ through the existing Tailscale configuration.

## Auto lineup

Install manually after merging and updating the main checkout. The job runs
`courtside lineup --auto` every 5 minutes from 07:00 to 19:30 Pacific with no start
delay (owner, 2026-11-13: "fix more often leading up to the game"). The six fixed
slots it replaces left gaps after 15:50 and between 11:50 and 15:30, and their random
0–599 second delay let the last run land on the 16:00 tip. Auto runs are idempotent: a
run with no gain is `skipped_no_gain` and submits nothing. Auto moves a player until 2
minutes before his tip. When a rostered player tips 2 to 6 minutes after a run, that run stays up
and re-checks once a minute until then (owner, 2026-11-13: "Agreed with all", docs/resilience.md
decision 5), ending within 4 minutes so the next slot always starts; nothing to reinstall. There is no KeepAlive restart loop or catch-up guarantee for
calendar times missed while the Mac is asleep or logged out.

The absolute paths match the owner's existing checkout, virtualenv and data
directory; adjust them if installing elsewhere. Do not run these commands from
a development worktree. To replace the existing installed job (skip `unload`
on a first installation):

```sh
cd /Users/you/repos/courtside
mkdir -p "$HOME/.local/share/courtside" "$HOME/Library/LaunchAgents"
plutil -lint deploy/launchd/local.fantasy-lab-auto-lineup.plist
launchctl unload "$HOME/Library/LaunchAgents/local.fantasy-lab-auto-lineup.plist"
cp deploy/launchd/local.fantasy-lab-auto-lineup.plist "$HOME/Library/LaunchAgents/local.fantasy-lab-auto-lineup.plist"
launchctl load "$HOME/Library/LaunchAgents/local.fantasy-lab-auto-lineup.plist"
launchctl print "gui/$(id -u)/local.fantasy-lab-auto-lineup"
tail -n 40 "$HOME/.local/share/courtside/auto-lineup.log" "$HOME/.local/share/courtside/auto-lineup-error.log"
```

The job does not run on load; the next calendar entry starts it. Installation
changes the live schedule, so development only updates the checked-in template.

## Autopilot (shadow by default)

`local.fantasy-lab-autopilot.plist` runs `courtside autopilot` every 15 minutes from
07:40 through 19:25 Pacific (owner, 2026-11-13: "Agreed with all", docs/resilience.md decision 2),
each after a fixed 90-second delay that puts it between two 5-minute auto-lineup runs
instead of on top of one. A free move or swap sets the lineup itself at once
(`cli.lineup_after_move`). A single run lock prevents overlapping autopilot runs. There is no RunAtLoad, KeepAlive or
catch-up guarantee. The configured mode decides what a run may do: it stays
`shadow` (journal and notify, no ESPN write) until the owner runs
`courtside autopilot --mode live`. See [autopilot](../../docs/autopilot.md).

Install only after this change is merged and the main checkout has been updated.
Do not run these commands from a development worktree:

```sh
cd /Users/you/repos/courtside
mkdir -p "$HOME/.local/share/courtside/logs" "$HOME/Library/LaunchAgents"
plutil -lint deploy/launchd/local.fantasy-lab-autopilot.plist
.venv/bin/python -m courtside autopilot --status
launchctl bootout "gui/$(id -u)/local.fantasy-lab-autopilot" 2>/dev/null || true  # an older template
cp deploy/launchd/local.fantasy-lab-autopilot.plist "$HOME/Library/LaunchAgents/local.fantasy-lab-autopilot.plist"
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/local.fantasy-lab-autopilot.plist"
launchctl print "gui/$(id -u)/local.fantasy-lab-autopilot"
tail -n 40 "$HOME/.local/share/courtside/logs/autopilot.log" "$HOME/.local/share/courtside/logs/autopilot.error.log"
```

The job does not run on load; the next calendar entry starts it. `--status` must
show `"mode": "shadow"` before installation. Once the plist is installed, the
watchdog expects a journaled run in each slot window after 20 minutes. Halts alert
whether or not it is installed. Stop: `courtside autopilot --halt` (kill-switch
file, no reads) or `launchctl bootout "gui/$(id -u)/local.fantasy-lab-autopilot"`
and remove the plist. A nonzero exit means `error`, `halted` or `no_hold_list`.

## Watchdog

Install only after this change is merged and the main checkout has been updated.
The template uses the owner's existing checkout, virtualenv and local data directory;
adjust the absolute paths if installing elsewhere. Installation is manual:

```sh
cd /Users/you/repos/courtside
mkdir -p "$HOME/.local/share/courtside/logs" "$HOME/Library/LaunchAgents"
cp deploy/launchd/local.fantasy-lab-watchdog.plist "$HOME/Library/LaunchAgents/local.fantasy-lab-watchdog.plist"
plutil -lint "$HOME/Library/LaunchAgents/local.fantasy-lab-watchdog.plist"
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/local.fantasy-lab-watchdog.plist"
launchctl kickstart "gui/$(id -u)/local.fantasy-lab-watchdog"
launchctl print "gui/$(id -u)/local.fantasy-lab-watchdog"
tail -n 40 "$HOME/.local/share/courtside/logs/watchdog.log" "$HOME/.local/share/courtside/logs/watchdog.error.log"
```

It runs at login/load and every 30 minutes while the Mac is awake and logged in.
It has no KeepAlive restart loop. A nonzero last exit may mean alerts or a crash; check
the JSON log and `/api/watchdog`. Allow notifications and sound for the macOS
script host when prompted; notification failures also appear in the JSON output.
Do Not Disturb and macOS notification settings can suppress sound. The persistent
red app banner and brief alerts remain available even if notifications fail.
Lineup staleness/apply failures, worker failure, deployment failure and rising ESPN
traffic also use the configured high-priority phone push. Delivery failures appear
in the report. Jobs labels exit 1 as Alerts only when a completion marker matches
launchd's invocation counter; an unfinished or later failed invocation stays Failed.
Build the frontend and restart the existing server through your normal deployment
procedure to expose the banner/API. No server jobs are modified by this template.

Expectations live in `backend/courtside/watchdog.py:EXPECTATIONS`. Add another
weekly completion check by adding a named entry with `weekday`, `deadline`,
`heartbeat` and `fix`; the heartbeat evaluator handles it automatically. All deadlines
use America/Los_Angeles (including DST). Auto lineup requires a live observation
within the last 15 minutes during the installed 07:00–19:30 five-minute calendar
(with 15 minutes of startup/final grace). An afternoon success cannot mask an
evening scheduler stoppage. The watchdog itself runs every 30 minutes, so alert
latency includes that polling interval. Skipped auto
decisions record a live observation with no writes. The `lineup-apply` check
flags any live run created today (Pacific) with an auth/error/verification
failure or an error field, including manual runs and future-dated plans.
These failures remain visible for that day, even after a successful retry. IR checks
use the latest cached live plan across dates (so alerts survive midnight),
including healthy occupants on off days; no
ESPN call is made. Public snapshot age uses `generated_at`, not file mtime.
The cached season schedule supplies season bounds and yesterday's slate. Without
a schedule for the current season, October–June is the conservative season window and a missing brief is flagged
by 09:00 even when the slate cannot be verified. A cached empty slate skips that
brief check. No model or network call is made by the watchdog.

Add this final step to the Monday T3 roster task **only after a successful review**:

```sh
/Users/you/repos/courtside/.venv/bin/courtside heartbeat monday-review
```

A missing heartbeat alerts from Monday 10:00 until completion, including later
days. `courtside heartbeat --list` lists local timestamps. To temporarily silence
a check, run `courtside watchdog --ack monday-review` (use any expectation name).
Acknowledgement leaves it visible and the exit nonzero; it resets only when the
check passes. Every unacknowledged failing check gets one sound notification per
watchdog run. Nothing is sent to external services. Failed T3 workspace setup is
detected through the missing completion heartbeat; this does not monitor arbitrary
T3 tasks without a corresponding expectation.

## Empty-start push (ntfy)

`courtside out-starter` reads radar's saved snapshot (no ESPN reads, no model calls). Before the
roster lock, when an OUT player with a game today costs a start the bench cannot cover, it pushes
one ntfy message to the owner's phone: who is out, add-path-v1's add and drop for today, and the
minutes to lock. Names and times only, never model values; one push per distinct hole and step.
Home shows the same hole, with the gain and the preview command, at the top of Moves → This matchup.
Since 2026-11-08 it also pushes an empty start with nobody OUT (no bench player has a game) while ESPN's
counter shows an add left this matchup, and, once per player and return date, an IR player ESPN lists back
today or tomorrow or has cleared, with the `courtside whatif --activate` preview: this league locks every
roster at the first tip, and ESPN cleared Keegan Murray minutes after it. A cleared player repeats daily while he stays in IR; a
return today names the lock time; both name the choice (activate with a drop, or drop him).

The private topic lives in `$COURTSIDE_DATA_DIR/ntfy.json` (mode 600). Subscribe to it in the ntfy
app on ntfy.sh (no other server). Install after merge:

```sh
cd /Users/you/repos/courtside
.venv/bin/courtside out-starter --setup     # creates the topic once; prints it
.venv/bin/courtside out-starter --test      # one test push
cp deploy/launchd/local.fantasy-lab-out-starter.plist "$HOME/Library/LaunchAgents/"
plutil -lint "$HOME/Library/LaunchAgents/local.fantasy-lab-out-starter.plist"
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/local.fantasy-lab-out-starter.plist"
launchctl print "gui/$(id -u)/local.fantasy-lab-out-starter"
tail -n 20 "$HOME/.local/share/courtside/logs/out-starter.log"
```

It runs every 5 minutes; with no hole it exits 0 without a network call. A nonzero exit means a
push failed (unconfigured topic or ntfy unreachable); the next run retries.

After today's roster lock the same job pushes add-path's step for tomorrow once per scoring date
("Tomorrow: add X, drop Y. Do it tonight, before Saturday's first tip…" plus the `--next-day`
preview command), tapping through to ESPN's add/drop page. Names only; sent date in the
`tomorrow_push` preference. Nothing new to install.

The same job also pushes finished `courtside autopilot` runs (every 15 minutes, 07:40-19:25 PT),
read from `autopilot_journal`: a run pushes only when what it would say differs from the run before it
(status, step names, guard), and always for a verified move or a new halt or error (owner, 2026-11-13:
"Agreed with all"), so a quiet day of `hold` runs sends one message. The decision and the players only, for example
"Shadow 3:11 PM: would add Myles Turner, drop De'Anthony Melton. Live would refuse: FA bias
history thin." or "Shadow 7:42 AM: no swap (add Oso Ighodaro, drop Keaton Wagler). Blocked by the
80% pool guard." No points, gains or bars. Sent run ids live in the `autopilot_push` preference; a
failed send retries every 5 minutes until the run is 12 hours old. Nothing new to install: an
already loaded out-starter job picks this up when auto-deploy updates the checkout.

Since 2026-11-13 the same job also runs the bench audit ([docs/resilience.md](../../docs/resilience.md)):
within 45 minutes of a tip, a bench player with a game left out of a start he can legally fill makes it
run the auto lineup once (the same `courtside lineup --auto` path: ESPN reads and LINEUP moves only), then
page "start about to be lost" with the exact move if the start is still empty. It writes LINEUP moves
only and never adds, drops or claims. Nothing new to install: the loaded out-starter job picks it up
after auto-deploy.

## Weekly private parameter learning (not installed by development)

The template runs Monday 22:15 in the Mac's local timezone; verify it is Pacific
before installation. It requires already-archived Sunday matchup finals and saves
an append-only challenger plus private report, then a `weekly-learn` completion
heartbeat. It never promotes, contacts ESPN or publishes. Missing finals return
nonzero; retry manually after the simulation collector archives them.

After the owner deploys and approves installing this job:

```sh
mkdir -p ~/.local/share/courtside/logs ~/Library/LaunchAgents
cp deploy/launchd/local.fantasy-lab-weekly-learn.plist ~/Library/LaunchAgents/
plutil -lint ~/Library/LaunchAgents/local.fantasy-lab-weekly-learn.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.fantasy-lab-weekly-learn.plist
launchctl print gui/$(id -u)/local.fantasy-lab-weekly-learn
```

Verify the deployed interpreter/repository paths first. Logs are
`~/.local/share/courtside/logs/weekly-learn{,.error}.log`; private reports live in
`reports/learned/`. The watchdog expects a successful completion by Tuesday 06:00
only when this plist is installed, starting November 3, 2026. A Monday-night
heartbeat satisfies the Tuesday deadline. An optional manual run is
`.venv/bin/python -I scripts/weekly_learn.py`; inspect the report and
`courtside heartbeat --list`. No RunAtLoad or KeepAlive restart behavior is promised.
Removal: `launchctl bootout gui/$(id -u)/local.fantasy-lab-weekly-learn`, then remove
its plist. Saved fits and approvals remain private append-only evidence.

## Pundit watch (not installed by development)

`local.fantasy-lab-pundit-watch.plist` runs `courtside pundits poll --jitter 90`
every 30 minutes. The command exits without network or model calls outside
07:00–23:00 Pacific. Inside the window it polls YouTube RSS and the public
Small Guy TikTok profile with no cookies or logins. Only new items get one
budget-capped `claude -p` call: claude-sonnet-5-5, $0.25 per item and $1.00 per
Pacific day by default. Expect about $0.15–0.25 a day. See
[docs/pundits.md](../../docs/pundits.md).

Prerequisites: `brew install yt-dlp ffmpeg`, plus the same logged-in
`/opt/homebrew/bin/claude` the nightly brief uses. After the owner merges,
updates the main checkout and approves installation:

```sh
cd /Users/you/repos/courtside
mkdir -p ~/.local/share/courtside/logs ~/Library/LaunchAgents
.venv/bin/courtside pundits poll --force --detect-only   # first poll: no model calls
cp deploy/launchd/local.fantasy-lab-pundit-watch.plist ~/Library/LaunchAgents/
plutil -lint ~/Library/LaunchAgents/local.fantasy-lab-pundit-watch.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.fantasy-lab-pundit-watch.plist
launchctl print gui/$(id -u)/local.fantasy-lab-pundit-watch
tail -n 40 ~/.local/share/courtside/logs/pundit-watch.log ~/.local/share/courtside/logs/pundit-watch.error.log
```

The first detect-only poll records the current feeds and imports the research
seed. Only items published within the last 48 hours are extracted later; older
ones are marked `skipped_old`. The job has no RunAtLoad or KeepAlive. Once the
plist is installed, the watchdog raises `pundit-coverage` after four consecutive
listing misses for a source, after three hours without a poll between 08:00 and
23:00, or when a source's newest finished item failed extraction after its
retries. To override caps or the model, add `PUNDIT_DAILY_BUDGET_USD`,
`PUNDIT_ITEM_BUDGET_USD` or `PUNDIT_MODEL` to the plist's environment. Removal:
`launchctl bootout gui/$(id -u)/local.fantasy-lab-pundit-watch`, then delete
the plist. Saved takes, scores and private media remain.

## Judge

The judge ([docs/judge.md](../../docs/judge.md)) runs inside the installed pundit-watch job:
each `courtside pundits poll` inside its window ends with `judge.run`, so nothing new needs
installing. It asks Claude (claude-sonnet-5-5, $0.10 per call, $10.00 per Pacific day of its
own) about new garbage-v1 ambiguous player-games and new ESPN injury-feed notes, then settles
scores token-free. `--detect-only` polls save questions without model calls. Override caps or
models with `JUDGE_DAILY_BUDGET_USD`, `JUDGE_CALL_BUDGET_USD` or
`JUDGE_MODEL_<KIND>=claude-opus-5-5` in the pundit-watch plist's environment.

`local.fantasy-lab-judge.plist` is an optional standalone template (`courtside judge run`
hourly) for running the judge apart from pundit watch. Claims are atomic, so both running is
safe but pointless. Only if the owner wants it separate:

```sh
cd /Users/you/repos/courtside
.venv/bin/courtside judge run --no-ask   # first run: save questions, no model calls
cp deploy/launchd/local.fantasy-lab-judge.plist ~/Library/LaunchAgents/
plutil -lint ~/Library/LaunchAgents/local.fantasy-lab-judge.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.fantasy-lab-judge.plist
tail -n 40 ~/.local/share/courtside/logs/judge.log ~/.local/share/courtside/logs/judge.error.log
```

Removal: `launchctl bootout gui/$(id -u)/local.fantasy-lab-judge`, then delete the plist.
Saved questions, answers and scores remain.

## NBA stats research pull (not installed by development)

`local.fantasy-lab-nba-stats.plist` runs `courtside stats daily` at 06:00, 12:00
and 15:30 in the Mac's local timezone (verify it is Pacific). Each run stores
yesterday's finished games (ESPN summaries and props), captures today's pregame
lines and props, and saves any new SportsDataverse files. It never calls
stats.nba.com. It is token-free and research-only; see
[docs/nba-stats.md](../../docs/nba-stats.md). Completed work is skipped, so the
later runs mostly add pregame snapshots and resume anything stopped.

After merge, update the main checkout, then:

```sh
cd /Users/you/repos/courtside
mkdir -p ~/.local/share/courtside/logs ~/Library/LaunchAgents
.venv/bin/courtside stats pull --date "$(date -v-1d +%F)"   # exit 1 means incomplete; read its JSON
cp deploy/launchd/local.fantasy-lab-nba-stats.plist ~/Library/LaunchAgents/
plutil -lint ~/Library/LaunchAgents/local.fantasy-lab-nba-stats.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.fantasy-lab-nba-stats.plist
launchctl print gui/$(id -u)/local.fantasy-lab-nba-stats
tail -n 40 ~/.local/share/courtside/logs/nba-stats.log ~/.local/share/courtside/logs/nba-stats.error.log
```

The job has no RunAtLoad or KeepAlive. A run, or the manual
`courtside stats pull --date <yesterday>` above, records the `nba-stats-pull`
heartbeat once yesterday's ESPN games are all stored. Once the plist is
installed, the watchdog raises `nba-stats-pull` from 09:00 Pacific if no
heartbeat has been recorded since midnight after a slate with games. A
stats.nba.com timeout does not raise it; it shows as `complete: false` in the
JSON log and a nonzero exit. Removal:
`launchctl bootout gui/$(id -u)/local.fantasy-lab-nba-stats`, then delete the
plist. The stored research data remains.

### Near-tip market captures (not installed by development)

`local.fantasy-lab-nba-lines.plist` runs `courtside stats lines --due` every 10 minutes. Each run
reads today's scoreboard from the shared cache; only when a pregame game sits in a capture slot it
has not been captured in (3-8 hours, 40-80 minutes or 0-20 minutes before its scheduled tip) does it
reread the scoreboard and that game's props past the cache. So each game gets up to three snapshots
a day, about three props reads per game plus one fresh scoreboard per slot, inside the shared public
budget and breaker. Every read lands in `market_captures` (event, capture time, tip, slot, lines
present, props state), even when no number moved. It is token-free and research-only; nothing
reads it but `courtside stats coverage` and the clean layer. There is no watchdog expectation: check
`courtside stats coverage` for the `0-20m` and `40-80m` bands instead.

After merge, update the main checkout, then:

```sh
cd /Users/you/repos/courtside
mkdir -p ~/.local/share/courtside/logs ~/Library/LaunchAgents
.venv/bin/courtside stats lines --due        # prints {"due": 0, ...} outside a slot
cp deploy/launchd/local.fantasy-lab-nba-lines.plist ~/Library/LaunchAgents/
plutil -lint ~/Library/LaunchAgents/local.fantasy-lab-nba-lines.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.fantasy-lab-nba-lines.plist
launchctl print gui/$(id -u)/local.fantasy-lab-nba-lines
tail -n 40 ~/.local/share/courtside/logs/nba-lines.log ~/.local/share/courtside/logs/nba-lines.error.log
.venv/bin/courtside stats coverage           # after tonight's slate: the 0-20m band should match games
```

Removal: `launchctl bootout gui/$(id -u)/local.fantasy-lab-nba-lines`, then delete the plist.

### Free-move pager (2026-11-09)

The existing five-minute out-starter job repeats unresolved empty-start and IR-return
actions at 30/15/5-minute intervals as lock approaches, with a ten-minute last call.
A paid fill (a swap that needs a drop) on a day the week plan holds or reserves its add
pages once per state at default priority, with no reminders, last call or closure
(owner, 2026-11-19: twenty pages for one declined Strus/Tre Jones fill). Eastern quiet hours are midnight to 8 AM unless the lock is before 8 AM. Names, times
and plain long-term-cost warnings only; private gains and journal details stay local.
The out-starter job pages; autopilot executes free-moves-v1 with `--free-moves on`
(default) from 2026-11-10 09:00 PT. Off rolls back execution. No new job or model
call is installed. See `docs/free-moves.md` for lifecycle and reconciliation.

### Operations deploy gate

Before moving the live checkout, deploy exports the candidate and runs the offline
operations gate (200 fixed seeds, committed fixtures, existing resilience and
transaction-lane tests), with a 60-second timeout. It records `ops_gate_seconds` in
`deploy.json`. Failure retains the old checkout and dist and raises the existing
deployment watchdog alert. The gate needs pytest in the existing `.venv`; it
installs nothing and calls no model. No LaunchAgent reinstall is required.

For an owner-authorized emergency hotfix only:

```sh
cd ~/repos/courtside
.venv/bin/python scripts/deploy.py --skip-ops-gate
```

The override applies to this invocation and is recorded as `ops_gate_override`.
It does not bypass clean-checkout, branch, ancestry or build checks. Normal timer
runs continue to enforce the gate. See [ops-sim](../../docs/ops-sim.md) for its
current coverage and limitations.
