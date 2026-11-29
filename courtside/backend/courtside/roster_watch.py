"""Server-only roster polling and durable read-job backlog. No ESPN writes or LLMs."""
import hashlib
import json
import logging
import time
from datetime import timedelta, timezone

from espn.espn_client import EspnClient
from espn.reads import auth_scope, gateway
from . import jobs, roster_refresh, roster_versions
from .storage import SQLiteStore

# Leave room for capture time and the browser's one-minute saved-feed poll.
POLL_SECONDS = 240
# While the app is open (its one-minute /api/roster-sync poll), a move made on ESPN's site shows
# within about a minute: at most three extra league reads per four minutes, only while viewed.
VIEWING_POLL_SECONDS = 60
VIEWING_GRACE = 120
_viewed_at = None
TICK_SECONDS = 5
# Trades and Season stay on roster_refresh's membership queue (scheduled by observe
# below): it owns their spacing and retry backoff, and a forced manual submit
# would bypass both.
ORDER = ('simulation', 'radar', 'lab', 'breakouts')


def key(account):
    return f"roster_watch:{account['id']}:{account['season']}"


def fingerprint(payload):
    """Membership only: lineup moves and live scores must not trigger six captures."""
    teams = payload.get('teams')
    if not isinstance(teams, list) or not teams:
        raise ValueError('Missing league rosters')
    members = {}
    for team in teams:
        entries = team['roster']['entries']
        members[str(team['id'])] = sorted(int(e['playerId']) for e in entries)
    return hashlib.sha256(json.dumps(members, sort_keys=True).encode()).hexdigest()


def check_key(account):
    # autopilot_live.py writes this key inline: it may not import this module (pinned closure).
    return f"roster_check:{account['id']}:{account['season']}"


def request_check(store, account, now):
    """A roster move just verified (`courtside swap`, autopilot): read membership on the next
    five-second tick instead of up to four minutes later. One league read per request, under the
    shared gateway's budget and breaker; a detected change queues Radar and the other captures."""
    store.set_preference(check_key(account), now.astimezone(timezone.utc).isoformat())


def viewed(now):
    """The roster-sync route marks the app open; in-process only, nothing is written."""
    global _viewed_at
    _viewed_at = now


def viewing(now):
    """The app was open within VIEWING_GRACE (in-process; the server's own workers only)."""
    return bool(_viewed_at and now - _viewed_at <= timedelta(seconds=VIEWING_GRACE))


def due(state, now):
    """POLL_SECONDS normally, VIEWING_POLL_SECONDS while someone has the app open."""
    after = jobs.stamp(state.get('next_check'))
    if after and viewing(now):
        after -= timedelta(seconds=POLL_SECONDS - VIEWING_POLL_SECONDS)
    return not after or now >= after


def radar_behind(store, account, payload, state):
    """Radar's saved roster for our team differs from ESPN's and no recapture is queued for it.

    Covers a capture that raced the change (it read the old roster after the change was observed).
    Requeued once per membership version, so a persistent difference cannot loop captures."""
    from . import radar
    saved = store.get_preference(radar.key(account), {})
    if not saved.get('our_team') or state.get('radar_requeued') == state.get('version'):
        return False
    if state.get('jobs', {}).get('radar', {}).get('state') in ('pending', 'submitted', 'failed'):
        return False
    ours = next((t for t in payload['teams'] if str(t['id']) == str(saved['our_team'])), None)
    if ours is None:
        return False
    live = sorted(int(e['playerId']) for e in ours['roster']['entries'])
    from .pending_moves import espn_ids
    return live != espn_ids(saved)  # Pending next-day swaps are not on ESPN's current roster yet.


def check(store, account, *, now=None, client=None):
    now = now or jobs.utcnow()
    state = store.get_preference(key(account), {})
    requested = store.get_preference(check_key(account))
    asked = requested is not None and requested != state.get('requested')
    if not asked and not due(state, now):
        return False
    # Persist the attempt before IO so failures cannot turn the five-second queue
    # drain into an ESPN retry loop. This uses the normal (non-critical) budget.
    state.update(next_check=(now+timedelta(seconds=POLL_SECONDS)).isoformat(), requested=requested)
    store.set_preference(key(account), state)
    client = client or EspnClient(account['espn_s2'], account['swid'], account['league_id'], account['season'])
    try:
        # The workers' shared snapshot, reread and stored: one read serves this check and them.
        payload = client.get_league(['mTeam', 'mRoster', 'mSettings'], refresh=True)
        version = fingerprint(payload)
        changed = version != state.get('version')
        if changed:
            # Discard cached day rosters and player ownership before queued reads.
            # Invalidation is local only; the gateway still budgets every GET.
            gateway().invalidate(auth_scope(client._headers()['Cookie']), keep_permanent=True)
            roster_versions.observe(store, account, payload, now)
            state.update(version=version, changed_at=now.isoformat(), jobs={
                name: {'state': 'pending'} for name in ORDER})
        elif radar_behind(store, account, payload, state):
            state.setdefault('jobs', {})['radar'] = {'state': 'pending'}
            state.update(radar_requeued=version, changed_at=now.isoformat())
        state.update(checked_at=now.isoformat(), error=None)
        store.set_preference(key(account), state)
        return changed
    except Exception as exc:
        state['error'] = f'ESPN roster check failed ({type(exc).__name__}); retained captures may be stale.'
        store.set_preference(key(account), state)
        raise


def drain(store, account, *, now=None, start=None):
    """Keep 429/cooldown/lane-busy work pending, including across server restarts."""
    now = now or jobs.utcnow()
    state = store.get_preference(key(account), {})
    for name, entry in state.get('jobs', {}).items():
        if entry['state'] in ('submitted', 'failed'):
            request = store.get_preference(f'job_request:{name}', {})
            lease = jobs.stamp(request.get('lease_until'))
            if lease and lease > now:
                continue
            saved = store.get_preference(f'job:{name}', {})
            ran = jobs.stamp(saved.get('last_run'))
            if ran and ran >= jobs.stamp(entry['submitted_at']) and saved.get('result') == 'Done':
                entry.update(state='complete', completed_at=saved['finished_at'])
            elif entry['state'] == 'failed':
                continue
            else:
                failures = entry.get('failures', 0) + (saved.get('result') == 'Failed')
                entry.update(state='failed' if failures >= 3 else 'pending', failures=failures)
        if entry['state'] == 'pending':
            code, response = jobs.submit(store, name, now=now, start=start)
            if code == 202:
                entry.update(state='submitted', submitted_at=response['requested_at'])
            elif code == 429:
                break
    store.set_preference(key(account), state)
    return state


def planned_ids(saved):
    """The roster a Radar snapshot (and every plan built from it) was captured for."""
    cards = saved.get('roster_review')
    return sorted(int(c['id']) for c in cards) if cards else None


def snapshot_ids(store, as_of):
    """planned_ids of Radar's saved snapshot, only while it is still the capture `as_of` was built on."""
    rows = store.db.execute('SELECT id,season FROM accounts').fetchall()
    if len(rows) != 1 or not as_of:
        return None
    from . import radar
    saved = store.get_preference(radar.key(dict(zip(('id', 'season'), rows[0]))), {})
    return planned_ids(saved) if saved.get('as_of') == as_of else None


def latest_ids(store, account):
    """Our team's freshest observed membership (this watcher's last league read), or None."""
    from . import radar
    team = store.get_preference(radar.key(account), {}).get('our_team')
    ids = roster_versions.current(store, account['id'], account['season']).get('teams', {}).get(str(team))
    return sorted(int(i) for i in ids) if team is not None and ids is not None else None


def report(store):
    rows = store.db.execute('SELECT id,season FROM accounts').fetchall()
    if len(rows) != 1:
        return {}
    account = dict(zip(('id', 'season'), rows[0]))
    state = store.get_preference(key(account), {})
    entries = state.get('jobs', {})
    queued = {kind: roster_refresh.status(store, account, kind) for kind in roster_refresh.KINDS}
    return {'as_of': state.get('checked_at'), 'fresh_until': state.get('next_check'),
            'changed_at': state.get('changed_at'), 'error': state.get('error'),
            'pending': [name for name, entry in entries.items() if entry['state'] in ('pending', 'submitted')]
                       + [kind for kind, job in queued.items() if job['pending']],
            'failed': [name for name, entry in entries.items() if entry['state'] == 'failed']
                      + [kind for kind, job in queued.items() if job.get('state') == 'failed'],
            'roster_ids': latest_ids(store, account), 'read_only': True}


def annotate(store, result, name):
    """A scheduled fresh_until cannot hide a detected roster refresh in progress."""
    sync = report(store)
    if name in sync.get('pending', []) or name in sync.get('failed', []):
        return {**result, 'stale': True, 'stale_reason': 'Roster changed; refresh pending or failed.'}
    return result


def tick():
    store = SQLiteStore()
    try:
        if len(store.db.execute('SELECT id FROM accounts').fetchall()) != 1:
            return
        account = store.get_account()
        try:
            check(store, account)
        finally:
            drain(store, account)
    finally:
        store.close()


def worker():
    while True:
        try:
            tick()
        except Exception as exc:
            logging.getLogger(__name__).warning('Roster watcher: %s', type(exc).__name__)
        time.sleep(TICK_SECONDS)
