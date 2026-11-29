"""Synthetic rotations: clock-only odds remain the baseline and observations stay private."""
from copy import deepcopy
import json
import sqlite3

import pytest

from test_simulation import forecast_setup  # noqa: F401

from courtside import live_rotation
from courtside.simulation import simulate
from espn.reads import summary_ttl


def result():
    def player(pid, name):
        return dict(id=pid, name=name, mean=8, p_play=1, remaining_fraction=1/6, game_id='g')
    days = [{'date': '2026-11-15', 'players': [[player(1, 'Durant')], [player(2, 'Sarr')]]}]
    p = dict(days=days, date='2026-11-15', captured_at='2026-11-16T02:10:00+00:00',
             scores=[100, 100], trials=2000, seed=71, cv=.5, bias=.1, spread=.8)
    days[0]['chance'] = simulate(days, p['scores'], trials=p['trials'], spread=p['spread'])['by_day'][0]
    return p


def observed(**extra):
    return {'g': dict(state='in', period=4, seconds_left=480, margin=30, players={
        '1': dict(on_court=False, starter=True, minutes=30),
        '2': dict(on_court=True, starter=True, minutes=26)}, **extra)}


def test_benched_starter_discount_does_not_discount_the_opponents_active_player():
    p = result()
    before = deepcopy(p)
    r = live_rotation.estimate(p, observed())
    assert r['chance'] < r['baseline_chance']
    assert [(x['id'], x['after']) for x in r['changes']] == [(1, 1.2)]
    assert r['coverage'][1]['factor'] == 1
    assert p == before


@pytest.mark.parametrize('change', [dict(margin=8), dict(period=3), dict(seconds_left=800), dict(state='post')])
def test_regular_rest_other_period_final_summary_and_mismatched_clock_keep_baseline(change):
    p = result()
    obs = observed()
    obs['g'].update(change)
    if change.get('period') == 3:
        for side in p['days'][0]['players']:
            for row in side:
                row['remaining_fraction'] = 1200/2880
        p['days'][0]['chance'] = simulate(p['days'], p['scores'], trials=p['trials'], spread=p['spread'])['by_day'][0]
    r = live_rotation.estimate(p, obs)
    if change.get('state') == 'post' or change.get('seconds_left') == 800:
        assert r['status'] == 'unavailable' and r['chance'] is None
    else:
        assert r['chance'] == r['baseline_chance']
    assert not r['changes']


def test_missing_boolean_is_unknown_not_benched_and_missing_feed_has_no_second_odds():
    p = result()
    obs = observed()
    obs['g']['players']['1']['on_court'] = None
    r = live_rotation.estimate(p, obs)
    assert not r['changes'] and r['status'] == 'partial'
    r = live_rotation.capture(p, fetch=lambda *a, **k: {})
    assert r['status'] == 'unavailable' and r['chance'] is None


def test_pregame_players_future_days_and_banked_scores_are_unchanged():
    p = result()
    p['days'].append({'date': '2026-11-16', 'players': [[dict(id=3, mean=100, p_play=.97)], []]})
    p['days'][0]['players'][0].append(dict(id=4, mean=20, p_play=.6))
    p['days'][-1]['chance'] = simulate(p['days'], p['scores'], trials=p['trials'], spread=p['spread'])['by_day'][-1]
    original = deepcopy(p)
    r = live_rotation.estimate(p, observed())
    assert len(r['coverage']) == 2
    assert p == original


def test_parse_only_explicit_live_status_and_reject_wrong_event():
    payload = {'header': {'id': 'g', 'competitions': [{'status': {
        'displayClock': '8:00', 'period': 4, 'type': {'state': 'in'}},
        'competitors': [{'score': '130'}, {'score': '100'}]}]}, 'boxscore': {'players': [{
        'statistics': [{'names': ['MIN'], 'athletes': [{'athlete': {'id': '1'},
            'active': False, 'starter': True, 'stats': ['30']}]}]}]}}
    r = live_rotation.observation(payload, 'g', 'now')
    assert r['players']['1']['on_court'] is False and r['players']['1']['minutes'] == 30
    assert r['players']['1']['fouls'] is None
    assert summary_ttl(payload) == 60
    payload['header']['competitions'][0]['status']['type']['state'] = 'post'
    assert summary_ttl(payload) == 3600
    with pytest.raises(ValueError):
        live_rotation.observation(payload, 'different', 'now')


def test_archive_keeps_shadow_observations_for_later_scoring():
    from courtside.backtest import archive, init_replays
    p = result()
    p.update(version='scenario-v2', season=2027, matchup_id=4, through=p['date'], team_ids=[3, 7], inputs=[], shrink={})
    p['live_rotation'] = live_rotation.estimate(p, observed())
    db = sqlite3.connect(':memory:')
    init_replays(db)
    archive(db, 'test', p)
    saved = json.loads(db.execute('SELECT payload FROM simulation_replays').fetchone()[0])
    assert saved['live_rotation']['observations'] == p['live_rotation']['observations']
    assert saved['live_rotation']['desk'] == p['live_rotation']['desk']
    assert saved['live_rotation']['coverage'][0]['if_pace_chance'] == p['live_rotation']['coverage'][0]['if_pace_chance']


def test_capture_keeps_headline_when_attaching_a_different_shadow(forecast_setup, monkeypatch):
    capture = forecast_setup[-1]
    baseline = capture()
    monkeypatch.setattr(live_rotation, 'capture', lambda result: {
        'version': live_rotation.VERSION, 'status': 'ok', 'chance': 0, 'observations': {}})
    changed = capture()
    assert changed['days'] == baseline['days']
    assert changed['scores'] == baseline['scores']
    assert changed['live_rotation']['chance'] == 0


def test_five_fouls_shows_a_conditional_scenario_without_pricing_a_player_as_fouled_out():
    p = result()
    obs = observed()
    obs['g']['margin'] = 8
    obs['g']['players']['1']['fouls'] = 5
    r = live_rotation.estimate(p, obs)
    row = r['coverage'][0]
    assert row['factor'] == 1
    assert row['if_done_chance'] < r['chance']
    assert row['return_evidence']['context'] == 'five_fouls_early'
    assert not r['changes']


def test_sixth_foul_removes_only_rest_of_todays_production():
    p = result()
    p['days'].append({'date': '2026-11-16', 'chance': 80, 'players': [[dict(id=1, mean=30, p_play=.97)], []]})
    original = deepcopy(p)
    obs = observed()
    obs['g']['players']['1']['fouls'] = 6
    r = live_rotation.estimate(p, obs)
    assert r['changes'][0]['factor'] == 0
    assert r['changes'][0]['reason'].startswith('Fouled out')
    assert p == original


def test_observation_records_decimal_seconds_fouls_and_the_latest_substitution():
    payload = {'header': {'id': 'g', 'competitions': [{'status': {
        'displayClock': '31.4', 'period': 4, 'type': {'state': 'in'}},
        'competitors': [{'score': '100'}, {'score': '92'}]}]}, 'boxscore': {'players': [{
        'statistics': [{'names': ['MIN', 'PF'], 'athletes': [
            {'athlete': {'id': '1', 'displayName': 'Turner'}, 'active': False, 'starter': True, 'stats': ['23', '5']},
            {'athlete': {'id': '2', 'displayName': 'Ware'}, 'active': True, 'stats': ['10', '2']}]}]}]},
        'plays': [{'sequenceNumber': '2', 'type': {'text': 'Substitution'}, 'period': {'number': 4},
                   'clock': {'displayValue': '4:36'}, 'participants': [{'athlete': {'id': '2'}}, {'athlete': {'id': '1'}}]}]}
    obs = live_rotation.observation(payload, 'g', 'now')
    assert obs['seconds_left'] == 31.4
    assert obs['players']['1']['fouls'] == 5
    sub = obs['players']['1']['last_substitution']
    assert (sub['direction'], sub['clock'], sub['period'], sub['other']) == ('out', '4:36', 4, 'Ware')
    assert sub['fouls'] is None  # This fixture omits the foul play-by-play.
