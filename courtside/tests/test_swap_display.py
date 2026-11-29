from courtside.swap_display import Review, radar_payload


def test_plan_review_marks_a_protected_one_start_cut_and_its_dependent_step():
    saved = {
        'add_plan': {'basis': {'holds': ['6606']}, 'plan': {'steps': [
            {'add_id': 1, 'drop_id': 6606, 'credited_games': ['2026-11-22']},
            {'add_id': 2, 'drop_id': 1, 'credited_games': ['2026-11-23', '2026-11-24']},
        ]}},
        'basis_values': {'source': 'autopilot', 'values': {'1': 26, '2': 27}},
    }
    steps = radar_payload(saved, Review(saved))['add_plan']['plan']['steps']
    assert [s['skip']['reason'] for s in steps] == [
        'Hold-list drop for 1 credited start', 'Depends on an earlier skipped move',
    ]
    assert all('skip' not in s for s in saved['add_plan']['plan']['steps'])


def test_recent_drop_needs_a_corrected_price_above_the_bar():
    saved = {'date': '2026-11-22', 'add_plan': {'basis': {'hold_bar': 25.64}},
             'basis_values': {'source': 'autopilot', 'values': {'1': 22, '2': 26}}}
    review = Review(saved, {'1': ['2026-11-17'], 2: ['2026-11-17'], 3: ['2026-11-17']})
    assert review.row({'id': 1}, pickup=True)['skip']['reason'] == 'Recent drop below the hold bar'
    assert review.row({'id': 2}, pickup=True)['skip'] is None
    assert review.row({'id': 3}, pickup=True)['skip']['reason'] == 'Recent drop with no Autopilot value'
    assert review.row({'id': 4}, pickup=True)['skip']['reason'] == 'Autopilot value missing'


def test_ir_odds_pass_does_not_clear_a_hold_cut_that_loses_next_week():
    review = Review({'add_plan': {'basis': {'holds': [6606]}}})
    move = {'kind': 'activate', 'add': {'id': 1}, 'drop': {'id': 6606},
            'lead_guard': {'verdict': 'ok'}, 'next_week': {'delta': -79.57}}
    assert review.row(move, ir=True)['skip']['reason'] == 'Hold-list drop loses points next week'
    assert review.row({**move, 'next_week': {'delta': 5}}, ir=True)['skip'] is None
