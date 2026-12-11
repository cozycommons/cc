"""streaming-study-v1 on synthetic activity and box lines: no ESPN, credentials or local data."""
from datetime import datetime, timedelta, timezone

from courtside import streaming_study

T0 = datetime(2026, 11, 1, 18, tzinfo=timezone.utc)
NOW = T0 + timedelta(days=10)
SCORING = [{'stat_id': 0, 'points': 1}]


def points(stats, scoring):
    return sum(stats[i['stat_id']] * i['points'] for i in scoring)


def game(day, pts, dnp=False):
    tip = T0 + timedelta(days=day, hours=6)
    return {'tip': tip, 'observed': tip + timedelta(hours=4), 'dnp': dnp, 'minutes': 0 if dnp else 30, 'stats': {0: pts}}


def move(day, *actions):
    return {'at': T0 + timedelta(days=day), 'actions': [dict(zip(('kind', 'team_id', 'player_id', 'player'), a)) for a in actions]}


def run(activity, lines, feed=None, start=None):
    feed_since = T0 if feed is not None else None
    return streaming_study.report(activity, lines, SCORING, {1: 'Us', 2: 'Them'}, NOW,
                                  lambda at: feed or {}, points, feed_since, start)


def test_an_add_is_scored_against_the_dropped_players_same_span_until_dropped_again():
    activity = [move(0, ('ADD', 1, 10, 'New'), ('DROP', 1, 20, 'Old')), move(4, ('DROP', 1, 10, 'New'))]
    lines = {10: [game(1, 30), game(3, 20), game(5, 99)], 20: [game(2, 10), game(6, 50)]}
    result = run(activity, lines)
    [row] = [r for r in result['adds'] if r['add_id'] == 10]
    assert row['added'] == {'points': 50, 'games': 2} and row['replaced'] == {'points': 10, 'games': 1}
    assert row['held_days'] == 4.0 and not row['still_held']
    [us] = [t for t in result['teams'] if t['team_id'] == 1]
    assert (us['net_vs_replaced'], us['games_gained'], us['quick_churn']) == (40, 1, 0)


def test_forced_reads_the_feed_and_an_injured_stash_without_box_lines_counts_zero():
    activity = [move(1, ('ADD', 2, 11, 'A'), ('DROP', 2, 21, 'Hurt')), move(2, ('ADD', 2, 12, 'B'), ('DROP', 2, 22, 'Fine'))]
    result = run(activity, {11: [game(3, 20)], 21: [], 12: [game(3, 5)]}, feed={21: {'status': 'Out'}})  # The saved feed's spelling.
    them = {r['add_id']: r for r in result['adds']}
    assert them[11]['forced']['forced'] is True and them[12]['forced']['forced'] is False
    # No box line all season: he did not play, so the comparison counts zero games, not unknown.
    assert them[12]['replaced'] == {'points': 0, 'games': 0} and them[12]['no_box_line'] == 1
    [t] = [t for t in result['teams'] if t['team_id'] == 2]
    assert (t['forced'], t['paired'], t['unknown_production'], t['no_box_line']) == (1, 2, 0, 1)


def test_preseason_pickups_are_not_streams():
    activity = [move(0, ('ADD', 1, 10, 'Early')), move(5, ('ADD', 1, 11, 'Stream'))]
    result = run(activity, {10: [], 11: []}, start=T0 + timedelta(days=3))
    assert [r['add'] for r in result['adds']] == ['Stream']


def test_luck_deals_nets_to_teams_at_random_and_signals_use_only_games_before_the_add():
    rows = [{'team_id': 1 if i < 3 else 2, 'added': {'points': 100 if i < 3 else 10 + i}, 'replaced': {'points': 0}}
            for i in range(12)]
    k = streaming_study.luck(rows, shuffles=2000)
    # Team 1 holds the three best nets: a random deal rarely matches it; some team as good is likelier.
    assert k['top'] == 1 and k['p_team'][1] < 0.01 and k['p_any_team'] >= k['p_team'][1]
    adds = [{'team_id': 1, 'add': 'A', 'add_id': 10, 'at': (T0 + timedelta(days=3)).isoformat()}]
    lines = {10: [game(0, 10), game(1, 20, dnp=True), game(2, 30), game(4, 50), game(11, 99)]}
    [s] = streaming_study.signals(adds, lines, SCORING, NOW, points)
    assert (s['minutes_before'], s['points_before'], s['week_points']) == (20.0, 13.3, 50)


def test_luck_reruns_without_each_teams_best_add():
    rows = [{'team_id': 1 if i < 3 else 2, 'added': {'points': (500 if i == 0 else 12) if i < 3 else 10 + i},
             'replaced': {'points': 0}} for i in range(12)]
    t = streaming_study.luck(rows, shuffles=2000)['teams'][1]
    # One outsized return: without it, team 1's adds are ordinary.
    assert t['nets'][0] == {'net': 500, 'percentile': 0.92} and t['best_share'] == 0.95
    assert t['without_best']['net_per_add'] == 12.0 and t['without_best']['p_team'] > 0.5


def test_mistakes_tags_readds_quick_churn_and_drops_a_rival_wanted():
    """mistakes-v1 (owner 2026-11-16, after Draymond Green went for a one-day stream and a rival took him)."""
    activity = [move(0, ('ADD', 1, 10, 'Big'), ('DROP', 1, 30, 'Filler')),
                move(2, ('ADD', 1, 11, 'Stream'), ('DROP', 1, 10, 'Big')),       # Big dropped for a stream...
                move(3, ('ADD', 2, 10, 'Big'), ('DROP', 2, 40, 'Theirs')),      # ...and a rival takes him a day later
                move(4, ('ADD', 1, 30, 'Filler'), ('DROP', 1, 11, 'Stream'))]   # Filler re-added, Stream churned
    lines = {10: [game(1, 30), game(2.5, 30), game(5, 30)], 11: [game(3, 10)], 30: [game(1, 5), game(6, 15)],
             40: [game(4, 20)]}
    result = run(activity, lines)
    found = streaming_study.mistakes(result['activity'], result['adds'], 1)['table']
    assert found['wanted_drop']['ours']['names'] == ['11-03 +Stream −Big']
    assert found['quick_churn']['ours']['adds'] == 2               # Big held 2 days, Stream 2 days
    assert found['readd']['ours']['names'] == ['11-05 +Filler −Stream']
    assert found['wanted_drop']['league']['names'] is None          # only our own rows are named
    text = streaming_study.mistakes_text({'version': 'mistakes-v1', 'table': found, 'basis': 'b'})
    assert 're-add' in text and 'quick churn' in text


def test_waivers_splits_adds_by_kind_and_tracks_each_drops_fate_by_form():
    """waivers-v1 (owner 2026-11-17: "we spam waiver all the time is that the move?")."""
    activity = [move(0, ('DROP', 2, 50, 'Star')), move(0.2, ('DROP', 2, 51, 'Scrub')), move(0.4, ('DROP', 2, 52, 'Mid')),
                move(1, ('WAIVER ADD', 1, 50, 'Star'), ('DROP', 1, 60, 'Ours')),   # we claim the hot drop
                move(3, ('ADD', 2, 51, 'Scrub'), ('DROP', 2, 61, 'Theirs')),       # the cold one clears
                move(9.5, ('DROP', 2, 53, 'Fresh'))]                                # under 7 days old, unadded: pending
    lines = {50: [game(-2, 30), game(-1, 30), game(2, 40)], 51: [game(-1, 10), game(4, 10)],
             52: [game(-1, 20)], 53: [game(9, 30)], 60: [game(2, 5)], 61: [game(4, 0)]}
    result = run(activity, lines)
    found = streaming_study.waivers(result['activity'], result['adds'], lines, SCORING, NOW, points, 1)
    ours = found['adds']['waiver claim']['ours']
    assert (ours['adds'], ours['net_per_add'], ours['still_held'], ours['names']) == (1, 35.0, 1, ['11-02 Star still held'])
    theirs = found['adds']['free agent']['league']
    assert (theirs['adds'], theirs['net_per_add'], theirs['names']) == (1, 10.0, None)
    keys = ('claimed', 'cleared', 'nobody', 'by_us', 'cleared_overnight', 'rival', 'rival_median_days')
    pick = lambda tier: tuple(found['drops'][tier][k] for k in keys)
    assert pick('25+/g') == (1, 0, 0, 1, 0, 1, 1.0)            # team 2 dropped Star, we (a rival to them) took him a day later
    # Scrub cleared and was added at 18:00 UTC, 10 or 11 AM Pacific: not a race at processing time. Team 2 re-added
    # its own drop, so it is no rival pickup.
    assert pick('under 15/g') == (0, 1, 0, 0, 0, 0, None)
    assert pick('15–25/g') == (0, 0, 1, 0, 0, 0, None)         # Fresh is pending
    assert 'claimed %' in streaming_study.waivers_text(found)
    # T0 is 18:00 UTC: +2 d 7.5 h is 01:30 UTC, 17:30 Pacific the evening before, so not overnight.
    overnight = [move(0, ('DROP', 2, 51, 'Scrub')), move(2 + 7.5 / 24, ('ADD', 1, 51, 'Scrub'))]
    found = streaming_study.waivers(overnight, [], {51: [game(-1, 10)]}, SCORING, NOW, points, 1)
    assert found['drops']['under 15/g']['cleared_overnight'] == 0
    late = [move(0, ('DROP', 2, 51, 'Scrub')), move(2 + 15 / 24, ('ADD', 1, 51, 'Scrub'))]   # 09:00 UTC = 01:00 PST
    found = streaming_study.waivers(late, [], {51: [game(-1, 10)]}, SCORING, NOW, points, 1)
    assert found['drops']['under 15/g']['cleared_overnight'] == 1
