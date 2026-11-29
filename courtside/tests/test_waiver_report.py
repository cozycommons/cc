"""waiver-report-v1 on a synthetic league: no ESPN, credentials or local data."""
from courtside import waiver_report

LEAGUE = {'teams': [{'id': 1, 'name': 'A', 'waiverRank': 2}, {'id': 2, 'name': 'B', 'waiverRank': 3},
                    {'id': 3, 'name': 'Us', 'waiverRank': 1}],
          'draftDetail': {'picks': [{'roundId': 1, 'teamId': 3}, {'roundId': 1, 'teamId': 2}, {'roundId': 1, 'teamId': 1}]}}
NIGHT = 1794905975000  # 2026-11-17 00:59 PT


def claim(id, team, status, add, at=NIGHT):
    return {'id': id, 'type': 'WAIVER', 'teamId': team, 'status': status, 'processDate': at,
            'items': [{'type': 'ADD', 'playerId': add}, {'type': 'DROP', 'playerId': 900 + id}]}


def test_replays_rolling_order_groups_losing_bids_by_night_and_flags_uncontested_wins():
    """Draft 3, 2, 1, so waivers start A, B, Us. Night one: A beats B for Star (B's losing bid is stamped a
    minute later), then B wins Role alone, so both go to the back and we lead. Night two: we win Fill alone."""
    tx = [claim(1, 1, 'EXECUTED', 10), claim(2, 2, 'FAILED_INVALIDPLAYERSOURCE', 10, NIGHT + 60000),
          claim(3, 2, 'EXECUTED', 11), claim(4, 3, 'EXECUTED', 12, NIGHT + 86400000),
          claim(5, 3, 'PENDING', 13, NIGHT + 86400000)]
    found = waiver_report.report(tx, {**LEAGUE, 'teams': [{'id': 1, 'name': 'A', 'waiverRank': 1},
                                                          {'id': 2, 'name': 'B', 'waiverRank': 2},
                                                          {'id': 3, 'name': 'Us', 'waiverRank': 3}]},
                                 {10: 'Star', 11: 'Role', 12: 'Fill'}, 3)
    one, two = found['nights']
    assert [(c['player'], c['winner'], c['lost'], c['contested']) for c in one['claims']] == \
        [('Star', 'A', ['B'], True), ('Role', 'B', [], False)]
    assert (one['our_rank_before'], one['our_rank_after']) == (3, 1)        # both rivals went to the back
    assert (two['our_rank_before'], two['our_rank_after'], two['claims'][0]['won']) == (1, 3, True)
    assert found['replay_matches_espn'] and found['inconsistent_contests'] == 0
    text = waiver_report.text(found)
    assert 'our claims won: 1, uncontested: 1 (Fill)' in text and 'matches' in text


def test_a_loser_ahead_of_the_winner_is_counted_out_of_order():
    tx = [claim(1, 3, 'EXECUTED', 10), claim(2, 2, 'FAILED_INVALIDPLAYERSOURCE', 10)]
    found = waiver_report.report(tx, LEAGUE, {}, 3)   # replayed order 1, 2, 3: B outranked us yet lost
    assert found['inconsistent_contests'] == 1
