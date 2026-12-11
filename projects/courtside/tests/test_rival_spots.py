import json
from datetime import datetime, timezone

import pytest

from courtside import rival_spots
from courtside.storage import SQLiteStore

PT = rival_spots.PACIFIC


def ms(day, hour=12):
    return int(datetime.fromisoformat(f'{day}T{hour:02d}:00').replace(tzinfo=PT).timestamp() * 1000)


def act(kind, team, pid, **extra):
    return {'kind': kind, 'team_id': team, 'player_id': pid, 'player': f'P{pid}', 'position': 1, **extra}


def event(day, *actions, hour=12, eid=None):
    return {'id': eid or f'{day}-{hour}-{actions[0]["player_id"]}', 'date': ms(day, hour), 'actions': list(actions)}


def roster(*ids):
    return [{'id': i, 'name': f'P{i}'} for i in ids]


def team(events, rosters, now='2026-11-12'):
    return rival_spots.chains(events, rosters, ms(now))


def occupants(chain):
    return [[s['name'] for s in spot['settled']] for spot in chain['spots']]


# -- chains -------------------------------------------------------------------------------------------

def test_one_add_and_one_drop_share_a_spot_and_drafted_players_are_their_own_spots():
    out = team([event('2026-11-02', act('ADD', 1, 20), act('DROP', 1, 2)),
                event('2026-11-04', act('DROP', 1, 20), act('ADD', 1, 21))], {1: roster(1, 21)})[1]
    assert occupants(out) == [['P2', 'P20', 'P21'], ['P1']]
    assert out['unknowns'] == []
    assert [s['turnover'] for s in out['spots'][0]['settled']] == [False, True, True]


def test_drop_with_no_add_leaves_the_spot_open_for_the_next_add():
    out = team([event('2026-11-02', act('DROP', 1, 2)), event('2026-11-03', act('ADD', 1, 20))], {1: roster(1, 20)})[1]
    assert occupants(out)[0] == ['P2', 'P20']
    assert out['spots'][0]['settled'][1]['link'] == 'open slot'


def test_add_with_no_drop_and_no_open_spot_is_unknown_not_guessed():
    out = team([event('2026-11-02', act('ADD', 1, 20))], {1: roster(1, 20)})[1]
    assert [u['player'] for u in out['unknowns']] == ['P20']
    assert out['spots'][0]['origin'] == 'unknown'


def test_ir_placement_opens_a_spot_and_dropping_the_ir_player_opens_none():
    out = team([event('2026-11-02', act('LINEUP', 1, 5, from_slot=12, to_slot=13)),
                event('2026-11-02', act('ADD', 1, 20), hour=13),
                event('2026-11-05', act('DROP', 1, 5)),
                event('2026-11-06', act('ADD', 1, 21))], {1: roster(1, 20, 21)})[1]
    ir_spot = next(s for s in out['spots'] if s['settled'][0]['name'] == 'P20')
    assert ir_spot['origin'] == 'IR: P5'
    # Dropping the IR player freed the IR slot only, so the later add had no open roster spot.
    assert [u['player'] for u in out['unknowns']] == ['P21']


def test_return_from_ir_consumes_the_next_unpaired_drop():
    out = team([event('2026-11-02', act('LINEUP', 1, 5, from_slot=12, to_slot=13)),
                event('2026-11-02', act('ADD', 1, 20), hour=13),
                event('2026-11-06', act('LINEUP', 1, 5, from_slot=13, to_slot=12), act('DROP', 1, 20)),
                event('2026-11-07', act('ADD', 1, 21))], {1: roster(1, 5, 21)})[1]
    ended = next(s for spot in out['spots'] for s in spot['settled'] if s['name'] == 'P20')
    assert ended['end_reason'] == 'dropped for an IR return'
    assert [u['player'] for u in out['unknowns']] == ['P21']   # No spot was left open for the later add.


def test_several_adds_and_drops_in_one_transaction_cannot_be_paired():
    out = team([event('2026-11-02', act('ADD', 1, 20), act('ADD', 1, 21), act('DROP', 1, 2), act('DROP', 1, 3))],
               {1: roster(1, 20, 21)})[1]
    assert sorted(u['player'] for u in out['unknowns']) == ['P20', 'P21']
    assert all(s['origin'] in ('draft', 'unknown') for s in out['spots'])


def test_trades_move_players_between_teams_without_turnovers():
    out = team([event('2026-11-02', act('TRADE', 1, 2, to_team=2), act('TRADE', 2, 9, to_team=1))],
               {1: roster(1, 9), 2: roster(2)})
    nine = next(s for s in out[1]['spots'] if s['settled'][0]['name'] == 'P9')
    assert nine['origin'] == 'trade' and not nine['settled'][0]['turnover']
    assert rival_spots.classify(out[1], ms('2026-11-12'), ms('2026-10-20'))['turnovers'] == 0
    assert next(s for s in out[1]['spots'] if s['stints'][0]['name'] == 'P2')['stints'][0]['end_reason'] == 'traded'
    assert {s['settled'][-1]['name'] for s in out[2]['spots'] if s['settled'][-1]['end'] is None} == {'P2'}


def test_same_day_reversal_collapses_but_a_quick_change_to_someone_new_counts():
    # Q -> Sharpe (a day) -> CMB -> Poeltl -> Kuzma -> Poeltl, all within two Pacific days.
    events = [event('2026-11-07', act('ADD', 7, 30), act('DROP', 7, 2), hour=12),
              event('2026-11-08', act('ADD', 7, 31), act('DROP', 7, 30), hour=1),
              event('2026-11-08', act('ADD', 7, 32), act('DROP', 7, 31), hour=21),
              event('2026-11-09', act('ADD', 7, 33), act('DROP', 7, 32), hour=14),
              event('2026-11-09', act('ADD', 7, 34), act('DROP', 7, 33), hour=16),
              event('2026-11-09', act('ADD', 7, 33), act('DROP', 7, 34), hour=19)]
    spot = team(events, {7: roster(1, 33)})[7]['spots'][0]
    assert [s['name'] for s in spot['settled']] == ['P2', 'P30', 'P31', 'P32', 'P33']
    assert sum(s['turnover'] for s in spot['settled']) == 4
    assert spot['settled'][-1]['end'] is None and spot['settled'][-1]['start'] == ms('2026-11-09', 14)


def test_activity_newer_than_the_saved_roster_wins():
    events = [event('2026-11-12', act('ADD', 7, 40), act('DROP', 7, 33), hour=18)]
    out = rival_spots.chains(events, {7: roster(1, 33)}, ms('2026-11-12', 20), rosters_at=ms('2026-11-12', 17))[7]
    assert out['unknowns'] == []
    assert occupants(out) == [['P33', 'P40'], ['P1']]


def test_a_churned_spot_whose_occupant_stayed_is_a_hold_not_a_stream_spot():
    events = [event('2026-11-01', act('ADD', 1, 20), act('DROP', 1, 2)),
              event('2026-11-02', act('ADD', 1, 21), act('DROP', 1, 20)),
              event('2026-11-03', act('ADD', 1, 22), act('DROP', 1, 3)),    # 22 stays from here on.
              event('2026-11-08', act('ADD', 1, 30), act('DROP', 1, 21)),
              event('2026-11-10', act('ADD', 1, 31), act('DROP', 1, 30)),
              event('2026-11-11', act('ADD', 1, 32), act('DROP', 1, 31))]
    chain = team(events, {1: roster(1, 22, 32)})[1]
    out = rival_spots.classify(chain, ms('2026-11-12'), ms('2026-10-20'))
    assert [s['occupant'] for s in out['stream_spots']] == ['P32']
    assert {h['name'] for h in out['holds']} == {'P1', 'P22'}
    assert out['stream_spots'][0]['chain'] == ['P2', 'P20', 'P21', 'P30', 'P31', 'P32']


def test_a_team_that_never_streams_still_has_holds():
    out = rival_spots.classify(team([], {1: roster(1, 2)})[1], ms('2026-11-12'), ms('2026-10-20'))
    assert {h['name'] for h in out['holds']} == {'P1', 'P2'} and out['stream_spots'] == []


# -- pooling and the counter --------------------------------------------------------------------------

def test_pooling_pulls_a_thin_manager_toward_the_league():
    assert rival_spots.pooled(1, 1, .2, 7) == pytest.approx((1 + 1.4) / 8)
    assert abs(rival_spots.pooled(1, 1, .2, 7) - .2) < abs(1 - .2)
    assert rival_spots.pooled(50, 100, .2, 7) == pytest.approx((50 + 1.4) / 107)
    assert [rival_spots.confidence(n) for n in (2, 8, 20)] == ['thin', 'low', 'moderate']


PATTERN = {'daily_rate': {'empty': 1.5, 'full': .2}, 'stream_ppg': {'pooled': 20.}, 'game_share': {'pooled': .5},
           'tenure': {'window_days': 2}}


def test_expected_adds_never_exceed_the_adds_left_and_none_left_means_nothing():
    days = [{'date': f'2026-11-1{i}', 'empty_starts': 3} for i in range(4)]
    none = rival_spots.predict(PATTERN, days, 0)
    assert none['expected_adds'] == 0 and none['points'] == 0 and none['most_likely_day'] is None
    one = rival_spots.predict(PATTERN, days, 1)
    assert one['expected_adds'] <= 1 and one['expected_adds'] > .99
    many = rival_spots.predict(PATTERN, days, 7)
    assert one['points'] < many['points'] and many['expected_adds'] < 6
    assert rival_spots.predict(PATTERN, days, None)['expected_adds'] is None


def test_points_land_on_empty_start_days_only():
    days = [{'date': '2026-11-10', 'empty_starts': 0}, {'date': '2026-11-11', 'empty_starts': 2}]
    rows = rival_spots.predict(PATTERN, days, 7)['days']
    assert rows[0]['expected_points'] == 0 and rows[1]['expected_points'] > 0
    assert rows[1]['rate'] == 1.5 and rows[0]['rate'] == .2


# -- patterns on synthetic saved evidence -------------------------------------------------------------

CALENDAR = [{'week': 1, 'start': '2026-11-02', 'end': '2026-11-08'}, {'week': 2, 'start': '2026-11-09', 'end': '2026-11-15'}]
DAYS = [f'2026-11-{d:02d}' for d in range(2, 16)]


def lineup(ids_slots, game=True, points=10.):
    return [{'id': i, 'slot': s, 'eligible': [0, 11, 12], 'game': game, 'points': points if s not in (12, 13) else 0.}
            for i, s in ids_slots]


def data(events, lineups=None, now_day='2026-11-10'):
    return {'events': events, 'rosters': {1: [{'id': 1, 'name': 'P1', 'eligible': [0, 11, 12], 'slot': 0, 'pro_team': 1, 'injury': 'ACTIVE'}],
                                          2: [{'id': 2, 'name': 'P2', 'eligible': [0, 11, 12], 'slot': 0, 'pro_team': 2, 'injury': 'ACTIVE'}]},
            'rosters_at': None, 'first_tipoff': {}, 'names': {1: 'One', 2: 'Two'}, 'order': [1, 2],
            'schedule': {d: [1, 2] for d in DAYS}, 'calendar': CALENDAR, 'pairings': {'2': [[0, 1]]}, 'slots': [0, 11],
            'scoring_date': now_day, 'matchup_id': 2, 'lineups': lineups or {}, 'lines': {}, 'scoring': None,
            'points': lambda stats, scoring: None, 'pro': {}, 'eligible': {}, 'tips': {},
            'counters': {'matchup_id': 2, 'teams': {1: {'cap': 7, 'used_matchup': 0}, 2: {'cap': 7, 'used_matchup': 0}}},
            'used_matchup': {}}


def test_patterns_count_adds_per_matchup_and_pool_the_thin_manager():
    events = [event(f'2026-11-0{d}', act('ADD', 2, 20 + d), act('DROP', 2, 2 if d == 3 else 17 + d)) for d in (3, 4, 5, 6)]
    events.append(event('2026-11-04', act('ADD', 1, 50), act('DROP', 1, 1)))
    events.append(event('2026-11-01', act('LINEUP', 1, 1, from_slot=0, to_slot=12)))   # The archive starts here.
    pats, league, rows = rival_spots.patterns(data(events), team(events, {}), datetime(2026, 11, 10, 20, tzinfo=timezone.utc))
    assert pats[2]['adds_per_matchup']['own'] == 4 and pats[1]['adds_per_matchup']['own'] == 1
    assert league['adds_per_matchup'] == 2.5
    assert pats[1]['adds_per_matchup']['pooled'] == pytest.approx((1 + 2 * 2.5) / 3)
    assert pats[1]['confidence'] == 'thin'
    assert pats[2]['weekday']['Tue']['n'] == 1 and pats[2]['day_index'][2]['n'] == 1


# -- freeze and grade ---------------------------------------------------------------------------------

def test_freeze_once_a_day_then_grade_after_the_matchup(tmp_path, monkeypatch):
    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path))
    store = SQLiteStore()
    store.db.execute("INSERT INTO accounts(id,label,league_id,season,cookies) VALUES('a','x',1,2027,X'00')")
    history = [event('2026-11-03', act('ADD', 2, 21), act('DROP', 2, 9)),
               event('2026-11-05', act('ADD', 2, 22), act('DROP', 2, 21))]
    later = [event('2026-11-12', act('ADD', 2, 23), act('DROP', 2, 22)),
             event('2026-11-13', act('ADD', 2, 24), act('DROP', 2, 23))]
    lineups = {d: {1: lineup([(1, 0)]), 2: lineup([(2, 0)])} for d in DAYS}
    for d in DAYS[10:]:
        lineups[d][2] = lineup([(2, 0), (24 if d >= '2026-11-13' else 23, 11)])
    frozen = datetime(2026, 11, 10, 20, tzinfo=timezone.utc)
    def load(db, aid, season, now):
        saved = data([e for e in history + later if e['date'] <= now.timestamp() * 1000], lineups,
                     now.astimezone(PT).date().isoformat())
        saved['rosters'][2].append({'id': 22, 'name': 'P22', 'eligible': [0, 11, 12], 'slot': 11, 'pro_team': 2})
        return saved
    monkeypatch.setattr(rival_spots, 'load', load)
    saved = rival_spots.capture(store, frozen, streaming={1: {'future_adds': 0, 'points': 0, 'ours': True},
                                                          2: {'future_adds': 1.0, 'points': 15.0, 'forecast_basis': 'trailing habits'}})
    assert saved['status'] == 'saved' and saved['grade_on'] == '2026-11-17'
    assert rival_spots.capture(store, frozen, streaming={})['status'] == 'current'
    with pytest.raises(Exception, match='append only'):
        store.db.execute(f'DELETE FROM {rival_spots.TABLE}')
    early = rival_spots.score(store.db, 'a', 2027, datetime(2026, 11, 16, 20, tzinfo=timezone.utc))
    assert early['pending_freezes'] == 1 and early['rows'] == 0
    graded = rival_spots.score(store.db, 'a', 2027, datetime(2026, 11, 17, 20, tzinfo=timezone.utc))
    assert [r['team_id'] for r in graded['graded']] == [2]    # Our own team is not graded.
    row = graded['graded'][0]
    assert (row['actual_adds'], row['actual_first_drop']) == (2, 22)
    assert row['actual_points'] == 10. * 4    # 23 on 11-12, then 24 on 11-13..11-15, both starting.
    assert row['naive_hit'] is True             # 22 was the newest add at the freeze.
    assert graded['adds_mae']['n'] == 1 and graded['adds_mae']['streaming_v1'] == 1.0
    assert graded['by_matchup'][2]['team_matchups'] == 1
    store.close()
