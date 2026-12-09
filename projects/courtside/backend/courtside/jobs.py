"""Local job visibility and bounded read-only refreshes. Never executes launchd jobs."""
import importlib
import json
import logging
import sqlite3
import os
import plistlib
import re
import subprocess
import threading
import time
import traceback
from xml.parsers.expat import ExpatError
from datetime import datetime, timedelta, timezone
from functools import wraps
from pathlib import Path
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

from .storage import SQLiteStore, data_dir

READ_JOBS = ('simulation', 'radar', 'breakouts', 'lab', 'season', 'trades', 'refresh')
LAUNCH_JOBS = ('auto-lineup', 'nightly-report', 'publish-gist', 'watchdog', 'deploy')
COOLDOWN = 120
# Home's Refresh now (the owner, 2026-11-06): radar, then simulation, rereading every expiring ESPN
# fantasy response (espn.reads.refreshed). COOLDOWN spaces requests; refused once the day's GETs
# reach REFRESH_CEILING, so workers keep the last 1,000 normal reads. Refresh reads are never
# critical, so the 200-read transaction reserve stays untouched.
REFRESH_STEPS = ('radar', 'simulation')
REFRESH_CEILING = 3000
REFRESH_WAIT = 300
LEASE = 1800
_LOCKS = {name: threading.Lock() for name in READ_JOBS}
_CAPACITY = threading.BoundedSemaphore(2)
PT = ZoneInfo('America/Los_Angeles')


def utcnow():
    return datetime.now(timezone.utc)


def stamp(value):
    try:
        result = datetime.fromisoformat(value.replace('Z', '+00:00'))
        return result if result.tzinfo else None
    except (AttributeError, ValueError, TypeError):
        return None


# A finished run's journal write retries a lock this many times (each waits out the store's 30 s busy
# timeout, then FINISH_RETRY_SECONDS). On 2026-11-17 one lost "finished" write left trades marked running
# for hours: the watchdog paged "worker stuck" and deploy waited on a capture that had ended.
FINISH_ATTEMPTS = 8
FINISH_RETRY_SECONDS = 5


def update(name, *, run=None, attempts=1, **fields):
    # Telemetry must never prevent a read-only capture or terminate its timer.
    for attempt in range(1, attempts + 1):
        try:
            store = SQLiteStore()
            try:
                with store.db:
                    store.db.execute('BEGIN IMMEDIATE')
                    saved = store.get_preference(f'job:{name}', {})
                    if run is not None:
                        fields['history'] = [*saved.get('history', []), run][-50:]
                    store.set_preference(f'job:{name}', {**saved, **fields})
            finally:
                store.close()
            return
        except (sqlite3.Error, OSError) as exc:
            locked = isinstance(exc, sqlite3.OperationalError) and 'locked' in str(exc)
            if locked and attempt < attempts:
                time.sleep(FINISH_RETRY_SECONDS)
                continue
            logging.getLogger(__name__).warning('Job journal unavailable: %s',type(exc).__name__)
            return


def start_worker(name, worker, *, sleep=None):
    """Keep an escaping loop failure from permanently stopping a server collector."""
    def supervise():
        delay = 60
        while True:
            started = time.monotonic()
            try:
                worker()
                return
            except Exception as exc:
                # Print the stack without exception text or chained ESPN response bodies.
                logging.getLogger(__name__).error('Server worker %s failed: %s', name, type(exc).__name__)
                traceback.print_tb(exc.__traceback__)
                if time.monotonic()-started >= 900:
                    delay = 60
                now = utcnow()
                update(name, worker_error=type(exc).__name__, worker_failed_at=now.isoformat(),
                       worker_restart_at=(now+timedelta(seconds=delay)).isoformat())
            (sleep or time.sleep)(delay)
            delay = min(delay*2, 900)
    thread = threading.Thread(target=supervise, name=name, daemon=True)
    thread.start()
    return thread


# A sensitive key drops everything after it: quoting and multiword header values vary too much to trim.
_SCRUB = ((re.compile(r'(?i)\b(espn_s2|swid|cookie|set-cookie|authorization|x-fantasy-filter|headers?)\b.*'), r'\1 <redacted>'),
          (re.compile(r'https?://\S+'), '<url>'),
          (re.compile(r'[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}'), '<id>'),
          (re.compile(r'[A-Za-z0-9%+/=_-]{40,}'), '<redacted>'))


def scrub(text):
    """One short line with URLs, cookies, headers and long tokens removed."""
    text = ' '.join(str(text).split())
    for pattern, replacement in _SCRUB:
        text = pattern.sub(replacement, text)
    return text[:160]


def failure_reason(exc):
    text = scrub(exc)
    return f'{type(exc).__name__}: {text}' if text else type(exc).__name__


def tracked(name):
    def decorate(fn):
        @wraps(fn)
        def run(*args, **kwargs):
            if not _LOCKS[name].acquire(blocking=False):
                return None
            try:
                started = utcnow().isoformat()
                update(name, last_run=started, result='Running', reason=None, running=True)
                try:
                    result = fn(*args, **kwargs)
                except Exception as exc:
                    finished = utcnow().isoformat()
                    reason = failure_reason(exc)
                    update(name, result='Failed', reason=reason, running=False, finished_at=finished,
                           run={'started':started, 'finished':finished, 'result':'Failed', 'reason':reason},
                           attempts=FINISH_ATTEMPTS)
                    raise
                failed = isinstance(result, dict) and bool(result.get('error'))
                status = capture_status(name) if result is None else {}
                if result is None:
                    failed = bool(status.get('error'))
                reason = None
                if failed:
                    error = status.get('error') or result.get('error')
                    reason = scrub(error) if isinstance(error, str) and error.strip() else 'Capture unavailable'
                elif result is None:
                    reason = 'throttled' if recent(status.get('last_attempt')) else 'No capture produced'
                finished = utcnow().isoformat()
                state = 'Failed' if failed else 'Done' if result is not None else 'Skipped'
                update(name, result=state, reason=reason, running=False, finished_at=finished,
                       run={'started':started, 'finished':finished, 'result':state, 'reason':reason},
                       attempts=FINISH_ATTEMPTS)
                return result
            finally:
                _LOCKS[name].release()
        return run
    return decorate


def recent(value, hours=24):
    when = stamp(value) if isinstance(value, str) else None
    return bool(when and utcnow()-when < timedelta(hours=hours))


def capture_failed(name):
    return bool(capture_status(name).get('error'))


def capture_status(name):
    """The capture's own saved status (error, last_attempt); empty when unavailable."""
    try:
        store = SQLiteStore()
        try:
            accounts = store.db.execute('SELECT id,season FROM accounts').fetchall()
            if len(accounts) != 1:
                return {}
            aid, year = accounts[0]
            keys = {'simulation':f'simulation_status:{aid}:{year}', 'trades':f'trades_status:{aid}:{year}',
                    'season':f'season_status:{aid}:{year}', 'lab':'lab_status'}
            status = store.get_preference(keys.get(name,''),{})
            return status if isinstance(status, dict) else {}
        finally:
            store.close()
    except (sqlite3.Error, OSError) as exc:
        logging.getLogger(__name__).warning('Job status unavailable: %s',type(exc).__name__)
        return {}


def next_run(name, delay):
    update(name, next_run=(utcnow()+timedelta(seconds=delay)).isoformat())


def fresh_until(store, name, captured_at, *, floor=900, grace=300):
    """A capture stays fresh `floor` seconds, or until its worker's scheduled refresh is overdue.

    Pre-game read cadence is hourly, so a flat floor alone reads as stale between runs.
    """
    until = captured_at+timedelta(seconds=floor)
    scheduled = stamp(store.get_preference(f'job:{name}', {}).get('next_run'))
    return scheduled+timedelta(seconds=grace) if scheduled and scheduled > until else until


# Loopback plus this Mac's tailnet names; the server itself binds loopback only.
TRUSTED_HOSTS = ('localhost', '127.0.0.1', '::1', 'lab.example.ts.net',
                 'mini', 'courtside.example.ts.net')


def same_origin(origin, host):
    try:
        parsed = urlsplit(origin or '')
        return parsed.scheme in ('http', 'https') and parsed.netloc == host and parsed.hostname in TRUSTED_HOSTS and parsed.username is None and parsed.password is None
    except ValueError:
        return False


@tracked('refresh')
def hard_refresh(*, wait=REFRESH_WAIT, sleep=time.sleep):
    from espn.reads import refreshed
    steps = {}
    with refreshed():
        for step in REFRESH_STEPS:
            update('refresh', step=step, steps=steps)
            # A worker capture already under way would turn this step into a skip; let it finish.
            for _ in range(wait):
                if not _LOCKS[step].locked():
                    break
                sleep(1)
            started = utcnow()
            try:
                runner(step)
            except Exception:
                pass  # The step's own journal holds the scrubbed reason.
            store = SQLiteStore()
            try:
                saved = store.get_preference(f'job:{step}', {})
            finally:
                store.close()
            ran = stamp(saved.get('last_run')) and stamp(saved['last_run']) >= started
            steps[step] = saved.get('result', 'Unverified') if ran else 'Skipped'
    update('refresh', step=None, steps=steps)
    missed = [f'{step} {result.lower()}' for step, result in steps.items() if result != 'Done']
    return {'steps': steps, 'error': ', '.join(missed) if missed else None}


def runner(name):
    if name == 'refresh':
        return hard_refresh()
    module = importlib.import_module(f'.{name}', __package__)
    return module.run_once(force=True) if name in ('trades', 'season', 'simulation') else module.run_once()


def submit(store, name, *, now=None, start=None):
    """At most two daemon jobs, one per kind, with durable cooldown and crash lease."""
    now = now or utcnow()
    if name not in READ_JOBS:
        return 400, {'error':'Unknown read-only job'}
    if len(store.db.execute('SELECT id FROM accounts').fetchall()) != 1:
        return 409, {'error':'One connected account required'}
    if name == 'refresh':
        from espn.reads import gateway
        if gateway().stats()['requests'] >= REFRESH_CEILING:
            return 429, {'error':'ESPN read budget too low for a hard refresh today'}
    if not _CAPACITY.acquire(blocking=False):
        return 429, {'error':'Refresh capacity busy'}
    key = f'job_request:{name}'
    accepted = False
    token = now.isoformat()
    try:
        with store.db:
            store.db.execute('BEGIN IMMEDIATE')
            state = store.get_preference(key, {})
            if any(stamp(state.get(k)) and stamp(state[k]) > now for k in ('lease_until', 'cooldown_until')):
                return 409, {'error':'Refresh cooling down', 'retry_at':max(state.get('lease_until') or '', state.get('cooldown_until') or '')}
            state = {'token':token, 'requested_at':token, 'lease_until':(now+timedelta(seconds=LEASE)).isoformat(),
                     'cooldown_until':(now+timedelta(seconds=COOLDOWN)).isoformat()}
            store.set_preference(key, state)
        def execute():
            try:
                result = runner(name)
                if result is None and not _LOCKS[name].locked():
                    local = SQLiteStore()
                    try:
                        last = local.get_preference(f'job:{name}',{}).get('last_run')
                    finally:
                        local.close()
                    if not stamp(last) or stamp(last) < now:
                        update(name,last_run=token,result='Skipped',reason='Capture lane busy',running=False)
            except Exception:
                # Journals contain only exception types, never ESPN response text.
                pass
            finally:
                try:
                    local = SQLiteStore()
                    try:
                        with local.db:
                            local.db.execute('BEGIN IMMEDIATE')
                            current = local.get_preference(key, {})
                            if current.get('token') == token:
                                local.set_preference(key, {**current, 'lease_until':None})
                    finally:
                        local.close()
                finally:
                    _CAPACITY.release()
        try:
            if start is None:
                threading.Thread(target=execute, name=f'manual-{name}', daemon=True).start()
            else:
                start(execute)
        except Exception:
            store.set_preference(key, {**state, 'lease_until':None, 'cooldown_until':None})
            raise
        accepted = True
        return 202, {'state':'Queued', 'job':name, 'requested_at':token}
    finally:
        if not accepted:
            _CAPACITY.release()


def scheduled_time(spec, now):
    """Next calendar occurrence; interval timers have no public launchd due timestamp."""
    entries = spec.get('StartCalendarInterval', [])
    if isinstance(entries, dict):
        entries = [entries]
    result = []
    local = now.astimezone(PT)
    for offset in range(8):
        day = (local+timedelta(days=offset)).date()
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            if 'Weekday' in entry and entry['Weekday'] % 7 != (day.weekday()+1) % 7:
                continue
            hours = [entry['Hour']] if 'Hour' in entry else range(24)
            minutes = [entry['Minute']] if 'Minute' in entry else range(60)
            for hour in hours:
                for minute in minutes:
                    due = datetime(day.year,day.month,day.day,hour,minute,tzinfo=PT)
                    if due > now:
                        result.append(due)
    return min(result).isoformat() if result else None


def launch_status(name, now, *, agents=None, inspect=None, watchdog_execution=None):
    agents = agents or Path.home()/'Library/LaunchAgents'
    label = f'local.fantasy-lab-{name}'
    path = agents/f'{label}.plist'
    row = {'name':name,'kind':'launchd','read_only':False,'last_run':None,'result':'Unverified','next_run':None}
    try:
        spec = plistlib.loads(path.read_bytes())
        if spec.get('Label') != label:
            return row
        row.update(next_run=scheduled_time(spec,now), interval_seconds=spec.get('StartInterval'))
        log = Path(spec.get('StandardOutPath', ''))
        if log.is_file():
            row.update(last_run=datetime.fromtimestamp(log.stat().st_mtime,timezone.utc).isoformat(),
                       last_run_basis='Last log activity; process start unverified')
        inspect = inspect or (lambda label: subprocess.run(['launchctl','print',f'gui/{os.getuid()}/{label}'], capture_output=True,text=True,timeout=2))
        process = inspect(label)
        if process.returncode:
            return {**row,'result':'Unloaded','next_run':None}
        import re
        state = re.search(r'^\s*state = ([^\n]+)',process.stdout,re.M)
        exit_code = re.search(r'^\s*last exit code = (-?\d+)',process.stdout,re.M)
        row.update(result='Running' if state and state[1]=='running' else 'Done' if exit_code and exit_code[1]=='0' else 'Failed' if exit_code else 'Idle',
                   reason='Last launchd exit status; last run time unverified')
        if name == 'watchdog' and row['result'] == 'Failed' and exit_code[1] == '1':
            completed = watchdog_execution or {}
            runs = re.search(r'^\s*runs = (\d+)', process.stdout, re.M)
            start, end = stamp(completed.get('started_at')), stamp(completed.get('finished_at'))
            if (runs and completed.get('launchd_runs') == int(runs[1]) and completed.get('state') == 'complete'
                    and completed.get('alerts_count', 0) > 0 and start and end and start <= end <= now):
                row.update(result='Alerts', last_run=completed['finished_at'], last_run_basis='Verified watchdog completion',
                           reason=f"Watchdog completed with {completed['alerts_count']} alert(s)",
                           notification_errors=completed.get('notification_errors', []))
        return row
    except (OSError,ValueError,TypeError,ExpatError,plistlib.InvalidFileException,subprocess.SubprocessError):
        return row


def report(store, *, now=None, launch=None):
    from .deploy import read_state
    from . import roster_refresh
    now = now or utcnow()
    accounts = store.db.execute('SELECT id,season FROM accounts').fetchall()
    account = dict(zip(('id','season'),accounts[0])) if len(accounts)==1 else None
    rows = []
    for name in READ_JOBS:
        saved = store.get_preference(f'job:{name}',{})
        request = store.get_preference(f'job_request:{name}',{})
        running = saved.get('running') and stamp(saved.get('last_run')) and now-stamp(saved['last_run']) < timedelta(seconds=LEASE)
        rows.append({'name':name,'kind':'server','read_only':True,**saved,
                     'result':saved.get('result','Unverified') if not saved.get('running') or running else 'Interrupted',
                     'busy':bool(running or stamp(request.get('lease_until')) and stamp(request['lease_until'])>now),
                     'retry_at':request.get('cooldown_until'), 'history':saved.get('history', [])})
    for name in LAUNCH_JOBS:
        rows.append(launch(name, now) if launch else launch_status(name, now,
            watchdog_execution=store.get_preference('watchdog_execution', {}) if name == 'watchdog' else None))
    queue = {name:roster_refresh.status(store,account,name) for name in roster_refresh.KINDS} if account else {}
    for row in rows:
        if queue.get(row['name'],{}).get('pending'):
            row['event_pending'] = True
    return {'as_of':now.isoformat(),'deployment':read_state(),'jobs':rows,'roster_event':{'jobs':queue,'cooldown_seconds':roster_refresh.COOLDOWN,
            'max_attempts':roster_refresh.MAX_ATTEMPTS,'enabled':True},'connected':account is not None}
