from courtside.server import SNAPSHOT_ROUTES, radar_display


def test_radar_route_keeps_what_screens_read_and_drops_the_rest():
    ahead = [{'id': 1, 'name': 'Direct', 'short_name': None, 'position': 'C', 'status': 'out', 'directly_ahead': True,
              'reported_at': 'x', 'short_comment': 'long'},
             {'id': 2, 'name': 'Deep', 'position': 'C', 'status': 'unlisted', 'directly_ahead': False}]
    context = {'version': 'v', 'status': 'opening', 'reason': None, 'positions': [{'position': 'C', 'rank': 2}],
               'game_date': '2026-11-23', 'fetched_at': {'depth': 't'}, 'extra': 'x',
               'games': [{'date': '2026-11-23', 'event_id': 'e', 'ahead': ahead}]}
    saved = {'available': [{'id': 9, 'role_context': context}, {'id': 8}], 'roster_review': [{'id': 7}],
             'watchlist': [1], 'future_watch': {'x': 1}, 'events': [1]}
    slim = radar_display(saved)
    assert 'watchlist' not in slim and 'future_watch' not in slim and slim['events'] == [1]
    role = slim['available'][0]['role_context']
    assert role['status'] == 'opening' and role['positions'] == context['positions'] and 'extra' not in role
    assert role['games'] == [{'date': '2026-11-23', 'ahead': [{'id': 1, 'name': 'Direct', 'short_name': None,
                                                                'position': 'C', 'status': 'out', 'directly_ahead': True}]}]
    assert slim['available'][1] == {'id': 8} and saved['available'][0]['role_context'] is context  # saved data untouched
    assert {'/api/pundit-feed', '/api/field'} <= SNAPSHOT_ROUTES
