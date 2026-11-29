"""Fast deterministic deploy gate. All simulator IO is isolated from production."""
import json

import pytest

from courtside import ops_sim
from courtside.forecast_model import matchup_forecast_version


@pytest.mark.parametrize('seed', range(200))
def test_seeded_day(seed):
    result = ops_sim.run(ops_sim.generated(seed))
    assert not result['failures'], result


@pytest.mark.parametrize('path', sorted(ops_sim.FIXTURES.glob('*.json')), ids=lambda p: p.stem)
def test_regression(path):
    result = ops_sim.run(json.loads(path.read_text()))
    assert not result['failures'], result


def test_network_is_impossible():
    import socket
    with ops_sim.isolated():
        with pytest.raises(AssertionError, match='real network'):
            socket.socket()


def test_loss_metric_detects_disabled_jobs():
    scenario = ops_sim.generated(0)
    scenario['disabled_jobs'] = ['auto-lineup', 'out-starter']
    result = ops_sim.run(scenario)
    assert result['points'] == 20
    assert 'lost lineup start: 2' in result['failures']


def test_shrinker_preserves_loss_signature():
    scenario = ops_sim.generated(0)
    scenario['disabled_jobs'] = ['auto-lineup', 'out-starter']
    minimal = ops_sim.shrink(scenario)
    assert ops_sim.run(minimal)['failures'] == ops_sim.run(scenario)['failures']
    assert len(minimal['events']) == 1


def test_saved_reality_loader_requires_lock_evidence():
    import sqlite3
    db = sqlite3.connect(':memory:')
    db.execute('CREATE TABLE lost_start_pretip(tip TEXT,payload TEXT)')
    snapshot = {'date': '2026-11-13', 'observed_at': '2026-11-13T23:30Z',
                'roster': [{'id': 7, 'name': 'Private name', 'team': 4, 'slot': 12,
                            'eligible': [4, 11, 12], 'injury': 'ACTIVE', 'projection': 20}],
                'slot_counts': {'4': 1, '12': 1}, 'games': {'4': {'start': '2026-11-14T00:00Z'}}}
    db.execute('INSERT INTO lost_start_pretip VALUES(?,?)', ('x', json.dumps(snapshot)))
    scenario = ops_sim.from_day(db, '2026-11-13')
    assert 'Private name' not in json.dumps(scenario)
    assert not ops_sim.run(scenario)['failures']
    del snapshot['games']
    db.execute('UPDATE lost_start_pretip SET payload=?', (json.dumps(snapshot),))
    with pytest.raises(ValueError, match='lock times'):
        ops_sim.from_day(db, '2026-11-13')


def test_nightly_lists_uncovered_frozen_loss_days(tmp_path):
    import sqlite3
    from courtside.lost_starts import missing_regressions
    db = sqlite3.connect(':memory:')
    db.execute('CREATE TABLE lost_start_days(payload TEXT)')
    db.execute('INSERT INTO lost_start_days VALUES(?)', (json.dumps({'date': '2026-11-13', 'points': 36}),))
    assert missing_regressions(db, tmp_path) == ['2026-11-13']
    (tmp_path / 'replay.json').write_text(json.dumps({'source': {'date': '2026-11-13'}}))
    assert missing_regressions(db, tmp_path) == []


def test_pretip_capture_retains_replay_evidence(monkeypatch):
    from courtside import lost_start_empty, out_starter
    from courtside.storage import SQLiteStore
    scenario = ops_sim.generated(0)
    tip = ops_sim.stamp(scenario['tips']['1'])
    store = SQLiteStore(':memory:')
    try:
        store.db.execute("INSERT INTO accounts VALUES('sim','sim',1,2027,X'00')")
        radar = {'date': scenario['day'], 'as_of': (tip-ops_sim.timedelta(minutes=20)).isoformat(),
                 'roster_review': scenario['roster'],
                 'league_settings': {'rosterSettings': {'lineupSlotCounts': scenario['counts']}}}
        games = {k: {'start': v} for k, v in scenario['tips'].items()}
        monkeypatch.setattr(out_starter, 'load', lambda s: radar)
        lost_start_empty.capture(store, now=tip-ops_sim.timedelta(minutes=20), games=games)
        replay = ops_sim.from_day(store.db, scenario['day'])
        assert replay['counts'] == scenario['counts']
        assert replay['tips'] == scenario['tips']
    finally:
        store.close()


def test_cli_fixture_command(monkeypatch, capsys):
    from courtside import cli
    monkeypatch.setattr('sys.argv', ['courtside', 'ops-sim', '--fixture',
                                    str(ops_sim.FIXTURES / 'injury-before-tip.json')])
    cli.main()
    result = json.loads(capsys.readouterr().out)
    assert result['points'] == 0 and not result['failures']


def test_deep_reserve_collection_then_owner_add_before_tip():
    """Wider Radar collection costs one GET and the newly visible reserve can start on time."""
    from courtside.radar import available_pool
    from courtside.market import player_card
    scenario = ops_sim.generated(0)
    calls = []
    entries = [{'player': {'id': i, 'proTeamId': 1, 'stats': []}} for i in range(100, 200)]
    entries.append({'status': 'FREEAGENT', 'onTeamId': 0, 'player': {'id': 999,
        'fullName': 'Player 999', 'proTeamId': 1, 'droppable': True, 'injuryStatus': 'ACTIVE',
        'eligibleSlots': [0, 11, 12], 'stats': [{'seasonId': 2027, 'statSourceId': 0,
            'statSplitTypeId': 1, 'averageStats': {'28': 12}}, {'seasonId': 2027,
            'statSourceId': 1, 'statSplitTypeId': 0, 'appliedAverage': 40}]}})
    class Client:
        def get_available_players(self, limit):
            calls.append(limit)
            return entries
    reserve = player_card(available_pool(Client(), 2027)[-1], 2027)
    scenario['events'] = [{'at': scenario['day']+'T15:00:00-08:00', 'kind': 'owner_add', 'player': reserve}]
    result = ops_sim.run(scenario)
    assert calls == [1000] and not result['failures'], result


def test_bench_over_its_count_swap_is_no_conflict():
    # 2026-11-14 07:00 PT: PG empty, two on a one-seat bench; swapping the off-day SF starter for
    # the bench player who plays keeps the bench as ESPN holds it, and is no conflict.
    result = ops_sim.run(json.loads((ops_sim.FIXTURES / 'bench-overflow-open-slot.json').read_text()))
    lineup = [j['result'] for j in result['jobs'] if j['job'] == 'auto-lineup']
    assert any(r.get('decision') == 'ok' for r in lineup), lineup
    assert all(r.get('run_status') != 'conflict' for r in lineup), lineup
    assert not result['failures'] and result['points'] == 0


def _start_values(name):
    """Run a start-values fixture; return its final starters and the auto lineup's planned players by id."""
    from courtside.storage import SQLiteStore
    store = SQLiteStore(':memory:')
    result = ops_sim.run(json.loads((ops_sim.FIXTURES / f'start-values-{name}.json').read_text()), _store=store)
    plans = [json.loads(r[0])['plan'] for r in store.db.execute('SELECT payload FROM runs ORDER BY seq')]
    planned = {p['player_id']: p for p in next(p for p in plans if p)['players']}
    store.close()
    assert not result['failures'], result
    return {p["id"] for p in result["roster"] if p["slot"] in (0, 11)}, planned


def test_a_day_to_day_player_with_the_higher_espn_projection_sits_for_a_sure_starter():
    # Owner, 2026-11-14: "We want to optimal based on our projections not espn". ESPN: 34 vs 22.
    # Ours: 30 x P(play) .60 = 18.0 vs 22 x .945 = 20.8, so the ACTIVE player takes UTIL.
    starters, planned = _start_values('dtd-vs-active')
    assert starters == {1, 3}
    assert planned[2]['espn_value'] == 34 and planned[2]['value'] == 18.0
    assert planned[3]['value_source'] == matchup_forecast_version() and planned[3]['value_detail']['p_play'] == 0.945


def test_a_back_to_back_second_night_with_high_sit_risk_yields_his_start():
    # Saved rest-risk-v2 p_sit .35: 26 x .945 x .65 = 16.0 vs 22 x .945 = 20.8.
    starters, planned = _start_values('b2b-second-night')
    assert starters == {1, 3}
    assert planned[2]['value_detail']['rest'] == 0.65


def test_a_player_without_our_projection_is_ranked_on_espns_value_and_labeled():
    starters, planned = _start_values('missing-fallback')
    assert starters == {1, 3}
    assert planned[3]['value_source'] == 'espn_fallback:day_projection' and planned[3]['value'] == 30
    assert planned[2]['value_source'] == matchup_forecast_version()  # follows the headline


def test_an_out_player_with_no_return_date_stays_benched_with_a_spare_start():
    # A long shot needs a positive P(play) (Gafford 2026-11-14: ESPN return 11-15, .60). OUT with no return
    # date is worth 0 here, so the off-day player keeps UTIL and nothing churns (tests/test_lineup_values.py
    # covers the long-shot start itself).
    starters, planned = _start_values('out-no-return')
    assert starters == {1, 3} and planned[2]['value'] == 0 and not planned[2].get('long_shot')


def test_evening_scheduler_stoppage_pages_despite_afternoon_success():
    from courtside.storage import SQLiteStore
    scenario = ops_sim.generated(0)
    day = scenario['day']
    scenario['tips'] = {team: day + 'T18:00:00-08:00' for team in scenario['tips']}
    scenario['events'] = [{'at': day + 'T17:00:00-08:00', 'kind': 'injury', 'id': 1, 'status': 'OUT'}]
    scenario['disabled_jobs'] = ['auto-lineup', 'out-starter']
    store = SQLiteStore(':memory:')
    try:
        store.append_run({'account_id': 'sim', 'mode': 'live', 'status': 'noop',
                          'created_at': day + 'T15:30:00-08:00', 'date': day, 'plan': {'players': []}})
        result = ops_sim.run(scenario, _store=store)
    finally:
        store.close()
    assert any(p['delivered'] and 'No successful lineup activity in 15 minutes' in p['text']
               and p['at'] < day + 'T18:00:00-08:00' for p in result['pages'])


def test_pundit_client_block_stays_visible_while_lineup_jobs_continue(tmp_path,monkeypatch):
    from datetime import datetime
    from pathlib import Path
    from courtside import pundits,pundit_watch
    from courtside.storage import SQLiteStore
    scenario=ops_sim.generated(0)
    source={'id':'league-winner-sports','creator':'League Winner Sports','platform':'youtube','channel_id':'fixture'}
    monkeypatch.setattr(pundits,'load_sources',lambda path=None:[source])
    monkeypatch.setattr(Path,'home',classmethod(lambda cls:tmp_path))
    agents=tmp_path/'Library/LaunchAgents';agents.mkdir(parents=True)
    (agents/'local.fantasy-lab-pundit-watch.plist').touch()
    store=SQLiteStore(':memory:');pundits.init(store.db)
    now=datetime.fromisoformat(scenario['day']+'T15:30:00-08:00')
    store.db.execute('INSERT INTO pundit_items VALUES(?,?,?,?,?,?)',
        ('youtube:quota',source['id'],source['creator'],now.isoformat(),now.isoformat(),'{}'))
    store.db.commit()
    for _ in range(2):
        pundit_watch.record_attempt(store.db,'youtube:quota',now,'reserved',.25,{})
        pundit_watch.record_attempt(store.db,'youtube:quota',now,'model_error',-.25,{'cost_usd':0.,'error':'success'})
    try:
        result=ops_sim.run(scenario,_store=store)
        assert not result['failures']
        assert any(a['name']=='pundit-coverage' and 'client_unavailable: missing-structured-output' in a['message']
                   for j in result['jobs'] if j['job']=='watchdog' for a in j['result']['alerts'])
    finally:store.close()


@pytest.mark.parametrize('freeze_fails', [False, True])
def test_pundit_job_runs_fraud_after_vacated_even_if_freeze_fails(monkeypatch, freeze_fails, capsys):
    from courtside import (absence, birthdates, cli, fraud_watch, gap_board, judge, limbo_events,
                           miss_review, momentum, news_watch, pundit_comments, pundit_minutes,
                           pundit_rankings, pundit_watch, role, tags, teammate_out, vacated)
    from courtside.storage import SQLiteStore

    order = []

    def freeze(store):
        order.append('vacated')
        if freeze_fails:
            raise RuntimeError('fixture shadow unavailable')
        return {'status': 'frozen'}

    def fraud(store):
        order.append('fraud')
        return {'status': 'ok'}

    monkeypatch.setattr(cli, 'SQLiteStore', lambda: SQLiteStore(':memory:'))
    monkeypatch.setattr('sys.argv', ['courtside', 'pundits', 'poll', '--detect-only'])
    for module, method in ((pundit_watch, 'poll'), (pundit_comments, 'poll'),
                           (pundit_rankings, 'capture'), (birthdates, 'refresh'),
                           *((module, 'run') for module in (judge, tags, absence, limbo_events,
                                                             news_watch, teammate_out, role, momentum,
                                                             gap_board, pundit_minutes, miss_review))):
        monkeypatch.setattr(module, method, lambda *a, **kw: {})
    monkeypatch.setattr(vacated, 'freeze', freeze)
    monkeypatch.setattr(fraud_watch, 'run', fraud)
    with ops_sim.isolated():
        cli.main()
    assert order == ['vacated', 'fraud']
    result = json.loads(capsys.readouterr().out)
    assert result['vacated'] == ({'error': 'RuntimeError'} if freeze_fails else {'status': 'frozen'})
    assert result['fraud_watch'] == {'status': 'ok'}
