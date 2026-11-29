import json

from courtside import lineup_history as lh, streaming_forecast as sf
from test_streaming_forecast import AID, NOW, SEASON, fixture


def row(pid, slot, points, *, game=True, eligible=(0, 12)):
    return {'id': pid, 'slot': slot, 'eligible': list(eligible), 'game': game, 'points': points}


def test_credited_delta_uses_the_drop_then_the_bench():
    rows = [row(2, 0, 30), row(5, 12, 10), row(6, 12, 20)]
    assert lh.credited_delta(rows, 2, row(1, None, 12)) == 18
    assert lh.credited_delta(rows, 2, row(1, None, 12, eligible=(3,))) == 15  # mean eligible bench
    assert lh.credited_delta(rows, 2, row(1, None, 0, game=False)) == 15
    assert lh.credited_delta([row(2, 12, 30)], 2, row(1, None, 12)) == 0     # benched add gains nothing
    assert lh.credited_delta([row(2, 0, None)], 2, row(1, None, 12)) is None  # unknown stays unknown


def test_teams_reads_slots_games_and_points():
    payload = {'seasonId': SEASON, 'proGamesByScoringPeriod': {'7': [{'homeProTeamId': 1, 'awayProTeamId': 2}]},
               'settings': {'scoringSettings': {'scoringItems': [{'statId': 0, 'points': 1}]}},
               'teams': [{'id': 3, 'roster': {'entries': [
                   {'lineupSlotId': 0, 'playerPoolEntry': {'player': {'id': 9, 'proTeamId': 1, 'eligibleSlots': [0],
                    'stats': [{'statSourceId': 0, 'statSplitTypeId': 5, 'scoringPeriodId': 7, 'seasonId': SEASON,
                               'appliedTotal': 21, 'stats': {'0': 21}}]}}},
                   {'lineupSlotId': 12, 'playerPoolEntry': {'player': {'id': 8, 'proTeamId': 5, 'eligibleSlots': [0], 'stats': []}}}]}}]}
    assert lh.teams(payload, 7) == {'3': [row(9, 0, 21, eligible=(0,)), row(8, 12, 0., game=False, eligible=(0,))]}


def test_unreplayable_swaps_score_on_actual_lineups_before_simple():
    store = fixture()
    store.db.execute('DELETE FROM breakout_games WHERE player_id=3')  # the replay can no longer score it
    lh.init(store.db)
    store.db.execute('INSERT INTO lineup_days VALUES(?,?,?,?,?,?)', (AID, SEASON, '2026-11-01', 9, NOW.isoformat(), json.dumps(
        {'3': [row(2, 0, 30), row(3, 0, 40)], '4': [row(1, 0, 12)]})))
    sample, = sf.histories(store.db, AID, SEASON, NOW)[2]
    assert sample['basis'] == 'actual' and sample['gain'] == 18
    assert sf.report(store, {**__import__('test_streaming_forecast').sim()}, AID, SEASON)['teams'][0]['gain_basis'] == 'lineups'
