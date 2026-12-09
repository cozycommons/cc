"""Frozen synthetic replays; no ESPN or user data."""
import io
import json
import sqlite3
from copy import deepcopy
from datetime import datetime

import pytest
from courtside import backtest, simulation, swings
from courtside.storage import SQLiteStore

DAY = '2026-10-31'


def replay(chance=50, minute=0, players=None, scores=None):
    players = deepcopy(players if players is not None else [[player()], [player(2)]])
    inputs = [dict(p, side=side, selected=True, slot=1) for side, ps in enumerate(players) for p in ps]
    return dict(version='scenario-v2', captured_at=f'{DAY}T21:{minute:02}:00+00:00', date=DAY, through=DAY,
                team_ids=[3, 4], scores=scores or [100, 100], inputs=inputs, trials=300, seed=71, cv=.35, bias=0,
                shrink={'factor': 1}, season=2027, matchup_id=2,
                days=[dict(date=DAY, players=players, state='live', chance=chance, low=20, high=80, ours=130, theirs=130)])


def player(pid=1, mean=30, p=.97, status='ACTIVE'):
    return dict(id=pid, name=f'P{pid}', mean=mean, p_play=p, status=status, date=DAY)


def event(pid=1, team=3, kind='DROP', minute=3, **extra):
    return dict(id=f'{pid}-{kind}', date=datetime.fromisoformat(f'{DAY}T21:{minute:02}:00+00:00').timestamp()*1000,
                actions=[dict(kind=kind, team_id=team, player_id=pid, **extra)])


def vanished(status='OUT', p=0, **kwargs):
    b, a = replay(), replay(35, 6, [[], [player(2)]])
    a['inputs'].append(dict(b['inputs'][0], selected=False, status=status, p_play=p, **kwargs))
    return b, a


def test_out_removed_from_days_is_news_from_inputs_and_threshold_is_inclusive():
    b, a = vanished()
    row = swings.classify(b, a)
    assert row['primary'] == 'news'
    assert row['contributions']['news'] == [-29.1, 0]
    assert row['causes'][0]['status_after'] == 'OUT'
    a['days'][-1]['chance'] = 46
    assert swings.classify(b, a) is None
    a['days'][-1]['chance'] = 45
    assert swings.classify(b, a)
    assert swings.classify(a, b) is None  # backwards timestamps


def test_finished_game_near_zero_and_live_gate_are_not_news():
    for mode in ('final', 'game_state', 'near_zero', 'past'):
        b, a = vanished()
        if mode == 'final': a['days'][0]['state'] = 'final'
        if mode == 'game_state': a['inputs'][-1]['game_state'] = 'post'
        if mode == 'near_zero': b['days'][0]['players'][0][0]['mean'] = 1
        if mode == 'past': a['date'] = '2026-11-01'
        assert swings.classify(b, a)['primary'] == 'clock'
    b, a = replay(), replay(56, 6, [[player(p=1)], [player(2)]])
    assert swings.classify(b, a)['contributions']['news'] == [0, 0]


def test_p_play_change_splits_availability_from_remaining_decay():
    b, a = replay(players=[[player(p=.6, status='DAY_TO_DAY')], []]), replay(35, 6, [[player(mean=20, p=.3, status='DAY_TO_DAY')], []])
    row = swings.classify(b, a)
    assert row['contributions']['news'] == [-6, 0]
    assert row['contributions']['clock'] == [-6, 0]


def test_ambiguous_membership_never_guesses_and_ignores_unmatched_evidence():
    b, a = vanished(status='ACTIVE', p=.97)
    for events in ([], [event(team=9)], [event(pid=99)], [event(minute=9)], [event(minute=0)], [event(kind='ADD')]):
        row = swings.classify(b, a, events)
        assert row['primary'] == 'lineup_or_availability'
        assert row['decision_value'] is None


def test_scoring_clock_bundles_and_point_conservation():
    b, a = replay(), replay(65, 20, [[player(mean=25)], [player(2, mean=15)]], scores=[123, 102])
    row = swings.classify(b, a)
    assert row['primary'] == 'scoring' and row['bundled']
    assert row['contributions']['clock'] == [-4.85, -14.55]
    for side in range(2):
        actual = sum(v[side] for v in row['contributions'].values())
        expected = a['scores'][side]-b['scores'][side]+sum(swings._value(p) for p in a['days'][0]['players'][side])-sum(swings._value(p) for p in b['days'][0]['players'][side])
        assert actual == pytest.approx(expected)
    a['captured_at'] = f'{DAY}T21:15:00+00:00'
    assert not swings.classify(b, a)['bundled']


def test_our_and_opponent_moves_use_frozen_parameters_and_do_not_mutate(monkeypatch):
    b, a = vanished(status='ACTIVE', p=.97)
    a['days'][0]['pregame'] = True
    frozen = deepcopy((b, a))
    calls = []
    def paired(old, new, scores, **kwargs):
        calls.append((old, new, scores, kwargs))
        return {'chance_delta_pp': -10, 'mc_se_pp': .2, 'points_delta': -29, 'trials': 300, 'seed': 71}
    monkeypatch.setattr(simulation, 'paired_delta', paired)
    row = swings.classify(b, a, [event()])
    assert row['primary'] == 'move' and row['decision_value']['label'] == 'Uncalibrated estimate'
    assert calls[0][3] == dict(trials=300, seed=71, cv=.35, bias=0)
    assert calls[0][0][0]['players'][0][0]['id'] == 1
    assert (b, a) == frozen
    b, a = replay(), replay(65, 6, [[player()], []])
    a['inputs'].append(dict(b['inputs'][1], selected=False))
    a['days'][0]['pregame'] = True
    row = swings.classify(b, a, [event(pid=2, team=4)])
    assert row['contributions']['move'] == [0, -29.1]
    assert row['decision_value']['sides'] == [1]


def test_lineup_evidence_requires_direction_and_same_scoring_date():
    b, a = vanished(status='ACTIVE', p=.97)
    good = event(kind='LINEUP', from_slot=1, to_slot=12)
    assert swings.classify(b, a, [good])['primary'] == 'move'
    bad = event(kind='LINEUP', from_slot=12, to_slot=1)
    assert swings.classify(b, a, [bad])['primary'] == 'lineup_or_availability'
    a['date'] = '2026-10-30'
    assert swings.classify(b, a, [good])['primary'] == 'lineup_or_availability'


def test_missing_live_counterfactual_is_blocked():
    b, a = vanished(status='ACTIVE', p=.97)
    a['inputs'] = a['inputs'][:1]
    row = swings.classify(b, a, [event()])
    assert 'No saved remaining value' in row['decision_value']['blocked_reason']
    a['days'][0]['state'] = 'projected'
    assert 'chance_delta_pp' in swings.classify(b, a, [event()])['decision_value']


def test_paired_delta_respects_variance_parameters():
    b, a = replay(), replay(players=[[player(mean=60)], [player(2)]])
    expected = simulation._trial_totals(a['days'], a['scores'], trials=300, seed=71, cv=.35, bias=0)[0][-1]
    baseline = simulation._trial_totals(b['days'], b['scores'], trials=300, seed=71, cv=.35, bias=0)[0][-1]
    result = simulation.paired_delta(b['days'], a['days'], a['scores'], trials=300, seed=71, cv=.35, bias=0)
    assert result['chance_delta_pp'] == round(100*sum(int(x)-int(y) for x,y in zip(expected,baseline))/300, 3)


def test_persistence_backfill_is_idempotent_scoped_and_api_never_reads_replays(monkeypatch):
    store = SQLiteStore(':memory:')
    b, a = vanished()
    for r in (b, a): backtest.archive(store.db, 'ours', r)
    assert swings.backfill(store.db) == {'inserted': 1}
    assert swings.backfill(store.db) == {'inserted': 0}
    assert swings.after_capture(store.db, 'ours', a) == 0
    assert len(swings.list_swings(store.db, 'ours', 2027, 2)) == 1
    assert swings.list_swings(store.db, 'other', 2027) == []
    assert swings.list_swings(store.db, 'ours', 2028) == []
    assert swings.list_swings(store.db, 'ours', 2027, 3) == []
    queries = []
    store.db.set_trace_callback(queries.append)
    swings.list_swings(store.db, 'ours', 2027)
    assert not any('replay' in q for q in queries)
    store.close()


def test_capture_hook_records_swing_and_season_route_is_read_only(monkeypatch):
    from courtside.server import Handler
    store = SQLiteStore(':memory:')
    b, a = vanished()
    for r in (b, a): store.append_simulation_capture('ours', r)
    assert len(swings.list_swings(store.db, 'ours', 2027)) == 1
    store.db.execute("INSERT INTO accounts VALUES('ours','Test',1,2027,X'00')")
    monkeypatch.setattr('courtside.server.SQLiteStore', lambda: store)
    monkeypatch.setattr(store, 'close', lambda: None)
    h = Handler.__new__(Handler); h.path = '/api/swings'; h.wfile = io.BytesIO()
    h.send_response = lambda *a: None; h.send_header = lambda *a: None; h.end_headers = lambda: None
    h._respond(False)
    data = json.loads(h.wfile.getvalue())
    assert data['read_only'] and len(data['swings']) == 1
    assert 'inputs' not in data and 'account_id' not in json.dumps(data)


def test_backfill_holds_no_read_lock_while_another_process_writes(tmp_path, monkeypatch):
    path = tmp_path/'swings.sqlite3'
    store = SQLiteStore(path)
    for minute in (0, 6, 12):
        backtest.archive(store.db, 'ours', replay(50+minute, minute))
    store.db.commit()
    real = swings.persist_pair
    def contended(db, *args):
        other = sqlite3.connect(path, timeout=0)
        with other:
            other.execute('CREATE TABLE IF NOT EXISTS writer(x)')
        other.close()
        return real(db, *args)
    monkeypatch.setattr(swings, 'persist_pair', contended)
    assert swings.backfill(store.db) == {'inserted': 2}


def test_attribution_failure_never_blocks_the_capture(monkeypatch):
    store = SQLiteStore(':memory:')
    def broken(*args):
        raise KeyError('days')
    monkeypatch.setattr(swings, 'after_capture', broken)
    b, a = vanished()
    for r in (b, a): store.append_simulation_capture('ours', r)
    assert store.db.execute('SELECT COUNT(*) FROM simulation_captures').fetchone()[0] == 2
    assert swings.list_swings(store.db, 'ours', 2027) == []


def test_activity_and_confirmed_swaps_are_scoped_to_window_and_account():
    from courtside.radar import init_radar, save_events
    store = SQLiteStore(':memory:'); init_radar(store)
    b, a = vanished(status='ACTIVE', p=.97)
    save_events(store, {'id': 'ours', 'season': 2027}, [event()], datetime.fromisoformat(a['captured_at']))
    assert swings.evidence(store.db, 'other', 2027, b['captured_at'], a['captured_at']) == []
    assert swings.evidence(store.db, 'ours', 2028, b['captured_at'], a['captured_at']) == []
    e = dict(account_id='ours', roster_confirmed=True, time=f'{DAY}T21:03:00+00:00', team_id=3, attempt_id='swap', add={'id': 9}, drop={'id': 1})
    store.append_swap(e); store.append_swap(dict(e, roster_confirmed=False))
    events = swings.evidence(store.db, 'ours', 2027, b['captured_at'], a['captured_at'])
    assert len(events) == 2
    assert swings.classify(b, a, events)['primary'] == 'move'
    store.close()


def test_late_activity_appends_revision_without_overwriting_original():
    from courtside.radar import init_radar, save_events
    store = SQLiteStore(':memory:'); init_radar(store)
    b, a = vanished(status='ACTIVE', p=.97)
    a['days'][0]['pregame'] = True
    for r in (b,a): backtest.archive(store.db, 'ours', r)
    assert swings.backfill(store.db) == {'inserted': 1}
    original = store.db.execute('SELECT payload FROM simulation_swings').fetchone()[0]
    assert json.loads(original)['primary'] == 'lineup_or_availability'
    save_events(store, {'id':'ours','season':2027}, [event()], datetime.fromisoformat(a['captured_at']))
    assert swings.backfill(store.db) == {'inserted': 1}
    assert swings.backfill(store.db) == {'inserted': 0}
    assert store.db.execute('SELECT payload FROM simulation_swings ORDER BY seq LIMIT 1').fetchone()[0] == original
    assert store.db.execute('SELECT COUNT(*) FROM simulation_swings').fetchone()[0] == 2
    effective = swings.list_swings(store.db,'ours',2027,2)
    assert len(effective) == 1 and effective[0]['primary'] == 'move'
    store.close()


def test_status_only_and_canceling_probability_mean_changes_keep_news_detail():
    b = replay(players=[[player(mean=30,p=.6,status='DAY_TO_DAY')],[]])
    a = replay(60,6,[[player(mean=20,p=.9,status='ACTIVE')],[]])
    row = swings.classify(b,a)
    assert row['contributions']['news'] == [6,0]
    assert row['contributions']['clock'] == [-6,0]
    a = replay(60,6,[[player(mean=30,p=.6,status='ACTIVE')],[]])
    row = swings.classify(b,a)
    assert any(c['kind']=='news' and c['change']=='Status changed' for c in row['causes'])
    assert row['primary'] == 'clock'  # zero points cannot explain a probability change


def test_added_player_and_trade_departure_match_evidence():
    b = replay(players=[[],[player(2)]])
    a = replay(65,6)
    row = swings.classify(b,a,[event(kind='ADD')])
    assert row['primary']=='move' and row['decision_value']['chance_delta_pp']>0
    b,a = vanished(status='ACTIVE',p=.97)
    assert swings.classify(b,a,[event(kind='TRADE')])['primary']=='move'


def test_nonzero_availability_with_membership_change_stays_ambiguous():
    b,a = vanished(status='DAY_TO_DAY',p=.6)
    assert swings.classify(b,a)['primary']=='lineup_or_availability'


def test_backfill_cli_does_not_import_transaction_module_or_contact_network(tmp_path):
    import os
    import subprocess
    import sys
    code = '''
import builtins, sys, urllib.request
original = builtins.__import__
def guarded(name, *args, **kwargs):
    assert name != 'espn.roster_swap', 'Transaction module imported'
    return original(name, *args, **kwargs)
builtins.__import__ = guarded
def forbidden(*a, **k): raise AssertionError('Network used')
urllib.request.urlopen = forbidden
from courtside.cli import main
sys.argv = ['courtside', 'swings-backfill']
main()
'''
    result = subprocess.run([sys.executable, '-c', code], env={**os.environ, 'COURTSIDE_DATA_DIR': str(tmp_path)}, capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout) == {'inserted': 0}


def test_odds_why_explains_moves_under_the_swing_gate_and_restores_real_chances():
    from courtside import odds_why
    before = replay(29, minute=0, players=[[player(p=.6, status='DAY_TO_DAY')], [player(2)]])
    after = replay(33, minute=5, players=[[player()], [player(2)]])
    assert swings.classify(before, after) is None  # Under 5 points: the swing log stays silent.
    row = odds_why.explain(before, after)
    assert (row['chance_before'], row['chance'], row['chance_delta_pp']) == (29, 33, 4)
    [cause] = row['causes']
    assert cause['kind'] == 'news' and cause['points'] == pytest.approx(30 * .37)
    assert before['days'][-1]['chance'] == 29  # Inputs are not mutated.
    assert 'DAY_TO_DAY → ACTIVE' in '\n'.join(odds_why._section('x', row))


def test_odds_text_never_reads_100_before_every_game_is_final():
    from courtside import odds_why
    assert odds_why.shown(100, False) == '>99%' and odds_why.shown(0, False) == '<1%'
    assert odds_why.shown(100, True) == '100%' and odds_why.shown(62, False) == '62%'


@pytest.mark.parametrize('actual', [22, 0, -2])
def test_odds_finished_player_shows_actual_against_frozen_pregame(actual):
    from courtside import odds_why
    before, after = vanished()
    after['inputs'][-1]['game_state'] = 'post'
    after['days'][0]['results'] = [[{'id': 1, 'actual': actual, 'pregame_expected': 40.2, 'finished': True}], []]
    row = odds_why.explain(before, after)
    assert f'ended  {actual:.1f} vs 40.2 projected' in '\n'.join(odds_why._section('x', row))
    after['days'][0]['results'][0][0]['pregame_expected'] = None
    assert 'Remaining projection ended' in '\n'.join(odds_why._section('x', odds_why.explain(before, after)))
    del after['days'][0]['results']
    assert 'Remaining projection ended' in '\n'.join(odds_why._section('x', odds_why.explain(before, after)))


@pytest.mark.parametrize('headline', ['v2.2', 'v2'])
def test_odds_why_names_the_forecast_that_made_the_capture(monkeypatch, headline):
    import sqlite3
    from courtside import odds_why
    from courtside.forecast_model import MATCHUP_V22, matchup_forecast_version
    monkeypatch.setenv('COURTSIDE_MATCHUP_FORECAST', headline)
    version = matchup_forecast_version()  # what a capture taken now stamps
    db = sqlite3.connect(':memory:')
    db.execute('CREATE TABLE simulation_replays (account_id, season, matchup_id, captured_at, payload)')
    db.execute('CREATE TABLE simulation_captures (account_id, season, matchup_id, captured_at, chance)')
    for capture in (replay(40, 0), replay(47, 5)):
        capture['forecast_version'] = version
        db.execute('INSERT INTO simulation_replays VALUES (1, 2027, 2, ?, ?)', (capture['captured_at'], json.dumps(capture)))
        db.execute('INSERT INTO simulation_captures VALUES (1, 2027, 2, ?, ?)', (capture['captured_at'], capture['days'][-1]['chance']))
    result = odds_why.report(db, 1, 2027, datetime.fromisoformat(f'{DAY}T21:10:00+00:00'))
    name = 'Matchup ' + version.removeprefix('matchup-')
    assert result['forecast_version'] == version and result['label'].startswith(f'{name} odds')
    assert odds_why.text(result).startswith(f'{name}, week 2')
    assert ('v2.2' in odds_why.text(result)) == (version == MATCHUP_V22)
