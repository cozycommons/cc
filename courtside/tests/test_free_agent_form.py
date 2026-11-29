"""form-v1 and snipe risk on synthetic snapshots: no ESPN, credentials, local data or network."""
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

from courtside import free_agent_form as form, market, server, snipe_risk
from courtside.storage import SQLiteStore
from test_radar import card, SETTINGS

ROOT = Path(__file__).resolve().parents[1]
NOW = datetime(2026, 10, 21, 12, tzinfo=timezone.utc)  # 5 AM Pacific; the lock is at the first tip.
DATES = [(NOW.date() + timedelta(days=i)).isoformat() for i in range(7)]
SCORING = [{'stat_id': 0, 'points': 1.0}]


def real_slates():
    return [{'date': d, 'games': {t: {'state': 'pre', 'start': (NOW + timedelta(days=i, hours=8)).isoformat()}
                                  for t in (1, 2)}} for i, d in enumerate(DATES)]


def snapshot(roster, pool):
    """Radar's saved shape for the fields the form pass reads, scored on the real slates."""
    legacy = market.swap_scenarios(roster, pool, real_slates(), SETTINGS, NOW)
    return {'as_of': NOW.isoformat(), 'date': DATES[0], 'format': 'points', 'our_team': 1,
            'roster_deadline': {'date': DATES[0], 'deadline': (NOW + timedelta(hours=8)).isoformat(), 'state': 'open'},
            'league_settings': {'rosterSettings': {**SETTINGS['settings']['rosterSettings'],
                'rosterLocktimeType': 'FIRSTGAME_SCORINGPERIOD',
                'lineupSlotCounts': {'0': 1, '12': len(roster)-1, '13': 1}}},
            'market': {**legacy, 'shrink': 1.0}, 'rules': {'cap': 2, 'used_matchup': 0, 'remaining_matchup': 2, 'counter_verified': True},
            'pickup_assessment': {'status': 'shadow', 'matchup_through': DATES[3]},
            'roster_review': roster, 'available': pool}


def forms(values):
    return {pid: {'value': v, 'last5': v, 'last5_games': 5, 'days15': v, 'days15_games': 5} for pid, v in values.items()}


def test_a_free_agent_with_no_projection_reaches_moves_on_form():
    roster = [card(1, 10, slot=0), card(2, 8)]
    pool = [card(11, None), card(12, 12)]
    days = {d: [1, 2] for d in DATES}
    result = form.run(snapshot(roster, pool), days, forms({11: 30.0, 12: 14.0}))
    assert result['blocked_reason'] is None and result['flagged'] == [11]
    assert result['rows'] and all(11 in {a['id'] for a in r['adds']} for r in result['rows'])
    assert result['rows'][0]['adds'][0]['form_basis'] and result['rows'][0]['matchup_gain'] > 0
    assert result['rows'][0]['assessment'] == {'blocked_reason': 'form-v1 rows get no win assessment'}


def test_form_far_above_the_projection_flags_and_a_close_one_does_not():
    assert form.flagged(card(1, 20), forms({1: 25.0})[1])
    assert not form.flagged(card(1, 20), forms({1: 24.9})[1])
    assert not form.flagged(card(1, None), {'value': None})
    assert not form.flagged(card(1, None, status='WAIVERS'), forms({1: 30.0})[1])


def test_a_rebuilt_schedule_that_disagrees_with_the_capture_blocks_the_pass():
    saved = snapshot([card(1, 10, slot=0)], [card(11, None)])
    days = {d: [1, 2] for d in DATES}
    days[DATES[2]] = [2]  # Team 1 lost a game the capture counted.
    assert form.run(saved, days, forms({11: 30.0}))['blocked_reason'] == 'Rebuilt schedule does not match the capture.'
    del days[DATES[2]]
    assert form.run(saved, days, forms({11: 30.0}))['blocked_reason'] == 'Schedule for the next seven days not cached.'


def test_form_is_per_played_game_from_settled_observed_box_scores():
    store = SQLiteStore(':memory:')
    store.db.executescript('CREATE TABLE breakout_games (account_id, season, player_id, event_id, payload);'
                           'CREATE TABLE breakout_forecasts (account_id, season, player_id, event_id, tipoff, payload)')
    store.db.execute('INSERT INTO breakout_forecasts VALUES(?,?,?,?,?,?)',
                     ('a', 2027, 7, 'f', NOW.isoformat(), json.dumps({'scoring': SCORING})))

    def game(i, tip, pts, **extra):
        row = {'stats': {'0': pts}, 'dnp': False, 'tipoff': tip.isoformat(),
               'observed_at': (tip + timedelta(hours=3)).isoformat(), **extra}
        store.db.execute('INSERT INTO breakout_games VALUES(?,?,?,?,?)', ('a', 2027, 7, f'e{i}', json.dumps(row)))
    for i in range(6):
        game(i, NOW - timedelta(days=20 - 3*i), 10.0*(i+1))  # 20, 17, ... 5 days ago: 10..60 points.
    game(6, NOW - timedelta(days=1), 0, stats={}, dnp=True)
    game(7, NOW - timedelta(hours=1), 99.0, observed_at=(NOW + timedelta(hours=2)).isoformat())
    played = form.games(store.db, 'a', 2027, NOW)[7]
    assert [p for _, p in played] == [10.0, 20.0, 30.0, 40.0, 50.0, 60.0]
    assert form.value(played, NOW) == {'last5': 40.0, 'last5_games': 5, 'days15': 45.0, 'days15_games': 4, 'value': 40.0}
    assert form.value(played[:2], NOW)['value'] is None
    assert form.value(played, NOW + timedelta(days=30))['value'] is None  # No game in the last 15 days.
    store.close()


def test_snipe_label_counts_rival_adds_in_the_last_day_only():
    def event(hours, team, kind='ADD'):
        return {'date': (NOW - timedelta(hours=hours)).timestamp()*1000, 'actions': [{'kind': kind, 'team_id': team}]}
    events = [event(2, 2), event(5, 3, 'WAIVER ADD'), event(3, 1), event(30, 4), event(1, 2, 'DROP')]
    saved = {'as_of': NOW.isoformat(), 'our_team': 1,
             'available': [card(11, market_inputs={'percent_owned': 7.4, 'percent_change': 1.6}),
                           card(12, market_inputs={'percent_owned': 3.0, 'percent_change': -1.2}), card(13)]}
    result = snipe_risk.report(saved, events)
    assert result['rival_adds_24h'] == 2
    assert [result['players'][k]['label'] for k in ('11', '12', '13')] == [
        'rising · active league', 'cooling', 'unknown']
    assert snipe_risk.report(saved, events[:1])['players']['11']['label'] == 'rising'


def test_the_route_computes_the_pass_once_per_radar_capture(monkeypatch):
    calls = []
    monkeypatch.setattr(server.radar, 'report', lambda store: {'as_of': NOW.isoformat(), 'events': []})
    monkeypatch.setattr(form, 'report', lambda store, saved: calls.append(saved['as_of']) or {'rows': []})
    server.FORM.clear()
    assert server.free_agent_form(None)['snipe']['rule'] == snipe_risk.RULE
    server.free_agent_form(None)
    assert calls == [NOW.isoformat()]
