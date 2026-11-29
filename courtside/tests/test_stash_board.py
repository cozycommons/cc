import json
import sqlite3
from datetime import date, datetime, timezone
from types import SimpleNamespace

from courtside import absence, stash_board

NOW = datetime(2026, 11, 15, 4, 0, tzinfo=timezone.utc)    # Nov 14 Pacific
TODAY = date(2026, 11, 14)


def test_the_injury_curve_conditions_on_games_already_missed():
    prior = absence.load_prior()
    fresh = stash_board.injury_curve(prior, 0, 0.47)
    long = stash_board.injury_curve(prior, 15, 0.47)
    assert fresh['status'] == long['status'] == 'ok'
    assert fresh['back_by'](14) > long['back_by'](14)          # most injuries are short; a long one stays long
    assert 0 <= long['back_by'](14) <= long['back_by'](60) <= 1
    assert stash_board.injury_curve(prior, 40, 0.47)['status'].startswith("past the prior's 30-game cap")


def _data(**over):
    model = {'g': 0.47, 'curves': {}, 'cases': []}
    base = {'radar': {'roster_review': [{'id': 1, 'name': 'Ours Out', 'injury': 'OUT', 'slot': 13}],
                      'available': [{'id': 2, 'name': 'Free Out', 'injury': 'OUT', 'private_ppg': 34.0, 'team': 5},
                                    {'id': 3, 'name': 'Free Healthy', 'injury': 'ACTIVE', 'private_ppg': 40.0}],
                      'waivers': {'players': []}},
            'bench': {'our_team_id': 9, 'players': [{'id': 4, 'private_ppg': 30.0, 'public_ppg': 12.0,
                                                    'perceived_ppg': 20.0}]},
            'teams': [{'id': 9, 'name': 'Us', 'players': [{'id': 1, 'name': 'Ours Out', 'injury': 'OUT'}]},
                      {'id': 7, 'name': 'Rival', 'players': [{'id': 4, 'name': 'Rival Out', 'injury': 'OUT'},
                                                             {'id': 5, 'name': 'Rival Away', 'injury': 'ACTIVE'}]}],
            'news': {}, 'official': [{'player': 'Away, Rival', 'status': 'Out', 'reason': 'Personal Reasons'}],
            'feed': {}, 'out_since': {}, 'corrected': {}, 'absence': [], 'durability': {}, 'next_drop': {7: 4}, 'trades': {},
            'hold_list': {'replacement': {'level': 22.0}}, 'model': model, 'snaps': None, 'box': {}}
    return {**base, **over}


def test_the_universe_is_out_or_away_players_who_are_not_ours():
    rows = {r['name']: r for r in stash_board.universe(_data())}
    assert set(rows) == {'Free Out', 'Rival Out', 'Rival Away'}
    assert rows['Rival Away']['kind'] == 'limbo' and rows['Free Out']['kind'] == 'injury'
    assert rows['Rival Out']['where'] == 'rostered' and rows['Rival Out']['value'] == 30.0


def test_unknown_days_out_never_becomes_a_fresh_injury():
    data = _data()
    row = next(r for r in stash_board.universe(data) if r['name'] == 'Free Out')
    unknown = stash_board.assess(row, data, TODAY, {})
    assert unknown['p_back'] is None and unknown['edge'] is None and 'days out unknown' in unknown['curve_basis']
    dated = stash_board.assess({**row, 'espn_return': '2027-01-02'}, data, TODAY, {})
    assert dated['status'] == 'reported date only' and dated['edge'] == dated['edge_reported']
    timed = stash_board.assess(row, {**data, 'out_since': {2: '2026-11-01'}}, TODAY, {})
    assert timed['p_back']['14'] < timed['p_back']['60'] and timed['games_missed_so_far'] == 6


def test_out_since_our_first_feed_snapshot_with_no_game_this_season_is_not_a_fresh_injury():
    # Butler, 11-14: an ACL from January read as 61% back in 14 days because our feed starts in late October.
    data = {**_data(), 'out_since': {2: '2026-10-28'}, 'feed_start': '2026-10-28'}
    row = next(r for r in stash_board.universe(data) if r['name'] == 'Free Out')
    censored = stash_board.assess({**row, 'espn_return': '2027-01-02'}, data, TODAY, {})
    assert censored['p_back'] is None and censored['censored'] and 'before our data' in censored['curve_basis']
    assert censored['status'] == 'reported date only' and censored['edge'] == censored['edge_reported']
    played = stash_board.assess(row, {**data, 'box': {2: '2026-10-29'}}, TODAY, {})
    assert played['p_back'] is not None


def test_the_board_ranks_on_the_more_conservative_of_curve_and_reported_date():
    data = {**_data(), 'out_since': {2: '2026-11-13'}}
    row = next(r for r in stash_board.universe(data) if r['name'] == 'Free Out')
    soon = stash_board.assess({**row, 'espn_return': '2026-11-16'}, data, TODAY, {})
    late = stash_board.assess({**row, 'espn_return': '2027-03-02'}, data, TODAY, {})
    assert soon['edge'] == min(soon['edge_curve'], soon['edge_reported'])
    assert late['edge'] == late['edge_reported'] < late['edge_curve'] and late['edge_basis'] == 'reported date'


def test_a_rivals_predicted_next_drop_reads_as_likely():
    data = _data()
    row = next(r for r in stash_board.universe(data) if r['name'] == 'Rival Out')
    assert stash_board.market(row, data)['read'] == 'likely drop'


class Store(SimpleNamespace):
    def get_preference(self, key, default):
        return self.prefs.get(key, default)

    def set_preference(self, key, value):
        self.prefs[key] = json.loads(json.dumps(value))


def test_a_drop_watch_pushes_once_when_he_reaches_free_agency(monkeypatch):
    from courtside import out_starter
    store = Store(db=sqlite3.connect(':memory:'), prefs={})
    stash_board.add_watch(store, {'id': 4, 'name': 'Rival Out', 'team_name': 'Rival'}, NOW)
    assert stash_board.add_watch(store, {'id': 4, 'name': 'Rival Out'}, NOW) is None     # one watch per player
    radar = {'available': [], 'waivers': {'players': []}}
    monkeypatch.setattr(out_starter, 'load', lambda s: radar)
    sent = []
    push = lambda title, text, priority: sent.append((title, text)) or True
    assert stash_board.run_watches(store, NOW, push=push)['push'] is None
    radar['available'] = [{'id': 4, 'name': 'Rival Out'}]
    stash_board.run_watches(store, NOW, push=push)
    stash_board.run_watches(store, NOW, push=push)
    assert sent == [('Stash watch: Rival Out', 'Rival Out is now a free agent (stash board, display only).')]


def test_a_waiver_watch_pushes_once_when_he_clears_or_is_claimed(monkeypatch):
    from courtside import out_starter
    store = Store(db=sqlite3.connect(':memory:'), prefs={})
    stash_board.add_watch(store, {'id': 9, 'name': 'Stephen Curry'}, NOW, status='waivers')
    stash_board.add_watch(store, {'id': 8, 'name': 'Other Guy'}, NOW, status='waivers')
    radar = {'available': [{'id': 9}, {'id': 8}], 'waivers': {'players': [{'id': 9}, {'id': 8}]}}
    monkeypatch.setattr(out_starter, 'load', lambda s: radar)
    sent = []
    push = lambda title, text, priority: sent.append(text) or True
    assert stash_board.run_watches(store, NOW, push=push)['push'] is None        # still on waivers: quiet
    radar.update(available=[{'id': 9}], waivers={'players': []})                  # 9 cleared, 8 claimed
    stash_board.run_watches(store, NOW, push=push)
    stash_board.run_watches(store, NOW, push=push)
    assert sent == ['Stephen Curry cleared waivers: a free agent now, no claim needed (stash board, display only).',
                    'Other Guy was claimed off waivers (stash board, display only).']


def test_team_games_come_from_the_schedule():
    days = {'2026-11-15': [5, 6], '2026-11-16': [7], '2026-12-14': [5], '2026-12-20': [5]}
    assert stash_board._team_games(days, 5, TODAY, date(2026, 12, 14)) == 2
    assert stash_board._team_games(days, None, TODAY, date(2026, 12, 14)) is None


def test_the_card_drops_a_wire_row_claimed_after_the_freeze():
    """Owner 2026-11-16: "The website still had Steph" (claimed 01:08 PT, an hour after the 00:09 freeze)."""
    frozen = {'day': '2026-11-16', 'frozen_at': '2026-11-16T08:09:14+00:00', 'lanes': {
        'stash_now': [{'id': 9, 'name': 'Stephen Curry', 'where': 'waivers'},
                      {'id': 5, 'name': 'Deep Pool Guy', 'where': 'free agent'}],
        'drop_watch': [{'id': 4, 'name': 'Rival Out', 'where': 'rostered', 'team_name': 'Rival'}]}}
    claimed = {'date': int(datetime(2026, 11, 16, 9, 8, tzinfo=timezone.utc).timestamp() * 1000),
               'actions': [{'kind': 'WAIVER ADD', 'player_id': 9, 'team': 'Team 7'}]}
    radar = {'as_of': '2026-11-17T05:18:16+00:00', 'available': [{'id': 4}], 'waivers': {'players': []}}
    board = stash_board.current(frozen, radar, [claimed])
    # Claimed: off the wire lane and named. Not in Radar's top slice but not added: stays. Dropped by a rival: says so.
    assert [r['name'] for r in board['lanes']['stash_now']] == ['Deep Pool Guy']
    assert board['left_wire'] == [{'name': 'Stephen Curry', 'team_name': 'Team 7'}]
    assert board['lanes']['drop_watch'][0]['where'] == 'free agent' and board['lanes']['drop_watch'][0]['team_name'] is None
    # A Radar snapshot older than the freeze changes nothing.
    assert stash_board.current(frozen, {**radar, 'as_of': '2026-11-16T08:00:00+00:00'}, [claimed]) is frozen
