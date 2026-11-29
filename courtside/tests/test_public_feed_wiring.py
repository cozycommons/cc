"""Public readers delegate transport without ESPN access or authenticated clients."""
from copy import deepcopy
from datetime import date

import pytest

from courtside import breakouts, outcomes, role_watch, today
from espn import depth_charts
from espn.espn_client import EspnError
from espn.scoreboard import SCOREBOARD_URL


def event(event_id='123', **changes):
    return {'id': event_id, 'date': '2026-11-01T23:00:00Z',
            'season': {'year': 2027, 'type': 2},
            'status': {'type': {'state': 'post', 'completed': True, 'shortDetail': 'Final'}},
            'competitions': [{'competitors': [
                {'id': '5', 'team': {'abbreviation': 'CLE'}},
                {'id': '2', 'team': {'abbreviation': 'BOS'}}]}], **changes}


def stub(monkeypatch, module, payload):
    calls = []
    def public_json(url, *, timeout):
        calls.append((url, timeout))
        return deepcopy(payload)
    monkeypatch.setattr(module, 'public_json', public_json)
    return calls


def test_today_scoreboard_uses_shared_reader_and_keeps_opponents(monkeypatch):
    calls = stub(monkeypatch, today, {'events': [event()]})
    games = today.fetch_games(date(2026, 11, 1))
    assert calls == [(SCOREBOARD_URL + '?dates=20261101', 15)]
    assert games[5] == {'event_id': '123', 'start': '2026-11-01T23:00:00Z',
                        'state': 'post', 'detail': 'Final', 'opponent': 'BOS'}
    assert games[2]['opponent'] == 'CLE'


@pytest.mark.parametrize('module', [breakouts, role_watch])
def test_recent_scoreboards_preserve_month_limit_and_final_game_filter(monkeypatch, module):
    payload = {'events': [event(), event('unfinished', status={'type': {'completed': False}}),
                          event('preseason', season={'year': 2027, 'type': 1}),
                          event('old', date='2026-10-01T23:00:00Z')]}
    calls = stub(monkeypatch, module, payload)
    if module is breakouts:
        result = module.final_events(2027, date(2026, 11, 2))
        assert result == [{'event_id': '123', 'start': '2026-11-01T23:00:00Z'}]
    else:
        result = list(module.recent_events(5, 2027, date(2026, 11, 2)))
        assert result == [{'event_id': '123', 'start': '2026-11-01T23:00:00Z', 'state': 'post'}] * 2
        # Both mocked monthly payloads intentionally include the same event.
        assert list(module.recent_events(30, 2027, date(2026, 11, 2))) == []
        calls = calls[:2]
    assert calls == [(SCOREBOARD_URL + '?dates=202610&limit=1000', 15),
                     (SCOREBOARD_URL + '?dates=202611&limit=1000', 15)]


def test_outcomes_shared_reader_keeps_final_boxscore_semantics(monkeypatch):
    payload = {'header': {'competitions': [{'status': {'type': {'completed': True}}}]},
               'boxscore': {'players': [{'statistics': [{'athletes': [
                   {'athlete': {'id': '42'}, 'didNotPlay': True}]}]}]}}
    calls = stub(monkeypatch, outcomes, payload)
    result = outcomes.fetch_outcomes('00123')
    assert calls == [('https://site.api.espn.com/apis/site/v2/sports/basketball/nba/summary?event=123', 15)]
    assert result[42]['dnp'] is True and result[42]['minutes'] == 0
    calls.clear()
    with pytest.raises(ValueError):
        outcomes.fetch_outcomes('123?bad=1')
    assert calls == []


def test_role_depth_and_injury_readers_preserve_urls_and_parsing(monkeypatch):
    calls = stub(monkeypatch, depth_charts, {'items': [{'positions': {'pg': {
        'athletes': [{'slot': 1, 'athlete': {'id': '42'}}]}}}]})
    client = depth_charts.DepthChartClient()
    assert client.depth('2027', '5') == {'PG': [{'id': 42, 'rank': 1}]}
    assert calls == [(depth_charts.DEPTH_URL.format(season=2027, team=5), 15)]
    calls = stub(monkeypatch, depth_charts, {'injuries': []})
    assert client.injuries([5]) == {5: []}
    assert calls == [(depth_charts.INJURIES_URL, 15)]


def test_role_feed_errors_keep_details_private(monkeypatch):
    def fail(url, *, timeout):
        raise EspnError('private server text and URL', status=503)
    monkeypatch.setattr(depth_charts, 'public_json', fail)
    with pytest.raises(EspnError, match='^Public NBA role feed unavailable$'):
        depth_charts.DepthChartClient().injuries([5])
