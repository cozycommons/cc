import copy
import json
import sqlite3
from datetime import datetime, timedelta, timezone

import pytest
from courtside import learned, learned_backfill, simulation, publish
from courtside.backtest import read_only_db
from courtside.lab import init_lab
from courtside.storage import SQLiteStore
from test_simulation import forecast_setup

STAMP = '2026-11-01T12:00:00+00:00'


def source():
    store = SQLiteStore(':memory:')
    init_lab(store)
    return store


def row(store, period=1, *, settled='2026-10-22T04:00:00+00:00', captured='2026-10-21T12:00:00+00:00', actual=10, status='ACTIVE', backfilled=False):
    payload = {'captured_at': captured, 'baseline': 20, 'day': captured[:10], 'starter_at_capture': True,
               'injury_at_capture': status, 'backfilled': backfilled}
    tipoff = (learned.utc(captured)+timedelta(hours=5)).isoformat()
    store.db.execute('INSERT INTO lab_forecasts(account_id,season,period,player_id,version,day,tipoff,payload,actual,settled_at,played) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
                     ('a', 2027, period, 1, 'minutes-v1', captured[:10], tipoff, json.dumps(payload), actual, settled, int(actual != 0)))
    store.db.commit()


def artifact(values=None, fitted='2026-10-20T12:00:00+00:00', identifier='candidate'):
    return {'version': identifier, 'values': values or {**learned.DEFAULTS, 'active_play': .5, 'shrink_prior': 1, 'cv': .3},
            'account': 'a', 'season': 2027, 'fitted_at': fitted, 'champion_version': learned.BUILTIN}


def test_exclusive_settlement_cutoff_and_future_mutation_invariance(monkeypatch):
    monkeypatch.setattr(learned, 'now', lambda: STAMP)
    store = source()
    row(store)
    row(store, 2, settled=STAMP, actual=10000)
    row(store, 3, settled='2026-11-03T12:00:00+00:00', actual=10000)
    before = learned.learn(store.db, 'a', 2027, STAMP)
    assert before['data_window']['n'] == 1
    store.db.execute("UPDATE lab_forecasts SET actual=-10000 WHERE period>1")
    after = learned.learn(store.db, 'a', 2027, STAMP)
    assert before == after
    assert learned.training_before(learned.source_rows(store.db, 'a', 2027, '2026-11-04T00:00:00Z'), STAMP) == learned.source_rows(store.db, 'a', 2027, STAMP)
    store.close()


def test_every_scored_fit_receives_only_already_settled_rows(monkeypatch):
    store = source()
    for i in range(10):
        captured = datetime(2026, 10, 21, 12, tzinfo=timezone.utc)+timedelta(days=i)
        row(store, i, captured=captured.isoformat(), settled=(captured+timedelta(hours=10)).isoformat())
    real = learned.predict
    calls = []
    def check(r, training, values):
        assert all(learned.utc(t['settled_at']) < learned.utc(r['captured_at']) for t in training)
        calls.append(len(training))
        return real(r, training, values)
    monkeypatch.setattr(learned, 'predict', check)
    report = learned.learn(store.db, 'a', 2027, STAMP)
    assert calls == [n for n in range(10) for _ in range(2)]
    assert report['status']['shrink_prior'] == 'insufficient'
    store.close()


def test_insufficient_parameters_and_partial_pooling():
    sample = []
    for i in range(120):
        day = datetime(2026, 10, 1, tzinfo=timezone.utc)+timedelta(days=i//10)
        sample.append({'captured_at': day.isoformat(), 'settled_at': (day+timedelta(hours=2)).isoformat(),
                       'day': day.date().isoformat(), 'actual': 10, 'baseline': 20, 'played': True,
                       'starter_at_capture': True, 'injury_at_capture': 'ACTIVE'})
    fitted = learned.fit(sample)
    assert 0 < fitted['values']['shrink_prior'] < 50
    assert .97 < fitted['values']['active_play'] < 1
    assert fitted['status']['dtd_play'] == 'insufficient'
    assert fitted['values']['dtd_play'] == .6
    assert fitted['sample_counts']['cv'] == 120
    assert fitted['status']['out_return'] == fitted['status']['cluster_prior'] == 'insufficient'


@pytest.mark.parametrize('table', ['parameter_sets', 'promotions', 'matchup_versions', 'game_predictions', 'matchup_predictions', 'backfill'])
def test_all_private_tables_reject_updates_and_deletes(tmp_path, table):
    db = learned.connect(tmp_path/'learned.sqlite3', write=True)
    learned.save_set(db, artifact())
    # Triggers fire on actual rows, not just an empty UPDATE.
    entries = {
        'promotions': "INSERT INTO promotions VALUES(1,'a',2027,2,'candidate','owner','now')",
        'matchup_versions': "INSERT INTO matchup_versions VALUES('a',2027,1,'candidate','now')",
        'game_predictions': "INSERT INTO game_predictions VALUES('a',2027,1,1,'candidate','now','{}')",
        'matchup_predictions': "INSERT INTO matchup_predictions VALUES('a',2027,1,1,2,'candidate','now','{}')",
        'backfill': "INSERT INTO backfill VALUES('hash','now','{}')"}
    if table in entries:
        db.execute(entries[table]); db.commit()
    for sql in (f'DELETE FROM {table}', f'UPDATE {table} SET rowid=rowid'):
        with pytest.raises(sqlite3.IntegrityError, match='append only'):
            db.execute(sql)
    db.close()


def test_no_read_only_command_initializes_storage(tmp_path, monkeypatch, capsys):
    from courtside import cli
    store = SQLiteStore()
    store.save_account({'id': 'a', 'season': 2027, 'league_id': 1, 'swid': 'fixture', 'espn_s2': 'fixture'})
    store.close()
    def fail(*args, **kwargs):
        pytest.fail('Read-only learn constructed writable SQLiteStore')
    monkeypatch.setattr(cli, 'SQLiteStore', fail)
    monkeypatch.setattr('sys.argv', ['courtside', 'learn'])
    cli.main()
    result = json.loads(capsys.readouterr().out)
    assert result['data_window']['n'] == 0
    assert not learned.store_path().exists()


def test_challenger_does_not_change_live_or_public_bytes(forecast_setup, tmp_path, monkeypatch):
    base, client, entry, stamp, games, capture = forecast_setup
    before = capture()
    with learned.connect(write=True) as db:
        candidate = {**artifact(), 'account': 'test', 'fitted_at': (stamp-timedelta(days=1)).isoformat()}
        learned.save_set(db, candidate)
    after = capture()
    # Exact JSON equality, including every private forecast field. Candidate
    # selection and extra shadow writes cannot contaminate the live result.
    assert json.dumps(before, sort_keys=True) == json.dumps(after, sort_keys=True)
    store = SQLiteStore()
    class Frozen(datetime):
        @classmethod
        def now(cls, tz=None): return stamp
    monkeypatch.setattr(publish, 'datetime', Frozen)
    first = publish.publish(store, tmp_path/'public-a.json', allow_stale=True, with_extras=True)
    # Poison fitted values, and verify publishing has no parameter store consumer.
    with learned.connect(write=True) as db:
        learned.save_set(db, {**candidate, 'version': 'extreme', 'values': {k: 99999 for k in learned.DEFAULTS}})
    second = publish.publish(store, tmp_path/'public-b.json', allow_stale=True, with_extras=True)
    assert first == second
    assert (tmp_path/'public-a.json').read_bytes() == (tmp_path/'public-b.json').read_bytes()
    store.close()


def test_promotion_requires_future_boundary_gate_and_is_reversible(tmp_path, monkeypatch):
    store = source()
    store.db.execute("INSERT INTO simulation_replays VALUES('a',2027,1,?,?)", (STAMP,json.dumps({'through':'2026-11-01'}))); store.db.commit()
    db = learned.connect(tmp_path/'learned.sqlite3', write=True)
    learned.save_set(db, artifact())
    with pytest.raises(ValueError, match='next matchup'):
        learned.promote(db, store.db, 'a', 2027, 'candidate', 1, 'owner', STAMP)
    with pytest.raises(ValueError, match='gate'):
        learned.promote(db, store.db, 'a', 2027, 'candidate', 2, 'owner', STAMP)
    monkeypatch.setattr(learned, 'prospective_report', lambda *args: {'promotion_ready': True})
    learned.promote(db, store.db, 'a', 2027, 'candidate', 2, 'owner', STAMP)
    assert learned.champion(db, 'a', 2027, 1)['version'] == learned.BUILTIN
    assert learned.champion(db, 'a', 2027, 2)['version'] == 'candidate'
    learned.promote(db, store.db, 'a', 2027, learned.BUILTIN, 2, 'owner', STAMP)
    assert learned.champion(db, 'a', 2027, 2)['version'] == learned.BUILTIN
    db.execute("INSERT INTO matchup_versions VALUES('a',2027,2,?,?)", (learned.BUILTIN, STAMP));db.commit()
    with pytest.raises(ValueError, match='already frozen'):
        learned.promote(db, store.db, 'a', 2027, 'candidate', 2, 'owner', STAMP)
    assert db.execute('SELECT COUNT(*) FROM promotions').fetchone()[0] == 2
    db.close();store.close()


def test_backfilled_lab_rows_cannot_enter_fit_or_cluster_gate():
    from courtside import player_clusters
    store = source(); row(store, backfilled=True)
    assert learned.source_rows(store.db, 'a', 2027, STAMP) == []
    assert learned.learn(store.db, 'a', 2027, STAMP)['data_window']['n'] == 0
    assert not player_clusters.eligible({'backfilled': True, 'actual': 10000})
    store.close()


def test_backfill_is_separate_idempotent_and_rejects_pregame_certification(tmp_path):
    source_artifact = {'source': 'espn_player_period', 'season': 2026, 'grade': 'after_the_fact', 'retrieved_at': STAMP,
        'players': [{'id': 1, 'stats': [
            {'seasonId': 2026, 'statSourceId': 0, 'statSplitTypeId': 5, 'scoringPeriodId': 1, 'stats': {'42': 1, '0': 10}},
            {'seasonId': 2026, 'statSourceId': 1, 'statSplitTypeId': 0, 'appliedAverage': 99999}]}]}
    db = learned.connect(tmp_path/'learned.sqlite3', write=True)
    scoring = [{'stat_id': 0, 'points': 1}]
    assert learned_backfill.import_actuals(db, source_artifact, scoring)['inserted'] == 1
    assert learned_backfill.import_actuals(db, source_artifact, scoring)['inserted'] == 0
    with pytest.raises(ValueError):
        learned_backfill.import_actuals(db, {**source_artifact, 'grade': 'verified_pregame'}, scoring)
    with pytest.raises(ValueError):
        learned_backfill.import_actuals(db, source_artifact, [])
    assert db.execute('SELECT COUNT(*) FROM game_predictions').fetchone()[0] == 0
    assert db.execute('SELECT COUNT(*) FROM matchup_predictions').fetchone()[0] == 0
    saved = json.loads(db.execute('SELECT payload FROM backfill').fetchone()[0])
    assert saved['actual'] == 10 and saved['backfilled'] and not saved['gate_eligible']
    db.close()


def test_prospective_gate_rejects_backfill_and_post_outcome_freezes(tmp_path):
    store = source();row(store)
    db = learned.connect(tmp_path/'learned.sqlite3', write=True)
    candidate = artifact();learned.save_set(db, candidate)
    r = {'captured_at': '2026-10-21T12:00:00Z', 'tipoff': '2026-10-21T17:00:00Z', 'baseline': 20,
         'day': '2026-10-21', 'starter_at_capture': True, 'injury_at_capture': 'ACTIVE',
         'champion_version': learned.BUILTIN, 'backfilled': True,
         'champion': {'mean': 20, 'cv': .5, 'p_play': .97}, 'challenger': {'mean': 10, 'cv': .5, 'p_play': .97}}
    db.execute('INSERT INTO game_predictions VALUES(?,?,?,?,?,?,?)', ('a',2027,1,1,'candidate',r['captured_at'],json.dumps(r)));db.commit()
    report = learned.prospective_report(db,store.db,'candidate')
    assert report['production_mae']['n'] == 0 and not report['promotion_ready']
    # A separate candidate frozen after settlement also cannot be scored.
    learned.save_set(db,{**candidate,'version':'late'})
    r['backfilled'] = False
    db.execute('INSERT INTO game_predictions VALUES(?,?,?,?,?,?,?)', ('a',2027,1,1,'late','2026-10-23T00:00:00Z',json.dumps(r)));db.commit()
    assert learned.prospective_report(db,store.db,'late')['production_mae']['n'] == 0
    db.close();store.close()


def test_paired_ranges_block_days_and_direction():
    r = [{'day': str(i), 'champion': {'error': 4}, 'challenger': {'error': 2}} for i in range(4) for _ in range(3)]
    assert learned.paired(r, 'error')['gap'] == {'mean': -2., 'range_90': [-2., -2.]}


def test_fetch_is_one_paced_client_call_no_loop():
    class Client:
        calls = []
        def get_players_for_period(self, period, limit):
            self.calls.append((period, limit)); return [{'id': i} for i in range(100)]
    c = Client()
    r = learned_backfill.fetch_players({'season': 2027}, 2026, client=c)
    assert len(r['players']) == 100 and c.calls == [(1, 5)]
    assert r['grade'] == 'after_the_fact'


def test_matchup_shadow_is_prospective_immutable_and_versioned(forecast_setup):
    base, client, entry, stamp, games, capture = forecast_setup
    base['status']['firstScoringPeriod'] = 4
    for side in ('home', 'away'):
        base['schedule'][0][side]['totalPoints'] = 0
        base['schedule'][0][side]['pointsByScoringPeriod'] = {'4': 0}
    candidate = {**artifact(), 'account': 'test', 'fitted_at': (stamp-timedelta(days=1)).isoformat()}
    with learned.connect(write=True) as db:
        learned.save_set(db, candidate)
    before = capture()
    with learned.connect() as db:
        frozen = db.execute('SELECT payload,captured_at FROM matchup_predictions').fetchall()
    assert len(frozen) == 1
    payload = json.loads(frozen[0][0])
    assert payload['champion_version'] == learned.BUILTIN and payload['challenger_version'] == 'candidate'
    assert payload['champion_chance'] != payload['challenger_chance']
    assert payload['days'][0]['players'][0][0]['p_play'] == .5
    capture(now=stamp+timedelta(minutes=1))
    with learned.connect() as db:
        assert db.execute('SELECT payload,captured_at FROM matchup_predictions').fetchall() == frozen
    store = SQLiteStore()
    saved = json.loads(store.db.execute('SELECT payload FROM simulation_league_replays LIMIT 1').fetchone()[0])
    assert saved['parameter_version'] == learned.BUILTIN
    assert store.db.execute('SELECT parameter_version FROM simulation_captures LIMIT 1').fetchone()[0] == learned.BUILTIN
    store.close()


def test_promotion_changes_private_matchup_only_at_next_boundary(forecast_setup, monkeypatch):
    base, client, entry, stamp, games, capture = forecast_setup
    before = capture()
    store = SQLiteStore()
    candidate = {**artifact(), 'account': 'test', 'fitted_at': (stamp-timedelta(days=1)).isoformat()}
    with learned.connect(write=True) as db:
        learned.save_set(db, candidate)
        monkeypatch.setattr(learned, 'prospective_report', lambda *args: {'promotion_ready': True})
        learned.promote(db, store.db, 'test', 2027, 'candidate', 2, 'Jordan', stamp.isoformat())
    assert capture() == before
    base['status']['currentMatchupPeriod'] = 2
    base['schedule'][0]['matchupPeriodId'] = 2
    base['settings']['scheduleSettings']['matchupPeriods'] = {'2': [4,5,6]}
    after = capture(now=stamp+timedelta(minutes=1))
    assert after['days'][0]['players'][0][0]['p_play'] == .5
    for a,b in zip(before['league'],after['league']):
        for key in ('chance','low','high','projected_totals'):
            assert a[key] == b[key]
    saved = json.loads(store.db.execute('SELECT payload FROM simulation_replays WHERE matchup_id=2').fetchone()[0])
    assert saved['parameter_version'] == 'candidate'
    assert saved['cv'] == .3
    assert learned.CURRENT.get() is None
    store.close()


def test_weekly_script_requires_archived_sunday_finals():
    import importlib.util
    from pathlib import Path
    spec = importlib.util.spec_from_file_location('weekly', Path(__file__).resolve().parents[1]/'scripts/weekly_learn.py')
    module = importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
    store = source()
    store.db.execute('INSERT INTO simulation_replays VALUES(?,?,?,?,?)', ('a',2027,1,STAMP,json.dumps({'through':'2026-11-01'})))
    assert not module.ended_matchup(store.db, '2026-11-01')
    store.db.execute('INSERT INTO simulation_outcomes VALUES(?,?,?,?,?,?,?)', ('a',2027,1,1,2,'[10,9]',STAMP))
    assert module.ended_matchup(store.db, '2026-11-01')
    assert not module.ended_matchup(store.db, '2026-11-08')
    store.close()


def test_replace_cannot_rewrite_saved_set_and_duplicate_save_is_idempotent(tmp_path):
    db = learned.connect(tmp_path/'learned.sqlite3', write=True)
    candidate = artifact();learned.save_set(db, candidate);learned.save_set(db, candidate)
    changed = {**candidate, 'values': {**candidate['values'], 'cv': .99}}
    with pytest.raises(sqlite3.IntegrityError, match='append only'):
        db.execute('INSERT OR REPLACE INTO parameter_sets VALUES(?,?,?,?,?)',
                   ('candidate','a',2027,candidate['fitted_at'],json.dumps(changed)))
    assert learned.get_set(db,'candidate') == candidate
    db.close()


def test_fast_prefix_sums_match_strict_naive_fit():
    rows = []
    for i in range(20):
        captured = datetime(2026,10,1,tzinfo=timezone.utc)+timedelta(hours=i)
        rows.append({'captured_at': captured.isoformat(), 'settled_at': (captured+timedelta(hours=3)).isoformat(),
                     'baseline': 20, 'actual': i, 'played': True, 'starter_at_capture': True, 'injury_at_capture': 'ACTIVE'})
    for r,s in zip(rows,learned.history_sums(rows,rows)):
        for prior in (0,20,50,200):
            assert learned.from_sums(s,prior) == learned.factor(learned.training_before(rows,r['captured_at']),prior)


def test_cluster_prior_waits_for_independent_captured_roles_then_pools():
    rows = []
    for i in range(300):
        captured = datetime(2026,9,1,tzinfo=timezone.utc)+timedelta(days=i//10)
        rows.append({'captured_at': captured.isoformat(), 'settled_at': (captured+timedelta(hours=3)).isoformat(),
                     'day': captured.date().isoformat(), 'baseline': 20, 'actual': 10, 'played': True,
                     'starter_at_capture': True, 'injury_at_capture': 'ACTIVE', 'cluster': 'reserve',
                     'fit': {'global': {'factor': .95}}})
    assert learned.fit([], clusters=rows[:299])['status']['cluster_prior'] == 'insufficient'
    fitted = learned.fit([], clusters=rows)
    assert fitted['status']['cluster_prior'] == 'learnable'
    assert 0 < fitted['values']['cluster_prior'] < 50
    assert fitted['sample_counts']['cluster_prior'] == 300
    # A later-settled cluster cannot influence an earlier capture.
    prefix = learned.training_before(rows, rows[0]['captured_at'])
    assert learned.cluster_factor(prefix, 'reserve', .95, 20) == .95
    assert learned.cluster_factor(rows, 'reserve', .95, 20) == .75


def test_current_role_factor_has_no_effect_without_opt_in():
    p = {'eligibleSlots': [4], 'stats': [{'seasonId':2027,'statSourceId':1,'statSplitTypeId':0,'averageStats':{'28':35}}]}
    assert learned.production_factor(p,2027,.9) == .9
    token = learned.CURRENT.set({'cluster_factors': {'heavy_big': .8}})
    try:
        assert learned.production_factor(p,2027,.9) == .8
    finally:
        learned.CURRENT.reset(token)


def test_weekly_refits_keep_one_long_trial_and_the_newest(tmp_path):
    db = learned.connect(tmp_path/'learned.sqlite3', write=True)
    for i in range(4):
        learned.save_set(db, artifact(identifier=f'week-{i}', fitted=f'2026-10-{20+i}T12:00:00Z'))
    active = learned.challengers(db,'a',2027,STAMP,learned.BUILTIN)
    assert [r['version'] for r in active] == ['week-0','week-3']
    assert learned.challengers(db,'a',2027,STAMP,'new-champion') == []
    # A future fit cannot become a challenger before it exists.
    learned.save_set(db,artifact(identifier='future',fitted='2026-11-05T12:00:00Z'))
    assert learned.challengers(db,'a',2027,STAMP,learned.BUILTIN) == active
    db.close()


def test_sixty_backfilled_matchups_cannot_satisfy_either_matchup_gate(tmp_path):
    from courtside.backtest import report
    store = source()
    db = learned.connect(tmp_path/'learned.sqlite3',write=True)
    learned.save_set(db,artifact())
    for mid in range(1,61):
        replay = {'parameter_version': learned.BUILTIN, 'date': '2026-10-21', 'matchup_start': '2026-10-21',
                  'through': '2026-10-27', 'team_ids': [1,2], 'scores': [0,0], 'days': [],
                  'model_chance': 80, 'backfilled': True}
        store.db.execute('INSERT INTO simulation_league_replays VALUES(?,?,?,?,?,?,?,?)',
                         ('a',2027,mid,1,2,'2026-10-21','2026-10-21T12:00:00Z',json.dumps(replay)))
        store.db.execute('INSERT INTO simulation_outcomes VALUES(?,?,?,?,?,?,?)',('a',2027,mid,1,2,'[10,9]',STAMP))
        shadow = {'date':'2026-10-21','champion_version':learned.BUILTIN,
                  'champion_chance':60,'challenger_chance':80,'backfilled':True}
        db.execute('INSERT INTO matchup_predictions VALUES(?,?,?,?,?,?,?,?)',
                   ('a',2027,mid,1,2,'candidate','2026-10-21T12:00:00Z',json.dumps(shadow)))
    store.db.commit();db.commit()
    assert report(store.db)['n_finished_matchups'] == 0
    assert report(store.db)['parameter_versions'] == {}
    prospective = learned.prospective_report(db,store.db,'candidate')
    assert prospective['matchup_brier']['n'] == 0 and not prospective['promotion_ready']
    db.close();store.close()


def test_cluster_rows_with_null_played_score_as_appearances():
    store = source()
    captured = '2026-10-21T12:00:00+00:00'
    payload = {'captured_at': captured, 'day': captured[:10], 'baseline': 20, 'starter_at_capture': True, 'injury_at_capture': 'ACTIVE',
               'cluster': 'reserve', 'tipoff': '2026-10-21T17:00:00+00:00'}
    store.db.execute('INSERT INTO lab_forecasts(account_id,season,period,player_id,version,day,tipoff,payload,actual,settled_at,played) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
                     ('a', 2027, 1, 1, 'player-cluster-v1', captured[:10], payload['tipoff'], json.dumps(payload), 12, '2026-10-22T04:00:00+00:00', None))
    store.db.commit()
    assert [r['played'] for r in learned.cluster_rows(store.db, 'a', 2027, STAMP)] == [True]
    learned.learn(store.db, 'a', 2027, STAMP)
    store.close()


@pytest.fixture(autouse=True)
def flat_availability_basis(monkeypatch):
    """Keep these numerical integration baselines on the exact rollback rule."""
    monkeypatch.setenv("COURTSIDE_ACTIVE_AVAILABILITY", "flat-0.97")
