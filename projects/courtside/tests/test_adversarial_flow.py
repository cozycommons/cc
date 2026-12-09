"""Independent permutations: cache + news, partial POST + retry, stale audit + failed push,
identity collisions, retrospective matching and dates. All ESPN and notification IO is fake.
"""
import copy
import json
from contextlib import contextmanager
from datetime import timedelta

import pytest

from courtside import bench_audit, cli, lost_starts, out_starter
from espn.espn_client import EspnError
from test_espn_lineup import ACCOUNT, PERIOD, LocalStore, StatefulClient, _payload
from test_resilience_scenarios import (DAY, NOV13, NOV13_GAMES, STAR, SUB, at, dated, entry,
                                      roster, snapshot, starting, ruled_out)


class Cached(StatefulClient):
    read_fresh = False

    def __init__(self, payload):
        super().__init__(payload)
        self.cached = copy.deepcopy(payload)

    @contextmanager
    def fresh_reads(self):
        previous = self.read_fresh
        self.read_fresh = True
        try:
            yield
        finally:
            self.read_fresh = previous

    def get_league(self, *args, **kwargs):
        if self.read_fresh:
            return super().get_league(*args, **kwargs)
        return copy.deepcopy(self.cached)


def test_cached_healthy_starter_then_out_is_replaced_before_tip():
    tip = at(16)
    client = Cached(_payload(roster(), {PERIOD: dated({1: tip, 2: tip, 5: tip})}))
    ruled_out(STAR)(client, None, None)
    result = cli.run_auto(LocalStore(), dict(ACCOUNT), client=client, start=DAY, now=at(15, 55),
                          scoreboard=object(), games_for_day=lambda d: {t: {'start': tip.isoformat()} for t in (1, 2, 5)})
    assert result['decision'] == 'ok'
    assert SUB in starting(client)


def test_partial_post_then_exception_replans_the_accepted_state():
    class Partial(StatefulClient):
        failed = False

        def post_lineup_transaction(self, *args, **kwargs):
            result = super().post_lineup_transaction(*args, **kwargs)
            if not self.failed:
                self.failed = True
                raise EspnError('response lost after accepted write')
            return result

    tip = at(16)
    client = Partial(_payload(roster(star_status='OUT'), {PERIOD: dated({1: tip, 2: tip, 5: tip})}))
    cli.run_auto(LocalStore(), dict(ACCOUNT), client=client, start=DAY, now=at(15, 55),
                 scoreboard=object(), games_for_day=lambda d: {t: {'start': tip.isoformat()} for t in (1, 2, 5)})
    assert SUB in starting(client)


@pytest.mark.parametrize('outage', [False, True])
def test_stale_radar_still_requests_fresh_fix_and_retries_failed_page(monkeypatch, outage):
    store, calls, pages = LocalStore(), [], []
    monkeypatch.setattr(out_starter, 'load', lambda s: snapshot(NOV13 - timedelta(hours=2)))
    def push(*args, **kwargs):
        pages.append(args)
        return not outage or len(pages) > 1
    monkeypatch.setattr(out_starter, 'push', push)
    for minute in (0, 5):
        bench_audit.run(store, NOV13 + timedelta(minutes=minute), fix=lambda: calls.append(1) or {'decision': 'noop'})
    assert len(calls) == 2
    assert len(pages) == (2 if outage else 1)
    assert 'ESPN' in pages[-1][1]


def row(pid, slot, eligible, points, *, game=True, **kwargs):
    return {'id': pid, 'slot': slot, 'eligible': eligible, 'points': points, 'game': game, **kwargs}


def test_ledger_two_eligible_bench_players_cannot_both_claim_one_hole():
    rows = [row(1, 12, [4, 11, 12], 36), row(2, 12, [4, 11, 12], 20)]
    found = lost_starts.losses(rows, {11: 1, 12: 3}, '2026-11-13')
    assert [(r['id'], r['points']) for r in found] == [(1, 36)]


def test_ledger_preserves_real_starters_even_when_bench_scores_more():
    rows = [row(1, 4, [4, 11, 12], 5), row(2, 12, [4, 12], 36)]
    assert lost_starts.losses(rows, {4: 1, 12: 3}, '2026-11-13') == []


def test_ledger_does_not_require_a_drop_to_activate_a_full_ir_roster():
    rows = [row(1, 13, [4, 12, 13], 36), row(2, 4, [4, 12], 0, game=False),
            row(3, 12, [4, 12], 0, game=False)]
    assert lost_starts.losses(rows, {4: 1, 12: 1, 13: 1}, '2026-11-13') == []


def test_ledger_duplicate_names_are_distinct_and_out_starter_can_be_replaced():
    rows = [row(1, 4, [4, 12], 0, out=True, name='Same Name'),
            row(2, 12, [4, 12], 36, name='Same Name')]
    assert [r['id'] for r in lost_starts.losses(rows, {4: 1, 12: 2}, '2026-11-13')] == [2]


def test_ledger_does_not_turn_missing_box_into_zero_or_a_loss():
    assert lost_starts.losses([row(1, 12, [4, 12], None)], {4: 1, 12: 1}, '2026-11-13') == []


def ledger_db():
    import sqlite3
    db = sqlite3.connect(':memory:')
    db.executescript('''CREATE TABLE accounts(id TEXT, season INTEGER);
        INSERT INTO accounts VALUES('a',2027);
        CREATE TABLE preferences(key TEXT, payload TEXT);
        CREATE TABLE runs(seq INTEGER PRIMARY KEY, account_id TEXT, payload TEXT);''')
    radar = {'our_team': 3, 'roster_review': [{'id': 2, 'name': 'Myles Turner', 'eligible': [4, 11, 12]}],
             'league_settings': {'rosterSettings': {'lineupSlotCounts': {11: 1, 12: 2}}}}
    perf = {'performance': [{'date': '2026-11-13', 'state': 'final', 'players': [[]],
            'lineup': [{'left_out': [{'id': 2, 'name': 'Myles Turner', 'slot': 12, 'actual': 36,
                                    'game': {'start': '2026-11-14T00:00Z'}}]}]}]}
    for key, value in [('radar:a:2027', radar), ('simulation:a', perf)]:
        db.execute('INSERT INTO preferences VALUES(?,?)', (key, json.dumps(value)))
    run = {'mode': 'live', 'date': '2026-11-13', 'status': 'skipped_locked',
           'created_at': '2026-11-13T23:57:14+00:00', 'id': 'last',
           'plan': {'slot_counts': {11: 1, 12: 2}, 'players': [
               {'player_id': 2, 'name': 'Myles Turner', 'from_slot': 12, 'has_game': True, 'out': False}]}}
    db.execute('INSERT INTO runs VALUES(1,?,?)', ('a', json.dumps(run)))
    return db


def test_finished_box_fallback_attributes_turner_to_last_pretip_skip():
    db = ledger_db()
    # UTC tomorrow is still the Pacific fantasy day; final boxes make it reportable.
    report = lost_starts.report(db, now=NOV13 + timedelta(hours=6))
    assert report['points'] == 36
    assert report['by_cause'] == {'skipped_locked': {'starts': 1, 'points': 36}}
    loss = report['days'][0]['losses'][0]
    assert loss['slot'] == 12 and loss['last_job']['id'] == 'last'


def test_finished_days_freeze_once_and_reject_updates():
    from types import SimpleNamespace
    import sqlite3
    db = ledger_db()
    for _ in range(2):
        lost_starts.freeze(SimpleNamespace(db=db), now=NOV13 + timedelta(hours=6))
    assert db.execute('SELECT count(*) FROM lost_start_days').fetchone()[0] == 1
    with pytest.raises(sqlite3.IntegrityError, match='append only'):
        db.execute("UPDATE lost_start_days SET payload='{}'")


def test_namesake_move_does_not_claim_the_wrong_bench_start_was_saved(monkeypatch):
    radar = snapshot(NOV13)
    monkeypatch.setattr(out_starter, 'load', lambda s: radar)
    pages = []
    monkeypatch.setattr(out_starter, 'push', lambda *a, **kw: pages.append(a) or True)
    result = bench_audit.run(LocalStore(), NOV13, games_for_day=lambda d: NOV13_GAMES,
                            fix=lambda: {'decision': 'ok', 'moves': [
                                {'id': 999, 'name': 'Myles Turner', 'from': 'BENCH', 'to': 'UTIL'}]})
    assert not result['fix']['started']
    assert pages[0][0] == 'Courtside: start about to be lost'


def test_ledger_can_shuffle_a_credited_center_to_util_to_fill_center():
    rows = [row(1, 4, [4, 11, 12], 5), row(2, 12, [4, 12], 36)]
    assert [p['id'] for p in lost_starts.losses(rows, {4: 1, 11: 1, 12: 3}, '2026-11-13')] == [2]


def test_saved_free_fill_is_an_estimate_separate_from_actual_roster_points():
    db = ledger_db()
    db.executescript('''CREATE TABLE autopilot_journal(account_id TEXT, kind TEXT, seq INTEGER, payload TEXT);
        CREATE TABLE breakout_games(account_id TEXT, season INTEGER, player_id INTEGER, payload TEXT);''')
    run = json.loads(db.execute('SELECT payload FROM runs').fetchone()[0])
    run['plan']['players'] = [{'player_id': 2, 'name': 'OUT starter', 'from_slot': 11, 'has_game': True, 'out': True}]
    db.execute('UPDATE runs SET payload=?', (json.dumps(run),))
    journal = {'started_at': '2026-11-13T22:00Z', 'status': 'free_move_blocked', 'refusal': 'busy',
               'plan': {'steps': [{'kind': 'ir_add', 'effective_date': '2026-11-13',
                                  'ir': {'id': 2}, 'add': {'id': 3, 'name': 'Available', 'eligible': [11, 12]}}]}}
    db.execute('INSERT INTO autopilot_journal VALUES(?,?,?,?)', ('a', 'run', 1, json.dumps(journal)))
    box = {'tipoff': '2026-11-14T00:00Z', 'observed_at': '2026-11-14T03:00Z', 'minutes': 30, 'stats': {}}
    db.execute('INSERT INTO breakout_games VALUES(?,?,?,?)', ('a', 2027, 3, json.dumps(box)))
    report = lost_starts.report(db, now=NOV13 + timedelta(hours=6))
    assert report['points'] == 0
    assert report['free_move_estimated_starts'] == 1
    estimate = report['days'][0]['free_move_estimates'][0]
    assert estimate['estimate'] and estimate['refusal'] == 'busy'


def test_historical_lineup_uses_that_days_out_status_not_current_radar():
    db = ledger_db()
    db.execute('CREATE TABLE lineup_days(account_id TEXT,season INTEGER,date TEXT,payload TEXT)')
    rows = [row(2, 11, [11, 12], 0), row(3, 12, [11, 12], 20)]
    db.execute('INSERT INTO lineup_days VALUES(?,?,?,?)', ('a', 2027, '2026-11-13', json.dumps({'3': rows})))
    run = json.loads(db.execute('SELECT payload FROM runs').fetchone()[0])
    run['plan']['players'][0]['out'] = True
    db.execute('UPDATE runs SET payload=?', (json.dumps(run),))
    result = lost_starts.report(db, now=NOV13 + timedelta(days=1))
    assert result['points'] == 20
