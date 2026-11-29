"""Local, token-free checks for the scheduled jobs that keep Courtside current."""
import json
import os
import re
import subprocess
from datetime import datetime, time, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

from .storage import data_dir

PACIFIC = ZoneInfo("America/Los_Angeles")
EXPECTATIONS = {
    'server-workers': {'jobs': ('lab', 'radar', 'breakouts', 'simulation', 'season', 'trades'),
                       'grace_minutes': 30,
                       'fix': 'launchctl kickstart -k gui/$(id -u)/local.fantasy-lab'},
    'deployment': {'installed_plist': 'local.fantasy-lab-deploy.plist',
                   'fix': 'Inspect logs/deploy.error.log and deploy.json; resolve the main checkout without reset or stash'},
    "espn-read-budget": {"fix": "Inspect top read callers and reduce nonessential collection; essential operations continue"},
    "weekly-learn": {"weekday": 1, "deadline": "06:00", "heartbeat": "weekly-learn",
                     "first_due": "2026-11-03", "heartbeat_days_before": 1,
                     "installed_plist": "local.fantasy-lab-weekly-learn.plist",
                     "fix": ".venv/bin/python -I scripts/weekly_learn.py"},
    "auto-lineup": {"slots": tuple(f"{m // 60:02d}:{m % 60:02d}" for m in range(7 * 60, 19 * 60 + 31, 5)), "grace_minutes": 15,
                    "fix": "courtside lineup --auto"},
    "lineup-apply": {"fix": "courtside lineup --dry-run --future-days 0; then retry courtside lineup --apply-lineup"},
    "healthy-in-ir": {"fix": "courtside lineup --dry-run --future-days 0; review activation in the ESPN app"},
    "public-snapshot": {"max_age_hours": 2, "fix": "courtside publish --out ~/.local/share/courtside/public/fantasy-latest.json"},
    "nightly-brief": {"deadline": "09:00", "fix": ".venv/bin/python -I scripts/nightly_report.py --date {date}"},
    "monday-review": {"weekday": 0, "deadline": "10:00", "heartbeat": "monday-review",
                      "fix": "complete the Monday roster review, then run courtside heartbeat monday-review"},
    "pundit-coverage": {"installed_plist": "local.fantasy-lab-pundit-watch.plist", "misses": 4, "max_age_hours": 3,
                        "fix": "courtside pundits poll --force --detect-only; read logs/pundit-watch.error.log"},
    # Research store only; checked once the LaunchAgent plist is installed.
    "nba-stats-pull": {"deadline": "09:00", "daily_heartbeat": "nba-stats-pull",
                       "installed_plist": "local.fantasy-lab-nba-stats.plist",
                       "fix": "courtside stats pull --date {date}; check errors in its JSON output"},
    # Halts always alert; missing runs only once the LaunchAgent plist is installed.
    # Every 15 minutes, 07:40-19:25 PT (owner, 2026-11-13: "Agreed with all", docs/resilience.md decision 2).
    # 2026-11-17 lock incident: rollback-journal read locks starved writers until the store moved to WAL.
    # Pages when today's "database is locked" errors in server-error.log and logs/*.error.log pass the limit.
    "db-locks": {"limit": 10,
                 "fix": "kill -USR1 <server pid> dumps every thread's stack to server-error.log; find the long "
                        "write transaction (docs/ops-sim.md#database-locks)"},
    "autopilot": {"slots": tuple(f"{m // 60:02d}:{m % 60:02d}" for m in range(7 * 60 + 40, 19 * 60 + 26, 15)),
                  "grace_minutes": 20,
                  "installed_plist": "local.fantasy-lab-autopilot.plist",
                  "fix": "courtside autopilot --status; inspect courtside swap-history and the ESPN roster, "
                         "then courtside autopilot --resume"},
}
BAD_STATUSES = {"auth_error", "error", "verify_mismatch"}
FIXED_STATUSES = {"ok", "noop", "skipped_no_gain"}


def unresolved_runs(runs):
    """A later verified recovery clears only the same account and target day."""
    def key(run):
        return (run.get('account_id'), run.get('date') or
                ((run.get('plan') or {}).get('requested') or {}).get('date'))

    return [run for run in runs if (run.get('status') in BAD_STATUSES or run.get('error'))
            and not any(key(later) == key(run) and later.get('status') in FIXED_STATUSES
                        and not later.get('error')
                        and timestamp(later['created_at']) > timestamp(run['created_at']) for later in runs)]


def timestamp(value):
    try:
        stamp = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return stamp if stamp.tzinfo is not None else None
    except (AttributeError, TypeError, ValueError):
        return None


def deadline(day, clock):
    return datetime.combine(day, time.fromisoformat(clock), PACIFIC)


def cached_schedule(store):
    row = store.db.execute("SELECT payload FROM season_schedules WHERE payload IS NOT NULL ORDER BY season DESC LIMIT 1").fetchone()
    return json.loads(row[0]) if row else {}


def in_season(day, schedule):
    season_year = day.year + (day.month >= 7)
    if (schedule.get("first") and schedule.get("through")
            and schedule["through"][:4] == str(season_year)):
        return schedule["first"] <= day.isoformat() <= schedule["through"]
    return day.month >= 10 or day.month <= 6


def plist_installed_at(path):
    """The plist's mtime, or None when the job is not installed."""
    try:
        return datetime.fromtimestamp(path.stat().st_mtime, timezone.utc)
    except FileNotFoundError:
        return None


def server_worker_failures(store, now):
    spec = EXPECTATIONS['server-workers']
    late = []
    for name in spec['jobs']:
        saved = store.get_preference(f'job:{name}', {})
        scheduled = timestamp(saved.get('next_run'))
        if scheduled is None:
            continue
        running = saved.get('running')
        since = timestamp(saved.get('last_run')) if running else scheduled
        if since and now-since > timedelta(minutes=spec['grace_minutes']):
            late.append(f"{name} ({'running' if running else 'overdue'})")
    return {'server-workers': {'message': 'Server workers stuck: '+', '.join(late),
                               'fix': spec['fix']}} if late else {}


LOCKED = b'database is locked'


def lock_errors(store, root, now):
    """Today's (Pacific) "database is locked" lines per error log. Reads only bytes appended since the last
    check (offsets in a preference); a file that shrank was rotated, so it is read from the start. The first
    check of a file starts at its end: history before the check existed is not today's."""
    day = now.astimezone(PACIFIC).date().isoformat()
    state = store.get_preference('watchdog_db_locks', {})
    files = state.get('files', {}) if state.get('day') == day else {
        name: {'offset': f.get('offset', 0), 'today': 0} for name, f in state.get('files', {}).items()}
    paths = [root / 'server-error.log', *sorted((root / 'logs').glob('*.error.log'))]
    for path in paths:
        try:
            size = path.stat().st_size
        except OSError:
            continue
        name = path.name
        seen = files.get(name)
        if seen is None:
            files[name] = {'offset': size, 'today': 0}
            continue
        start = 0 if size < seen['offset'] else seen['offset']
        with path.open('rb') as handle:
            handle.seek(start)
            found = handle.read().count(LOCKED)
        files[name] = {'offset': size, 'today': seen['today'] + found}
    store.set_preference('watchdog_db_locks', {'day': day, 'files': files})
    return {name: f['today'] for name, f in files.items() if f['today']}


def check_expectations(store, *, now, root):
    now = now.astimezone(PACIFIC)
    today = now.date()
    schedule = cached_schedule(store)
    from espn.reads import gateway
    reads = gateway().stats()
    failures = server_worker_failures(store, now)
    from . import deploy
    installed = plist_installed_at(Path.home()/'Library/LaunchAgents'/EXPECTATIONS['deployment']['installed_plist'])
    if installed:
        failures.update(deploy.failures(deploy.read_state(root), now, installed_at=installed))
    # A rising burn rate pages; crossing the daily soft target alone does not stop or page jobs.
    trend = reads.get('trend', {})
    recent, prior = trend.get('recent_30m', 0), trend.get('previous_30m', 0)
    rising = trend.get('observed_minutes', 0) >= 60 and recent >= 120 and recent >= 1.5 * max(1, prior)
    sustained = trend.get('observed_minutes', 0) >= 30 and recent >= 300
    if rising or sustained:
        failures['espn-read-budget'] = {
            'message': f"ESPN read traffic trending high: {recent} in the last 30 minutes, {prior} in the previous 30; "
                       f"{reads['requests']} today against a soft target of {reads['budget']}. No daily cutoff.",
            'fix': EXPECTATIONS['espn-read-budget']['fix']}
    from . import autopilot
    spec = EXPECTATIONS['autopilot']
    failures.update(autopilot.watchdog_failures(
        store, now, spec, in_season=in_season(today, schedule),
        installed_at=plist_installed_at(Path.home()/'Library/LaunchAgents'/spec['installed_plist'])))
    locks = lock_errors(store, root, now)
    if sum(locks.values()) > EXPECTATIONS['db-locks']['limit']:
        failures['db-locks'] = {
            'message': f"{sum(locks.values())} 'database is locked' errors today (limit {EXPECTATIONS['db-locks']['limit']}): "
                       + ', '.join(f"{name} {n}" for name, n in sorted(locks.items(), key=lambda kv: -kv[1])),
            'fix': EXPECTATIONS['db-locks']['fix']}
    if not in_season(today, schedule):
        return failures

    def fail(name, message, **values):
        failures[name] = {"message": message, "fix": EXPECTATIONS[name]["fix"].format(**values)}

    midnight = deadline(today, "00:00")
    rows = store.db.execute("SELECT payload FROM runs WHERE julianday(json_extract(payload,'$.created_at')) >= julianday(?) ORDER BY seq DESC",
                            (midnight.isoformat(),))
    runs = [json.loads(row[0]) for row in rows]
    live_today = [r for r in runs if r.get("mode") == "live" and timestamp(r.get("created_at"))
                  and timestamp(r["created_at"]) <= now]
    failed_applies = unresolved_runs(live_today)
    if failed_applies:
        fail("lineup-apply", "; ".join(
            f"Failed live run: {r.get('status')}: {str(r.get('error') or '')[:120]}"
            for r in failed_applies))
    live = [r for r in live_today
            if (r.get("date") or ((r.get("plan") or {}).get("requested") or {}).get("date")) in (None, today.isoformat())]
    spec = EXPECTATIONS["auto-lineup"]
    first = deadline(today, spec["slots"][0])
    last = deadline(today, spec["slots"][-1])
    grace = timedelta(minutes=spec["grace_minutes"])
    accounts = {row[0] for row in store.db.execute("SELECT id FROM accounts")} or {r.get("account_id") for r in live} or {None}
    missing = []
    if first + grace < now <= last + grace:
        for account in accounts:
            if not any(r.get("account_id") == account and first <= timestamp(r["created_at"]) <= now
                       and now - timestamp(r["created_at"]) <= grace
                       and r.get("status") not in BAD_STATUSES and not r.get("error") for r in live):
                missing.append(str(account))
    bad = sorted({str(r.get("status")) for r in unresolved_runs(live)})
    if missing or bad:
        fail("auto-lineup", "; ".join(filter(None, [f"No successful lineup activity in 15 minutes: {', '.join(sorted(set(missing)))}" if missing else "",
                                                   f"Failed live runs: {', '.join(bad)}" if bad else ""])))

    latest = {}
    roster_rows = store.db.execute("SELECT payload FROM runs WHERE json_extract(payload,'$.mode')='live' AND json_extract(payload,'$.plan') IS NOT NULL ORDER BY seq DESC")
    for row in roster_rows:
        run = json.loads(row[0])
        observed = timestamp(run.get("created_at"))
        target = run.get("date") or ((run.get("plan") or {}).get("requested") or {}).get("date")
        if observed and observed <= now and (target is None or target <= today.isoformat()):
            latest.setdefault(run.get("account_id"), run)
        if accounts <= latest.keys():
            break
    healthy = set()
    for run in latest.values():
        for conflict in run.get("conflicts", []):
            if conflict.get("kind") == "healthy_in_ir":
                healthy.add(conflict.get("player_name") or str(conflict.get("player_id")))
        applied = run.get("status") in {"ok", "noop", "conflict"} and not run.get("auto_decision")
        for player in run["plan"].get("players", []):
            slot = player.get("to_slot") if applied else player.get("from_slot")
            if slot == 13 and player.get("injury_status") in {"ACTIVE", "DAY_TO_DAY"}:
                healthy.add(player.get("name") or str(player.get("player_id")))
    if healthy:
        fail("healthy-in-ir", "Healthy player(s) in IR: " + ", ".join(sorted(healthy)))
    elif now >= deadline(today, "08:20") and not latest:
        fail("healthy-in-ir", "No cached live roster available to check IR")

    try:
        snapshot = json.loads((root / "public/fantasy-latest.json").read_text())
        generated = timestamp(snapshot.get("generated_at"))
        fresh = generated and timedelta(0) <= now - generated < timedelta(hours=EXPECTATIONS["public-snapshot"]["max_age_hours"])
    except (OSError, ValueError, TypeError, AttributeError):
        fresh = False
    publish_status = store.get_preference('publish_status', {})
    if publish_status.get('reason') == 'missing_matchup_calendar':
        fail("public-snapshot", "Publishing blocked: saved simulation lacks matchup_start (verified matchup calendar). "
             "The worker may be running older code; restart the updated app and refresh simulation before publishing.")
    elif not fresh:
        fail("public-snapshot", "Public snapshot is missing, invalid or at least 2 hours old")

    yesterday = today - timedelta(days=1)
    if (now >= deadline(today, EXPECTATIONS["nightly-brief"]["deadline"])
            and in_season(yesterday, schedule)):
        games = schedule.get("days", {}).get(yesterday.isoformat())
        if games != [] and not (root / "reports" / f"{yesterday.isoformat()}.md").is_file():
            fail("nightly-brief", f"Missing {yesterday} nightly brief" + (" (cached slate unavailable)" if games is None else ""), date=yesterday.isoformat())

    spec = EXPECTATIONS["pundit-coverage"]
    if (Path.home()/'Library/LaunchAgents'/spec['installed_plist']).is_file():
        from . import pundits
        rows = pundits.coverage(store.db, now, misses=spec["misses"])
        missed = [f"{r['source']} missed {r['consecutive_misses']} polls ({r['last_error']})" for r in rows if r["listing_alert"]]
        missed += [f"{r['source']} extraction failed for {r['extraction_failures']} item(s) ({r['extraction_error']})"
                   for r in rows if r["extraction_alert"]]
        polled = [timestamp(r["last_poll"]) for r in rows if r["last_poll"]]
        if deadline(today, "08:00") <= now < deadline(today, "23:00") and (
                not polled or now - max(polled) > timedelta(hours=spec["max_age_hours"])):
            missed.append(f"no pundit poll in {spec['max_age_hours']} hours")
        if missed:
            fail("pundit-coverage", "Pundit coverage gap: " + "; ".join(missed))

    heartbeats = {h["name"]: timestamp(h["recorded_at"]) for h in store.list_heartbeats()}
    for name, spec in EXPECTATIONS.items():
        if spec.get('installed_plist') and not (Path.home()/'Library/LaunchAgents'/spec['installed_plist']).is_file():
            continue
        if "heartbeat" not in spec:
            continue
        day = today - timedelta(days=(today.weekday() - spec["weekday"]) % 7)
        due_at = deadline(day, spec["deadline"])
        if now < due_at:
            day -= timedelta(days=7)
            due_at = deadline(day, spec["deadline"])
        if spec.get("first_due") and day.isoformat() < spec["first_due"]:
            continue
        if in_season(day, schedule):
            window_start = deadline(day - timedelta(days=spec.get("heartbeat_days_before", 0)), "00:00")
            recorded = heartbeats.get(spec["heartbeat"])
            if not recorded or not window_start <= recorded <= now:
                fail(name, f"{name} completion heartbeat missing since {due_at:%Y-%m-%d %H:%M} PT")
    spec = EXPECTATIONS["nba-stats-pull"]
    if ((Path.home()/'Library/LaunchAgents'/spec['installed_plist']).is_file()
            and now >= deadline(today, spec["deadline"]) and in_season(yesterday, schedule)
            and schedule.get("days", {}).get(yesterday.isoformat()) != []):
        recorded = heartbeats.get(spec["daily_heartbeat"])
        if not recorded or not midnight <= recorded <= now:
            fail("nba-stats-pull", f"NBA stats research pull: {yesterday} ESPN games not stored", date=yesterday.isoformat())
    from . import incoming
    for account_id, year in store.db.execute('SELECT id,season FROM accounts'):
        report = incoming.report(store, {'id': account_id, 'season': year}, now)
        if not report['incoming_stale'] and not report['incoming_error']:
            for offer in report['incoming_offers']:
                name = f"incoming-trade:{account_id}:{year}:{offer['id']}"
                failures[name] = {'message': f"New trade offer: {offer['verdict']} — {offer['reason']}",
                                  'fix': 'Review incoming offers in Courtside'}
    return failures


def notify(alert):
    if alert['name'] in {'espn-read-budget', 'auto-lineup', 'lineup-apply', 'server-workers', 'deployment', 'db-locks'}:
        from .out_starter import push
        title = 'Courtside: rising read traffic' if alert['name'] == 'espn-read-budget' else 'Courtside: ' + alert['name']
        return push(title, alert['message'] + ' ' + alert['fix'], priority='high')
    # Pass strings as argv, never interpolate alert text into AppleScript code.
    script = ('on run argv\n'
              'display notification (item 1 of argv) with title "Courtside watchdog" sound name "Sosumi"\n'
              'end run')
    try:
        proc = subprocess.run(["osascript", "-e", script, f"{alert['name']}: {alert['message']}. Fix: {alert['fix']}"],
                              capture_output=True, text=True, timeout=10)
        return proc.returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def run_watchdog(store, *, now=None, root=None, ack=None, notifier=None):
    now = now or datetime.now(timezone.utc)
    if ack and ack not in EXPECTATIONS and ack not in {a["name"] for a in store.active_alerts()}:
        raise ValueError("Unknown watchdog check: " + ack)
    failures = check_expectations(store, now=now, root=Path(root) if root is not None else data_dir())
    alerts = store.reconcile_alerts(failures, now, ack)
    notification_errors = []
    for alert in alerts:
        read_page = alert['name'] == 'espn-read-budget'
        day = now.astimezone(PACIFIC).date().isoformat()
        paged = store.get_preference('espn_read_page', {}) if read_page else {}
        if alert['acknowledged_at'] or (read_page and paged.get('day') == day):
            continue
        if not (notifier or notify)(alert):
            notification_errors.append(alert['name'])
        elif read_page:
            store.set_preference('espn_read_page', {'day': day, 'sent_at': now.isoformat()})
    from espn.reads import gateway
    return {"checked_at": now.isoformat(), "alerts": alerts, "notification_errors": notification_errors,
            "espn_reads": gateway().stats()}


def run_watchdog_command(store, *, now=None, ack=None, inspect=None, runner=None):
    """Correlate completion to launchd's run counter, including failures before Python starts.

    Manual watchdog invocations never overwrite the daemon's marker. A later daemon crash
    increments launchd's counter, so an older completed report cannot bless that crash.
    """
    started = now or datetime.now(timezone.utc)
    inspect = inspect or (lambda: subprocess.run(
        ['launchctl', 'print', f'gui/{os.getuid()}/local.fantasy-lab-watchdog'],
        capture_output=True, text=True, timeout=2))
    identity = None
    try:
        process = inspect()
        pid = re.search(r'^\s*pid = (\d+)', process.stdout, re.M)
        runs = re.search(r'^\s*runs = (\d+)', process.stdout, re.M)
        if process.returncode == 0 and pid and runs and int(pid[1]) == os.getpid():
            identity = int(runs[1])
    except (OSError, subprocess.SubprocessError):
        pass
    marker = {'state': 'running', 'started_at': started.isoformat(), 'launchd_runs': identity}
    if identity is not None:
        store.set_preference('watchdog_execution', marker)
    result = (runner or run_watchdog)(store, now=started, ack=ack)
    if identity is not None:
        store.set_preference('watchdog_execution', {**marker, 'state': 'complete',
            'finished_at': datetime.now(timezone.utc).isoformat(), 'alerts_count': len(result['alerts']),
            'notification_errors': result.get('notification_errors', [])})
    return result
