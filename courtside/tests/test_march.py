"""march-v1.1 (owner 2026-11-12/13): light March schedule price in keep cost and trade whatif's adjusted check."""
from datetime import date, datetime, timedelta, timezone
import sqlite3

import pytest
from courtside import add_path, autopilot, games_missed, march, trade_pricing
from test_add_path import NOW, card

SEASON = 2027
TODAY = datetime(2026, 11, 12, 20, tzinfo=timezone.utc)


def _days(plays):
    """Every Mar 1-28 day, with team ids that play that day; plays: team -> list of day numbers."""
    days = {}
    for d in range(1, 29):
        days[date(SEASON, 3, d).isoformat()] = [t for t, ds in plays.items() if d in ds]
    days[date(SEASON, 2, 28).isoformat()] = []
    return days


def _table(league=1.0):
    """The packaged table with a neutral league ratio, so unknown-mix arithmetic stays readable."""
    t = march.tiers_table()
    return {**t, 'league': {r: {**t['league'][r], 'ratio': league} for r in ('early', 'late')}}


def _ctx(plays, *, rest=None, roles=None, tiers=None, table=None, today=TODAY):
    rest = rest or {'source': 'test', 'as_of': None, 'prior': 0.9, 'players': {}}
    table = table or _table()
    saved = march.rest_ratios, march.tiers_table
    march.rest_ratios, march.tiers_table = (lambda db: rest), (lambda: table)
    try:
        ctx = march.context(sqlite3.connect(':memory:'), 'a', SEASON, _days(plays), today)
    finally:
        march.rest_ratios, march.tiers_table = saved
    ctx['roles'], ctx['tiers'] = roles, tiers or {}
    return ctx


def test_more_march_games_is_more_value():
    ctx = _ctx({1: [1, 4, 7, 10, 13, 16, 19, 22, 25, 28, 3, 9, 15, 21], 2: [2, 6, 11, 17, 23, 27]})
    busy = march.player(ctx, {'id': 10, 'team': 1}, 30.0)
    light = march.player(ctx, {'id': 11, 'team': 2}, 30.0)
    assert busy['games'] == 14 and light['games'] == 6
    assert busy['weeks'] == [4, 3, 4, 3]
    assert busy['expected'] > light['expected']
    assert busy['edge'] > 0 > light['edge']
    assert busy['term'] == pytest.approx(ctx['weight'] * busy['edge'], abs=.01)
    assert sum(busy['daily_edge'].values()) == pytest.approx(busy['edge'], abs=.05)


def test_second_nights_are_discounted():
    ctx = _ctx({1: [1, 2, 5, 6], 2: [1, 3, 5, 7]}, rest={'source': 't', 'as_of': None, 'prior': 0.9, 'players': {20: 0.8}})
    b2b = march.player(ctx, {'id': 10, 'team': 1}, 20.0)
    spaced = march.player(ctx, {'id': 11, 'team': 2}, 20.0)
    assert b2b['games'] == spaced['games'] == 4 and b2b['second_nights'] == 2
    assert b2b['effective_games'] == pytest.approx(2 + 2*0.9)
    assert spaced['effective_games'] == 4
    own = march.player(ctx, {'id': 20, 'team': 1}, 20.0)
    assert own['effective_games'] == pytest.approx(2 + 2*0.8) and own['factors']['b2b_source'] == 'own'


def test_ramp_starts_light_and_reaches_the_deadline_weight():
    assert march.ramp('2026-11-13', SEASON) == march.WEIGHT_START == 0.05
    assert march.ramp('2026-11-01', SEASON) == 0.05
    assert march.ramp('2027-02-19', SEASON) == march.WEIGHT_DEADLINE == 0.25
    assert march.ramp('2027-03-10', SEASON) == 0.25
    assert 0.05 < march.ramp('2027-01-01', SEASON) < 0.25
    assert _ctx({1: [1]}, today=datetime(2027, 2, 19, 20, tzinfo=timezone.utc))['weight'] == 0.25


def test_tier_mix_lottery_star_fades_late_and_lottery_bench_gains():
    plays = {1: [1, 3, 5, 15, 17, 19], 2: [2, 4, 6, 16, 18, 20]}
    lottery = {'top': 0.0, 'mid': 0.0, 'bubble': 0.0, 'lottery': 1.0}
    ctx = _ctx(plays, table=march.tiers_table(), roles={10: 'star', 11: 'bench'}, tiers={1: lottery})
    star = march.player(ctx, {'id': 10, 'team': 1}, 40.0)['factors']
    bench = march.player(ctx, {'id': 11, 'team': 1}, 20.0)['factors']
    assert star['mix_status'] == 'ok' and star['mix']['late'] < star['mix']['early'] < 1
    assert bench['mix']['early'] > 1 and bench['mix']['late'] > 1
    half = march.player(_ctx(plays, table=march.tiers_table(), roles={10: 'star'},
                             tiers={1: {'top': 0.5, 'mid': 0.0, 'bubble': 0.0, 'lottery': 0.5}}), {'id': 10, 'team': 1}, 40.0)
    ratios = march.tiers_table()['ratios']['early']
    assert half['factors']['mix']['early'] == pytest.approx(
        0.5 * ratios['top']['star']['ratio'] + 0.5 * ratios['lottery']['star']['ratio'], abs=1e-3)


def test_unknown_rank_or_role_is_the_league_ratio_and_marked():
    ctx = _ctx({1: [1, 3, 5], 2: [2, 4, 6]}, table=_table(0.9), roles={10: 'star'}, tiers={})
    info = march.player(ctx, {'id': 10, 'team': 1}, 40.0)
    assert info['factors']['mix'] == {'early': 0.9, 'late': 0.9}
    assert info['factors']['mix_status'] == 'unknown: standings'
    assert info['edge'] == pytest.approx(0.0, abs=.05)   # the league average carries the same ratio


def test_roles_star_starter_bench_from_saved_box_lines():
    import json
    db = sqlite3.connect(':memory:')
    db.execute('CREATE TABLE breakout_games (account_id, season, player_id, payload)')
    def line(pid, pts, minutes, starter=None):
        g = {'stats': {'0': pts}, 'minutes': minutes, **({} if starter is None else {'starter': starter})}
        db.execute('INSERT INTO breakout_games VALUES (?,?,?,?)', ('a', SEASON, pid, json.dumps(g)))
    for pid in range(100, 130):          # the top 30
        for _ in range(5): line(pid, 50, 36)
    for _ in range(5): line(1, 20, 30)   # no starter flag on any line: minutes decide
    for _ in range(5): line(2, 20, 30, False)
    for _ in range(5): line(3, 20, 20, True)
    roles = march.roles(db, 'a', SEASON, [{'stat_id': 0, 'points': 1}])
    assert roles[100] == 'star' and roles[1] == 'starter' and roles[2] == 'bench' and roles[3] == 'bench'


def test_a_top_value_player_with_few_box_lines_is_a_star():
    import json
    db = sqlite3.connect(':memory:')
    db.execute('CREATE TABLE breakout_games (account_id, season, player_id, payload)')
    for pid in range(100, 140):          # 40 players with plenty of big box lines
        for _ in range(8):
            db.execute('INSERT INTO breakout_games VALUES (?,?,?,?)',
                       ('a', SEASON, pid, json.dumps({'stats': {'0': 60}, 'minutes': 36})))
    for _ in range(2):                   # a top-10-by-value star with two quiet games
        db.execute('INSERT INTO breakout_games VALUES (?,?,?,?)',
                   ('a', SEASON, 7, json.dumps({'stats': {'0': 20}, 'minutes': 30})))
    values = {7: 45.0, **{pid: 50.0 - (pid - 100) for pid in range(100, 140)}}
    roles = march.roles(db, 'a', SEASON, [{'stat_id': 0, 'points': 1}], values)
    assert roles[7] == 'star'
    assert sum(r == 'star' for r in roles.values()) == march.STAR_RANK
    assert roles[139] == 'starter'      # outside the value top 30, so the box-line rule decides


def test_rank_values_put_espn_projections_on_the_corrected_scale():
    class Store:
        def get_preference(self, key, default):
            entry = lambda pid, m: {'playerPoolEntry': {'player': {'id': pid, 'stats': [
                {'seasonId': SEASON, 'statSourceId': 1, 'statSplitTypeId': 0, 'appliedAverage': m}]}}}
            return {'_entries': [entry(1, 40.0), entry(2, 50.0), entry(3, 30.0)]}
    out = march.rank_values(Store(), 'a', SEASON, {1: 36.0, 3: 27.0, 9: 20.0})
    assert out[2] == pytest.approx(45.0) and out[1] == 36.0 and out[9] == 20.0


def test_roster_chance_core_one_streams_zero_soft_by_value():
    assert march.roster_chance({'never_drop': True}, 20, 18) == (1.0, 'core')
    assert march.roster_chance({'rotating': 1}, 25, 18) == (0.0, 'rotating spot')
    assert march.roster_chance({'hold_list': {'hold': False}}, 25, 18) == (0.0, 'stream')
    assert march.roster_chance({}, 22, 18)[0] == pytest.approx(0.4)
    assert march.roster_chance({}, 40, 18)[0] == 1.0 and march.roster_chance({}, 15, 18)[0] == 0.0


def test_keep_cards_scale_by_roster_chance():
    args = ([card(1, 30), {**card(2, 30), 'rotating': 1}], [], {'replacement': {'level': 20}},
            {'pins': {'hold': []}}, {'guarded_holds': [{'id': 1}]}, set(), _week(), 1, None)
    info = {'status': 'ok', 'weight': 0.05, 'edge': 40.0, 'term': 2.0}
    on, _ = autopilot.keep_cards(*args, {1: info, 2: info})
    assert on[0]['keep_march']['roster_chance'] == 1.0 and on[0]['keep_march']['term'] == 2.0
    assert on[1]['keep_march']['roster_chance'] == 0.0 and on[1]['keep_march']['term'] == 0.0


def test_keep_term_counts_only_march_days_after_the_horizon():
    ctx = _ctx({1: list(range(1, 29, 2)), 2: [2, 9, 16, 23]})
    info = march.with_chance(march.player(ctx, {'id': 10, 'team': 1}, 30.0), 0.5, 'test')
    full = march.keep_term(info, '2027-02-20')
    assert full == pytest.approx(info['term'], abs=.02) and full != 0
    later = sum(e for d, e in info['daily_edge'].items() if d > '2027-03-10')
    assert march.keep_term(info, '2027-03-10') == pytest.approx(ctx['weight'] * 0.5 * later, abs=.01)
    assert march.keep_term(info, '2027-03-28') == 0.0


def test_missing_march_schedule_is_unknown_and_prices_nothing():
    ctx = march.context(sqlite3.connect(':memory:'), 'a', SEASON, {}, TODAY)
    info = march.player(ctx, {'id': 1, 'team': 1}, 30.0)
    assert info['status'].startswith('unknown') and info['term'] == 0.0


def _week():
    return {(NOW.date()+timedelta(days=i)).isoformat(): [1] for i in range(1, 8)}


def test_switch_off_reproduces_keep_cost_and_on_adds_the_term():
    # A guarded hold: roster chance 1, so the whole term reaches keep cost.
    args = ([card(1, 30)], [], {'replacement': {'level': 20}}, {'pins': {'hold': []}}, {'guarded_holds': [{'id': 1}]},
            set(), _week(), 1, None)
    off, _ = autopilot.keep_cards(*args, None)
    plain, _ = autopilot.keep_cards(*args)
    assert 'keep_march' not in off[0]
    through = NOW.date().isoformat()
    assert add_path.price(off[0], through)['keep_cost'] == add_path.price(plain[0], through)['keep_cost'] \
        == round(max(0, off[0]['keep_value']-20)*7, 2)
    assert 'march' not in add_path.price(off[0], through)['keep_components']
    on, _ = autopilot.keep_cards(*args, {1: {'status': 'ok', 'edge': 40.0, 'term': 4.0}})
    priced = add_path.price(on[0], through)
    assert priced['keep_cost'] == pytest.approx(add_path.price(off[0], through)['keep_cost'] + 4.0)
    assert priced['keep_components']['march']['term'] == 4.0
    floor, _ = autopilot.keep_cards(*args, {1: {'status': 'ok', 'edge': -9999.0, 'term': -999.9}})
    assert add_path.price(floor[0], through)['keep_cost'] == 0


def test_switch_defaults_on_and_rejects_other_values():
    assert autopilot.parse({})['march'] == 'on'
    assert autopilot.parse({'march': 'off'})['march'] == 'off'
    with pytest.raises(autopilot.ConfigError):
        autopilot.parse({'march': 'maybe'})


def test_trade_check_off_is_unchanged_and_on_adds_march(monkeypatch):
    monkeypatch.setattr(games_missed, 'trade_prices', lambda *a: {1: {'share': .773}, 2: {'share': .773}})
    row = {'give': [{'id': 1, 'name': 'Out'}], 'get': [{'id': 2, 'name': 'In'}]}
    off = trade_pricing.price_checks(None, row, {1: 30, 2: 31})
    assert 'march_price_gain' not in off
    on = trade_pricing.price_checks(None, row, {1: 30, 2: 31}, march={1: 1.5, 2: -0.5})
    assert on['injury_price_gain'] == off['injury_price_gain']
    assert on['march_price_gain'] == pytest.approx(off['injury_price_gain'] - 2.0)
    assert 'March adjustment erases the price gain' in on['price_caveats']
    unknown = trade_pricing.price_checks(None, row, {1: 30, 2: 31}, march={1: None, 2: 0.0})
    assert 'March unknown (priced 0): Out' in unknown['price_caveats']
