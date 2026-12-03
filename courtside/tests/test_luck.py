"""luck-neutral-v1 (courtside/luck.py): the ledger's arithmetic, its tie to the shipped observed rule and the scorecard."""
import json
import random
import sqlite3
from datetime import datetime, timedelta, timezone

import pytest

from courtside import autopilot, luck

SCORING = [{'stat_id': i, 'points': p} for i, p in
           ((0, 1), (6, 1), (3, 2), (2, 4), (1, 4), (11, -2), (13, 2), (14, -1), (15, 1), (16, -1), (17, 1))]
SWING = {'two': 4, 'three': 6, 'ft': 2}
LEAGUE = {'two': .55, 'three': .36, 'ft': .78}
STEADY = [5000, 10000, 0, 0, 0, 0]     # a long history at 50% on twos: the skill rate barely moves
NOW = datetime(2026, 11, 26, 18, tzinfo=timezone.utc)


def game(days_ago, fp, twos_made, twos_tried=10):
    return (NOW - timedelta(days=days_ago), fp, (twos_made, twos_tried, 0, 0, 0, 0))


def test_swings_follow_the_league_scoring():
    assert luck.swings(SCORING) == SWING


def test_hot_shooting_lowers_the_luck_neutral_value_and_expected_shooting_leaves_it():
    steady = [game(30 - 2 * i, 20.0, 5) for i in range(7)]
    hot = luck.read(steady + [game(9 - 2 * i, 28.0, 7) for i in range(5)], STEADY, LEAGUE, SWING, NOW)
    level = luck.read(steady + [game(9 - 2 * i, 28.0, 5) for i in range(5)], STEADY, LEAGUE, SWING, NOW)
    assert hot['last_luck'] == pytest.approx(8, abs=.2) and hot['last_parts']['three'] == 0
    assert hot['neutral'] < hot['observed'] - 5 and hot['read'] == 'lucky' and not hot['flip']
    assert abs(level['shift']) < .2 and level['read'] == 'level'
    assert hot['observed'] == level['observed']          # the shipped value never sees the makes


def test_cold_shooting_is_unlucky_and_under_three_recent_games_is_no_row():
    # 17 a game is above 0.8 x the trailing 20, so the cold-slump rule stays out of it on both bases.
    games = [game(30 - 2 * i, 20.0, 5) for i in range(7)] + [game(9 - 2 * i, 17.0, 4) for i in range(5)]
    assert luck.read(games, STEADY, LEAGUE, SWING, NOW)['read'] == 'unlucky'
    assert luck.read(games[:9], STEADY, LEAGUE, SWING, NOW - timedelta(days=5)) is not None
    assert luck.read(games[:7], STEADY, LEAGUE, SWING, NOW) is None


def test_a_cold_rule_flip_is_marked_and_never_tagged():
    # Raw trailing 19 sits under the cold-slump floor (20); cold shooting hid 4 a game, so the luck-neutral
    # trailing clears it and only that basis takes the quarter-persistence value.
    games = [game(30 - 2 * i, 19.0, 4) for i in range(5)] + [game(9 - 2 * i, 8.0, 5) for i in range(5)]
    got = luck.read(games, STEADY, LEAGUE, SWING, NOW)
    assert got['flip'] and not got['cold'] and got['read'] == 'flip' and got['shift'] > luck.TAG


@pytest.mark.parametrize('recent', [[26.0, 31.0, 22.0, 30.0, 28.0], [9.0, 14.0, 11.0, 8.0, 12.0], [25.0, 27.0, 24.0]])
def test_observed_is_the_value_autopilot_ships(recent):
    earlier = [24.0, 30.0, 27.0, 33.0, 21.0, 29.0, 26.0]
    values = earlier + recent
    index = list(range(len(earlier), len(values)))
    realized = {'players': {7: (sum(values), len(values))}, 'recent': {7: (sum(recent), len(recent))},
                'observed': autopilot.COLD_VERSION, 'k': autopilot.FA_REALIZED_K}
    shipped = autopilot.apply_realized([{'id': 7, 'projection': 18.0}], realized, 1.0)[0]
    value, cold = luck.observed(values, index)
    assert value == pytest.approx(shipped['projection'])
    assert cold == (shipped['value_basis'] == autopilot.COLD_VERSION)


def test_the_research_runner_scored_the_same_rule():
    from research.luck import core
    rng = random.Random(3)
    for _ in range(50):
        n = rng.randint(3, 30)
        tips = [NOW - timedelta(days=2 * (n - i)) for i in range(n)]
        values = [rng.uniform(5, 45) for _ in range(n)]
        live = luck.observed(values, luck.window(tips, NOW))
        research = core.observed([t.date() for t in tips], values, NOW.date())
        assert (live is None) == (research is None)
        if live:
            assert live[0] == pytest.approx(research)


def _store(lines):
    db = sqlite3.connect(':memory:')
    db.executescript("""CREATE TABLE accounts (id TEXT, season INTEGER);
        CREATE TABLE breakout_games (account_id TEXT, season INTEGER, player_id INTEGER, event_id TEXT, payload TEXT);
        CREATE TABLE breakout_forecasts (account_id TEXT, season INTEGER, tipoff TEXT, payload TEXT);
        CREATE TABLE preferences (key TEXT PRIMARY KEY, payload TEXT);""")
    db.execute("INSERT INTO accounts VALUES('a', 2027)")
    db.execute("INSERT INTO breakout_forecasts VALUES('a', 2027, '2026-11-25', ?)", (json.dumps({'scoring': SCORING}),))
    for pid, event, tip, observed, made in lines:
        stats = {0: 2 * made + 10, 6: 6, 3: 3, 2: 1, 1: 0, 11: 2, 13: made, 14: 10, 15: 0, 16: 0, 17: 0}
        db.execute('INSERT INTO breakout_games VALUES(?,?,?,?,?)', ('a', 2027, pid, str(event), json.dumps({
            'event_id': str(event), 'tipoff': tip.isoformat(), 'observed_at': observed.isoformat(), 'dnp': False,
            'minutes': 30, 'starter': True, 'stats': stats, 'fga': 10, 'three_pa': 0, 'fta': 0})))
    bench = {'our_team_id': 1, 'teams': [{'id': 1, 'name': 'Us'}, {'id': 2, 'name': 'Them'}],
             'players': [{'id': 1, 'name': 'Hot Hand', 'team_id': 1}, {'id': 2, 'name': 'Cold Hand', 'team_id': 2}]}
    db.execute("INSERT INTO preferences VALUES('workbench:a:2027', ?)", (json.dumps(bench),))
    return db


def _season(pid, late_makes):
    first = datetime(2026, 10, 20, 0, 30, tzinfo=timezone.utc)
    return [(pid, 100 * pid + i, tip, tip + timedelta(hours=3), 5 if i < 12 else late_makes)
            for i in range(18) for tip in [first + timedelta(days=2 * i)]]


def test_board_sorts_our_lucky_player_and_the_rivals_unlucky_one():
    db = _store(_season(1, 8) + _season(2, 4))
    result = luck.build(db, NOW)
    reads = {r['name']: (r['owner'], r['read']) for r in result['rows']}
    assert reads == {'Hot Hand': ('ours', 'lucky'), 'Cold Hand': ('Them', 'unlucky')}
    shown = luck.text(result)
    assert 'Ours running lucky' in shown and 'Rivals running unlucky' in shown and 'unproven, display only' in shown
    assert 'sell-high' not in shown and 'buy-low' not in shown
    assert [r['name'] for r in luck.build(db, NOW, names=['cold'])['rows']] == ['Cold Hand']


def test_scorecard_reads_each_origin_as_of_and_stays_pending_before_the_judge_date():
    lines = _season(1, 8)
    assert len(luck.played([{'dnp': False, 'minutes': 30, 'tip': NOW - timedelta(days=3), 'observed': NOW + timedelta(hours=1),
                            'stats': {i['stat_id']: 1 for i in SCORING}, 'fga': 1, 'three_pa': 0, 'fta': 0}], NOW, SCORING)) == 0
    card = luck.scorecard(_store(lines), NOW)
    cell = card['groups']['retrospective']
    assert card['verdict'] == 'pending' and card['groups']['prospective']['all'] is None
    assert cell['origins'] == ['2026-10-26', '2026-11-02', '2026-11-09'] and cell['all']['n'] == 3
    assert 'not the verdict' in luck.score_text(card)
