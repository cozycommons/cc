"""Synthetic ESPN fakes only: no network, credentials, live reads or live writes."""
import copy
import importlib.util
import json
import os
from contextlib import contextmanager
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import pytest

from courtside import autopilot, autopilot_live, cli, watchdog
from courtside.storage import SQLiteStore

SWID = '{OWNER}'
SEASON = 2027
NOW = datetime(2026, 11, 3, 15, tzinfo=timezone.utc)  # 07:00 PT, before the 16:00 PT first tip
ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    import socket
    def refuse(*args, **kwargs):
        raise AssertionError('Autopilot tests cannot access the network')
    monkeypatch.setattr(socket.socket, 'connect', refuse)
    monkeypatch.setattr('urllib.request.urlopen', refuse)
    monkeypatch.setattr(autopilot.subprocess, 'run', refuse)  # No real notifications either.


def player(pid, name, mean, *, injury='ACTIVE', eligible=(0, 12)):
    return {'id': pid, 'fullName': name, 'proTeamId': pid, 'defaultPositionId': 1,
            'eligibleSlots': list(eligible), 'injuryStatus': injury, 'droppable': True,
            'stats': [{'seasonId': SEASON, 'statSourceId': 1, 'statSplitTypeId': 0, 'appliedAverage': mean}]}


def tip(day, hour=0):
    return (datetime(2026, 11, 4, hour, tzinfo=timezone.utc) + timedelta(days=day)).isoformat()


# Day 0 has an empty starter slot the streamer fills; day 2 he replaces the fringe player.
PLAYING = [{1, 10}, {1, 2, 4}, {3, 10, 11}, set(), {1, 2}]


def games(day):
    index = (day - date(2026, 11, 3)).days
    teams = PLAYING[index] if 0 <= index < len(PLAYING) else set()
    return {team: {'start': tip(index), 'state': 'pre', 'event_id': str(index)} for team in teams}


class FakeClient:
    def __init__(self, *, apply_write=True, fail_post=None, pool=None):
        self.roster = {1: (player(1, 'Star', 50), 0), 2: (player(2, 'Solid', 30), 0),
                       3: (player(3, 'Fringe', 12), 12), 4: (player(4, 'Bench', 28), 12),
                       5: (player(5, 'Hurt', 45, injury='OUT', eligible=(0, 12, 13)), 13)}
        self.pool = pool or {10: (player(10, 'Streamer', 24), 'FREEAGENT'),
                             11: (player(11, 'FA Two', 22), 'FREEAGENT'),
                             12: (player(12, 'FA Three', 20), 'FREEAGENT'),
                             13: (player(13, 'Waiver Guy', 40), 'WAIVERS'),
                             14: (player(14, 'FA Four', 19), 'FREEAGENT')}
        self.apply_write, self.fail_post = apply_write, fail_post
        self.posts, self.reads, self.read_fresh = [], 0, False
        self.used, self.on_read, self.period = 1, None, 12
        self.locked, self.acquired, self.require_fresh = set(), {}, True
        self.pool_locked = False  # FIRSTGAME_SCORINGPERIOD: every free agent locks at the day's first tip.

    @contextmanager
    def fresh_reads(self):
        previous, self.read_fresh = self.read_fresh, True
        try:
            yield self
        finally:
            self.read_fresh = previous

    def get_league(self, views):
        assert self.read_fresh or not self.require_fresh, 'autopilot reads must bypass the cache'
        self.reads += 1
        if self.on_read:
            self.on_read(views, self)
        entries = [{'playerId': pid, 'lineupSlotId': slot, 'acquisitionType': 'ADD',
                    'acquisitionDate': self.acquired.get(pid, 1761000000000),
                    'playerPoolEntry': {'player': copy.deepcopy(p), 'onTeamId': 3, 'status': 'ONTEAM',
                                        'lineupLocked': pid in self.locked, 'rosterLocked': False}}
                   for pid, (p, slot) in self.roster.items()]
        return {'seasonId': SEASON, 'scoringPeriodId': self.period,
                'status': {'currentMatchupPeriod': 2, 'firstScoringPeriod': 1},
                'proGamesByScoringPeriod': {'12': [{'date': int(datetime.fromisoformat(tip(0)).timestamp() * 1000)}]},
                'settings': {'acquisitionSettings': {'matchupAcquisitionLimit': 7},
                             'rosterSettings': {'lineupSlotCounts': {'0': 2, '12': 2, '13': 1},
                                                'rosterLocktimeType': 'FIRSTGAME_SCORINGPERIOD'},
                             'scheduleSettings': {'matchupPeriods': {'1': list(range(5, 12)), '2': list(range(12, 17))}},
                             'scoringSettings': {'scoringType': 'H2H_POINTS',
                                                 'scoringItems': [{'statId': 0, 'points': 1}]}},
                'teams': [{'id': 3, 'owners': [SWID], 'roster': {'entries': entries},
                           'transactionCounter': {'matchupAcquisitionTotals': {'2': self.used}}}]}

    def get_activity(self, offset=0, limit=100):
        return []

    def _fetch_league_players(self, players_filter):
        return []

    def get_available_players(self, limit=100, offset=0, ids=None):
        assert self.read_fresh or not self.require_fresh
        self.reads += 1
        if offset:
            return []
        return [{'id': pid, 'player': copy.deepcopy(p), 'onTeamId': 0, 'status': status,
                 'rosterLocked': self.pool_locked} for pid, (p, status) in self.pool.items() if not ids or pid in ids]

    def post_free_agent_swap(self, member, team, period, add_id, drop_id):
        self.posts.append((member, team, period, add_id, drop_id))
        if self.fail_post:
            raise self.fail_post
        if self.apply_write:
            self.roster.pop(drop_id)
            self.roster[add_id] = (self.pool.pop(add_id)[0], 12)
        return {'status': 'EXECUTED'}


@pytest.fixture(autouse=True)
def free_lane_started(monkeypatch):
    # The lane starts by date; every test here runs with it on, as production does from 2026-11-10.
    monkeypatch.setattr(autopilot_live, 'FREE_MOVES_START', datetime(2026, 1, 1, tzinfo=timezone.utc))


# Guard values these tests are written against, independent of the live defaults.
FIXTURE = {'rotating_spots': 0, 'min_gain': 15.0, 'daily_cap': 1}


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path))
    monkeypatch.setattr(Path, 'home', classmethod(lambda cls: tmp_path))
    db = SQLiteStore()
    db.save_account({'id': 'acct', 'label': 'test', 'league_id': 1, 'season': SEASON,
                     'swid': SWID, 'espn_s2': 'secret-cookie'})
    db.set_preference(autopilot.CONFIG_KEY, FIXTURE)
    db.db.execute('INSERT INTO season_schedules VALUES(?,?,?,?)', (SEASON, NOW.isoformat(), NOW.isoformat(),
        json.dumps({'days': {(NOW.date()+timedelta(days=i)).isoformat(): [] for i in range(30)}})))
    db.db.commit()
    yield db
    db.close()


@pytest.fixture
def account(store):
    return store.get_account()


def run(store, account, client, *, now=NOW, sent=None, alerts=None):
    return autopilot_live.run(store, account, client=client, now=now, clock=lambda: now, games_for_day=games,
                              notifier=(sent if sent is not None else []).append,
                              alert=(alerts if alerts is not None else []).append, sleep=lambda seconds: None)


def seed_fa_history(store, *, bias=2.0, players=10, dates=3, start=201, projection=20.0):
    """Pregame FA snapshots plus settled box scores: realized = projection - bias."""
    from courtside import breakouts
    from courtside.saved_evidence import append
    breakouts.init(store)
    for d in range(dates):
        day = date(2026, 10, 28) + timedelta(days=d)
        captured = datetime(day.year, day.month, day.day, 14, tzinfo=timezone.utc)
        pool = [{'id': start + i, 'name': f'Past {i}', 'status': 'FREEAGENT', 'injury': 'ACTIVE',
                 'projection': projection} for i in range(players)]
        append(store.db, 'free_agent_snapshots', {'id': 'acct', 'season': SEASON}, captured.isoformat(),
               day.isoformat(), 1, {'scoring_date': day.isoformat(), 'matchup_id': 1, 'pool': pool})
        tipoff = captured + timedelta(hours=10)
        for row in pool:
            game = {'event_id': f'{day}-{row["id"]}', 'tipoff': tipoff.isoformat(),
                    'observed_at': (tipoff + timedelta(hours=4)).isoformat(), 'dnp': False,
                    'minutes': 30, 'fga': 10, 'three_pa': 3, 'fta': 2, 'stats': {'0': projection - bias}}
            store.db.execute('INSERT INTO breakout_games VALUES(?,?,?,?,?)',
                             ('acct', SEASON, row['id'], game['event_id'], json.dumps(game)))
    store.db.commit()


def live(store, bias=2.0):
    seed_fa_history(store, bias=bias)
    autopilot.update_config(store, NOW, mode='live')


# -- hold list -------------------------------------------------------------------

def card(pid, mean, **kw):
    return {'id': pid, 'name': f'P{pid}', 'team': pid, 'position': 1, 'eligible': [0, 12],
            'projection': mean, 'injury': 'ACTIVE', 'droppable': True, 'slot': 12,
            'lineup_locked': False, 'roster_locked': False, 'status': 'FREEAGENT', 'on_team': 0, **kw}


# The pre-rotation guard; rotating-spots-v1 has its own tests below.
# Scenarios here predate observed-v1 and stream-worth-v1 (no box lines or schedule for their free agents).
CFG = {**autopilot.DEFAULTS, **FIXTURE, 'pins': {'hold': [], 'droppable': []},
       'observed': 'off', 'stream_worth': 'off'}


def test_hold_list_rule_replacement_margin_injury_and_pins():
    pool = [card(10, 24), card(11, 22), card(12, 20), card(13, 60, status='WAIVERS'),
            card(14, 50, injury='OUT'), card(15, 18), card(16, 70, tier='drop')]
    roster = [card(1, 30, on_team=3), card(2, 23.5, on_team=3), card(3, 22, on_team=3),
              card(4, 40, injury='OUT', slot=13, on_team=3), card(5, None, on_team=3),
              card(6, 5, on_team=3, patient_hold=True), card(7, 10, on_team=3), card(8, 50, on_team=3)]
    result = autopilot.hold_list(roster, pool, shrink=1.0, cfg={**CFG, 'pins': {'hold': [7], 'droppable': [8]}},
                                 policy={'protected_players': []}, now=NOW)
    # Best three ACTIVE free agents only: waivers, injured and drop-tier players are not replacements.
    assert [p['id'] for p in result['replacement']['players']] == [10, 11, 12]
    assert result['replacement']['level'] == 21.34 and result['bar'] == 22.41
    assert result['holds'] == [1, 2, 4, 5, 6, 7] and result['droppable'] == [3, 8]
    reasons = {p['id']: p['reason'] for p in result['players']}
    assert 'keep in IR' in reasons[4] and reasons[5].startswith('Projection unavailable')
    assert reasons[7] == 'Owner pin: force hold.' and reasons[8] == 'Owner pin: force droppable.'
    assert 'Draft patience' in reasons[6] and 'below bar' in reasons[3]
    protected = autopilot.hold_list(roster, pool, shrink=1.0, cfg={**CFG, 'pins': {'hold': [], 'droppable': [8]}},
                                    policy={'protected_players': [{'id': 8, 'name': 'P8'}]}, now=NOW)
    assert 8 in protected['holds']  # Owner policy protection outranks a droppable pin.


@pytest.mark.parametrize('pool, shrink', [([card(10, 24), card(11, 22)], 1.0),
                                          ([card(10, 24), card(11, 22), card(12, 20)], float('nan'))])
def test_hold_list_fails_closed(pool, shrink):
    with pytest.raises(autopilot.HoldListUnavailable):
        autopilot.hold_list([card(1, 30)], pool, shrink=shrink, cfg=CFG, policy={}, now=NOW)


def test_hold_list_prices_replacement_after_the_roster_lock():
    # 2026-11-14 16:11 PT: the first tip locked every free agent and each run ended no_hold_list.
    pool = [card(10, 24, roster_locked=True), card(11, 22, roster_locked=True), card(12, 20, roster_locked=True)]
    result = autopilot.hold_list([card(1, 30), card(2, 10)], pool, shrink=1.0, cfg=CFG, policy={}, now=NOW)
    assert [p['id'] for p in result['replacement']['players']] == [10, 11, 12]
    assert result['holds'] == [1] and result['droppable'] == [2]


def test_run_after_the_roster_lock_keeps_its_hold_list_and_submits_nothing(store, account):
    seed_fa_history(store)
    client = FakeClient()
    client.pool_locked = True
    result = run(store, account, client)
    # Locked free agents still set the bar; the planner cannot add one today, so it holds.
    assert result['status'] == 'hold' and result.get('hold_list_seq')
    assert not client.posts


def test_hold_versions_append_only_with_diff(store, account):
    pool = [card(10, 24), card(11, 22), card(12, 20)]
    first = autopilot.hold_list([card(1, 30), card(2, 10)], pool, shrink=1.0, cfg=CFG, policy={}, now=NOW)
    saved = autopilot.save_hold_list(store, account, first, 'run-1')
    assert [p['id'] for p in saved['diff']['entered']] == [1] and saved['diff']['left'] == []
    second = autopilot.hold_list([card(2, 40), card(3, 30)], pool, shrink=1.0, cfg=CFG, policy={}, now=NOW)
    saved = autopilot.save_hold_list(store, account, second, 'run-2')
    assert [p['id'] for p in saved['diff']['entered']] == [2, 3]
    assert saved['diff']['left'] == [{'id': 1, 'name': 'P1', 'reason': 'No longer rostered.'}]
    assert autopilot.latest_diff(store, 'acct')['seq'] == saved['seq']
    autopilot.journal(store, 'acct', 'run', {'status': 'hold'}, NOW)
    for sql in ('UPDATE autopilot_hold_lists SET run_id=1', 'DELETE FROM autopilot_hold_lists',
                'UPDATE autopilot_journal SET kind=1', 'DELETE FROM autopilot_journal'):
        with pytest.raises(Exception, match='append only'):
            store.db.execute(sql)


# -- shadow and live runs --------------------------------------------------------

def test_default_shadow_run_journals_the_decision_without_writes(store, account):
    client, sent = FakeClient(), []
    result = run(store, account, client, sent=sent)
    assert result['mode'] == 'shadow' and result['status'] == 'shadow_swap', result['reason']
    assert client.posts == [] and store.list_swaps('acct') == []
    assert result['preview']['status'] == 'preview' and result['preview']['acquisitions']['verified']
    assert result['step']['add']['name'] == 'Streamer' and result['step']['drop']['name'] == 'Fringe'
    assert result['gain']['incremental'] >= FIXTURE['min_gain'] and result['gain']['pool_x08_step'] > 0
    gap = next(g for g in result['guards'] if g['name'] == 'fa_bias')
    assert not gap['ok'] and not gap['blocks'] and 'live would refuse' in gap['detail']
    assert result['fa_bias']['status'] == 'thin' and 'live would refuse' in result['reason']
    assert all(g['ok'] for g in result['guards'] if g['name'] != 'fa_bias')
    assert result['injury_feed'] == 'unavailable'  # Offline default rule.
    assert result['pundit']['status'] == 'unavailable' and result['pundit']['reason'] == 'pundit tables missing'
    assert len(sent) == 1 and sent[0].startswith('Shadow, no write: would add Streamer, drop Fringe')
    assert 'expected credited pts' in sent[0]
    holds = autopilot.latest_hold_list(store, 'acct')
    assert holds['run_id'] == result['run_id'] and holds['holds'] == [1, 2, 4, 5]  # Hurt held in IR.
    again = run(store, account, client, sent=sent)
    failed = {g['name'] for g in again['guards'] if not g['ok'] and g['blocks']}
    assert again['status'] == 'skip' and failed == {'daily_cap', 'not_retried'} and len(sent) == 1
    assert 'secret-cookie' not in json.dumps(autopilot.entries(store, 'acct', ('run',)))
    from courtside import roster_watch
    assert store.get_preference(roster_watch.check_key(account)) is None  # Shadow changed no roster.


def test_live_run_submits_one_swap_then_rereads_and_verifies(store, account):
    live(store)
    client, sent = FakeClient(), []
    result = run(store, account, client, sent=sent)
    assert result['status'] == 'swapped' and result['verified'] is True, result['reason']
    assert client.posts == [(SWID, 3, 12, 10, 3)]
    # The verified swap asks the roster watcher to read membership now (Radar recaptures on the change).
    from courtside import roster_watch
    assert store.get_preference(roster_watch.check_key(account)) == NOW.isoformat()
    assert [e['status'] for e in store.list_swaps('acct')] == ['submitting', 'ok']
    assert result['attempt_id'] == store.list_swaps('acct')[-1]['attempt_id']
    assert len(sent) == 1 and sent[0].startswith('Live: Add Streamer, drop Fringe')
    later = run(store, account, client, now=NOW + timedelta(hours=4))
    assert later['status'] in {'skip', 'hold'} and len(client.posts) == 1


def test_live_daily_cap_counts_intents_and_resets_next_day(store, account):
    live(store)
    client = FakeClient()
    assert run(store, account, client)['status'] == 'swapped'
    history = autopilot.matchup_history(store, 'acct', SEASON, 2, '2026-11-03')
    assert history['live_today'] == 1 and history['live_dropped'] == {3}
    assert autopilot.matchup_history(store, 'acct', SEASON, 2, '2026-11-04')['live_today'] == 0


def test_owner_sets_min_gain_and_daily_cap_and_a_second_swap_clears_the_cap(store, account):
    live(store)
    autopilot.update_config(store, NOW, min_gain=5.0)
    autopilot.update_config(store, NOW, daily_cap=2)
    autopilot.update_config(store, NOW, rotating_spots=3)  # Bench rotates, so the second run has a legal drop.
    cfg = autopilot.config(store)
    assert (cfg['min_gain'], cfg['daily_cap'], cfg['mode']) == (5.0, 2, 'live')
    for bad in ({'daily_cap': 8}, {'min_gain': 0.0}):
        with pytest.raises(autopilot.ConfigError):
            autopilot.update_config(store, NOW, **bad)
    assert autopilot.config(store)['daily_cap'] == 2  # A rejected change is never stored.
    client = FakeClient()
    assert run(store, account, client)['status'] == 'swapped'
    again = run(store, account, client, now=NOW + timedelta(minutes=15))
    cap = next(g for g in again['guards'] if g['name'] == 'daily_cap')
    assert cap['ok'] and cap['detail'] == '1 of 2 live transactions today'


def test_verify_mismatch_halts_and_blocks_further_transactions(store, account):
    live(store)
    client, alerts = FakeClient(apply_write=False), []
    result = run(store, account, client, alerts=alerts)
    assert result['status'] == 'halted' and 'never retried' in result['reason']
    assert alerts and alerts[0]['name'] == 'autopilot'
    following = run(store, account, client, now=NOW + timedelta(days=1))
    assert following['status'] == 'halted' and len(client.posts) == 1
    assert 'autopilot' in watchdog.check_expectations(store, now=NOW, root=store.path and Path(store.path).parent)


def test_unknown_submission_halts_without_exception_text_and_is_never_retried(store, account):
    live(store)
    client = FakeClient(fail_post=RuntimeError('secret-cookie'))
    result = run(store, account, client)
    assert result['status'] == 'halted' and autopilot.halt_state(store, 'acct')['source'] == 'swap_unknown'
    assert [e['status'] for e in store.list_swaps('acct')] == ['submitting', 'unknown']
    assert 'secret-cookie' not in json.dumps(autopilot.entries(store, 'acct', ('run', 'halt', 'intent')))
    autopilot.resume(store, 'acct', NOW, actor='owner')
    client.fail_post = None
    retry = run(store, account, client, now=NOW + timedelta(minutes=30))
    assert retry['status'] == 'skip' and len(client.posts) == 1
    assert not next(g for g in retry['guards'] if g['name'] == 'not_retried')['ok']


def test_dangling_manual_intent_halts_until_a_fresh_read_proves_its_outcome(store, account):
    live(store)
    store.append_swap({'attempt_id': 'manual-1', 'account_id': 'acct', 'status': 'submitting',
                       'add': {'id': 11, 'name': 'FA Two'}, 'drop': {'id': 4, 'name': 'Bench'}})
    client, alerts = FakeClient(), []
    first = run(store, account, client, alerts=alerts)
    assert first['status'] == 'halted' and 'submitting manual-1' in first['reason'] and alerts
    assert client.posts == []
    # ESPN did apply the manual swap: the next fresh roster read resolves the halt.
    client.roster.pop(4)
    client.roster[11] = (client.pool.pop(11)[0], 12)
    second = run(store, account, client, now=NOW + timedelta(minutes=30))
    assert second['status'] == 'swapped', second['reason']
    assert autopilot.entries(store, 'acct', ('resume',))[-1]['actor'].startswith('reconciled')


def test_shadow_runs_swap_revalidation_and_records_live_would_halt(store, account):
    from espn.roster_swap import SwapRefused
    calls, sent = [], []
    def refusing(*args, **kwargs):
        calls.append(kwargs)
        raise SwapRefused('Fringe is protected')
    result = autopilot_live.run(store, account, client=FakeClient(), now=NOW, clock=lambda: NOW,
                                games_for_day=games, notifier=sent.append, alert=[].append, submit=refusing)
    assert result['status'] == 'skip' and 'live would halt' in result['reason']
    assert calls[0]['apply'] is False and calls[0]['lock']['state'] == 'open'
    assert sent and not autopilot.halt_state(store, 'acct')['halted']


def test_swap_layer_refuses_a_held_drop(store, account):
    from espn.roster_swap import SwapRefused, swap
    client = FakeClient()
    inputs = autopilot_live.gather(store, account, client, NOW, games)
    holds = autopilot.hold_list(inputs['roster'], inputs['pool'], shrink=inputs['shrink'],
                                policy=inputs['policy'], cfg=CFG, now=NOW)
    policy = autopilot_live._policy(inputs, autopilot.save_hold_list(store, account, holds, 'run-y'))
    with client.fresh_reads(), pytest.raises(SwapRefused, match='Solid is protected'):
        swap(client, account, policy, add_id=10, add_name='Streamer', drop_id=2, drop_name='Solid',
             lock={'state': 'open'}, store=store)
    assert client.posts == []


def test_owner_halt_is_not_cleared_by_a_reconciled_roster(store, account):
    live(store)
    autopilot.halt(store, 'acct', NOW, reason='Owner halt', source='owner', notifier=lambda alert: True)
    client = FakeClient()
    assert run(store, account, client)['status'] == 'halted' and client.posts == []


@pytest.mark.parametrize('setup, status', [
    (lambda store: autopilot.kill_path().write_text('stop'), 'killed'),
    (lambda store: autopilot.update_config(store, NOW, mode='off'), 'off'),
    (lambda store: store.set_preference('autopilot', {'mode': 'everything'}), 'error'),
])
def test_kill_switch_off_and_invalid_config_make_no_reads(store, account, setup, status):
    setup(store)
    client = FakeClient()
    assert run(store, account, client)['status'] == status
    assert client.reads == 0 and client.posts == []


def test_concurrent_run_is_refused(store, account):
    client = FakeClient()
    with autopilot.run_lock() as acquired:
        assert acquired
        assert run(store, account, client)['status'] == 'busy'
    assert client.reads == 0


def test_missing_hold_list_inputs_do_nothing(store, account):
    live(store)
    client = FakeClient(pool={10: (player(10, 'Streamer', 24), 'FREEAGENT')})
    result = run(store, account, client)
    assert result['status'] == 'no_hold_list' and client.posts == []
    assert autopilot.latest_hold_list(store, 'acct') is None


def test_read_failure_is_journaled_by_type_only(store, account):
    from espn.espn_client import EspnError
    client = FakeClient()
    def broken(views):
        raise EspnError('body with secret-cookie', status=500)
    client.get_league = broken
    result = run(store, account, client)
    assert result['status'] == 'error' and result['reason'] == 'Fresh ESPN read failed: EspnError'
    assert 'secret' not in json.dumps(result)


def test_gather_uses_radar_injury_feed_return_dates(store, account, monkeypatch):
    from courtside import injury_feed
    snap = {'status': 'ok', 'source': 'synthetic', 'observed_at': NOW.isoformat(), 'feed_timestamp': None,
            'sha256': 'x', 'raw_sha256': 'y', 'archive': {'status': 'saved', 'raw_sha256': 'y'},
            'players': {'5': {'status': 'Out', 'type': 'Knee', 'return_date': '2026-11-06', 'date': '2026-11-02'}}}
    monkeypatch.setattr(injury_feed, 'capture', lambda db, now: snap)
    inputs = autopilot_live.gather(store, account, FakeClient(), NOW, games)
    hurt = next(p for p in inputs['roster'] if p['id'] == 5)
    assert hurt['injury_report']['return_date'] == '2026-11-06'
    assert hurt['availability_source'] == 'espn_return_date' and inputs['injury_feed'] == 'ok'


# -- guards ----------------------------------------------------------------------

@pytest.fixture
def decision_inputs(store, account):
    seed_fa_history(store)
    client = FakeClient()
    inputs = autopilot_live.gather(store, account, client, NOW, games)
    holds = autopilot.hold_list(inputs['roster'], inputs['pool'], shrink=inputs['shrink'],
                                policy=inputs['policy'], cfg=CFG, now=NOW, fa_bias=inputs['fa_bias'])
    row = autopilot.save_hold_list(store, account, holds, 'run-x')
    history = autopilot.matchup_history(store, 'acct', SEASON, 2, '2026-11-03')
    roster, pool = autopilot_live.planner_inputs(inputs, row, history, CFG, 'live')
    from courtside.add_path import build
    plan = build(roster, pool, inputs['slates'], inputs['base'], NOW, inputs['rules'], inputs['through'],
                 shrink=inputs['shrink'])
    kwargs = dict(roster=roster, pool=pool, days=autopilot_live.horizon(inputs['slates'], NOW, inputs['through']),
                  payload=inputs['base'], now=NOW, shrink=inputs['shrink'], cfg=CFG, history=history,
                  mode='live', hold_fresh=True, fa_bias=inputs['fa_bias'], cooldown=set())
    return plan, row['holds'], kwargs


def test_a_recent_drop_comes_back_only_when_he_is_actually_good(store, account):
    # Owner 2026-11-21: "I am okay re-adding a player if they're actually good. But I didn't like adding bums."
    history = {'live_dropped': set(), 'shadow_dropped': set(), 'recent_dropped': {10}}
    seed_fa_history(store)
    inputs = autopilot_live.gather(store, account, FakeClient(), NOW, games)
    holds = autopilot.hold_list(inputs['roster'], inputs['pool'], shrink=inputs['shrink'],
                                policy=inputs['policy'], cfg=CFG, now=NOW, fa_bias=inputs['fa_bias'])
    row = autopilot.save_hold_list(store, account, holds, 'run-x')
    value = autopilot.ros_value(next(p for p in inputs['pool'] if p['id'] == 10), inputs['shrink'])
    _, bum = autopilot_live.planner_inputs(inputs, {**row, 'bar': value + 1}, history, CFG, 'live')
    _, good = autopilot_live.planner_inputs(inputs, {**row, 'bar': value}, history, CFG, 'live')
    assert 10 not in {p['id'] for p in bum} and 10 in {p['id'] for p in good}
    assert autopilot.readd_ok(value, None) is False  # No hold bar: fail closed.


def test_planner_holds_are_protected_and_baseline_decision_passes(decision_inputs):
    plan, holds, kwargs = decision_inputs
    assert all(p['protected'] for p in kwargs['roster'] if p['id'] in holds)
    assert plan['bounds']['drop_ids'] == [3]  # Only the non-held ACTIVE player is a practical drop.
    assert autopilot.decide(plan, holds, **kwargs)['action'] == 'swap'


def _mutate(name):
    def held(plan, holds, kw):
        holds.append(3)
    def waiver(plan, holds, kw):
        kw['pool'] = [dict(p, status='WAIVERS') if p['id'] == 10 else p for p in kw['pool']]
    def reserve(plan, holds, kw):
        plan['budget'].update(remaining=1, reserve_adds=1)
    def locked(plan, holds, kw):
        plan['lock']['state'] = 'locked'
    def gain(plan, holds, kw):
        kw['cfg'] = {**CFG, 'min_gain': 500}
    def skipped(plan, holds, kw):
        plan['plan']['pool_x08_gain'] = None
    def truncated(plan, holds, kw):
        plan['sensitivity_truncated']['pool_x08_gain'] = True
    def readd(plan, holds, kw):
        kw['history'] = {**kw['history'], 'live_dropped': {10}}
    def recent(plan, holds, kw):  # We dropped him last week and he sits below the hold bar (owner 2026-11-21).
        kw['history'] = {**kw['history'], 'recent_dropped': {10}, 'readd_bar': 999.0}
    def capped(plan, holds, kw):
        kw['history'] = {**kw['history'], 'live_today': 1}
    def add_only(plan, holds, kw):
        plan['today_action']['steps'][0]['drop'] = None
    def stale(plan, holds, kw):
        kw['hold_fresh'] = False
    def thin(plan, holds, kw):
        kw['fa_bias'] = {**kw['fa_bias'], 'status': 'thin', 'n': 4}
    def cooled(plan, holds, kw):
        kw['cooldown'] = {3}
    return {'drop_not_held': held, 'add_free_agent': waiver, 'acquisitions': reserve, 'lock_open': locked,
            'min_gain': gain, 'pool_x08': skipped, 'pool_x08 ': truncated, 'not_readded': readd,
            'not_recent_drop': recent,
            'daily_cap': capped, 'one_for_one': add_only, 'hold_list_fresh': stale, 'fa_bias': thin,
            'same_day_cooldown': cooled}[name]


@pytest.mark.parametrize('name', ['drop_not_held', 'add_free_agent', 'acquisitions', 'lock_open', 'min_gain',
                                  'pool_x08', 'pool_x08 ', 'not_readded', 'not_recent_drop', 'daily_cap',
                                  'one_for_one', 'hold_list_fresh', 'fa_bias', 'same_day_cooldown'])
def test_each_guard_failure_means_no_action(decision_inputs, name):
    plan, holds, kwargs = decision_inputs
    plan, holds = copy.deepcopy(plan), list(holds)
    _mutate(name)(plan, holds, kwargs)
    result = autopilot.decide(plan, holds, **kwargs)
    assert result['action'] != 'swap'
    assert any(g['name'] == name.strip() and not g['ok'] for g in result['guards'])


# -- realized free-agent bias ---------------------------------------------------

def test_fa_bias_estimator_pairs_pregame_captures_with_settled_games(store):
    seed_fa_history(store, bias=2.0, players=10, dates=3)
    result = autopilot.fa_bias(store.db, 'acct', SEASON, NOW, [{'stat_id': 0, 'points': 1}])
    assert (result['status'], result['bias'], result['n'], result['dates']) == ('ok', 2.0, 30, 3)
    from courtside.saved_evidence import append
    day = '2026-10-30'
    later = {'scoring_date': day, 'matchup_id': 1,
             'pool': [{'id': 201, 'status': 'FREEAGENT', 'injury': 'ACTIVE', 'projection': 26.0}]}
    after_tip = {'scoring_date': day, 'matchup_id': 1,
                 'pool': [{'id': 202, 'status': 'FREEAGENT', 'injury': 'ACTIVE', 'projection': 99.0}]}
    append(store.db, 'free_agent_snapshots', {'id': 'acct', 'season': SEASON}, '2026-10-30T20:00:00+00:00', day, 1, later)
    append(store.db, 'free_agent_snapshots', {'id': 'acct', 'season': SEASON}, '2026-10-31T01:00:00+00:00', day, 1, after_tip)
    dnp = {'event_id': 'dnp', 'tipoff': '2026-10-31T00:00:00+00:00', 'observed_at': '2026-10-31T04:00:00+00:00',
           'dnp': True, 'minutes': 0, 'fga': 0, 'three_pa': 0, 'fta': 0, 'stats': {'0': 0}}
    store.db.execute('INSERT INTO breakout_games VALUES(?,?,?,?,?)', ('acct', SEASON, 201, 'dnp', json.dumps(dnp)))
    store.db.commit()
    result = autopilot.fa_bias(store.db, 'acct', SEASON, NOW, [{'stat_id': 0, 'points': 1}])
    # The latest pregame capture (26) replaces 20 for one game; post-tip captures and DNPs never count.
    assert result['n'] == 30 and result['estimate'] == round((29 * 2 + 8) / 30, 2)


@pytest.mark.parametrize('players, dates, bias, status, applied', [
    (9, 3, 2.0, 'thin', 0.0), (15, 2, 2.0, 'thin', 0.0), (10, 3, -3.0, 'ok', 0.0)])
def test_fa_bias_thin_history_and_floor(store, players, dates, bias, status, applied):
    seed_fa_history(store, bias=bias, players=players, dates=dates)
    result = autopilot.fa_bias(store.db, 'acct', SEASON, NOW, [{'stat_id': 0, 'points': 1}])
    assert (result['status'], result['bias']) == (status, applied) and result['estimate'] == bias


def test_fa_bias_corrects_replacement_planning_and_step_inputs(store, account):
    live(store, bias=2.0)
    result = run(store, account, FakeClient())
    assert result['status'] == 'swapped' and result['fa_bias']['bias'] == 2.0, result['reason']
    holds = autopilot.latest_hold_list(store, 'acct')
    # Replacement level from corrected FA projections (24, 22, 20 → 22, 20, 18) before the shared shrink.
    assert holds['replacement']['level'] == round((22 + 20 + 18) / 3 * .97, 2) and holds['fa_bias']['bias'] == 2.0
    assert result['step']['add']['projection'] == 22.0  # The planner and step scoring saw 24 - 2.
    # Streamer fills today's empty start and replaces Fringe on day 2: (22 + (22 - 12)) × .97.
    assert result['gain']['step'] == round((22 + 10) * .97, 2)


def test_live_fails_closed_on_thin_fa_bias_history(store, account):
    autopilot.update_config(store, NOW, mode='live')
    seed_fa_history(store, players=5)
    client = FakeClient()
    result = run(store, account, client)
    assert result['status'] == 'skip' and result['reason'].startswith('fa_bias: FA bias history thin')
    assert client.posts == [] and store.list_swaps('acct') == []


# -- last checks immediately before the POST ---------------------------------------

def test_kill_switch_created_during_revalidation_stops_the_post(store, account):
    live(store)
    client = FakeClient()
    def kill_on_lock_read(views, fake):
        if views == ['mSettings']:  # The submission lock read, after the earlier kill checks.
            autopilot.kill_path().write_text('stop')
    client.on_read = kill_on_lock_read
    result = run(store, account, client)
    assert result['status'] == 'killed' and 'during revalidation' in result['reason']
    assert client.posts == [] and store.list_swaps('acct') == []
    assert not autopilot.halt_state(store, 'acct')['halted']


def test_halt_recorded_during_revalidation_stops_the_post(store, account):
    live(store)
    client = FakeClient()
    def halt_on_lock_read(views, fake):
        if views == ['mSettings']:
            autopilot.halt(store, 'acct', NOW, reason='Owner halt', source='owner', notifier=lambda alert: True)
    client.on_read = halt_on_lock_read
    result = run(store, account, client)
    assert result['status'] == 'halted' and 'during revalidation' in result['reason'] and client.posts == []


def test_fresh_counter_must_leave_the_planner_reserve_before_the_post(store, account, monkeypatch):
    from courtside import add_path
    live(store)
    original = add_path.build
    def reserving(*args, **kwargs):
        plan = original(*args, **kwargs)
        plan['budget']['reserve_adds'] = 1  # Planning counter: 6 remaining, so planning guards pass.
        return plan
    monkeypatch.setattr(add_path, 'build', reserving)
    client = FakeClient()
    def manual_adds(views, fake):
        if views == ['mSettings']:
            fake.used = 6  # Fresh revalidation counter: 1 remaining < 1 + reserve 1.
    client.on_read = manual_adds
    alerts = []
    result = run(store, account, client, alerts=alerts)
    assert result['status'] == 'halted' and 'need 1 + add-path-v1 reserve 1' in result['reason']
    assert client.posts == [] and store.list_swaps('acct') == [] and alerts


# -- the one final pre-POST gate (state changed during revalidation) ---------------

REVALIDATION = ['mTeam', 'mRoster', 'mSettings']  # swap's own fresh league read, after the lock read.


def gated_run(store, account, client, change, *, clock=None, alerts=None):
    def on_read(views, fake):
        if views == REVALIDATION:
            change(fake)
    client.on_read = on_read
    return autopilot_live.run(store, account, client=client, now=NOW, clock=clock or (lambda: NOW),
                              games_for_day=games, notifier=[].append,
                              alert=(alerts if alerts is not None else []).append)


def assert_unsubmitted(store, client, result, status='skip'):
    assert result['status'] == status, result['reason']
    assert client.posts == [] and store.list_swaps('acct') == []


@pytest.mark.parametrize('change', ['pin', 'policy', 'mode'])
def test_gate_rereads_config_policy_and_mode(store, account, change):
    from courtside.roster_policy import get_policy
    live(store)
    client = FakeClient()
    def mutate(fake):
        if change == 'pin':
            autopilot.update_config(store, NOW, pin_hold=3)
        elif change == 'policy':
            store.set_preference('policy', {**get_policy(store), 'protected_players': [{'id': 3, 'name': 'Fringe'}]})
        else:
            autopilot.update_config(store, NOW, mode='off')
    result = gated_run(store, account, client, mutate)
    assert_unsubmitted(store, client, result)
    assert result['reason'].startswith('Pre-POST gate:') and result['gate'] != 'passed'


@pytest.mark.parametrize('change', ['ir', 'injury', 'locked', 'roster'])
def test_gate_enforces_fresh_drop_eligibility_and_an_unchanged_roster(store, account, change):
    live(store)
    client = FakeClient()
    def mutate(fake):
        player, slot = fake.roster[3]
        if change == 'ir':
            fake.roster[3] = (player, 13)  # swap() alone only checks IR capacity here.
        elif change == 'injury':
            fake.roster[3] = ({**player, 'injuryStatus': 'DAY_TO_DAY'}, slot)
        elif change == 'locked':
            fake.locked.add(3)
        else:
            fake.roster[2] = (fake.roster[2][0], 12)  # A lineup move elsewhere on the roster.
    result = gated_run(store, account, client, mutate)
    assert_unsubmitted(store, client, result)
    assert 'changed since the decision' in result['reason']


def test_gate_halts_on_an_unresolved_transaction_that_appears_during_revalidation(store, account):
    live(store)
    client, alerts = FakeClient(), []
    def manual(fake):
        store.append_swap({'attempt_id': 'manual-race', 'account_id': 'acct', 'status': 'submitting',
                           'add': {'id': 11, 'name': 'FA Two'}, 'drop': {'id': 4, 'name': 'Bench'}})
    result = gated_run(store, account, client, manual, alerts=alerts)
    assert result['status'] == 'halted' and 'manual-race' in result['reason'] and alerts
    assert client.posts == [] and [e['attempt_id'] for e in store.list_swaps('acct')] == ['manual-race']


def test_manual_swap_and_autopilot_share_one_transaction_lock(store, account):
    from espn.roster_swap import TransactionBusy, swap, transaction_lock
    live(store)
    client = FakeClient()
    with transaction_lock():
        assert_unsubmitted(store, client, run(store, account, client), status='busy')
    refused = []
    def manual_during_autopilot(fake):
        try:
            swap(fake, account, {}, add_id=11, add_name='FA Two', drop_id=4, drop_name='Bench',
                 lock={'state': 'open'}, apply=True, store=store)
        except TransactionBusy:
            refused.append(True)
    client.on_read = lambda views, fake: views == REVALIDATION and not refused and manual_during_autopilot(fake)
    result = autopilot_live.run(store, account, client=client, now=NOW, clock=lambda: NOW, games_for_day=games,
                                notifier=[].append, alert=[].append)
    assert refused == [True] and result['status'] == 'swapped' and client.posts == [(SWID, 3, 12, 10, 3)]


@pytest.mark.parametrize('crossing', ['deadline', 'margin', 'date', 'period'])
def test_gate_reads_a_fresh_clock_against_the_verified_lock(store, account, crossing):
    live(store)
    client = FakeClient()
    moment = {'now': NOW}
    tip_time = datetime.fromisoformat(tip(0))
    def mutate(fake):
        if crossing == 'deadline':
            moment['now'] = tip_time + timedelta(seconds=1)
        elif crossing == 'margin':
            moment['now'] = tip_time - timedelta(seconds=30)
        elif crossing == 'date':
            moment['now'] = NOW + timedelta(days=1)
        else:
            fake.period = 13
    result = gated_run(store, account, client, mutate, clock=lambda: moment['now'])
    assert_unsubmitted(store, client, result)
    assert result['reason'].startswith('Pre-POST gate:')


# -- same-day cooldown -------------------------------------------------------------

@pytest.mark.parametrize('source', ['espn', 'manual', 'gate'])
def test_never_drop_a_player_acquired_today(store, account, source):
    live(store)
    client = FakeClient()
    today = int(datetime(2026, 11, 3, 14, tzinfo=timezone.utc).timestamp() * 1000)  # 06:00 PT Nov 3.
    if source == 'espn':
        client.acquired[3] = today
    elif source == 'manual':
        store.append_swap({'attempt_id': 'manual-add', 'account_id': 'acct', 'status': 'ok',
                           'time': datetime(2026, 11, 3, 14, tzinfo=timezone.utc).isoformat(),
                           'add': {'id': 3, 'name': 'Fringe'}, 'drop': {'id': 99, 'name': 'Old'}})
    if source == 'gate':
        result = gated_run(store, account, client, lambda fake: fake.acquired.__setitem__(3, today))
        assert_unsubmitted(store, client, result)
        assert 'same-day cooldown' in result['reason']
        return
    result = run(store, account, client)
    assert result['status'] != 'swapped' and client.posts == []
    assert not result.get('step') or result['step']['drop']['id'] != 3  # Other soft holds may be proposed.


def test_yesterdays_acquisition_is_droppable(store, account):
    live(store)
    client = FakeClient()
    client.acquired[3] = int(datetime(2026, 11, 3, 7, tzinfo=timezone.utc).timestamp() * 1000)  # 23:00 PT Nov 2.
    assert run(store, account, client)['status'] == 'swapped'


def test_rotating_spot_lets_autopilot_stream_a_player_who_clears_the_bar(store, account):
    live(store)
    # Two spots, so Bench (28) is in the bottom two himself: under rotating-spots-v1.3 a spot that passes down
    # never reaches a player this far above the bar, but a natural bottom-two player still rotates.
    autopilot.update_config(store, NOW, rotating_spots=2)
    # Isolate the rotating spot from keep-cost proposals to release a soft hold.
    autopilot.update_config(store, NOW, pin_hold=2)
    client = FakeClient()
    client.acquired[3] = int(datetime(2026, 11, 3, 14, tzinfo=timezone.utc).timestamp() * 1000)  # Fringe: today.
    result = run(store, account, client)
    hold = autopilot.latest_hold_list(store, 'acct')
    bench = next(p for p in hold['players'] if p['id'] == 4)
    # Fringe never rotates (acquired today), so the one spot is Bench, who clears the bar.
    assert hold['rotating']['players'] == [4] and bench['value'] > hold['bar'] and not bench['hold']
    assert hold['holds'] == [1, 2, 5]  # Fringe is below the bar; the same-day cooldown protects him.
    assert result['status'] == 'swapped' and result['step']['drop'] == {**result['step']['drop'], 'id': 4, 'rotating': 1}
    assert result['rotating'] == [{'id': 4, 'name': 'Bench', 'spot': 1, 'droppable': True}]
    assert next(g for g in result['guards'] if g['name'] == 'drop_not_held')['detail'].endswith('(rotating spot 1)')
    assert all(g['ok'] for g in result['guards'] if g['blocks'])

# -- Radar parity ----------------------------------------------------------------

PLANNER_FIELDS = ('id', 'name', 'team', 'position', 'eligible', 'projection', 'injury', 'droppable', 'slot',
                  'lineup_locked', 'roster_locked', 'status', 'on_team', 'waiver_date', 'tier', 'decision_reason',
                  'protected', 'patient_hold', 'acquired', 'injury_report', 'season_dates', 'availability_source',
                  'availability_plan', 'injury_opening', 'rest_risk', 'scheduled_games')


def test_radar_and_autopilot_build_identical_planner_inputs(store, account, monkeypatch):
    from courtside import add_path, injury_feed, radar
    snap = {'status': 'ok', 'source': 'synthetic', 'observed_at': NOW.isoformat(), 'feed_timestamp': None,
            'sha256': 'x', 'raw_sha256': 'y', 'archive': {'status': 'saved', 'raw_sha256': 'y'},
            'players': {'5': {'status': 'Out', 'type': 'Knee', 'return_date': '2026-11-06', 'date': '2026-11-02'}}}
    monkeypatch.setattr(injury_feed, 'capture', lambda db, now: snap)
    captured = {}
    def capture(*args, **kwargs):
        captured.update(args=args, kwargs=kwargs)
        raise RuntimeError('stop after capture')  # Radar logs and continues without a plan.
    monkeypatch.setattr(add_path, 'build', capture)
    client = FakeClient()
    client.require_fresh = False
    radar.collect(store, account, client, now=NOW, games_for_day=games)
    roster, pool, slates, base, now, rules, through = captured['args']
    inputs = autopilot_live.gather(store, account, FakeClient(), NOW, games)
    planner = lambda cards: [{k: c.get(k) for k in PLANNER_FIELDS} for c in cards]
    # add-path-v1.2: Radar plans on autopilot's corrected values (FA bias, minutes trend, pundit term),
    # with the hold list as drop protection, exactly as autopilot's own planner inputs.
    basis = captured['kwargs']['basis']
    assert basis['hold_list'] == 'fresh'
    held = autopilot.hold_list(inputs['roster'], inputs['pool'], shrink=inputs['shrink'], policy=inputs['policy'],
                               cfg=autopilot.config(store), now=NOW, pundit=inputs['pundit'], minutes=inputs['minutes'],
                               games=inputs['last_games'])
    assert held['holds'] == basis['holds']
    ours, _ = autopilot_live.planner_inputs(inputs, held, {'live_dropped': set(), 'shadow_dropped': set()},
                                            autopilot.config(store), 'live')
    assert planner(ours) == planner(roster) and planner(inputs['pool']) == planner(pool)
    assert basis['source'] == 'autopilot'
    assert all(c['espn_projection'] == o['projection'] for c, o in zip(pool, inputs['pool_observed']))
    assert (inputs['slates'], inputs['base'], inputs['rules'], inputs['through']) == (slates, base, rules, through)
    assert inputs['shrink'] == captured['kwargs']['shrink'] and now == NOW
    assert any(c.get('injury_report') for c in roster) and any(c.get('tier') for c in pool)


def test_planner_hold_today_is_no_action(decision_inputs):
    plan, holds, kwargs = decision_inputs
    plan['today_action'] = {'kind': 'reserve'}
    assert autopilot.decide(plan, holds, **kwargs)['action'] == 'hold'
    plan['status'] = 'blocked'
    assert autopilot.decide(plan, holds, **kwargs)['action'] == 'blocked'


# -- owner surfaces ------------------------------------------------------------

def test_cli_status_halt_resume_mode_and_pins(store, monkeypatch, capsys):
    def call(*args):
        monkeypatch.setattr('sys.argv', ['courtside', 'autopilot', *args])
        cli.main()
        return json.loads(capsys.readouterr().out)
    assert call('--status')['mode'] == 'shadow'
    assert call('--mode', 'live')['mode'] == 'live'
    assert call('--pin-hold', '3')['pins'] == {'hold': [3], 'droppable': []}
    assert call('--pin-droppable', '3')['pins'] == {'hold': [], 'droppable': [3]}
    assert call('--unpin', '3')['pins'] == {'hold': [], 'droppable': []}
    halted = call('--halt', '--reason', 'checking')
    assert halted['killed'] and halted['halt']['halted'] and 'checking' in halted['halt']['reason']
    resumed = call('--resume')
    assert not resumed['killed'] and not resumed['halt']['halted'] and not autopilot.kill_path().exists()
    assert [r['kind'] for r in autopilot.entries(store, 'acct', ('config', 'halt', 'resume'))] == \
        ['config', 'config', 'config', 'config', 'halt', 'resume']
    store.set_preference('autopilot', {'pins': {'hold': [4], 'droppable': [4]}})
    with pytest.raises(SystemExit):
        call('--mode', 'shadow')


def test_watchdog_alerts_for_halts_and_installed_missing_runs(store, account, tmp_path):
    schedule = {'first': '2026-10-20', 'through': '2027-04-30', 'days': {}}
    store.db.execute('INSERT OR REPLACE INTO season_schedules VALUES(?,?,?,?)', (SEASON, NOW.isoformat(), NOW.isoformat(),
                                                                     json.dumps(schedule)))
    store.db.commit()
    at = datetime(2026, 11, 3, 12, tzinfo=watchdog.PACIFIC)
    spec = watchdog.EXPECTATIONS['autopilot']
    assert 'autopilot' not in watchdog.check_expectations(store, now=at, root=tmp_path)
    agents = tmp_path / 'Library/LaunchAgents'
    agents.mkdir(parents=True)
    plist = agents / spec['installed_plist']
    plist.write_text('')
    # Installed at 11:00: the 07:40 slot predates the job and is not expected.
    os.utime(plist, (watchdog.deadline(at.date(), '11:00').timestamp(),) * 2)
    assert watchdog.check_expectations(store, now=at, root=tmp_path)['autopilot']['message'] == \
        'Missing autopilot run after 11:10, 11:25, 11:40 PT'
    os.utime(plist, (watchdog.deadline(at.date(), '00:00').timestamp(),) * 2)
    whole_morning = 'Missing autopilot runs in 17 slots, 07:40-11:40 PT'
    assert whole_morning in watchdog.check_expectations(store, now=at, root=tmp_path)['autopilot']['message']
    # A reinstall after the job has run on an earlier day cannot hide missed slots.
    autopilot.journal(store, 'acct', 'run', {'status': 'hold'}, watchdog.deadline(at.date() - timedelta(days=1), '15:12'))
    os.utime(plist, (watchdog.deadline(at.date(), '11:00').timestamp(),) * 2)
    assert whole_morning in watchdog.check_expectations(store, now=at, root=tmp_path)['autopilot']['message']
    for clock in spec['slots'][:17]:
        ran = watchdog.deadline(at.date(), clock) + timedelta(seconds=95)
        autopilot.journal(store, 'acct', 'run', {'status': 'hold'}, ran)
    assert 'autopilot' not in watchdog.check_expectations(store, now=at, root=tmp_path)
    autopilot.halt(store, 'acct', NOW, reason='verify', source='verify_mismatch', notifier=lambda alert: True)
    failure = watchdog.check_expectations(store, now=at, root=tmp_path)['autopilot']
    assert 'halted' in failure['message'] and '--resume' in failure['fix']


def test_report_is_read_only_owner_state_without_credentials(store, account):
    run(store, account, FakeClient())
    report = autopilot.report(store, now=NOW)
    assert report['mode'] == 'shadow' and report['owner_only'] and report['read_only']
    assert [p['name'] for p in report['hold_list']['holds']] == ['Star', 'Solid', 'Bench', 'Hurt']
    assert report['latest_diff']['entered'] and report['today']['shadow_swaps'] == 1
    assert 'secret-cookie' not in json.dumps(report) and SWID not in json.dumps(report)


def test_nightly_brief_opens_with_autopilot_summary(store, account, monkeypatch):
    run(store, account, FakeClient())
    path = ROOT / 'scripts/nightly_report.py'
    spec = importlib.util.spec_from_file_location('nightly_autopilot', path)
    nightly = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(nightly)
    monkeypatch.setattr(nightly, 'DATA_DIR', Path(store.path).parent)
    summary = nightly.autopilot_summary(date(2026, 11, 3))
    banner = nightly.alert_banner({'autopilot': summary})
    assert banner.startswith('**AUTOPILOT (shadow) — holds (4): Star, Solid, Bench, Hurt.**')
    assert 'Autopilot today: 1 runs; Add Streamer, drop Fringe' in banner
    assert nightly.alert_banner({'autopilot': nightly.autopilot_summary(date(2026, 11, 5))}).count('0 runs') == 1
    assert 'Autopilot go-live readiness: not ready (' in banner and '; fa_bias: Latest run: FA bias thin' in banner
    captured = {}
    def fake_run(cmd, **kwargs):
        captured['prompt'] = cmd[-1]
        raise SystemExit('stop before writing')
    monkeypatch.setattr(nightly.subprocess, 'run', fake_run)
    with pytest.raises(SystemExit):
        nightly.run_model({'date': '2026-11-03', 'autopilot': summary}, Path(store.path).parent / 'x.md')
    assert 'Streamer' not in captured['prompt']  # Banner only; the model input is unchanged.


def test_autopilot_modules_are_token_free():
    for name in ('autopilot.py', 'autopilot_live.py', 'pundits.py'):
        text = (ROOT / 'backend/courtside' / name).read_text().lower()
        assert not any(word in text for word in ('anthropic', 'claude', 'openai', 'websearch'))


def test_launchd_template_runs_before_each_lineup_slot():
    import plistlib
    pilot = plistlib.loads((ROOT / 'deploy/launchd/local.fantasy-lab-autopilot.plist').read_bytes())
    lineup = plistlib.loads((ROOT / 'deploy/launchd/local.fantasy-lab-auto-lineup.plist').read_bytes())
    assert pilot['Label'] == 'local.fantasy-lab-autopilot' and 'KeepAlive' not in pilot and 'RunAtLoad' not in pilot
    assert pilot['ProgramArguments'][-1].endswith('-m courtside autopilot')
    starts = [entry['Hour'] * 60 + entry['Minute'] for entry in pilot['StartCalendarInterval']]
    slots = [entry['Hour'] * 60 + entry['Minute'] for entry in lineup['StartCalendarInterval']]
    assert [f'{m // 60:02d}:{m % 60:02d}' for m in starts] == list(watchdog.EXPECTATIONS['autopilot']['slots'])
    # Owner, 2026-11-13 ("Agreed with all"): every 15 minutes until the 19:30 roster lock, after a fixed delay
    # that starts the run between two lineup runs, never on one.
    assert starts == list(range(7 * 60 + 40, 19 * 60 + 26, 15))
    delay = int(pilot['ProgramArguments'][-1].split(';')[0].removeprefix('sleep '))
    assert 'RANDOM' not in pilot['ProgramArguments'][-1] and 0 < delay < 300
    assert all(not any(start * 60 + delay == slot * 60 for slot in slots) for start in starts)
    # Owner, 2026-11-13: every 5 minutes through the last tips, no start delay, so a move is set within minutes.
    assert slots == list(range(7 * 60, 19 * 60 + 31, 5)) and 'sleep' not in lineup['ProgramArguments'][-1]
    assert all(int(s[:2]) * 60 + int(s[3:]) in slots for s in watchdog.EXPECTATIONS['auto-lineup']['slots'])


# -- pundit evidence ---------------------------------------------------------------

def pundit_take(store, pid, name, *, stance='hold', creator='Small Guy', published=NOW - timedelta(days=1)):
    """A listed creator's take; `matchup` has no stat, so it is ahead and weighs the 0.5 owner prior."""
    from courtside import pundits
    pundits.init(store.db)
    return pundits.append_take(store.db, {
        'creator': creator, 'item_key': f'youtube:{pid}-{stance}-{published.isoformat()}', 'platform': 'youtube',
        'url': 'https://example.test/v', 'published_at': published.isoformat(),
        'observed_at': (published + timedelta(hours=1)).isoformat(), 'player_name': name, 'known_id': pid,
        'stance': stance, 'horizon': 'days', 'horizon_days': 7, 'reason': 'Synthetic take.',
        'mechanisms': [{'id': 'matchup'}], 'extraction_confidence': 0.9, 'origin': 'extraction'})


def test_pundit_hold_adds_a_versioned_hold_with_its_reason(store, account):
    pundit_take(store, 3, 'Fringe')
    client = FakeClient()
    result = run(store, account, client)
    holds = autopilot.latest_hold_list(store, 'acct')
    fringe = next(p for p in holds['players'] if p['id'] == 3)
    assert holds['holds'] == [1, 2, 3, 4, 5] and fringe['hold']
    assert fringe['reason'].startswith('pundit: Small Guy hold 2026-11-02 (until 2026-11-09); value ')
    assert fringe['pundit'] == {'adjustment': 0.5, 'hold_until': '2026-11-09T15:00:00+00:00',
                                'sell_flag': False, 'injury_override': None}
    assert {p['id']: p['reason'] for p in holds['diff']['entered']}[3] == fringe['reason']
    # The only practical drop is now held: no swap, and nothing was written.
    assert result['status'] in {'hold', 'skip', 'blocked'} and client.posts == []
    journaled = result['pundit']
    assert journaled['status'] == 'ok' and journaled['version'] == 'pundit-evidence-v1'
    take = journaled['players']['3']['takes'][0]
    assert journaled['players']['3']['name'] == 'Fringe' and journaled['players']['3']['injury'] == 'ACTIVE'
    assert (take['creator'], take['stance'], take['label'], take['contribution']) == ('Small Guy', 'hold', 'ahead', 0.5)
    assert take['published_at'] == (NOW - timedelta(days=1)).isoformat()
    # An owner droppable pin still outranks the computed hold, pundit holds included.
    autopilot.update_config(store, NOW, pin_droppable=3)
    run(store, account, FakeClient(), now=NOW + timedelta(hours=1))
    assert 3 not in autopilot.latest_hold_list(store, 'acct')['holds']


def test_shop_hold_needs_a_big_last_game_and_bullish_pundit_evidence():
    pool = [card(10, 24), card(11, 22), card(12, 20)]
    roster = [card(1, 30), card(2, 23.5), card(3, 12)]
    bullish = {'status': 'ok', 'players': {3: {'adjustment': 0.5, 'hold_until': None, 'injury_override': None,
               'takes': [{'creator': 'Small Guy', 'stance': 'stream', 'published_at': (NOW - timedelta(days=9)).isoformat()}]}}}
    big = {'status': 'ok', 'players': {3: {'points': 18.0, 'day': '2026-11-02'}}}  # Exactly 1.5x 12.
    def holds(evidence, games, cfg=CFG):
        evidence = evidence or {'status': 'ok', 'players': {}}
        return autopilot.hold_list(autopilot.apply_pundit(roster, evidence), autopilot.apply_pundit(pool, evidence),
                                   shrink=1.0, cfg=cfg, policy={}, now=NOW, pundit=evidence, games=games)
    held = holds(bullish, big)
    fringe = next(p for p in held['players'] if p['id'] == 3)
    assert held['holds'] == [1, 2, 3] and held['shop']['held'] == [3] and held['shop']['ratio'] == 1.5
    # Pre-pundit projection: the 0.5 adjustment does not raise the bar the game must clear.
    assert fringe['reason'] == ('shop: 18 FPTS on 2026-11-02 vs projection 12.0; pundit Small Guy stream 2026-10-25; '
                                'value 12.12 below bar 22.41. Shop before dropping.')
    assert 3 not in holds(None, big)['holds']  # No pundit support: the big game alone does nothing.
    assert 3 not in holds(bullish, {'status': 'ok', 'players': {3: {'points': 17.9, 'day': '2026-11-02'}}})['holds']
    assert 3 not in holds(bullish, {'status': 'unavailable', 'players': {}})['holds']
    bearish = {'status': 'ok', 'players': {3: {**bullish['players'][3], 'adjustment': -0.5}}}
    assert 3 not in holds(bearish, big)['holds']  # Net sell evidence is not support.
    out = {'status': 'ok', 'players': {3: {**bullish['players'][3], 'adjustment': 0.0, 'injury_override': 'OUT'}}}
    assert 3 not in holds(out, big)['holds']
    pinned = {**CFG, 'pins': {'hold': [], 'droppable': [3]}}
    assert 3 not in holds(bullish, big, pinned)['holds']  # The owner's droppable pin still wins.


def test_last_games_reads_the_latest_known_played_line(monkeypatch):
    from courtside import minutes_trend
    scoring = [{'stat_id': 0, 'points': 1}]
    line = lambda days, pts, **kw: {'tip': NOW - timedelta(days=days), 'observed': NOW - timedelta(days=days) + timedelta(hours=3),
                                    'day': (NOW - timedelta(days=days)).date().isoformat(), 'dnp': False, 'stats': {0: pts}, **kw}
    lines = {1: [line(3, 10), line(1, 25)], 2: [line(2, 30), line(1, 0, dnp=True)], 3: [line(8, 40)],
             4: [line(2, 12), {**line(0.05, 50), 'observed': NOW + timedelta(hours=1)}], 5: [{**line(1, 9), 'stats': {}}]}
    monkeypatch.setattr(minutes_trend, 'box_lines', lambda *a: lines)
    games = autopilot.last_games(None, 'acct', 2027, NOW, [1, 2, 3, 4, 5, 6], scoring)
    assert games['status'] == 'ok'
    assert games['players'] == {1: {'points': 25, 'day': (NOW - timedelta(days=1)).date().isoformat()},
                                4: {'points': 12, 'day': (NOW - timedelta(days=2)).date().isoformat()}}
    monkeypatch.setattr(minutes_trend, 'box_lines', lambda *a: (_ for _ in ()).throw(ValueError('bad row')))
    assert autopilot.last_games(None, 'acct', 2027, NOW, [1], scoring) == {
        'version': 'shop-v1', 'status': 'unavailable', 'reason': 'read failed: ValueError', 'players': {}}


def test_shop_hold_blocks_the_drop_and_names_him_for_the_push(store, account, monkeypatch):
    from courtside import autopilot_push
    pundit_take(store, 3, 'Fringe', stance='stream')  # Bullish, but stream takes never make a pundit hold.
    real = autopilot.last_games
    monkeypatch.setattr(autopilot, 'last_games', lambda db, aid, season, now, ids, scoring: {
        **real(db, aid, season, now, [], scoring), 'players': {3: {'points': 40.0, 'day': '2026-11-02'}}})
    client = FakeClient()
    result = run(store, account, client)
    fringe = next(p for p in autopilot.latest_hold_list(store, 'acct')['players'] if p['id'] == 3)
    assert fringe['hold'] and fringe['reason'].startswith('shop: 40 FPTS on 2026-11-02 vs projection ')
    # holds-absolute-v1: the planner never picks the held Fringe, so the run holds instead of refusing the step.
    assert result['status'] == 'hold' and client.posts == [] and result['shop'] == [{'id': 3, 'name': 'Fringe'}]
    text = autopilot_push.message(result)[1]
    assert text.endswith('Shop before dropping: Fringe.') and 'FPTS' not in text and 'bar' not in text


def test_pundit_adjustment_is_one_term_after_fa_bias_and_before_the_shrink(store, account):
    live(store, bias=2.0)
    pundit_take(store, 10, 'Streamer', stance='add')
    result = run(store, account, FakeClient())
    assert result['status'] == 'swapped', result['reason']
    add = result['step']['add']
    assert (add['projection'], add['pundit_adjustment']) == (22.5, 0.5)  # 24 raw, -2 FA bias, +0.5 pundit.
    # The shared shrink (.97) applies once, to the adjusted projection, in step scoring and the hold list.
    assert result['gain']['step'] == round((22.5 + (22.5 - 12)) * .97, 2)
    holds = autopilot.latest_hold_list(store, 'acct')
    assert holds['replacement']['level'] == round((22.5 + 20 + 18) / 3 * .97, 2)
    assert holds['bar_without_pundit'] == round(round((22 + 20 + 18) / 3 * .97, 2) * 1.05, 2)
    intent = autopilot.entries(store, 'acct', ('intent',))[0]
    assert intent['add']['pundit_adjustment'] == 0.5 and result['pundit']['players']['10']['adjustment'] == 0.5


def test_pundit_evidence_never_removes_a_hold():
    pool = [card(10, 24), card(11, 22), card(12, 20)]
    roster = [card(1, 30, on_team=3), card(2, 23.5, on_team=3), card(3, 12, on_team=3)]
    plain = autopilot.hold_list(roster, pool, shrink=1.0, cfg=CFG, policy={}, now=NOW)
    assert plain['holds'] == [1, 2] and plain['bar'] == 22.41
    for evidence in ({2: {'adjustment': -1.5, 'takes': []}},    # A sell take pulls the incumbent below the bar.
                     {10: {'adjustment': 1.5, 'takes': []}}):   # An add take lifts the replacement level.
        evidence = {'status': 'ok', 'players': evidence}
        result = autopilot.hold_list(autopilot.apply_pundit(roster, evidence), autopilot.apply_pundit(pool, evidence),
                                     shrink=1.0, cfg=CFG, policy={}, now=NOW, pundit=evidence)
        solid = next(p for p in result['players'] if p['id'] == 2)
        assert result['holds'] == [1, 2] and result['bar_without_pundit'] == 22.41
        assert solid['reason'] == (f"Without pundit evidence: {plain['players'][1]['reason']} "
                                   'Pundit evidence never removes a hold.')


def test_injury_status_cancels_the_pundit_hold_and_adjustment(store):
    from courtside import pundits
    pundit_take(store, 3, 'Fringe')
    feed_out = {**card(3, 12), 'injury_report': {'status': 'Out'}}
    injuries = autopilot.pundit_injuries([feed_out, card(4, 20, injury='OUT'), card(5, 20)])
    assert injuries == {3: 'OUT', 4: 'OUT', 5: 'ACTIVE'}  # The fresh feed's Out counts with ESPN status.
    evidence = autopilot.pundit_read(store, [3], NOW, injuries=injuries)
    assert evidence['players'][3]['injury_override'] == 'OUT' and evidence['players'][3]['adjustment'] == 0.0
    assert autopilot.pundit_holds(evidence) == {}
    assert autopilot.apply_pundit([card(3, 12)], evidence)[0]['projection'] == 12
    healthy = autopilot.pundit_read(store, [3], NOW, injuries={3: 'ACTIVE'})
    assert autopilot.pundit_holds(healthy)[3]['reason'] == 'pundit: Small Guy hold 2026-11-02'
    assert pundits.HOLD_DAYS == 7


def test_pundit_evidence_unavailable_is_recorded_and_never_blocks(store, account, monkeypatch):
    from courtside import pundits
    pundits.init(store.db)
    def broken(*args, **kwargs):
        raise RuntimeError('pundit read failed')
    monkeypatch.setattr(pundits, 'pundit_evidence', broken)
    result = run(store, account, FakeClient())
    assert result['status'] == 'shadow_swap', result['reason']
    assert result['pundit'] == {'version': 'pundit-evidence-v1', 'status': 'unavailable', 'as_of': NOW.isoformat(),
                                'reason': 'read failed: RuntimeError', 'players': {}}
    assert autopilot.latest_hold_list(store, 'acct')['pundit']['status'] == 'unavailable'


def nudged(card, adjustment, base=None):
    base = card['projection'] if base is None else base
    return dict(card, projection_pre_pundit=base, projection=base + adjustment, pundit_adjustment=adjustment)


@pytest.mark.parametrize('side', ['add', 'drop'])
def test_pundit_evidence_never_authorizes_a_swap(decision_inputs, side):
    plan, holds, kwargs = decision_inputs
    step = plan['today_action']['steps'][0]
    assert (step['add']['id'], step['drop']['id']) == (10, 3)
    score = lambda roster, s: autopilot.step_value(roster, s, kwargs['days'], kwargs['payload'], NOW,
                                                   kwargs['shrink'])['points']
    bare = score(kwargs['roster'], step)
    if side == 'add':  # Sol's case: +1.5 on the add lifted a refused gain past min_gain.
        step['add'] = nudged(step['add'], 1.5)
        roster = kwargs['roster']
    else:  # A sell take on the drop.
        roster = [nudged(p, -1.5) if p['id'] == 3 else p for p in kwargs['roster']]
    tipped = score(roster, step)
    assert tipped > bare
    plan['plan']['gain'] = 500
    cfg = {**CFG, 'min_gain': round((tipped + bare) / 2, 3)}
    result = autopilot.decide(plan, holds, **{**kwargs, 'roster': roster, 'cfg': cfg})
    guards = {g['name']: g for g in result['guards']}
    assert guards['min_gain']['ok'] and not guards['without_pundit']['ok'] and result['action'] == 'skip'
    assert guards['without_pundit']['detail'].startswith(f'With pundit adjustments zeroed: incremental {bare} ')
    # A swap that qualifies without pundit evidence still goes ahead; the evidence only nudged it.
    assert autopilot.decide(plan, holds, **{**kwargs, 'roster': roster})['action'] == 'swap'


def test_pundit_evidence_never_carries_the_80_percent_pool(decision_inputs, monkeypatch):
    plan, holds, kwargs = decision_inputs
    step = plan['today_action']['steps'][0]
    step['add'] = nudged(step['add'], 1.5, base=21.0)
    # Synthetic step values: the add's 80% value stays positive only with the +1.5.
    monkeypatch.setattr(autopilot, 'step_value', lambda roster, s, *a, scale=1.0: {
        'points': round(10 * (s['add']['projection'] * scale - 17.5), 2), 'credited_starts': 1})
    plan['plan']['gain'] = 500
    result = autopilot.decide(plan, holds, **kwargs)
    guards = {g['name']: g for g in result['guards']}
    assert guards['min_gain']['ok'] and guards['pool_x08']['ok'] and result['action'] == 'skip'
    assert not guards['without_pundit']['ok'] and '80% pool step -7.0 (must stay > 0)' in guards['without_pundit']['detail']


def test_sell_flag_is_journaled_only(store, account):
    pundit_take(store, 3, 'Fringe', stance='sell')
    result = run(store, account, FakeClient())
    assert result['status'] == 'shadow_swap' and result['step']['drop']['pundit_adjustment'] == -0.5
    assert result['pundit']['players']['3']['sell_flag'] is True
    assert next(g for g in result['guards'] if g['name'] == 'without_pundit')['ok']  # Qualifies without it.


@pytest.mark.parametrize('change', ['new_hold', 'superseded', 'add_take', 'read_fails'])
def test_gate_rereads_full_pundit_evidence_for_the_add_and_drop(store, account, monkeypatch, change):
    from courtside import pundits
    live(store)
    pundits.init(store.db)
    if change == 'superseded':
        pundit_take(store, 3, 'Fringe', stance='sell')
    client = FakeClient()
    def mutate(fake):
        if change == 'new_hold':
            pundit_take(store, 3, 'Fringe', published=NOW - timedelta(hours=2))
        elif change == 'superseded':
            # Sol's case: a newer stream take replaces the sell take; no hold, override or availability changes.
            pundit_take(store, 3, 'Fringe', stance='stream', published=NOW - timedelta(hours=2))
        elif change == 'add_take':
            pundit_take(store, 10, 'Streamer', stance='add', published=NOW - timedelta(hours=2))
        else:
            monkeypatch.setattr(pundits, 'pundit_evidence', lambda *a, **k: 1 / 0)
    result = gated_run(store, account, client, mutate)
    assert_unsubmitted(store, client, result)
    assert result['gate'] == 'Pundit evidence for Streamer or Fringe changed since the decision'


# -- go-live readiness ---------------------------------------------------------------

def ready_store(store, account, monkeypatch, *, runs=6, truncate=False):
    from courtside import add_path, injury_feed
    snap = {'status': 'ok', 'source': 'synthetic', 'observed_at': NOW.isoformat(), 'feed_timestamp': None,
            'sha256': 'x', 'raw_sha256': 'y', 'archive': {'status': 'saved', 'raw_sha256': 'y'}, 'players': {}}
    monkeypatch.setattr(injury_feed, 'capture', lambda db, now: snap)
    if truncate:  # The shared search budget runs out before the 80% pool sensitivity on every run.
        build = add_path.build
        def truncated(*args, **kwargs):
            plan = build(*args, **kwargs)
            plan['plan']['pool_x08_gain'] = None
            plan.setdefault('sensitivity_reasons', {})['pool_x08_gain'] = 'Shared search time budget exhausted.'
            return plan
        monkeypatch.setattr(add_path, 'build', truncated)
    seed_fa_history(store)
    stamps = [NOW + timedelta(days=d, hours=h) for d in (0, 1) for h in (0, 3, 6)][:runs]
    return [run(store, account, FakeClient(), now=at) for at in stamps], stamps[-1]


def checks(result):
    return {c['name']: c['ok'] for c in result['checks']}


def test_readiness_passes_after_clean_shadow_runs_on_two_days(store, account, monkeypatch):
    empty = autopilot.readiness(store, NOW)
    assert not empty['ready'] and list(checks(empty)) == ['fa_bias', 'shadow_runs', 'planner', 'injury_feed',
                                                         'hold_list', 'mode', 'halt']
    assert checks(empty)['mode'] and not checks(empty)['shadow_runs']
    runs, last = ready_store(store, account, monkeypatch)
    assert {r['status'] for r in runs} <= {'shadow_swap', 'skip', 'hold', 'blocked'}
    result = autopilot.readiness(store, last + timedelta(minutes=5))
    assert result['ready'], result['checks']
    detail = {c['name']: c['detail'] for c in result['checks']}
    assert detail['shadow_runs'].startswith('6 of 6 shadow runs over 2 of 2 Pacific days')
    assert detail['fa_bias'].startswith('Latest run: FA projections corrected by 2.0')
    # Stale: a day later the hold list is past 24 hours.
    assert not checks(autopilot.readiness(store, last + timedelta(hours=25)))['hold_list']


def test_readiness_fails_on_few_runs_on_one_day(store, account, monkeypatch):
    runs, last = ready_store(store, account, monkeypatch, runs=3)
    result = autopilot.readiness(store, last)
    assert not result['ready'] and checks(result) == {'fa_bias': True, 'shadow_runs': False, 'planner': True,
                                                      'injury_feed': True, 'hold_list': True, 'mode': True,
                                                      'halt': True}
    assert '3 of 6 shadow runs over 1 of 2 Pacific days' in result['checks'][1]['detail']


def test_readiness_fails_when_truncation_blocks_every_run(store, account, monkeypatch):
    runs, last = ready_store(store, account, monkeypatch, truncate=True)
    assert all(r['plan']['pool_x08_gain'] is None for r in runs)
    result = autopilot.readiness(store, last)
    assert not result['ready'] and [c['name'] for c in result['checks'] if not c['ok']] == ['planner']
    assert result['checks'][2]['detail'] == '80% pool sensitivity evaluated on 0 of 6 counted runs'


@pytest.mark.parametrize('change', ['config', 'code', 'error', 'would_halt', 'unresolved', 'live', 'thin', 'feed'])
def test_readiness_resets_or_fails(store, account, monkeypatch, change):
    from courtside import injury_feed
    runs, last = ready_store(store, account, monkeypatch)
    later, code = last + timedelta(minutes=10), None
    failing = {'config': 'shadow_runs', 'code': 'shadow_runs', 'error': 'shadow_runs', 'would_halt': 'shadow_runs',
               'unresolved': 'shadow_runs', 'live': 'mode', 'thin': 'fa_bias', 'feed': 'injury_feed'}[change]
    record = {**runs[-1], 'started_at': later.isoformat()}
    if change == 'config':
        autopilot.update_config(store, later, pin_hold=4)  # Any journaled config change restarts the count.
    elif change == 'code':
        code = {'sha256': 'changed', 'files': 1}
    elif change in ('error', 'would_halt'):
        autopilot.journal(store, 'acct', 'run', {**record, 'status': 'skip', 'would_halt': True}
                          if change == 'would_halt' else {**record, 'status': 'error'}, later)
    elif change == 'unresolved':
        store.append_swap({'attempt_id': 'manual', 'account_id': 'acct', 'time': later.isoformat(),
                           'status': 'submitting', 'add': {'id': 10}, 'drop': {'id': 3}})
    elif change == 'live':
        autopilot.update_config(store, later, mode='live')
    elif change == 'thin':
        autopilot.journal(store, 'acct', 'run', {**record, 'fa_bias': {**record['fa_bias'], 'status': 'thin'}}, later)
    else:
        monkeypatch.setattr(injury_feed, 'capture', lambda db, now: {'status': 'unavailable', 'players': {}})
        run(store, account, FakeClient(), now=later)
    result = autopilot.readiness(store, later + timedelta(minutes=1), code=code)
    assert not result['ready'] and not checks(result)[failing], result['checks']


@pytest.mark.parametrize('stop', ['kill_switch', 'halt'])
def test_readiness_fails_while_killed_or_halted(store, account, monkeypatch, stop):
    runs, last = ready_store(store, account, monkeypatch)
    assert autopilot.readiness(store, last)['ready']
    if stop == 'kill_switch':
        autopilot.kill_path().write_text('owner halt\n')
    else:
        autopilot.halt(store, 'acct', last, reason='checking', source='owner', notifier=lambda alert: True)
    result = autopilot.readiness(store, last)
    assert not result['ready'] and [c['name'] for c in result['checks'] if not c['ok']] == ['halt']
    assert ('kill switch present' if stop == 'kill_switch' else 'halted since') in result['checks'][-1]['detail']
    if stop == 'kill_switch':
        assert not autopilot.readiness_report(last, Path(store.path))['ready']


@pytest.mark.parametrize('between', ['run', 'killed', 'no_hash'])
def test_readiness_resets_on_a_code_rollback(store, account, monkeypatch, between):
    runs, last = ready_store(store, account, monkeypatch)
    original = autopilot.code_fingerprint()
    assert autopilot.readiness(store, last)['ready']
    if between == 'no_hash':  # A run with a missing hash is a boundary too.
        autopilot.journal(store, 'acct', 'run', {'status': 'error', 'mode': 'shadow'}, last + timedelta(hours=1))
    else:
        with monkeypatch.context() as patch:  # Code B for one run (Sol's case: a killed run), then back to A.
            patch.setattr(autopilot, 'code_fingerprint', lambda root=None: {'sha256': 'code-b', 'files': 1})
            if between == 'killed':
                autopilot.kill_path().write_text('stop')
            client = FakeClient()
            b = run(store, account, client, now=last + timedelta(hours=1))
            autopilot.kill_path().unlink(missing_ok=True)
        assert b['status'] == ('killed' if between == 'killed' else b['status']) and b['code'] == 'code-b'
        assert b['config'] == runs[-1]['config'] and (between != 'killed' or client.reads == 0)
    assert autopilot.code_fingerprint() == original
    result = autopilot.readiness(store, last + timedelta(hours=2))
    assert not result['ready'] and result['checks'][1]['detail'].startswith('0 of 6 shadow runs')
    run(store, account, FakeClient(), now=last + timedelta(hours=3))
    result = autopilot.readiness(store, last + timedelta(hours=3))
    assert not result['ready'] and result['checks'][1]['detail'].startswith('1 of 6 shadow runs')


def test_readiness_is_read_only_from_the_cli(store, account, monkeypatch, capsys):
    import hashlib
    ready_store(store, account, monkeypatch, runs=2)
    path = Path(store.path)
    before = hashlib.sha256(path.read_bytes()).hexdigest()
    monkeypatch.setattr('sys.argv', ['courtside', 'autopilot', '--readiness'])
    assert cli.main() == 1
    printed = json.loads(capsys.readouterr().out)
    assert printed['ready'] is False and printed['read_only'] and len(printed['checks']) == 7
    assert hashlib.sha256(path.read_bytes()).hexdigest() == before
    assert 'secret-cookie' not in json.dumps(printed) and SWID not in json.dumps(printed)
    missing = path.parent / 'absent' / 'courtside.sqlite3'
    assert autopilot.readiness_report(NOW, missing)['checks'][0]['name'] == 'store' and not missing.parent.exists()


def test_code_fingerprint_covers_only_the_executor_and_the_transaction_module(tmp_path):
    # readiness-v2 (owner, 2026-11-10): other decision modules are guarded by behaviour tests, not by a reset.
    import shutil
    for package in ('courtside', 'espn'):
        shutil.copytree(ROOT / 'backend' / package, tmp_path / package,
                        ignore=shutil.ignore_patterns('__pycache__'))
    base = autopilot.code_fingerprint(tmp_path)
    assert base == autopilot.code_fingerprint(tmp_path) and base['files'] == 2
    for name in ('courtside/autopilot.py', 'courtside/pundits.py', 'courtside/market.py', 'espn/espn_client.py'):
        path = tmp_path / name
        path.write_text(path.read_text() + '\n# changed\n')
        assert autopilot.code_fingerprint(tmp_path) == base, name
    for name in ('courtside/autopilot_live.py', 'espn/roster_swap.py'):
        path = tmp_path / name
        path.write_text(path.read_text() + '\n# changed\n')
        changed = autopilot.code_fingerprint(tmp_path)
        assert changed['sha256'] != base['sha256'], name
        base = changed


def test_recent_pickups_keep_the_free_agent_correction():
    now = datetime(2026, 11, 9, 20, tzinfo=timezone.utc)
    ms = lambda days: (now - timedelta(days=days)).timestamp() * 1000
    entries = [{'playerId': 1, 'acquisitionType': 'ADD', 'acquisitionDate': ms(0.5)},
               {'playerId': 2, 'acquisitionType': 'DRAFT', 'acquisitionDate': ms(40)},
               {'playerId': 3, 'acquisitionType': 'ADD', 'acquisitionDate': ms(autopilot.FA_BIAS_DAYS + 1)},
               {'playerId': 4, 'acquisitionType': 'TRADE', 'acquisitionDate': ms(2)}]
    assert autopilot.recent_pickups(entries, now) == {1}
    roster = [{'id': i, 'projection': 29.2} for i in (1, 2, 3, 4)]
    bias = {'status': 'ok', 'bias': 4.2}
    out = {p['id']: p['projection'] for p in autopilot.correct_pickups(roster, bias, {1})}
    assert out == {1: pytest.approx(25.0), 2: 29.2, 3: 29.2, 4: 29.2}
    # A thin bias corrects nobody, rostered or not.
    assert [p['projection'] for p in autopilot.correct_pickups(roster, {'status': 'thin', 'bias': 0.0}, {1})] == [29.2] * 4


def test_after_lock_hold_basis_is_fresh_with_locked_pool(store, account, monkeypatch):
    inputs = autopilot_live.gather(store, account, FakeClient(), NOW, games)
    raw = []
    pool = [dict(p, roster_locked=True) for p in inputs['pool_observed']]
    roster = inputs['roster_observed']
    # A stale hold list must not retain a cooldown once every planned drop is tomorrow.
    store.set_preference(autopilot.CONFIG_KEY, {'rotating_spots': 2})
    result = autopilot.planner_basis(store, account, roster, pool, raw, inputs['shrink'], inputs['policy'],
                                    [{'statId': 0, 'points': 1}], NOW, drops_today=False)
    assert result['basis']['hold_list'] == 'fresh'
    assert result['basis']['rotating']['droppable']
    assert all(p['roster_locked'] for p in result['pool'])  # Execution flags survive.


@pytest.mark.parametrize('failure', [None, 'add_failed', 'add_unknown', 'counter_changed', 'lock_changed'])
def test_free_lane_lifecycle_and_partial_failure(store, account, monkeypatch, failure):
    from courtside import add_path, analytics_context, free_moves
    monkeypatch.setattr(free_moves, 'return_paths', lambda *a, **k: [{'drop_id': 10, 'matchup_gain': 20, 'truncated': False}])
    from espn.roster_swap import SwapRefused
    from courtside.market import player_card
    moment = datetime(2026, 11, 10, 18, tzinfo=timezone.utc)
    client = FakeClient()
    client.roster.pop(3)
    client.roster[5] = (client.roster[5][0], 12)
    sent = []
    def gather(*args, **kwargs):
        base = client.get_league([])
        return {'base': base, 'roster': [player_card(e, SEASON) for e in base['teams'][0]['roster']['entries']],
                'roster_entries': base['teams'][0]['roster']['entries'], 'policy': {}, 'pool': [],
                'slates': [{'date': moment.astimezone(autopilot.PT).date().isoformat()}],
                'rules': {}, 'through': None, 'shrink': 1, 'matchup': 2,
                'fraud': autopilot.fraud_read(store.db, moment)}
    monkeypatch.setattr(autopilot_live, 'gather', gather)
    monkeypatch.setattr(analytics_context, 'deadline', lambda *a: {'state': 'open'})
    with client.fresh_reads():
        inputs = gather()
    out = next(p for p in inputs['roster'] if p['id'] == 5)
    add = card(10, 24, name='Streamer')
    route = {'kind': 'ir_add', 'steps': [{'ir': out, 'add': add}]}
    monkeypatch.setattr(add_path, 'build', lambda *a, **k: {'free_move': route, 'budget': {'reserve_adds': 1}})
    cfg = autopilot.config(store)
    holds = {'holds': [], 'players': []}
    def lineup(member, team, period, items):
        for item in items:
            p, slot = client.roster[item['playerId']]
            client.roster[item['playerId']] = p, item['toLineupSlotId']
        if failure == 'counter_changed':
            client.used = 6
        if failure == 'lock_changed':
            monkeypatch.setattr(analytics_context, 'deadline', lambda *a: {'state': 'locked'})
        return {'status': 'ok'}
    client.post_lineup_transaction = lineup
    def swap(member, team, period, add_id, drop_id):
        if add_id and failure == 'add_failed':
            raise OSError('mock failure')
        if drop_id:
            client.roster.pop(drop_id)
        if add_id:
            client.roster[add_id] = client.pool.pop(add_id)[0], 12
            client.used += 1
        if add_id and failure == 'add_unknown':
            raise OSError('mock timeout after acceptance')
        return {'status': 'ok'}
    client.post_free_agent_swap = swap
    def execute():
        return autopilot_live.execute_free_move(client, inputs, route, store=store, account=account, cfg=cfg,
            hold_row=holds, reserve=1, clock=lambda: moment, games_for_day=lambda day: {5: {}}, notifier=sent.append)
    if failure:
        with pytest.raises((OSError, SwapRefused)): execute()
        assert client.roster[5][1] == 13
        assert autopilot.halt_state(store, 'acct')['halted']
        assert autopilot_live.free_lifecycle(store, 'acct')[0]['status'] == 'adding'
        with pytest.raises(SwapRefused): execute()
        assert (10 in client.roster) == (failure == 'add_unknown')
        return
    assert execute()['status'] == 'free_move_ok'
    assert client.roster[5][1] == 13 and 10 in client.roster
    # Another run cannot fill again; on return only the recorded placeholder is dropped.
    with client.fresh_reads(): inputs = gather()
    assert execute()['status'] == 'free_move_hold'
    assert client.used == 2
    moment += timedelta(days=1)
    client.roster[5][0]['injuryStatus'] = 'ACTIVE'
    with client.fresh_reads(): inputs = gather()
    holds['holds'] = [10]
    assert execute()['status'] == 'free_move_owner_call'
    assert 10 in client.roster
    holds['holds'] = []
    assert execute()['status'] == 'free_move_ok'
    assert 10 not in client.roster and client.roster[5][1] == 12
    assert autopilot_live.free_lifecycle(store, 'acct')[0]['status'] == 'closed'


def test_manual_free_placeholder_requires_one_verified_same_day_add(store, account):
    roster = [card(5, 45, slot=13), card(10, 24)]
    assert autopilot_live.manual_placeholder(store, account, roster) is None
    store.append_run({'account_id': 'acct', 'created_at': '2026-11-10T16:15:00+00:00', 'status': 'ok',
                      'moves': [{'playerId': 5, 'toLineupSlotId': 13}]})
    event = {'account_id': 'acct', 'time': '2026-11-10T16:16:00+00:00', 'status': 'ok',
             'add': {'id': 10}, 'drop': None}
    store.append_swap(event)
    adopted = autopilot_live.manual_placeholder(store, account, roster)
    assert adopted['out_id'] == 5 and adopted['placeholder_id'] == 10 and adopted['adopted']
    store.append_swap({**event, 'add': {'id': 11}})
    assert autopilot_live.manual_placeholder(store, account, roster + [card(11, 22)]) is None


def test_an_ordinary_ir_stash_does_not_stop_the_paid_path(store, account):
    # The default roster keeps 'Hurt' OUT in IR with no free-move journal: not the lane's absence.
    sent = []
    result = run(store, account, FakeClient(), sent=sent)
    assert result['status'] == 'shadow_swap' and 'free_move' not in result
    assert not any('IR occupied' in text for text in sent)
    assert autopilot_live.free_lifecycle(store, 'acct') == []


def test_the_lane_waits_for_its_start_date(store, account, monkeypatch):
    monkeypatch.setattr(autopilot_live, 'FREE_MOVES_START', NOW + timedelta(hours=1))
    route = {'kind': 'ir_add', 'steps': [{}]}
    assert autopilot_live.execute_free_move(None, {}, route, store=store, account=account, cfg=autopilot.config(store),
        hold_row={}, reserve=0, clock=lambda: NOW, games_for_day=games, notifier=None) is None


def approve(store, account, client, **kwargs):
    return autopilot_live.approve_plan(store, account, client=client, now=NOW, games_for_day=games, **kwargs)


def test_approved_plan_preview_saves_nothing_and_matches_scheduled_build(store, account):
    seed_fa_history(store)
    before = '\n'.join(store.db.iterdump())
    preview = approve(store, account, FakeClient())
    assert not preview['saved'] and preview['approved_plan']['steps']
    assert '\n'.join(store.db.iterdump()) == before
    saved = approve(store, account, FakeClient(), confirm=True)['approved_plan']
    assert saved == preview['approved_plan']
    assert saved['capture']['scoring_period'] == 12
    assert saved['steps'][0] == {'date': '2026-11-03', 'add_id': 10, 'add_name': 'Streamer',
                                'drop_id': 3, 'drop_name': 'Fringe', 'status': 'pending'}


def test_approved_plan_submits_in_shadow_and_counts_as_live(store, account, monkeypatch):
    seed_fa_history(store)
    client = FakeClient()
    approve(store, account, client, confirm=True)
    sent = []
    result = run(store, account, client, sent=sent)
    assert result['status'] == 'plan_swap' and result['verified']
    assert client.posts == [(SWID, 3, 12, 10, 3)]
    assert not sent  # Success pushes only through autopilot_push, after the run is journaled.
    plan = store.get_preference('approved_plan:acct')
    assert plan['steps'][0]['status'] == 'done'
    history = autopilot.matchup_history(store, 'acct', SEASON, 2, '2026-11-03')
    assert history['live_today'] == 1 and history['shadow_today'] == 0
    again = run(store, account, client)
    assert again['status'] == 'hold' and len(client.posts) == 1  # The fresh plan cuts no hold: nothing left today.
    from courtside import autopilot_push
    text = autopilot_push.message(result)[1]
    assert 'added Streamer, dropped Fringe' in text and 'expected' not in text
    readiness = autopilot.readiness(store, NOW)
    shadow_check = next(c for c in readiness['checks'] if c['name'] == 'shadow_runs')
    assert shadow_check['detail'].startswith('0 of 6 shadow runs')
    pushed = []
    monkeypatch.setattr(autopilot_push.out_starter, 'load', lambda store: {})
    monkeypatch.setattr(autopilot_push.out_starter, 'push', lambda *args, **kw: pushed.append(args) or True)
    # The later hold is a new decision, so it pushes once too; a refused step-changed run did not.
    assert autopilot_push.run(store, NOW)['pushed'] == [result['run_id'], again['run_id']]
    assert autopilot_push.run(store, NOW)['push'] == 'none' and len(pushed) == 2


@pytest.mark.parametrize('change', ['add', 'drop', 'tomorrow', 'hold', 'thin_bias'])
def test_approved_plan_never_substitutes_and_pages_once(store, account, change):
    if change != 'thin_bias':
        seed_fa_history(store)
    client = FakeClient()
    plan = approve(store, account, client, confirm=True)['approved_plan']
    if change in {'add', 'drop'}:
        plan['steps'][0][f'{change}_id'] = 999
        plan['steps'][0][f'{change}_name'] = 'Approved player'
    if change == 'tomorrow':
        plan['steps'][0]['date'] = '2026-11-04'
    store.set_preference('approved_plan:acct', plan)
    if change == 'hold':
        autopilot.update_config(store, NOW, pin_hold=3)
    sent = []
    for _ in range(2):
        result = run(store, account, client, sent=sent)
        assert result['status'] == 'plan_step_changed'
    assert not client.posts and len(sent) == 1
    assert sent[0].startswith('Plan step changed: approved ')
    assert 'gain' not in sent[0] and 'points' not in sent[0]
    assert all(s['status'] == 'pending' for s in store.get_preference('approved_plan:acct')['steps'])


@pytest.mark.parametrize('expiry', ['matchup', 'cancel', 'off', 'kill', 'end'])
def test_approved_plan_expiry(store, account, expiry):
    seed_fa_history(store)
    client = FakeClient()
    plan = approve(store, account, client, confirm=True)['approved_plan']
    if expiry == 'matchup':
        plan['matchup'] = 1
    elif expiry == 'end':
        plan['through'] = '2026-11-02'
    store.set_preference('approved_plan:acct', plan)
    if expiry == 'cancel':
        autopilot.cancel_plan(store, 'acct')
    elif expiry == 'off':
        autopilot.update_config(store, NOW, mode='off')
    elif expiry == 'kill':
        autopilot.kill_path().write_text('stop')
    result = run(store, account, client)
    assert result['status'] == {'off': 'off', 'kill': 'killed'}.get(expiry, 'shadow_swap')
    assert not client.posts and store.get_preference('approved_plan:acct') is None


def test_approved_plan_missed_step_skipped_later_pending(store, account):
    seed_fa_history(store)
    plan = approve(store, account, FakeClient(), confirm=True)['approved_plan']
    plan['steps'][0]['date'] = '2026-11-02'
    plan['steps'].append(dict(plan['steps'][0], date='2026-11-04'))
    store.set_preference('approved_plan:acct', plan)
    result = run(store, account, FakeClient())
    assert result['status'] == 'plan_step_changed'
    statuses = [s['status'] for s in store.get_preference('approved_plan:acct')['steps']]
    assert statuses[0] == 'skipped' and statuses[-1] == 'pending'


@pytest.mark.parametrize('change', ['reserve', 'add_unknown', 'counter_changed', 'lock_changed', 'cancel'])
def test_approved_plan_reuses_live_submission_guards(store, account, monkeypatch, change):
    from courtside import add_path
    seed_fa_history(store)
    client = FakeClient()
    approve(store, account, client, confirm=True)
    if change == 'reserve':
        original = add_path.build
        def reserving(*args, **kwargs):
            plan = original(*args, **kwargs)
            plan['budget']['reserve_adds'] = 1
            return plan
        monkeypatch.setattr(add_path, 'build', reserving)
    def changed(views, fake):
        if views != REVALIDATION:
            return
        if change in {'reserve', 'counter_changed'}:
            fake.used = 6 if change == 'reserve' else 7
        elif change == 'add_unknown':
            fake.pool.pop(10, None)
        elif change == 'lock_changed':
            fake.locked.add(3)
        elif change == 'cancel':
            autopilot.cancel_plan(store, 'acct')
    client.on_read = changed
    result = run(store, account, client)
    assert result['status'] == ('skip' if change in {'cancel', 'lock_changed'} else 'halted'), result
    assert not client.posts
    if change not in {'cancel', 'lock_changed'}:
        assert autopilot.halt_state(store, 'acct')['halted']
        assert store.get_preference('approved_plan:acct')['steps'][0]['status'] == 'pending'


def test_approved_plan_cli_preview_confirm_cancel(store, account, monkeypatch, capsys):
    seed_fa_history(store)
    class FrozenDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            return NOW
    monkeypatch.setattr(cli, 'datetime', FrozenDatetime)
    original = autopilot_live.approve_plan
    def fresh(store, account, **kwargs):
        return original(store, account, client=FakeClient(), games_for_day=games,
                        now=NOW, confirm=kwargs['confirm'])
    monkeypatch.setattr(autopilot_live, 'approve_plan', fresh)
    def call(*args):
        monkeypatch.setattr('sys.argv', ['courtside', 'autopilot', *args])
        cli.main()
        return json.loads(capsys.readouterr().out)
    assert not call('--approve-plan')['saved']
    assert store.get_preference('approved_plan:acct') is None
    assert call('--approve-plan', '--confirm')['saved']
    assert call('--status')['approved_plan']
    assert call('--cancel-plan')['approved_plan'] is None
    assert run(store, account, FakeClient())['status'] == 'shadow_swap'


def test_approved_plan_free_lane_still_first(store, account, monkeypatch):
    from courtside import add_path
    seed_fa_history(store)
    client = FakeClient()
    approve(store, account, client, confirm=True)
    original = add_path.build
    def free_first(*args, **kwargs):
        plan = original(*args, **kwargs)
        plan['free_move'] = {'kind': 'ir_add'}
        return plan
    monkeypatch.setattr(add_path, 'build', free_first)
    monkeypatch.setattr(autopilot_live, 'execute_free_move', lambda *a, **kw: {
        'status': 'free_move_ok', 'reason': 'Verified free move'})
    result = run(store, account, client)
    assert result['status'] == 'free_move_ok' and not client.posts
    assert store.get_preference('approved_plan:acct')['steps'][0]['status'] == 'pending'


def test_blocked_free_lane_journals_which_guard_refused(store, account, monkeypatch):
    from courtside import add_path
    from espn.roster_swap import SwapRefused
    seed_fa_history(store)
    original = add_path.build
    def free_first(*args, **kwargs):
        plan = original(*args, **kwargs)
        plan['free_move'] = {'kind': 'ir_add'}
        return plan
    def refuse(*a, **kw):
        raise SwapRefused('Whole-matchup path search incomplete')
    monkeypatch.setattr(add_path, 'build', free_first)
    monkeypatch.setattr(autopilot_live, 'execute_free_move', refuse)
    client = FakeClient()
    result = run(store, account, client)
    assert result['status'] == 'free_move_blocked' and not client.posts
    assert result['refusal'] == 'Whole-matchup path search incomplete'


def test_approved_plan_unknown_post_halts_without_retry(store, account):
    seed_fa_history(store)
    client = FakeClient(fail_post=OSError('private response'))
    approve(store, account, client, confirm=True)
    sent, alerts = [], []
    first = run(store, account, client, sent=sent, alerts=alerts)
    assert first['status'] == 'halted' and 'private response' not in first['reason']
    second = run(store, account, client, sent=sent, alerts=alerts)
    # An approved plan never mutes the halt alert, and a halt is not a "plan step changed" page.
    assert second['status'] == 'halted' and len(client.posts) == 1 and len(alerts) == 1 and not sent
    assert store.get_preference('approved_plan:acct')['steps'][0]['status'] == 'pending'


def test_approved_plan_daily_cap_blocks_another_exact_step(store, account):
    seed_fa_history(store)
    client = FakeClient()
    plan = approve(store, account, client, confirm=True)['approved_plan']
    first = run(store, account, client)
    assert first['status'] == 'plan_swap'
    # Even a fresh approval for the same day cannot spend a second paid add.
    store.set_preference('approved_plan:acct', plan)
    client = FakeClient()
    result = run(store, account, client)
    assert result['status'] == 'plan_step_changed' and not client.posts
    assert any(g['name'] == 'daily_cap' and not g['ok'] for g in result['guards'])


def test_approved_plan_killed_during_submission_expires_approval(store, account):
    seed_fa_history(store)
    client = FakeClient()
    approve(store, account, client, confirm=True)
    def kill(views, fake):
        if views == REVALIDATION:
            autopilot.kill_path().write_text('stop')
    client.on_read = kill
    result = run(store, account, client)
    assert result['status'] == 'killed' and not client.posts
    assert store.get_preference('approved_plan:acct') is None


def test_approved_soft_held_drop_executes_but_unattended_refuses(store, account):
    seed_fa_history(store)
    pundit_take(store, 3, 'Fringe')
    client = FakeClient()
    unattended = run(store, account, client)
    assert unattended['status'] == 'skip' and not client.posts
    assert any(g['name'] == 'drop_not_held' and not g['ok'] for g in unattended['guards'])
    approval = approve(store, account, client, confirm=True)['approved_plan']
    assert approval['steps'][0]['drop_id'] == 3
    result = run(store, account, client)
    assert result['status'] == 'plan_swap', result['reason']
    assert len(client.posts) == 1


def test_unattended_risk_budget_refuses_even_when_drop_unheld(store, account, monkeypatch):
    real = autopilot_live.build_plan
    def costly(*args, **kwargs):
        roster, pool, path = real(*args, **kwargs)
        path['plan']['keep_cost_spent'] = 5
        return roster, pool, path
    monkeypatch.setattr(autopilot_live, 'build_plan', costly)
    client = FakeClient()
    result = run(store, account, client)
    assert result['status'] == 'skip' and not client.posts
    assert any(g['name'] == 'risk_budget' and not g['ok'] for g in result['guards'])
    autopilot.update_config(store, NOW, risk_budget=5)
    assert run(store, account, client)['status'] == 'shadow_swap'


def test_planner_version_gate_follows_module_version(decision_inputs, monkeypatch):
    from courtside import add_path
    plan, holds, kwargs = decision_inputs
    monkeypatch.setattr(add_path, 'VERSION', 'add-path-future-test')
    plan['version'] = add_path.VERSION
    result = autopilot.decide(plan, holds, **kwargs)
    assert next(g for g in result['guards'] if g['name'] == 'planner')['ok']


def test_standalone_step_guard_matches_shared_forced_planner(decision_inputs):
    from courtside import add_path
    plan, _, k = decision_inputs
    step = plan['today_action']['steps'][0]
    forced = add_path.build(k['roster'], [step['add']], k['days'], k['payload'], k['now'],
        {'cap': 1, 'used_matchup': 0, 'remaining_matchup': 1, 'counter_verified': True},
        k['days'][-1]['date'], shrink=k['shrink'], first={'add_id': step['add']['id'],
        'drop_id': step['drop']['id'], 'effective_date': step['effective_date']})
    value = autopilot.step_value(k['roster'], step, k['days'], k['payload'], k['now'], k['shrink'])
    assert not forced['blocked_reason'] and value['points'] == forced['plan']['gain']


@pytest.fixture(autouse=True)
def flat_availability_basis(monkeypatch):
    """Keep these numerical integration baselines on the exact rollback rule."""
    monkeypatch.setenv("COURTSIDE_ACTIVE_AVAILABILITY", "flat-0.97")


@pytest.mark.parametrize('approved', [False, True])
def test_recent_games_price_requires_exact_approval(decision_inputs, approved):
    plan, holds, kwargs = decision_inputs
    step = plan['today_action']['steps'][0]
    step['add']['price_label'] = autopilot.FALLBACK_LABEL
    if approved:
        kwargs['approved_step'] = {'add_id': step['add']['id'], 'drop_id': step['drop']['id'],
                                  'date': step['effective_date'], 'status': 'pending'}
    result = autopilot.decide(plan, holds, **kwargs)
    guard = next(g for g in result['guards'] if g['name'] == 'espn_projection_available')
    assert guard['ok'] is approved
    if not approved:
        assert result['action'] != 'swap'


def test_cli_sets_the_lineup_right_after_a_verified_free_move():
    from courtside import cli
    calls = []
    def lineup(store, account, **kw):
        calls.append(kw)
        return [{'status': 'ok', 'moves': 1}]
    done = cli.autopilot_run(None, {}, run=lambda s, a: {'status': 'free_move_ok'}, lineup=lineup)
    assert done['lineup'] == [{'status': 'ok', 'moves': 1}]
    assert calls[0]['apply'] is True and calls[0]['future_days'] == 0 and calls[0]['start'] == calls[0]['today']
    held = cli.autopilot_run(None, {}, run=lambda s, a: {'status': 'hold'}, lineup=lineup)
    assert 'lineup' not in held and len(calls) == 1
    swapped = cli.autopilot_run(None, {}, run=lambda s, a: {'status': 'swapped', 'verified': True}, lineup=lineup)
    assert swapped['lineup'] and len(calls) == 2
    def broken(*a, **kw):
        raise OSError('espn down')
    failed = cli.autopilot_run(None, {}, run=lambda s, a: {'status': 'free_move_ok'}, lineup=broken)
    assert failed['status'] == 'free_move_ok' and failed['lineup'][0]['error'] == 'OSError'


def test_approved_plan_day_without_a_step_keeps_the_normal_decision(store, account):
    # 2026-11-14: a step approved for tomorrow turned every planner hold today into plan_step_changed.
    seed_fa_history(store)
    plan = approve(store, account, FakeClient(), confirm=True)['approved_plan']
    plan['steps'][0]['date'] = '2026-11-04'
    store.set_preference('approved_plan:acct', plan)
    weak = {i: (player(i, f'Weak {i}', 5), 'FREEAGENT') for i in (10, 11, 12, 14)}
    client, sent = FakeClient(pool=weak), []
    result = run(store, account, client, sent=sent)
    assert result['status'] == 'hold' and result['authorization'] == 'approved_plan'
    assert not client.posts and not sent and not result.get('plan_push_suppressed')
    assert store.get_preference('approved_plan:acct')['steps'][0]['status'] == 'pending'


# -- fa-realized-v1 (owner early promotion 2026-11-17) ---------------------------

def test_fa_realized_shrinks_free_agents_toward_their_played_games_and_off_restores_espn_minus_bias(store):
    # Scoot Henderson, 2026-11-17: ESPN - fa_bias read 18.3/g while he averaged 8.5 over 13 games.
    from courtside import breakouts
    breakouts.init(store)
    tip = NOW - timedelta(days=20)
    games = [(f'g{i}', False, 8.0) for i in range(12)] + [('dnp', True, 0.0)]
    for i, (event, dnp, points) in enumerate(games):
        at = tip + timedelta(days=i)
        store.db.execute('INSERT INTO breakout_games VALUES(?,?,?,?,?)', ('acct', SEASON, 77, event, json.dumps({
            'event_id': event, 'tipoff': at.isoformat(), 'observed_at': (at + timedelta(hours=4)).isoformat(),
            'dnp': dnp, 'minutes': 0 if dnp else 22, 'stats': {'0': points}})))
    future = NOW + timedelta(hours=1)
    store.db.execute('INSERT INTO breakout_games VALUES(?,?,?,?,?)', ('acct', SEASON, 77, 'later', json.dumps({
        'event_id': 'later', 'tipoff': future.isoformat(), 'observed_at': (future + timedelta(hours=4)).isoformat(),
        'dnp': False, 'minutes': 30, 'stats': {'0': 60.0}})))
    store.db.commit()
    scoring, bias = [{'stat_id': 0, 'points': 1}], {'status': 'ok', 'bias': 4.0}
    realized = autopilot.fa_realized(store.db, 'acct', SEASON, NOW, scoring, enabled=True)
    assert realized['players'][77] == (96.0, 12)  # DNPs and games not yet played are not history.
    pool = autopilot.correct_pool([card(77, 22.0), card(78, 22.0)], bias)
    assert [p['projection'] for p in pool] == [18.0, 18.0]
    shrink = 0.9
    blended = {p['id']: p for p in autopilot.apply_realized(pool, realized, shrink)}
    # Taken in the post-shrink space the test scored: (96 + 10 x 18 x .9) / 22, back on the pre-shrink scale.
    assert blended[77]['projection'] == pytest.approx((96.0 + 10 * 18.0 * shrink) / 22 / shrink)
    assert blended[77]['projection_pre_realized'] == 18.0 and blended[77]['realized_games'] == 12
    assert blended[78]['projection'] == 18.0  # No played games: unchanged.
    off = autopilot.fa_realized(store.db, 'acct', SEASON, NOW, scoring, enabled=False)
    assert off['status'] == 'off' and autopilot.apply_realized(pool, off, shrink) == pool
    assert autopilot.apply_realized(pool, None, shrink) == pool
    # roster-realized-v1 scope: all our players when on; only recent pickups (free-agent scale) when off.
    cfg = autopilot.parse({})
    assert autopilot.realized_scope(cfg, {77}) == (True, None)
    assert autopilot.realized_scope(autopilot.parse({'roster_realized': 'off'}), {77}) == (True, {77})
    assert autopilot.realized_scope(autopilot.parse({'roster_realized': 'off', 'fa_realized': 'off'}), {77}) == (False, set())
    ours = [card(77, 22.0, status='ONTEAM'), card(79, 22.0, status='ONTEAM')]
    assert autopilot.apply_realized(ours, realized, shrink, set())[0]['projection'] == 22.0


def test_fa_realized_switch_is_an_owner_config_change_that_never_runs_autopilot(store, monkeypatch, capsys):
    assert autopilot.config(store)['fa_realized'] == 'on'
    monkeypatch.setattr('sys.argv', ['courtside', 'autopilot', '--fa-realized', 'off'])
    cli.main()
    assert json.loads(capsys.readouterr().out)['fa_realized'] == 'off'
    monkeypatch.setattr('sys.argv', ['courtside', 'autopilot', '--roster-realized', 'off'])
    cli.main()
    assert json.loads(capsys.readouterr().out)['roster_realized'] == 'off'
    assert not autopilot.entries(store, 'acct', ('run',))
    for key in ('fa_realized', 'roster_realized'):
        with pytest.raises(autopilot.ConfigError):
            autopilot.parse({key: 'maybe'})


# -- observed-v1 and stream-worth-v1 (owner 2026-11-21) ------------------------------------------------------------

@pytest.mark.owner_rules
def test_observed_value_sits_halfway_between_last_five_and_season_without_espn():
    realized = {'k': 10, 'players': {1: (200.0, 10), 2: (200.0, 10)}, 'recent': {1: (150.0, 5), 2: (60.0, 2)}}
    cards = [{'id': 1, 'projection': 40.0}, {'id': 2, 'projection': 40.0}]
    hot, thin = autopilot.apply_realized(cards, realized, 0.8)
    assert hot['value_basis'] == 'observed-v1' and hot['projection'] == pytest.approx((30 + 20) / 2 / 0.8)
    assert 'value_basis' not in thin  # Two recent games: fa-/roster-realized-v1 as before.
    assert thin['projection'] == pytest.approx((200 + 10 * 40 * 0.8) / 20 / 0.8)
    assert autopilot.DEFAULTS['observed'] == 'on' and autopilot.DEFAULTS['stream_worth'] == 'since'


@pytest.mark.owner_rules
def test_stream_health_needs_most_team_games_and_the_latest_one():
    import sqlite3
    now = datetime(2026, 11, 22, 18, tzinfo=timezone.utc)
    db = sqlite3.connect(':memory:')
    db.execute('CREATE TABLE breakout_games (account_id TEXT, season INTEGER, player_id INTEGER, payload TEXT)')
    days = {f'2026-11-{d:02d}': [7] for d in (12, 14, 16, 18, 20)}

    def game(pid, day):
        tip = datetime.fromisoformat(f'2026-11-{day:02d}T03:00:00+00:00') + timedelta(days=1)  # 7 PM PT that date.
        db.execute('INSERT INTO breakout_games VALUES (?,?,?,?)', ('a', 2027, pid, json.dumps(
            {'tipoff': tip.isoformat(), 'observed_at': (tip + timedelta(hours=3)).isoformat(), 'minutes': 25,
             'stats': {'0': 20}})))
    for day in (12, 14, 16, 18, 20):
        game(1, day)                  # Every game.
    for day in (12, 14, 16, 18):
        game(2, day)                  # Missed the latest.
    for day in (14, 20):
        game(3, day)                  # Two of five.
    rows = autopilot.stream_health(db, {'id': 'a', 'season': 2027}, now, days, [{'stat_id': 0, 'points': 1}],
                                   [{'id': i, 'team': 7} for i in (1, 2, 3)] + [{'id': 4, 'team': 9}])
    assert [rows[i]['ok'] for i in (1, 2, 3, 4)] == [True, False, False, False]
    assert (rows[2]['played'], rows[2]['team_games'], rows[2]['played_last']) == (4, 5, False)


@pytest.mark.owner_rules
def test_since_counts_only_games_after_he_joined_or_came_off_out():
    # stream-worth-v1.2 (owner 2026-11-26, Kevin Porter Jr.): skip games a snapshot explains, keep unexplained DNPs.
    import sqlite3
    now = datetime(2026, 11, 22, 18, tzinfo=timezone.utc)
    db = sqlite3.connect(':memory:')
    db.execute('CREATE TABLE breakout_games (account_id TEXT, season INTEGER, player_id INTEGER, payload TEXT)')
    db.execute('CREATE TABLE free_agent_snapshots (account_id TEXT, season INTEGER, captured_at TEXT, scoring_date TEXT,'
               ' payload TEXT)')
    days = {f'2026-11-{d:02d}': [7] for d in (12, 14, 16, 18, 20)}

    def game(pid, day):
        tip = datetime.fromisoformat(f'2026-11-{day:02d}T03:00:00+00:00') + timedelta(days=1)
        db.execute('INSERT INTO breakout_games VALUES (?,?,?,?)', ('a', 2027, pid, json.dumps(
            {'tipoff': tip.isoformat(), 'observed_at': (tip + timedelta(hours=3)).isoformat(), 'minutes': 25,
             'stats': {'0': 20}})))

    def snapshot(day, cards):
        db.execute('INSERT INTO free_agent_snapshots VALUES (?,?,?,?,?)', ('a', 2027, f'2026-11-{day:02d}T16:00:00+00:00',
                                                                         f'2026-11-{day:02d}', json.dumps({'pool': cards})))
    for day in (12, 14, 16, 18, 20):
        snapshot(day, [{'id': 1, 'team': 0, 'injury': 'ACTIVE'},                            # Unsigned until today.
                       {'id': 6, 'team': 7 if day >= 20 else 0, 'injury': 'ACTIVE'},       # Signed, sat the 20th.
                       {'id': 2, 'team': 7, 'injury': 'OUT' if day >= 16 else 'ACTIVE'},    # OUT from the 16th.
                       {'id': 3, 'team': 7, 'injury': 'ACTIVE'},                            # Healthy, sat.
                       {'id': 4, 'team': 7, 'injury': 'OUT'}])                              # Still OUT.
    for day in (12, 14):
        game(2, day)
    game(3, 12)
    cards = [{'id': 1, 'team': 7, 'injury': 'ACTIVE'}, {'id': 2, 'team': 7, 'injury': 'ACTIVE'},
             {'id': 3, 'team': 7, 'injury': 'ACTIVE'}, {'id': 4, 'team': 7, 'injury': 'OUT'},
             {'id': 5, 'team': 0, 'injury': 'ACTIVE'}, {'id': 6, 'team': 7, 'injury': 'ACTIVE'}]
    rows = autopilot.stream_health(db, {'id': 'a', 'season': 2027}, now, days, [{'stat_id': 0, 'points': 1}], cards)
    assert [rows[i]['ok'] for i in range(1, 7)] == [False] * 6                      # v1.1 fails them all.
    since = {i: rows[i]['since'] for i in range(1, 7)}
    assert [since[i]['ok'] for i in range(1, 7)] == [True, True, False, False, False, False]
    assert (since[1]['skipped_team'], since[1]['team_games']) == (5, 0)            # KPJ: no Orlando game counts.
    assert (since[6]['skipped_team'], since[6]['team_games'], since[6]['played']) == (4, 1, 0)   # On the team, sat.
    assert (since[2]['skipped_out'], since[2]['played'], since[2]['team_games']) == (3, 2, 2)
    assert (since[3]['skipped_out'], since[3]['played']) == (0, 1)                 # A healthy DNP still counts.
    assert since[5]['team_games'] == 0 and 'No team games' in autopilot.since_reason(since[5])


@pytest.mark.owner_rules
@pytest.mark.parametrize('name', ['stream_healthy', 'stream_starts'])
def test_an_unattended_add_must_be_healthy_and_get_two_starts(decision_inputs, name):
    plan, holds, kwargs = decision_inputs
    plan = copy.deepcopy(plan)
    kwargs = {**kwargs, 'cfg': {**CFG, 'stream_worth': 'on'}}
    healthy = {'ok': True, 'played': 5, 'team_games': 5, 'played_last': True}
    if name == 'stream_starts':
        kwargs['pool'] = [dict(p, stream_health=healthy) for p in kwargs['pool']]
        for step in plan['today_action']['steps']:
            step['credited_games'] = step['credited_games'][:1]
    result = autopilot.decide(plan, holds, **kwargs)
    assert result['action'] != 'swap'
    assert any(g['name'] == name and not g['ok'] for g in result['guards'])


@pytest.mark.owner_rules
def test_health_mode_keeps_the_health_rule_and_drops_the_starts_rule(decision_inputs):
    # stream-worth-v1.1 (owner 2026-11-22): the starts rule cost 314 points a season in league-sim.
    plan, holds, kwargs = decision_inputs
    plan = copy.deepcopy(plan)
    for step in plan['today_action']['steps']:
        step['credited_games'] = step['credited_games'][:1]
    healthy = {'ok': True, 'played': 5, 'team_games': 5, 'played_last': True}
    kwargs = {**kwargs, 'cfg': {**CFG, 'stream_worth': 'health'}}
    one_start = autopilot.decide(plan, holds, **{**kwargs, 'pool': [dict(p, stream_health=healthy) for p in kwargs['pool']]})
    assert next(g for g in one_start['guards'] if g['name'] == 'stream_starts')['ok']
    assert next(g for g in one_start['guards'] if g['name'] == 'stream_healthy')['ok']
    unhealthy = autopilot.decide(plan, holds, **kwargs)
    assert not next(g for g in unhealthy['guards'] if g['name'] == 'stream_healthy')['ok']
    with pytest.raises(autopilot.ConfigError):
        autopilot.parse({'stream_worth': 'starts'})



@pytest.mark.owner_rules
def test_since_mode_reads_the_since_row_and_is_the_default(decision_inputs):
    plan, holds, kwargs = decision_inputs
    joined = {'ok': False, 'played': 0, 'team_games': 5, 'played_last': False,
              'since': {'ok': True, 'played': 0, 'team_games': 0, 'played_last': True, 'skipped_team': 5,
                        'skipped_out': 0}}
    pool = [dict(p, stream_health=joined) for p in kwargs['pool']]
    since = autopilot.decide(plan, holds, **{**kwargs, 'pool': pool, 'cfg': {**CFG, 'stream_worth': 'since'}})
    guard = next(g for g in since['guards'] if g['name'] == 'stream_healthy')
    assert guard['ok'] and '5 games before his team' in guard['detail']
    health = autopilot.decide(plan, holds, **{**kwargs, 'pool': pool, 'cfg': {**CFG, 'stream_worth': 'health'}})
    assert not next(g for g in health['guards'] if g['name'] == 'stream_healthy')['ok']
    assert autopilot.parse({'stream_worth': 'since'})['stream_worth'] == 'since'
    assert autopilot.DEFAULTS['stream_worth'] == 'since'


# -- playoff-push-v1 (owner 2026-11-22, after title-playoff-aggression-v1) ------------------------------------------

def test_playoff_push_applies_only_in_playoff_matchups():
    cfg = autopilot.parse({'rotating_spots': 3, 'min_gain': 5.0})
    league = lambda regular: {'settings': {'scheduleSettings': {'matchupPeriodCount': regular}}}
    assert autopilot.playoff_cfg(cfg, league(19), 19) is cfg
    playoff = autopilot.playoff_cfg(cfg, league(19), 20)
    assert (playoff['rotating_spots'], playoff['min_gain'], playoff['daily_cap']) == (4, 0.0, cfg['daily_cap'])
    assert autopilot.playoff_cfg(cfg, {}, 20) is cfg  # Unknown settings keep the regular shape.
    off = autopilot.parse({'playoff_push': 'off'})
    assert autopilot.playoff_cfg(off, league(19), 20) is off
    assert autopilot.DEFAULTS['playoff_push'] == 'on'
    with pytest.raises(autopilot.ConfigError):
        autopilot.parse({'playoff_push': 'yes'})


@pytest.mark.parametrize('push', ['on', 'off'])
def test_playoff_push_makes_the_second_swap_live_through_the_final_gate(store, account, monkeypatch, push):
    live(store)
    autopilot.update_config(store, NOW, daily_cap=2, playoff_push=push)
    real = FakeClient.get_league

    def playoffs(self, views):
        league = real(self, views)
        league['settings']['scheduleSettings']['matchupPeriodCount'] = 1  # Matchup 2 is a playoff round.
        return league
    monkeypatch.setattr(FakeClient, 'get_league', playoffs)
    client = FakeClient()
    first = run(store, account, client)
    assert first['status'] == 'swapped'
    again = run(store, account, client, now=NOW + timedelta(minutes=15))
    if push == 'on':
        # Bench takes the fourth rotating spot; the gate compares the saved config, so nothing aborts.
        assert again['status'] == 'swapped' and again['playoff_push'] == {'rotating_spots': 4, 'min_gain': 0.0}
        assert len(client.posts) == 2
    else:
        assert again['status'] != 'swapped' and 'playoff_push' not in again and len(client.posts) == 1


@pytest.mark.owner_rules
def test_cold_slump_keeps_a_quarter_of_the_slump_only_in_the_tested_domain():
    # observed-v1.1 (owner 2026-11-26 after cold-slump-v1): 15 games, 10 before the recent five at 36.8, last five 18.8.
    realized = {'k': 10, 'observed': 'observed-v1.1',
                'players': {1: (462.0, 15), 2: (462.0, 15), 3: (300.0, 8), 4: (180.0, 15)},
                'recent': {1: (94.0, 5), 2: (170.0, 5), 3: (60.0, 5), 4: (30.0, 5)}}
    cards = [{'id': i, 'projection': 30.0} for i in (1, 2, 3, 4)]
    cold, steady, early, low = autopilot.apply_realized(cards, realized, 1.0)
    assert cold['value_basis'] == 'observed-v1.1' and cold['projection'] == pytest.approx(36.8 - .25 * (36.8 - 18.8))
    assert steady['value_basis'] == 'observed-v1'          # 34.0 recent vs 29.2 earlier: not cold, halfway.
    assert early['value_basis'] == 'observed-v1'           # 8 games: outside the tested domain.
    assert low['value_basis'] == 'observed-v1'             # earlier mean 15 < 20: outside the tested domain.
    v1 = autopilot.apply_realized(cards, {**realized, 'observed': 'observed-v1'}, 1.0)[0]
    assert v1['value_basis'] == 'observed-v1' and v1['projection'] == pytest.approx((18.8 + 30.8) / 2)
    assert autopilot.parse({'observed': 'v1'})['observed'] == 'v1'
    with pytest.raises(autopilot.ConfigError):
        autopilot.parse({'observed': 'maybe'})
