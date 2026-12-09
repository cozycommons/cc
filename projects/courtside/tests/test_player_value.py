import json
import math
import sqlite3
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from courtside import breakouts, cli, player_value as pv
from courtside.storage import SQLiteStore
from nbastats.store import StatsStore

AID, SEASON = 'test', 2027
TIP = datetime(2026, 11, 5, 0, tzinfo=timezone.utc)
NOW = TIP-timedelta(hours=4)
SCORING = [{'stat_id': 0, 'points': 1}]
ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path))
    s = SQLiteStore(':memory:')
    s.db.execute('INSERT INTO accounts VALUES(?,?,?,?,?)', (AID, 'Test', 1, SEASON, b''))
    breakouts.init(s)
    yield s
    s.close()


def source(store, pid=1, *, at=NOW-timedelta(hours=2), tip=TIP, event='next', **values):
    row = {'player_id': pid, 'event_id': event, 'name': 'Test Player', 'version': 'breakout-role-v1',
           'captured_at': at.isoformat(), 'tipoff': tip.isoformat(), 'baseline': 30., 'projected_minutes': 30.,
           'availability': 'FREEAGENT', 'injury': 'ACTIVE', 'scoring': SCORING, **values}
    store.db.execute('INSERT INTO breakout_forecasts VALUES(?,?,?,?,?,?,?,NULL,NULL)',
                     (AID, SEASON, pid, event, row['version'], row['tipoff'], json.dumps(row)))
    return {**row, 'source_captured_at': row['captured_at']}


def box(store, pid=1, *, event='prior', tip=NOW-timedelta(days=1), observed=None, minutes=40, stats=None, dnp=False):
    row = {'event_id': event, 'tipoff': tip.isoformat(), 'observed_at': (observed or tip+timedelta(hours=3)).isoformat(),
           'minutes': minutes, 'dnp': dnp, 'stats': stats if stats is not None else {'0': 80}}
    store.db.execute('INSERT INTO breakout_games VALUES(?,?,?,?,?)', (AID, SEASON, pid, event, json.dumps(row)))
    return {**row, 'tip': tip, 'observed': pv.utc(row['observed_at'])}


def frozen(store):
    return json.loads(store.db.execute('SELECT payload FROM player_value_forecasts').fetchone()[0])


def test_daily_refreshes_private_prospective_scorecard(store, tmp_path, monkeypatch, capsys):
    from types import SimpleNamespace
    from nbastats import pull

    monkeypatch.setattr(pull, 'daily', lambda *args, **kwargs: {'pull': {'espn_complete': True}, 'complete': True})
    assert cli.stats_command(SimpleNamespace(stats_command='daily'), store) == 0
    output = json.loads(capsys.readouterr().out)
    assert 'error' not in output['player_value']
    folder = tmp_path/'research/player-value-v1'
    artifact, = folder.glob('*.json')
    saved = json.loads(artifact.read_text())
    assert saved['status'] == 'insufficient_coverage'
    assert 'replay' not in saved['leagues'][0]
    assert pv.scorecard(folder)['as_of'] == saved['as_of']
    assert artifact.stat().st_mode & 0o777 == 0o600


def test_fixed_rate_minutes_sensitivity_and_asof_missing_scoring(store):
    row = source(store)
    early = box(store)
    missing = box(store, event='missing', tip=NOW-timedelta(days=2), minutes=20, stats={})
    late = box(store, event='late', observed=NOW+timedelta(hours=1), minutes=48)
    result = pv.estimate(row, [missing, early, late], .9, 3.)
    minutes = 1.4+.75*30+.2*30
    assert result['minutes'] == minutes
    assert result['rating'] == pytest.approx(minutes*(400*.9+80)/440*.9)
    assert result['rating_k150'] == pytest.approx(minutes*(150*.9+80)/190*.9)
    assert result['observed_minutes'] == 40 and result['missing_scoring_games'] == 1
    assert result['matchup_v2_reconstructed'] == 27*.9
    assert pv.estimate(row, [], 1, 0)['rating'] == 30
    assert pv.points({}, SCORING) is None
    assert pv.points({'0': 0}, SCORING) == 0


def test_actual_freeze_separate_source_time_first_wins_and_immutable(store):
    source(store)
    box(store, event='unavailable', observed=NOW-timedelta(hours=1))  # Known at freeze, not source time.
    assert pv.capture(store.db, AID, SEASON, NOW)['saved'] == 1
    row = frozen(store)
    assert row['captured_at'] == NOW.isoformat()
    assert row['source_captured_at'] == (NOW-timedelta(hours=2)).isoformat()
    assert row['history_games'] == 0
    assert pv.capture(store.db, AID, SEASON, NOW+timedelta(minutes=1))['saved'] == 0
    assert frozen(store) == row
    for action in ('UPDATE player_value_forecasts SET payload=\'{}\'', 'DELETE FROM player_value_forecasts'):
        with pytest.raises(sqlite3.IntegrityError):
            store.db.execute(action)
    assert not pv.upcoming(store.db, AID, SEASON, NOW-timedelta(seconds=1))
    assert pv.upcoming(store.db, AID, SEASON, NOW)[1]['rating'] == 30
    assert not pv.upcoming(store.db, AID, SEASON, TIP)


def test_future_sources_posttip_and_out_never_freeze(store):
    source(store, 1, at=NOW+timedelta(hours=1))
    source(store, 2, injury='OUT')
    source(store, 3, tip=NOW-timedelta(seconds=1), at=NOW-timedelta(hours=1))
    assert pv.capture(store.db, AID, SEASON, NOW)['saved'] == 0


def test_returners_need_earlier_played_and_known_missing_game(store):
    row = source(store)
    played = box(store, event='played', tip=NOW-timedelta(days=3))
    dnp = box(store, event='missed', tip=NOW-timedelta(days=2), dnp=True, minutes=0)
    assert pv.estimate(row, [played, dnp], 1, 0)['returning']
    assert not pv.estimate(row, [dnp], 1, 0)['returning']


def test_scoring_dnp_pending_and_missing_outcome_counts(store):
    for pid in range(1, 5):
        source(store, pid)
    pv.capture(store.db, AID, SEASON, NOW)
    box(store, 1, event='next', tip=TIP, stats={'0': 50})
    box(store, 2, event='next', tip=TIP, dnp=True, minutes=0, stats={})
    box(store, 3, event='next', tip=TIP, stats={})
    rows, counts = pv.frozen_rows(store.db, AID, SEASON, TIP+timedelta(hours=4))
    assert len(rows) == 1 and rows[0]['actual'] == 50
    assert counts == {'frozen': 4, 'pending': 1, 'dnp': 1, 'missing_scoring': 1, 'invalid_freeze': 0}
    assert pv.frozen_rows(store.db, AID, SEASON, NOW)[1]['pending'] == 4


def test_cr1_t_intervals_and_player_sensitivity():
    rows = [{'player_id': i % 2, 'day': str(i//2), 'actual': 0, 'rating': i+1, 'matchup_v2_reconstructed': 0} for i in range(6)]
    result = pv.paired_gap(rows)
    # Day cluster residual sums: -4, 0, 4; CR1 variance=3/2*32/36.
    se = math.sqrt(4/3)
    assert result['se'] == pytest.approx(se)
    assert result['high'] == pytest.approx(3.5+4.302653*se)
    assert pv.paired_gap(rows, cluster='player_id')['clusters'] == 2
    assert pv.paired_gap(rows[:1])['high'] is None
    assert pv.paired_gap([])['mean'] is None
    assert pv.paired_gap(rows, squared=True)['mean'] > result['mean']


def gate_rows(model=0., baseline=10., trend=8.):
    return [{'player_id': i % 20, 'day': (datetime(2026, 11, 4)+timedelta(days=i % 21)).date().isoformat(),
             'actual': 0., 'rating': model, 'matchup_v2_reconstructed': baseline, 'minutes-trend-v1': trend}
            for i in range(420)]


def test_one_gate_four_statuses_and_shared_coverage():
    assert pv.gate([])['status'] == 'insufficient_coverage'
    assert pv.gate(gate_rows())['status'] == 'ready'
    assert pv.gate(gate_rows(model=20))['status'] == 'harmful'
    assert pv.gate(gate_rows(model=9))['status'] == 'null_edge'
    rows = gate_rows()
    for row in rows: row['minutes-trend-v1'] = None
    assert pv.gate(rows)['status'] == 'insufficient_coverage'
    assert all(g['status'] == 'insufficient_coverage' for g in pv.slices([])['groups'].values())


def test_no_offschedule_look_or_replay_credit(store):
    source(store)
    box(store, event='next', tip=TIP)
    report = pv.report(store.db, now=TIP+timedelta(days=3), with_replay=True)
    league = report['leagues'][0]
    assert report['status'] == 'insufficient_coverage'
    assert league['evaluation']['look'] is None
    assert league['replay']['scores']['rows'] == 1
    assert league['counts']['frozen'] == 0
    assert league['replay']['counts']['sources'] == 1
    assert 'not a frozen live v2' in report['comparator_basis']


def test_props_complete_named_stats_only_latest_asof_not_price_side_or_backfill(store, tmp_path):
    source_row = source(store)
    source_row['scoring'] = [{'stat_id': n, 'points': 1} for n in pv.PROP_STATS.values()]
    stats = StatsStore(tmp_path/'stats.sqlite3')
    def prop(kind, value, stamp, phase='pregame', updated=None):
        return {'event_id': 'next', 'athlete_id': '1', 'provider_id': '100', 'type_id': kind,
                'target': value, 'side_index': 0, 'odds': -110, 'last_updated': updated or stamp,
                'phase': phase, 'captured_at': stamp}
    stamp = (pv.utc(source_row['source_captured_at'])-timedelta(minutes=1)).isoformat()
    rows = [prop(k, 10, stamp) for k in pv.PROP_STATS]
    stats.insert('props', rows[:-1]); stats.db.commit()
    research = pv.Research(stats.path)
    assert research.props(source_row) is None  # BLK missing, not zero.
    stats.insert('props', rows[-1:])
    stats.insert('props', [prop('1', 999, NOW.isoformat()), prop('1', 888, stamp, 'closing')]); stats.db.commit()
    assert research.props(source_row)['value'] == 60
    stats.insert('props', [prop('1', 100, stamp, updated=(TIP+timedelta(minutes=1)).isoformat())]); stats.db.commit()
    assert research.props(source_row)['value'] == 60
    research.close(); stats.close()


def test_ros_availability_and_missing_team_are_explicit():
    row = {'player_id': 1, 'injury': 'OUT', 'rating': 20, 'espn': 30}
    context = {'identities': {1: {'team': 5}}, 'season_means': {1: {'mean': 25}}, 'schedule': {
        '2026-11-04': [5], '2026-11-05': [5], '2026-11-07': [5]}, 'reports': {'1': {'return_date': '2026-11-05'}},
        'schedule_at': NOW.isoformat(), 'feed_at': NOW.isoformat()}
    result = pv.ros(row, context, NOW)
    assert [g['p_play'] for g in result['games']] == [0, .6, .97]
    assert result['total'] == pytest.approx(20*1.57)
    assert result['season_v21_total'] == pytest.approx(25*1.57)
    assert pv.ros({**row, 'player_id': 2}, context, NOW)['total'] is None


def test_ros_forward_windows_require_all_outcomes_and_four_nonoverlapping_origins(store):
    pv.init(store.db)
    origin = '2026-11-02'
    at = datetime(2026, 11, 2, 12, tzinfo=timezone.utc)
    row = {'player_id': 1, 'captured_at': at.isoformat(), 'rating': 20, 'rating_k150': 22, 'espn': 30,
           'scoring': SCORING, 'ros': {'games': [{'day': '2026-11-03', 'p_play': .97}, {'day': '2026-11-04', 'p_play': .97}], 'season_v21_input': {'mean': 25}}}
    store.db.execute('INSERT INTO player_value_origins VALUES(?,?,?,?,?,?)', (AID, SEASON, 1, origin, row['captured_at'], json.dumps(row)))
    later = at+timedelta(days=20)
    assert pv.ros_score(store.db, AID, SEASON, later)['missing_outcome_rows'] == 1
    box(store, tip=at+timedelta(days=1), event='a', stats={'0': 10})
    box(store, tip=at+timedelta(days=2), event='b', stats={}, minutes=0, dnp=True)
    result = pv.ros_score(store.db, AID, SEASON, later)
    assert result['settled_rows'] == 1 and result['status'] == 'insufficient_coverage'
    assert result['gap_vs_espn']['n'] == 1 and result['gap_vs_season_v21']['n'] == 1
    with pytest.raises(sqlite3.IntegrityError):
        store.db.execute('DELETE FROM player_value_origins')


def test_cli_frozen_minutes_join_and_private_report(store, tmp_path, monkeypatch, capsys):
    store.db.execute('CREATE TABLE minutes_trend_forecasts (account_id,season,player_id,event_id,payload)')
    row = {'captured_at': NOW.isoformat(), 'tipoff': TIP.isoformat(), 'mean_if_play': 25}
    store.db.execute('INSERT INTO minutes_trend_forecasts VALUES(?,?,?,?,?)', (AID, SEASON, 1, 'next', json.dumps(row)))
    joins = cli.player_value_minutes_joins(store.db)
    assert joins[AID, SEASON][1, 'next'] == 25
    from courtside import backtest
    monkeypatch.setattr(backtest, 'read_only_db', lambda: sqlite3.connect(':memory:'))
    # CLI full flow uses an isolated on-disk private database, with no network.
    private = SQLiteStore(tmp_path/'courtside.sqlite3'); private.close()
    monkeypatch.setattr(backtest, 'read_only_db', lambda: sqlite3.connect(tmp_path/'courtside.sqlite3'))
    monkeypatch.setattr(sys, 'argv', ['courtside', 'player-value', 'report', '--replay'])
    cli.main()
    output = json.loads(capsys.readouterr().out)
    artifact = Path(output['artifact'])
    assert artifact.is_file() and artifact.stat().st_mode & 0o777 == 0o600
    assert json.loads(artifact.read_text())['status'] == 'insufficient_coverage'
    assert 'rating' not in output


def test_player_value_never_reads_minutes_trend_forecasts():
    # An independent shadow: comparing it with minutes-trend-v1 means it must not consume that shadow's forecasts.
    assert 'minutes_trend_forecasts' not in Path(pv.__file__).read_text()


def test_usage_stamps_observation_cutoff_and_unique_name_team_join(store, tmp_path, monkeypatch):
    import zlib
    from types import SimpleNamespace
    stats = StatsStore(tmp_path/'stats.sqlite3')
    stamp = '2026-11-03 10:19:41 EST'
    fetched = datetime(2026, 11, 4, 2, tzinfo=timezone.utc)
    metadata = {'stamp': stamp, 'file': 'advanced.parquet'}
    stats.db.execute('INSERT INTO raw VALUES(?,?,?,?,?)', ('dataverse', f'player_stats_advanced_2027@{stamp}', 'release', fetched.isoformat(), zlib.compress(json.dumps(metadata).encode())))
    stats.db.commit()
    research = pv.Research(stats.path)
    monkeypatch.setattr(subprocess, 'run', lambda *a, **kw: SimpleNamespace(stdout=json.dumps([{'player_id': 99, 'player_name': 'Test Player', 'team_abbreviation': 'ABC', 'usg_pct': .2}])))
    assert research.advanced(2027, fetched-timedelta(seconds=1)) == []
    assert research.advanced(2027, fetched)[0]['player_id'] == 99
    stats.db.execute('INSERT INTO games(event_id,home_id,home_abbr) VALUES(?,?,?)', ('x', '5', 'ABC')); stats.db.commit()
    current = research.advanced(2027, fetched)
    prior = [{'player_id': 99, 'usg_pct': .1}]
    monkeypatch.setattr(research, 'advanced', lambda season, taken: current if season == 2027 else prior)
    row = {'player_id': 1, 'name': 'Tést Player', 'source_captured_at': fetched.isoformat()}
    context = {'identities': {1: {'team': 5}}}
    assert research.usage(row, context, 2027)['change'] == pytest.approx(.1)
    current.append(dict(current[0], player_id=100))
    assert research.usage(row, context, 2027) is None
    research.close(); stats.close()


def test_eye_test_additive_field_is_read_only_and_absent_before_actual_freeze(store, monkeypatch):
    from courtside import eye_test
    source(store)
    pv.capture(store.db, AID, SEASON, NOW)
    monkeypatch.setattr(eye_test, 'current_takes', lambda *args: {})
    before = store.db.total_changes
    row = eye_test.report(store, NOW)['players']['1']['player_value']
    assert row['rating'] == 30 and row['source_captured_at'] < row['captured_at']
    assert '1' not in eye_test.report(store, NOW-timedelta(seconds=1))['players']
    assert store.db.total_changes == before


def test_source_roster_label_is_not_lost_from_named_slice():
    row = {**gate_rows()[0], 'availability': 'Our roster', 'returning': False}
    assert pv.slices([row])['groups']['rostered']['rows'] == 1


def test_only_registered_looks_evaluate_and_terminal_result_stops_capture(store, monkeypatch):
    monkeypatch.setattr(pv, 'frozen_rows', lambda *args: (gate_rows(), {}))
    monkeypatch.setattr(pv, 'join_minutes', lambda rows, joins: rows)
    assert pv.evaluate(store.db, AID, SEASON, datetime(2026, 11, 25, 12, tzinfo=timezone.utc))['look'] is None
    after = datetime(2026, 11, 26, 12, tzinfo=timezone.utc)
    assert pv.evaluate(store.db, AID, SEASON, after)['status'] == 'ready'
    monkeypatch.setattr(pv, 'frozen_rows', lambda *args: (gate_rows(model=20), {}))
    assert pv.evaluate(store.db, AID, SEASON, datetime(2026, 12, 10, 12, tzinfo=timezone.utc))['look'] == '2026-11-25'
    assert pv.capture(store.db, AID, SEASON, after)['stopped']


def test_stats_daily_runs_offline_capture_after_collection_even_on_partial_failure(store, tmp_path, monkeypatch, capsys):
    from argparse import Namespace
    from nbastats import pull
    monkeypatch.setattr(pull, 'daily', lambda *args, **kwargs: {'pull': {'espn_complete': False}, 'complete': False})
    called = []
    monkeypatch.setattr(cli, 'player_value_capture', lambda owner: called.append(owner) or [{'saved': 2}])
    assert cli.stats_command(Namespace(stats_command='daily'), store) == 1
    assert called == [store]
    assert json.loads(capsys.readouterr().out)['player_value'] == [{'saved': 2}]


def test_ros_excludes_dates_before_the_sources_next_tip():
    row = {'player_id': 1, 'injury': 'ACTIVE', 'rating': 20, 'espn': 30, 'tipoff': TIP.isoformat()}
    taken = TIP-timedelta(days=1)
    context = {'identities': {1: {'team': 5}}, 'season_means': {}, 'reports': {}, 'feed_at': None,
               'schedule_at': taken.isoformat(), 'schedule': {pv.day(taken): [5], pv.day(TIP): [5]}}
    result = pv.ros(row, context, taken)
    assert [g['day'] for g in result['games']] == [pv.day(TIP)]


def test_scorecard_reads_newest_private_report_and_never_claims_edge_from_replay(tmp_path):
    folder = tmp_path/'research/player-value-v1'
    assert pv.scorecard(folder) is None
    folder.mkdir(parents=True)
    gap = {'mean': -1.0, 'low': -2.0, 'high': -0.5, 'n': 10, 'clusters': 3, 'se': 0.1}
    empty = {'mean': None, 'low': None, 'high': None, 'n': 0, 'clusters': 0}
    league = {'counts': {'frozen': 1}, 'scores': {'rows': 0, 'days': 0, 'gaps': {'minutes-trend-v1': empty}},
              'evaluation': {'look': None, 'next_look': pv.LOOKS[0]}, 'ros': {'status': 'insufficient_coverage'},
              'upcoming_coverage': {'players': 1},
              'replay': {'basis': 'replay', 'counts': {}, 'scores': {'rows': 10, 'days': 3,
                         'gaps': {'matchup_v2_reconstructed': gap, 'minutes-trend-v1': empty}}}}
    (folder/'20261101T000000Z.json').write_text(json.dumps({'status': 'ready', 'leagues': [league]}))
    (folder/'20261102T000000Z.json').write_text(json.dumps({'status': 'insufficient_coverage', 'leagues': [league]}))
    card = pv.scorecard(folder)
    assert card['status'] == 'insufficient_coverage' and card['edge_claimed'] is False and card['promote'] is False
    assert card['replay']['vs_matchup_v2']['mean'] == -1.0 and 'se' not in card['replay']['vs_matchup_v2']
    assert card['prospective']['vs_trend']['n'] == 0
    (folder/'20261103T000000Z.json').write_text(json.dumps({'status': 'ready', 'leagues': [league, league]}))
    assert pv.scorecard(folder)['status'] == 'insufficient_coverage' and 'error' in pv.scorecard(folder)


def test_usage_reads_duckdb_without_homebrew_on_path(store, tmp_path, monkeypatch):
    # launchd's server job has no /opt/homebrew/bin on PATH; a bare 'duckdb' failed silently there.
    import shutil
    import zlib
    from types import SimpleNamespace
    stats = StatsStore(tmp_path/'stats.sqlite3')
    stamp = '2026-11-03 10:19:41 EST'
    fetched = datetime(2026, 11, 4, 2, tzinfo=timezone.utc)
    stats.db.execute('INSERT INTO raw VALUES(?,?,?,?,?)', ('dataverse', f'player_stats_advanced_2027@{stamp}', 'release',
                     fetched.isoformat(), zlib.compress(json.dumps({'stamp': stamp, 'file': 'a.parquet'}).encode())))
    stats.db.commit()
    monkeypatch.setattr(shutil, 'which', lambda name: None)
    def run(argv, **kw):
        if argv[0] != '/opt/homebrew/bin/duckdb':
            raise FileNotFoundError(argv[0])
        return SimpleNamespace(stdout=json.dumps([{'player_id': 99, 'usg_pct': .2}]))
    monkeypatch.setattr(subprocess, 'run', run)
    research = pv.Research(stats.path)
    assert research.advanced(2027, fetched)[0]['player_id'] == 99
    research.close(); stats.close()
