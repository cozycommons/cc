from datetime import date, timedelta

from courtside import trade_return


def snapshot(*, center_droppable=True):
    start = date(2026, 11, 21)
    days = {(start + timedelta(days=i)).isoformat(): [1] for i in range(7)}

    def card(pid, team, points, injury='ACTIVE'):
        return {'id': pid, 'name': f'Player {pid}', 'team_id': team, 'private_ppg': points,
                'injury': injury, 'selectable': injury == 'ACTIVE', 'return_selectable': injury == 'OUT'}

    cards = [card(1, 1, 15), card(2, 1, 25), card(3, 1, 35, 'OUT'), card(4, 2, 20)]

    def entry(pid, slot, position):
        return {'playerId': pid, 'lineupSlotId': slot, 'playerPoolEntry': {'player': {
            'proTeamId': 1, 'defaultPositionId': position, 'eligibleSlots': [11, 13]}}}

    return {'_season': 2027, 'start': min(days), 'end': max(days), 'our_team_id': 1,
            '_settings': {'rosterSettings': {'lineupSlotCounts': {'11': 2, '13': 1},
                                             'positionLimits': {'5': 1}}},
            '_entries': [entry(1, 11, 2), entry(2, 11, 5), entry(3, 13, 5), entry(4, 11, 2)],
            'players': cards, 'teams': [{'id': 1, 'name': 'Ours', 'drops': [1, 2] if center_droppable else [1]},
                                        {'id': 2, 'name': 'Partner', 'drops': [4]}],
            '_return': {'days': days, 'metadata': {'3': {
                'basis': 'injury', 'games_missed': 1, 'espn_date': None, 'dates': list(days),
                'events': [(3, 0, 1.)]}}}}


def test_return_needs_the_cut_that_opens_both_an_active_spot_and_a_position():
    s = trade_return.Scenarios(snapshot())
    p = s.roster(1)['players'][0]
    assert p['activation_cuts'] == [{'name': 'Player 2', 'probability': 1.}]
    assert 0 < p['starts_through_march'] <= 4
    blocked = trade_return.Scenarios(snapshot(center_droppable=False)).roster(1)['players'][0]
    assert blocked['activation_cuts'] == []
    assert blocked['weekly_fpts'] == [0.]


def test_out_player_can_be_traded_and_starts_for_new_team_after_recovery():
    result = trade_return.Scenarios(snapshot()).package(2, [3], [4])
    ours, partner = result['teams']
    assert ours['after']['players'] == []
    p = partner['after']['players'][0]
    assert p['id'] == 3
    assert p['activation_cuts'] == [{'name': None, 'probability': 1.}]
    assert p['weekly_fpts'][0] > 0


def test_conditional_hazard_leaves_the_unresolved_tail_out():
    model = {'hazards': {'pooled': [None, .5, .25, None]}}
    assert trade_return.injury_distribution(model, 2) == {2: .25}
    assert trade_return.injury_events(model, ['a', 'b'], 2) == [(0, 0, .25)]


def test_dated_branch_uses_as_of_plan_and_treats_missing_onset_as_unsupported():
    from courtside.forecast_model import return_plan
    model = trade_return.load_model()
    days = ['2026-11-21', '2026-11-23', '2026-11-25']
    plan = return_plan('OUT', {'return_date': days[1]}, '2026-11-20', days, full_schedule=True)
    events = trade_return.injury_events(model, days, None, plan=plan, as_of='2026-11-20')
    assert [i for i, _, _ in events] == [1, 2]
    assert sum(prob for _, _, prob in events) == 1.


def test_first_prediction_for_an_absence_is_frozen():
    import json
    import sqlite3
    from contextlib import closing

    saved = snapshot()
    meta = saved['_return']['metadata']['3']
    start = date.fromisoformat(saved['start'])
    dates = [(start + timedelta(days=i)).isoformat() for i in range(28)]
    saved['_return']['days'] = dict.fromkeys(dates, [1])
    saved['captured_at'] = '2026-11-20T17:00:00+00:00'
    meta.update(dates=dates, injury=True, espn_plan=None, pro_team=1, onset_anchor='2026-11-16')
    account = {'id': 'test', 'season': 2027}
    with closing(sqlite3.connect(':memory:')) as db:
        trade_return.freeze(db, account, saved)
        saved['players'][2]['private_ppg'] *= 2
        trade_return.freeze(db, account, saved)
        first, = db.execute('SELECT payload FROM trade_return_freezes').fetchall()

    frozen = json.loads(first[0])
    assert frozen['dates'] == dates
    assert len(frozen['candidate']) == len(frozen['baseline']) == 28
    assert frozen['baseline'][-1] == 35 * .15
    assert any(p > 0 for p in frozen['candidate'])
