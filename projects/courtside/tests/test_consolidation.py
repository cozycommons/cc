from datetime import date, timedelta

from courtside import consolidation, trade_pricing


def scenarios():
    start = date(2026, 11, 22)
    end = start + timedelta(days=34)
    schedule = {day: [1] for day in consolidation.dates(start, end)}
    entries, players = [], []
    for pid, tid, ppg in [(1, 1, 10), (2, 1, 20), (3, 1, 11), (4, 2, 22), (5, 2, 10)]:
        players.append({'id': pid, 'team_id': tid, 'name': str(pid), 'pos': 'PG/SG',
                        'public_ppg': ppg, 'private_ppg': ppg, 'perceived_ppg': ppg,
                        'selectable': True, 'injury': 'ACTIVE'})
    for pid in range(1, 7):
        entries.append({'playerId': pid, 'lineupSlotId': 12, 'playerPoolEntry': {'player': {
            'id': pid, 'proTeamId': 1, 'defaultPositionId': 1, 'eligibleSlots': [0, 1],
            'injuryStatus': 'ACTIVE'}}})
    saved = {'start': start.isoformat(), 'windows': [{'end': end.isoformat()}], 'players': players,
             '_entries': entries, 'our_team_id': 1, 'replacement': {'id': 6, 'name': 'FA', 'ppg': 25},
             '_settings': {'rosterSettings': {'lineupSlotCounts': {'0': 1, '1': 1, '12': 1}}},
             'teams': [{'id': 1, 'name': 'Us', 'ids': [1, 2, 3], 'drops': [3]},
                       {'id': 2, 'name': 'Them', 'ids': [4, 5], 'drops': []}]}
    board = {'partners': [{'id': 2, 'need': ['PG']}]}
    return consolidation.Scenarios(saved, board, schedule)


def test_existing_vacancy_uses_the_same_add_option_as_a_newly_freed_spot():
    s = scenarios()
    row = s.package(2, [1, 2], [4], odds=False)
    ours, theirs = row['teams']

    assert ours['stream_before'] is None and ours['stream_after'] == 'FA'
    assert theirs['stream_before'] == 'FA' and theirs['stream_after'] is None
    assert ours['cut_ids'] == theirs['cut_ids'] == []
    # With both players on every slate, they displace the smaller starter on seven dates.
    assert ours['four_week']['public']['gain'] == 28 * (22 + 11 - 20 - 11) + 7 * (25 - 11)
    assert theirs['four_week']['public']['gain'] == 28 * (20 + 10 - 22 - 10) - 7 * (25 - 10)
    # The separate through-March figure contains only the same seven days of FA credit.
    assert ours['through_march_gain'] > ours['four_week']['private']['gain']


def test_market_summary_uses_lineup_gains_without_calling_them_an_acceptance_probability():
    target = {'id': 30, 'name': 'Target', 'public_ppg': 48, 'market_inputs': {'percent_owned': 100}}
    market = trade_pricing.lineup_market({'get': [target]}, {30: target}, 46.5, 32, needs=['PG'])
    assert market['unvalidated']
    assert market['summary'] == 'Partner lineup +46.5 ESPN, +32.0 perceived FPTS/week · brand premium Target · fits PG'


def market(free_agent_ppg=4, perceived=None):
    """Partner prices us on ESPN; we gain on our own values. Players 1-2 are pickups, 3 was drafted."""
    start = date(2026, 11, 22)
    end = start + timedelta(days=34)
    schedule = {day: [1] for day in consolidation.dates(start, end)}
    entries, players = [], []
    for pid, tid, private, public, how in [(1, 1, 10, 20, 'add'), (2, 1, 10, 20, 'add'), (3, 1, 11, 21, 'draft'),
                                           (4, 2, 30, 22, 'draft'), (5, 2, 5, 5, 'draft')]:
        players.append({'id': pid, 'team_id': tid, 'name': str(pid), 'pos': 'PG/SG', 'public_ppg': public,
                        'private_ppg': private, 'perceived_ppg': (perceived or {}).get(pid, public), 'selectable': True, 'injury': 'ACTIVE',
                        'acquired': {'how': how, 'date': '2026-11-01', **({'round': pid, 'pick': pid * 10} if how == 'draft' else {})}})
    for pid in range(1, 7):
        entries.append({'playerId': pid, 'lineupSlotId': 12, 'playerPoolEntry': {'player': {
            'id': pid, 'proTeamId': 1, 'defaultPositionId': 1, 'eligibleSlots': [0, 1],
            'injuryStatus': 'ACTIVE'}}})
    saved = {'start': start.isoformat(), 'windows': [{'end': end.isoformat()}], 'players': players,
             '_entries': entries, 'our_team_id': 1, 'replacement': {'id': 6, 'name': 'FA', 'ppg': free_agent_ppg},
             '_settings': {'rosterSettings': {'lineupSlotCounts': {'0': 1, '1': 1, '12': 1}}},
             'teams': [{'id': 1, 'name': 'Us', 'ids': [1, 2, 3], 'drops': [3]},
                       {'id': 2, 'name': 'Them', 'ids': [4, 5], 'drops': [5]}]}
    board = {'partners': [{'id': 2, 'need': ['PG']}]}
    return consolidation.Scenarios(saved, board, schedule), board


def test_held_lane_requires_a_piece_the_partner_could_not_have_added():
    s, board = market()
    report = consolidation.search(s, board)
    # The best package sends two pickups; the held lane still offers one that includes the drafted player.
    assert [p['id'] for p in report['rows'][0]['give']] == [1, 2]
    assert not report['rows'][0]['held_piece']
    assert report['held_rows']
    assert all(row['held_piece'] and 3 in {p['id'] for p in row['give']} for row in report['held_rows'])


def test_sends_compare_each_piece_with_the_best_free_agent_on_espns_basis():
    s, _ = market(free_agent_ppg=20)
    sends = s.package(2, [1, 3], [4], odds=False)['sends']
    assert [(p['name'], p['acquired']['how'], p['wire_level']) for p in sends] == [('1', 'add', True), ('3', 'draft', False)]
    lines = [line.strip() for line in consolidation.lines(s.package(2, [1, 3], [4]))]
    assert 'Draft capital · send pickup + R3 #30 · get R4 #40' in lines
    assert 'We send 1 · pickup 2026-11-01 · ESPN 20.0/g vs best free agent FA 20.0/g · wire-level' in lines


def test_form_lane_keeps_packages_the_partner_wins_on_recent_form():
    s, board = market(perceived={1: 30, 2: 30, 3: 30, 4: 5, 5: 5})  # our pieces are hot, theirs cold
    report = consolidation.search(s, board)
    assert report['form_rows']
    assert all(row['teams'][1]['four_week']['perceived']['gain'] >= 0 for row in report['form_rows'])
    lines = [line.strip() for line in consolidation.lines(report['form_rows'][0])]
    assert any(line.startswith('Market read · partner +') and 'sell high' not in line and 'buy low' not in line
               for line in lines)


def test_form_lane_drops_packages_that_buy_their_hot_player():
    s, board = market(perceived={1: 5, 2: 5, 3: 5, 4: 60, 5: 5})
    report = consolidation.search(s, board)
    assert report['rows'] and not report['form_rows']


def test_wire_check_reads_the_market_free_agent_when_the_capture_has_one():
    s, _ = market(free_agent_ppg=32)
    s.saved['market_free_agent'] = {'id': 6, 'name': 'FA', 'espn_ppg': 32, 'form_ppg': 18, 'form_games': 5, 'market_ppg': 25}
    sends = {p['name']: p for p in s.package(2, [1, 3], [4], odds=False)['sends']}
    # ESPN alone would mark both wire-level against a stale 32; the market view (20 and 21 here) is 25.
    assert sends['1']['basis'] == 'market' and sends['1']['free_agent_ppg'] == 25 and sends['1']['wire_level']
    s.saved['market_free_agent']['market_ppg'] = 19
    assert not any(p['wire_level'] for p in s.package(2, [1, 3], [4], odds=False)['sends'])


def test_rows_saved_before_the_market_wire_check_show_no_stale_flag():
    from courtside.consolidation import lines
    row = {'version': 'consolidation-v1', 'give': [], 'get': [], 'teams': [], 'need_filled': {}, 'brand': [],
           'sends': [{'id': 1, 'name': 'Cameron Johnson', 'acquired': {'how': 'add', 'date': '2026-11-20'},
                      'espn_ppg': 26.1, 'free_agent': 'Andrew Wiggins', 'free_agent_espn_ppg': 32.0,
                      'wire_level': True}]}
    sent = [line.strip() for line in lines(row) if 'We send' in line]
    assert sent == ['We send Cameron Johnson · pickup 2026-11-20 · wire check needs a fresh board capture']
