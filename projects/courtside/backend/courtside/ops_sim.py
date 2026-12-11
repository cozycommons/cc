"""Offline operations replay. Real lineup/notification jobs, simulated external IO.

This module is CLI-only. Never import it from a server worker or a scheduled script.
"""
import copy
import fcntl
import json
import plistlib
import random
import re
import socket
import tempfile
import time
from contextlib import ExitStack, contextmanager
from datetime import date, datetime, timedelta
from pathlib import Path
from unittest.mock import patch
from zoneinfo import ZoneInfo

from espn.espn_client import EspnAuthError, EspnError
from . import autopilot, autopilot_live, bench_audit, cli, injury_feed, lost_starts, out_starter, rest_risk, watchdog
from .storage import SQLiteStore

ROOT = Path(__file__).resolve().parents[2]
FIXTURES = ROOT / 'tests/fixtures/ops_sim'
PT = ZoneInfo('America/Los_Angeles')
ACCOUNT = dict(id='sim', label='sim', league_id=1, season=2027, swid='{SIM}', espn_s2='fake')


def stamp(value):
    return datetime.fromisoformat(value.replace('Z', '+00:00'))


def calendar(day, job):
    """Read the actual calendar and shell startup delay, without executing a shell."""
    spec = plistlib.loads((ROOT / f'deploy/launchd/local.fantasy-lab-{job}.plist').read_bytes())
    midnight = datetime.combine(date.fromisoformat(day), datetime.min.time(), PT)
    delay = re.search(r'\bsleep (\d+)', ' '.join(spec['ProgramArguments']))
    offset = timedelta(seconds=int(delay[1]) if delay else 0)
    if 'StartInterval' in spec:
        return [midnight + timedelta(seconds=n) for n in range(0, 86400, spec['StartInterval'])]
    slots = spec['StartCalendarInterval']
    slots = slots if isinstance(slots, list) else [slots]
    return sorted(midnight.replace(hour=s['Hour'], minute=s.get('Minute', 0)) + offset for s in slots
                  if 'Weekday' not in s or s['Weekday'] % 7 == (midnight.weekday()+1) % 7)


class FakeEspn:
    """Four-minute cached reads; fresh_reads bypasses it. Writes lock at each tip."""
    def __init__(self, scenario, clock):
        self.scenario, self.clock = scenario, clock
        self.players = copy.deepcopy(scenario['roster'])
        self.posts, self.cache, self.cached_at = [], None, None
        self.pool = copy.deepcopy(scenario.get("pool", []))
        self.used = scenario.get("used", 0)
        self.read_fresh = False
        self.read_errors, self.post_errors = [], []
        self.crash_after_post = 0
        self.before_read = None

    @contextmanager
    def fresh_reads(self):
        old, self.read_fresh = self.read_fresh, True
        try:
            yield
        finally:
            self.read_fresh = old

    def entry(self, p):
        player = dict(id=p['id'], fullName=f"Player {p['id']}", proTeamId=p['team'],
                      defaultPositionId=1, droppable=True, eligibleSlots=p['eligible'],
                      injuryStatus=p.get('injury', 'ACTIVE'),
                      stats=self.stats(p))
        return dict(id=p['id'], playerId=p['id'], lineupSlotId=p.get('slot', 12),
                    acquisitionType='ADD' if p.get('acquired') else 'DRAFT',
                    acquisitionDate=p.get('acquired', 1750000000000),
                    status=p.get('status', 'FREEAGENT'), onTeamId=0,
                    player=player, playerPoolEntry={'player': player, 'onTeamId': 1, 'status': 'ONTEAM'})

    @staticmethod
    def stats(p):
        """`projection` is ESPN's season projection average (null: none); `espn_day` its day projection."""
        stats = [] if p.get('projection', 20) is None else [
            dict(seasonId=2027, statSourceId=1, statSplitTypeId=0, appliedAverage=p.get('projection', 20))]
        if p.get('espn_day') is not None:
            stats.append(dict(seasonId=2027, statSourceId=1, statSplitTypeId=5, scoringPeriodId=1,
                              appliedTotal=p['espn_day']))
        return stats

    def payload(self):
        entries = [self.entry(p) for p in self.players]
        return dict(id=1, seasonId=2027, scoringPeriodId=1,
                    status={'currentScoringPeriod': 1, 'firstScoringPeriod': 1, 'currentMatchupPeriod': 1},
                    settings={'rosterSettings': {'lineupSlotCounts': self.scenario['counts'],
                              'rosterLocktimeType': 'FIRSTGAME_SCORINGPERIOD'},
                              'acquisitionSettings': {'matchupAcquisitionLimit': 7},
                              'scheduleSettings': {'matchupPeriods': {'1': [1]}},
                              'scoringSettings': {'scoringType': 'H2H_POINTS', 'scoringItems': [{'statId': 0, 'points': 1}]}},
                    teams=[dict(id=1, owners=['{SIM}'], roster={'entries': entries},
                                transactionCounter={'matchupAcquisitionTotals': {'1': self.used}})],
                    proGamesByScoringPeriod={'1': [dict(homeProTeamId=int(team), date=int(stamp(tip).timestamp()*1000))
                                                  for team, tip in self.scenario['tips'].items()]})

    def get_league(self, views, scoring_period_id=None):
        if self.before_read:
            callback, self.before_read = self.before_read, None
            callback()
        if self.read_errors:
            raise self.read_errors.pop(0)
        if self.read_fresh or self.cache is None or self.clock[0] - self.cached_at >= timedelta(minutes=4):
            self.cache, self.cached_at = self.payload(), self.clock[0]
        return copy.deepcopy(self.cache)

    def get_available_players(self, limit=100, offset=0, ids=None):
        # FIRSTGAME_SCORINGPERIOD: ESPN marks every free agent rosterLocked from the day's first tip.
        locked = self.clock[0] >= min(map(stamp, self.scenario['tips'].values()))
        return [{**{k: v for k, v in self.entry(p).items() if k != 'playerPoolEntry'}, 'rosterLocked': locked}
                for p in self.pool if not ids or p['id'] in ids][offset:offset+limit]

    def get_activity(self, **kwargs):
        return []

    def _fetch_league_players(self, players_filter):
        return []

    def post_free_agent_swap(self, member, team, period, add_id, drop_id):
        assert self.clock[0] < min(map(stamp, self.scenario['tips'].values())), 'transaction after lock'
        if drop_id is not None:
            self.players.remove(next(p for p in self.players if p['id'] == drop_id))
        if add_id is not None:
            assert self.used < 7, 'acquisition cap exceeded'
            p = next(p for p in self.pool if p['id'] == add_id)
            self.pool.remove(p)
            self.players.append({**p, 'slot': 12, 'acquired': self.clock[0].timestamp()*1000})
            self.used += 1
        self.posts.append(dict(at=self.clock[0].isoformat(), add=add_id, drop=drop_id))
        if self.crash_after_post:
            self.crash_after_post -= 1
            if not self.crash_after_post:
                raise OSError('simulated death after accepted POST')
        return {'status': 'EXECUTED'}

    def post_lineup_transaction(self, member=None, team=None, period=None, items=None, **kwargs):
        kwargs['items'] = items if items is not None else kwargs['items']
        if self.post_errors:
            raise self.post_errors.pop(0)
        by_id = {p['id']: p for p in self.players}
        for item in kwargs['items']:
            p = by_id[item['playerId']]
            tip = self.scenario['tips'].get(str(p['team']))
            assert not tip or self.clock[0] < stamp(tip), 'transaction after lock'
            assert item['toLineupSlotId'] != 13 or p.get('injury') == 'OUT', 'non-OUT into IR'
        self.posts.append({'at': self.clock[0].isoformat(), **kwargs})
        for item in kwargs['items']:
            by_id[item['playerId']]['slot'] = item['toLineupSlotId']
        if self.crash_after_post:
            self.crash_after_post -= 1
            if not self.crash_after_post:
                raise OSError('simulated death after accepted POST')
        return {'status': 'EXECUTED'}


@contextmanager
def isolated():
    """Block socket creation and real clients before any simulated entry point runs."""
    def forbidden(*a, **kw):
        raise AssertionError('ops-sim attempted real network/client construction')
    with tempfile.TemporaryDirectory(prefix='courtside-ops-') as root, ExitStack() as stack:
        stack.enter_context(patch.dict('os.environ', COURTSIDE_DATA_DIR=root))
        stack.enter_context(patch.object(socket, 'socket', forbidden))
        stack.enter_context(patch('urllib.request.urlopen', forbidden))
        stack.enter_context(patch('espn.espn_client.EspnClient.__init__', forbidden))
        yield Path(root)


def run(scenario, *, _store=None):
    """Replay one day. Report losses rather than asserting outages cannot lose starts."""
    if 'days' in scenario:
        return run_week(scenario)
    day = scenario['day']
    clock = [datetime.combine(date.fromisoformat(day), datetime.min.time(), PT)]
    client = FakeEspn(scenario, clock)
    events = sorted(copy.deepcopy(scenario.get('events', [])), key=lambda e: e['at'])
    pages, jobs, credited, failures = [], [], {}, []
    sleeps = [(stamp(e['at']), stamp(e['until'])) for e in events if e['kind'] == 'sleep']
    tips = {int(k): stamp(v) for k, v in scenario['tips'].items()}

    def games(d):
        slate = scenario.get('slates', {}).get(d.isoformat())
        source = {int(k): stamp(v) for k, v in slate.items()} if slate is not None else tips
        return {team: {'start': tip.isoformat(), 'state': 'pre' if clock[0] < tip else 'in'}
                for team, tip in source.items() if tip.astimezone(PT).date() == d}

    def push(title, text, **kwargs):
        ok = not any(e['kind'] == 'ntfy_down' and stamp(e['at']) <= clock[0] < stamp(e['until'])
                     for e in scenario.get('events', []))
        pages.append(dict(at=clock[0].isoformat(), title=title, text=text, delivered=ok))
        return ok

    held_locks = []

    def advance(when):
        for until, lock in list(held_locks):
            if until <= when:
                lock.close()
                held_locks.remove((until, lock))
        while events and stamp(events[0]['at']) <= when:
            event = events.pop(0)
            clock[0] = stamp(event['at'])
            kind = event['kind']
            if kind == 'injury':
                next(p for p in client.players if p['id'] == event['id'])['injury'] = event['status']
            elif kind == 'owner_slot':
                next(p for p in client.players if p['id'] == event['id'])['slot'] = event['slot']
            elif kind == 'owner_add':
                client.players.append(copy.deepcopy(event['player']))
            elif kind == 'crash_after_post':
                client.crash_after_post = event.get('post', 1)
            elif kind == 'counter':
                client.used = event['used']
            elif kind == 'owner_before_read':
                client.before_read = lambda e=event: client.players.append(copy.deepcopy(e['player']))
            elif kind == 'transaction_busy':
                # Hold the real shared transaction flock until the fake clock reaches its release.
                from .storage import data_dir
                lock = (data_dir() / 'transactions.lock').open('a+')
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                held_locks.append((stamp(event['until']), lock))
            elif kind in ('read_error', 'post_error'):
                error = EspnAuthError('simulated 401') if event.get('status') == 401 else EspnError('simulated failure', status=event.get('status', 503))
                (client.read_errors if kind == 'read_error' else client.post_errors).append(error)
            elif kind not in ('sleep', 'ntfy_down'):
                raise ValueError('Unsupported event: ' + kind)
        clock[0] = when

    with isolated() as root:
        store = _store or SQLiteStore(':memory:')
        store.set_preference(autopilot.CONFIG_KEY, scenario.get('config', {'rotating_spots': 0}))
        store.set_preference(f"simulation:{ACCOUNT['id']}", {'matchup_id': 1, 'season': 2027, 'date': day, 'through': scenario.get('through', day)})
        schedule = {(date.fromisoformat(day)+timedelta(days=i)).isoformat(): [] for i in range(180)}
        schedule.update({d: list(map(int, t)) for d, t in scenario.get('slates', {}).items()})
        schedule[day] = list(tips)
        store.db.execute('INSERT OR REPLACE INTO season_schedules VALUES(?,?,?,?)',
            (2027, clock[0].isoformat(), clock[0].isoformat(), json.dumps({'days': schedule})))
        store.db.commit()
        if scenario.get('rest_risk'):
            rest_risk.save(store.db, {'computed_at': clock[0].isoformat(), 'account_id': ACCOUNT['id'], 'season': 2027,
                                      'version': 'rest-risk-v2', 'players': [
                                          {'id': r['id'], 'date': day, 'night': r.get('night', 'second'),
                                           'p_sit': r['p_sit']} for r in scenario['rest_risk']]})
        if scenario.get('approve'):
            autopilot_live.approve_plan(store, dict(ACCOUNT), confirm=True, client=client,
                now=min(tips.values())-timedelta(hours=4), games_for_day=games)
        def radar(s):
            return {'date': day, 'as_of': clock[0].isoformat(), 'roster_review': [
                {**p, 'name': f"Player {p['id']}"} for p in client.players],
                'league_settings': {'rosterSettings': {'lineupSlotCounts': scenario['counts']}}}
        def lineup():
            return cli.run_auto_burst(store, dict(ACCOUNT), client=client, scoreboard=object(),
                                      games_for_day=games, clock=lambda: clock[0],
                                      sleep=lambda seconds: advance(clock[0]+timedelta(seconds=seconds)))
        earliest = min([stamp(e['at']) for e in events] + list(tips.values())) - timedelta(minutes=10)
        timeline = [(t, job) for job in ('auto-lineup', 'out-starter', 'watchdog', *(['autopilot'] if scenario.get('autopilot') else []))
                    for t in calendar(day, job) if earliest <= t <= max(tips.values())]
        # launchd coalesces missed runs into a single invocation on wake.
        for start, end in sleeps:
            missed = {job for t, job in timeline if start <= t < end}
            timeline = [(t, job) for t, job in timeline if not start <= t < end]
            timeline += [(end, job) for job in missed]
        if scenario.get('autopilot_times'):
            timeline = [(t, j) for t, j in timeline if j != 'autopilot']
            timeline += [(stamp(t), 'autopilot') for t in scenario['autopilot_times']]
        timeline += [(tip, 'tip') for tip in set(tips.values())]
        try:
            with patch.object(out_starter, 'load', radar), patch.object(out_starter, 'push', push), \
                    patch.object(injury_feed, 'capture', lambda *a, **kw: {'status': 'unavailable',
                        'players': {str(p['id']): p['injury_report'] for p in client.players if p.get('injury_report')}}):
                for when, job in sorted(set(timeline), key=lambda item: (item[0], item[1] != 'tip', item[1])):
                    if when < clock[0]:
                        # A burst already advanced time; do not rewind other scheduled jobs.
                        when = clock[0]
                    advance(when)
                    if job == 'tip':
                        for p in client.players:
                            if tips.get(p['team']) == when:
                                credited[p['id']] = copy.deepcopy(p)
                        continue
                    if job in scenario.get('disabled_jobs', []):
                        continue
                    if job == 'auto-lineup':
                        result = lineup()
                    elif job == 'autopilot':
                        def pilot(s, a):
                            return autopilot_live.run(s, a, client=client, now=clock[0], clock=lambda: clock[0],
                                games_for_day=games, scoreboard=object(), notifier=lambda text: push('Autopilot', text),
                                alert=lambda text: push('Autopilot halt', text),
                                sleep=lambda seconds: advance(clock[0]+timedelta(seconds=seconds)))
                        result = cli.autopilot_run(store, dict(ACCOUNT), run=pilot,
                            lineup=lambda *a, **kw: lineup() if not scenario.get('disable_after_move') else [])
                    elif job == 'out-starter':
                        result = out_starter.run(store, clock[0])
                        result['bench'] = bench_audit.run(store, clock[0], games_for_day=games, fix=lineup)
                    else:
                        result = watchdog.run_watchdog(store, now=clock[0], root=root,
                            notifier=lambda a: push('Watchdog', a['message']))
                    jobs.append({'at': clock[0].isoformat(), 'job': job, 'result': result})
        except AssertionError as exc:
            failures.append(str(exc))
        finally:
            for _, lock in held_locks:
                lock.close()
            lives = autopilot_live.free_lifecycle(store, ACCOUNT['id'])
            if _store is None:
                store.close()
    rows = [{**p, 'game': True, 'out': p.get('injury') == 'OUT', 'points': p.get('points', 20)}
            for p in credited.values()]
    losses = lost_starts.losses(rows, scenario['counts'], day)
    for loss in losses:
        tip = tips[loss['team']]
        if not any(p['delivered'] and stamp(p['at']) < tip and f"Player {loss['id']}" in p['text'] for p in pages):
            failures.append(f"unpaged loss: {loss['id']}")
        failures.append(f"lost lineup start: {loss['id']}")
    from .lost_start_empty import price
    pool = [{**p, 'name': f"Player {p['id']}", 'status': p.get('status', 'FREEAGENT')} for p in scenario.get('pool', [])]
    first = min(tips.values())
    context = ({day: list(tips)}, [(first-timedelta(hours=1), {'pool': pool, 'matchup_id': 1,
        'teams': [{'id': 1, 'used_matchup': scenario.get('used', 0), 'cap': 7}]})], [],
        {p['id']: [{'tip': tips[p['team']], 'stats': {'0': p['points']}}]
         for p in pool if 'points' in p and p['team'] in tips}, [{'stat_id': '0', 'points': 1}], [])
    empty = price(day, [{**p, 'tip': tips[p['team']].isoformat()} for p in rows], scenario['counts'], 1, context)
    decisions = [{'status': j['result'].get('status'), 'reason': j['result'].get('refusal') or j['result'].get('reason'),
                  'points_at_stake': empty['projection']} for j in jobs if j['job'] == 'autopilot'
                 and j['result'].get('status') in {'blocked', 'skip', 'free_move_blocked', 'free_move_owner_call', 'halted', 'busy'}]
    return {'day': day, 'date': day, 'owner_decisions': decisions, 'seed': scenario.get('seed'), 'losses': losses, 'empty': empty,
            'points': sum(p['points'] for p in losses), 'failures': failures,
            'pages': pages, 'transactions': client.posts, 'jobs': jobs,
            'roster': client.players, 'pool': client.pool, 'used': client.used, 'absences': lives,
            'coverage': 'lineup, bench audit, out-starter, watchdog, scheduled autopilot'}


def generated(seed):
    rng = random.Random(seed)
    if seed % 4 == 3:
        scenario = json.loads((FIXTURES / 'murray-turner-1113.json').read_text())
        scenario['seed'] = seed
        scenario['used'] = rng.randrange(8)
        news = datetime(2026, 11, 13, 15, rng.randrange(40, 56), tzinfo=PT)
        scenario['events'] = [{'at': news.isoformat(), 'kind': 'injury', 'id': 1, 'status': 'OUT'}]
        kind = rng.choice(['counter', 'crash_after_post', 'transaction_busy', 'owner_before_read', 'none'])
        if kind != 'none':
            event = {'at': (news+timedelta(seconds=1)).isoformat(), 'kind': kind}
            if kind == 'counter': event['used'] = rng.randrange(8)
            if kind == 'transaction_busy': event['until'] = (news+timedelta(minutes=rng.choice([1,2,5]))).isoformat()
            if kind == 'owner_before_read': event['player'] = dict(id=6,team=6,slot=12,eligible=[0,12],injury='ACTIVE',projection=20)
            scenario['events'].append(event)
        return scenario
    day = '2026-11-14'
    tip = datetime(2026, 11, 14, rng.choice([12, 16, 19]), rng.choice([0, 15, 30]), tzinfo=PT)
    news = tip - timedelta(minutes=rng.choice([6, 10, 20, 60]))
    events = [{'at': news.isoformat(), 'kind': 'injury', 'id': 1, 'status': 'OUT'}]
    if rng.choice([False, True]):
        events.append({'at': (news-timedelta(minutes=1)).isoformat(), 'kind': 'read_error',
                       'status': rng.choice([401, 409, 503])})
    if rng.choice([False, True]):
        events.append({'at': (news-timedelta(minutes=3)).isoformat(), 'kind': 'ntfy_down',
                       'until': (news+timedelta(minutes=2)).isoformat()})
    if rng.choice([False, True]):
        events.append({'at': (news-timedelta(minutes=5)).isoformat(), 'kind': 'sleep',
                       'until': (tip-timedelta(minutes=5)).isoformat()})
    return {'day': day, 'seed': seed, 'counts': {'0': 1, '12': 2, '13': 1},
            'tips': {'1': tip.isoformat(), '2': tip.isoformat()},
            'roster': [{'id': 1, 'team': 1, 'slot': 0, 'eligible': [0, 5, 11, 12, 13],
                        'injury': 'ACTIVE', 'projection': 30},
                       {'id': 2, 'team': 2, 'slot': 12, 'eligible': [0, 5, 11, 12],
                        'injury': 'ACTIVE', 'projection': 20}], 'events': events}


def shrink(scenario):
    """Deletion minimization preserves the same failure, not merely any failure."""
    best = copy.deepcopy(scenario)
    target = run(best)['failures']
    for event in list(best.get('events', [])):
        trial = copy.deepcopy(best)
        trial['events'].remove(event)
        if run(trial)['failures'] == target:
            best = trial
    return best


def sweep(n, output, *, seconds=120):
    output = Path(output)
    output.mkdir(parents=True, exist_ok=True)
    started = time.monotonic()
    failures = []
    completed = 0
    for seed in range(n):
        if time.monotonic()-started >= seconds:
            break
        scenario = generated(seed)
        result = run(scenario)
        completed += 1
        if result['failures']:
            minimal = shrink(scenario)
            path = output / f'seed-{seed}.json'
            path.write_text(json.dumps(minimal, indent=2)+'\n')
            failures.append({'seed': seed, 'fixture': str(path), 'failures': result['failures']})
    report = {'requested': n, 'completed': completed, 'seconds': round(time.monotonic()-started, 3),
              'failures': failures}
    (output / 'report.json').write_text(json.dumps(report, indent=2)+'\n')
    return report


def from_day(db, day):
    """Scrub saved pre-tip roster and schedule. Never substitute today's roster."""
    from .lost_start_empty import tables
    if 'lost_start_pretip' not in tables(db):
        raise ValueError('No saved pre-tip observations')
    observations = [json.loads(r[0]) for r in db.execute('SELECT payload FROM lost_start_pretip ORDER BY tip')]
    observations = [p for p in observations if p['date'] == day]
    if not observations:
        raise ValueError('No saved pre-tip observations for '+day)
    snapshot = observations[0]
    counts = snapshot.get('slot_counts')
    if not counts:
        raise ValueError('Observation lacks historical slot counts; replay would invent league settings')
    tips = {str(team): game['start'] for team, game in (snapshot.get('games') or {}).items()
            if game.get('start')}
    if not tips:
        raise ValueError('Observation lacks team-to-tip mapping; replay would invent lock times')
    roster = [{k: p[k] for k in ('id', 'team', 'slot', 'eligible', 'injury', 'projection') if k in p}
              for p in snapshot['roster']]
    return {'day': day, 'counts': counts, 'tips': tips, 'roster': roster, 'events': [],
            'source': {'date': day, 'observed_at': snapshot['observed_at']}}


def run_week(scenario):
    """Seven dated days share the real absence journal, acquisitions and roster."""
    days = scenario['days']
    if len(days) != 7 or date.fromisoformat(days[0]['day']).weekday() != 0:
        raise ValueError('A matchup replay must start Monday and contain seven days')
    if [d['day'] for d in days] != [(date.fromisoformat(days[0]['day'])+timedelta(days=i)).isoformat() for i in range(7)]:
        raise ValueError('Matchup days must be consecutive')
    scenario = {k: v for k, v in scenario.items() if k != 'days'}
    scenario.update(through=days[-1]['day'], slates={d['day']: d['tips'] for d in days})
    results = []
    with isolated():
        store = SQLiteStore(':memory:')
        try:
            state = {k: copy.deepcopy(scenario[k]) for k in ('roster', 'pool', 'used') if k in scenario}
            for day in days:
                result = run({**scenario, **state, **day}, _store=store)
                results.append(result)
                state = {k: result[k] for k in ('roster', 'pool', 'used')}
        finally:
            store.close()
    from .lost_start_empty import summarize
    return {'days': results, 'empty': summarize(results), 'failures': [f for r in results for f in r['failures']]}
