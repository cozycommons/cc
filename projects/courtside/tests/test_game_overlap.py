import json
import sqlite3

import pytest

from courtside import game_overlap


def saved_matchup():
    def player(id, name, **extra):
        return {'id': id, 'name': name, 'mean': 25, 'p_play': .5, **extra}

    def observed(id, opponent, **extra):
        return {'id': id, 'game': {'event_id': 'G', 'state': 'pre', 'opponent': opponent, **extra}}

    day = '2026-11-26'
    return {
        'season': 2027, 'forecast_version': 'matchup-v2.2', 'captured_at': day, 'through': day,
        'scores': [10, 5], 'bias': .1, 'cv': .5, 'spread': .8, 'seed': 7, 'trials': 2000,
        'streams': None,
        'days': [{'date': day, 'players': [
            [player(1, 'One'), player(2, 'Two'), player(5, 'Live', remaining_fraction=.5)],
            [player(3, 'Three'), player(4, 'Unknown')],
        ]}],
        'performance': [{'date': day, 'players': [
            [observed(1, 'B'), observed(2, 'B'), observed(5, 'B', state='in')],
            [observed(3, 'A'), observed(4, '')],
        ]}],
    }


def test_game_contributions_keep_parent_forecast_and_handle_missing_labels():
    saved = saved_matchup()
    original = json.dumps(saved)
    result = game_overlap.audit(saved)
    assert result['coverage'] == {'mapped': 3, 'pregame_candidates': 4}
    assert len(result['games']) == 1
    game = result['games'][0]
    assert game['players'] == [['One', 'Two'], ['Three']]
    teammate, *opponents = game['pairs']
    assert teammate['relation'] == 'teammates'
    assert teammate['variance_delta'] == pytest.approx(50 * 1.01 * game_overlap.COEFFICIENTS['teammates'])
    assert len(opponents) == 2
    assert all(p['relation'] == 'opponents' for p in opponents)
    assert all(p['variance_delta'] == pytest.approx(-50 * game_overlap.COEFFICIENTS['opponents'])
               for p in opponents)
    assert result['sensitivity_sd']**2 == pytest.approx(result['margin_sd']**2 + game['variance_delta'])
    assert result['margin_sd'] > 0
    assert json.dumps(saved) == original
    assert 'Headline odds unchanged' in game_overlap.text(result)


def test_nba_teammates_on_opposing_fantasy_sides_narrow_the_margin():
    saved = saved_matchup()
    saved['days'][0]['players'][0].pop(1)
    saved['performance'][0]['players'][1][0]['game']['opponent'] = 'B'
    result = game_overlap.audit(saved)
    assert result['games'][0]['pairs'][0]['variance_delta'] < 0
    assert result['sensitivity_sd'] < result['margin_sd']


def test_latest_snapshot_is_read_only_and_must_match_account_season(tmp_path):
    path = tmp_path / 'courtside.sqlite3'
    with sqlite3.connect(path) as db:
        db.executescript('CREATE TABLE accounts (id, season); CREATE TABLE preferences (key, payload);')
        db.execute('INSERT INTO accounts VALUES (?, ?)', ('test', 2027))
        db.execute('INSERT INTO preferences VALUES (?, ?)', ('simulation:test', json.dumps(saved_matchup())))
    original = path.read_bytes()
    assert game_overlap.report(path)['status'] == 'ok'
    assert path.read_bytes() == original
    with sqlite3.connect(path) as db:
        db.execute('UPDATE accounts SET season = 2028')
    assert game_overlap.report(path)['status'] == 'unavailable'
