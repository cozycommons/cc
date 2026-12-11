from datetime import datetime, timezone
import sqlite3

import pytest

from courtside import move_list

NOW = datetime(2026, 11, 27, 20, tzinfo=timezone.utc)


def _entry(pid, slot=12):
    return {'playerId': pid, 'lineupSlotId': slot, 'playerPoolEntry': {'player': {'id': pid, 'fullName': f'P{pid}'}}}


def test_free_agent_entries_skip_rostered_and_owned_players():
    pool = [{'status': 'FREEAGENT', 'player': {'id': 1}}, {'status': 'WAIVERS', 'player': {'id': 2}},
            {'status': 'ONTEAM', 'player': {'id': 3}}, {'status': 'FREEAGENT', 'player': {'id': 4}}]
    out = move_list.free_agent_entries(pool, owned={4})
    assert [e['playerId'] for e in out] == [1, 2] and out[1]['_status'] == 'WAIVERS'


def test_swap_in_moves_only_the_named_team():
    payload = {'teams': [{'id': 3, 'roster': {'entries': [_entry(10, 0), _entry(11)]}},
                         {'id': 5, 'roster': {'entries': [_entry(20)]}}]}
    out = move_list.swap_in(payload, 3, {10}, [_entry(30, 0)])
    assert [e['playerId'] for e in out['teams'][0]['roster']['entries']] == [11, 30]
    assert out['teams'][0]['roster']['entries'][-1]['lineupSlotId'] == 12
    assert out['teams'][1] is payload['teams'][1]


def test_droppable_skips_ir_and_protected_players_lowest_value_first():
    team = {'roster': {'entries': [_entry(1), _entry(2), _entry(3, 13), _entry(4)]}}
    lenses = {1: {'private_ppg': 30.}, 2: {'private_ppg': 20.}, 3: {'private_ppg': 5.}, 4: {'private_ppg': 10.}}
    assert move_list.droppable(team, lenses, never={4}) == [2, 1]


def test_board_trades_dedupe_packages_and_rank_by_our_gain():
    row = lambda gain, partner=5, give=1, get=2: {'partner_team_id': partner, 'give': [{'id': give}],
                                                    'get': [{'id': get}], 'our_private_gain': gain}
    board = {'edge_trades': [row(3.0)], 'trades': [row(9.0), row(5.0, get=7)]}
    out = move_list.board_trades(board)
    assert [(s, r['our_private_gain']) for s, r in out] == [('trades', 5.0), ('edge_trades', 3.0)]


def test_move_log_is_append_only_and_settles_logged_moves():
    db = sqlite3.connect(':memory:')
    first = move_list.log(db, 'sent', 'Turner for Acuff to a rival', now=NOW)
    move_list.log(db, 'declined', 'declined', now=NOW, move_id=first)
    with pytest.raises(ValueError):
        move_list.log(db, 'accepted', 'x', now=NOW)  # an ending needs the move it settles
    with pytest.raises(ValueError):
        move_list.log(db, 'declined', 'x', now=NOW, move_id=99)
    with pytest.raises(sqlite3.DatabaseError):
        db.execute('UPDATE move_log SET outcome=?', ('made',))
    assert 'Turner for Acuff to a rival → declined' in move_list.log_text(move_list.log_rows(db))


def test_card_marks_name_holds_given_up_and_avoids_taken():
    give = [{'id': 1, 'name': 'Held'}, {'id': 2, 'name': 'Shopped'}, {'id': 5, 'name': 'Star'}]
    get = [{'id': 3, 'name': 'Avoided'}, {'id': 4, 'name': 'Fine'}]
    verdicts = {1: 'hold', 2: 'shop', 3: 'avoid', 4: 'buy', 5: 'core'}
    assert move_list.card_marks(give, get, verdicts) == (['Held', 'Star'], ['Avoided'])


def test_text_names_skipped_holds_and_avoid_flags():
    result = {'generated_at': '2026-11-27T23:00', 'trials': 10, 'forecast': {'version': 'v'},
              'before': {'playoff_pct': 36.0, 'title_pct': 1.0},
              'considered': {'adds': 0, 'drops': 0, 'trades': 1},
              'moves': [{'kind': 'trade', 'give': [{'name': 'A'}], 'get': [{'name': 'B'}], 'partner': 'X',
                         'partner_public_gain': 2.0, 'playoff_change': 1.0, 'title_change': 0.1, 'avoids': ['B']}],
              'skipped_holds': [{'kind': 'trade', 'holds': ['Jalen Johnson']}]}
    text = move_list.text(result)
    assert 'gets B, an avoid' in text and 'give up Jalen Johnson, core or hold' in text
