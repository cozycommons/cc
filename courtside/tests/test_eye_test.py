import json
from datetime import timedelta

import test_pundits as tp
from courtside import eye_test, minutes_trend, pundits
from courtside.storage import SQLiteStore
from nbastats.store import StatsStore, pregame_lines

NOW = tp.T0 + timedelta(hours=2)


def frozen(store, pid, event, tipoff, **extra):
    row = {'event_id': event, 'tipoff': tipoff.isoformat(), 'minutes_pred': 31.0, 'projected_minutes': 26.0,
           'minutes_basis': 'blend', 'mean_if_play': 24.0, 'baseline_if_play': 20.0, 'returning': False,
           'games_missed': 0, **extra}
    store.db.execute('INSERT INTO minutes_trend_forecasts VALUES(?,?,?,?,?,?,?)',
                     ('a', 2027, pid, event, row['tipoff'], NOW.isoformat(), json.dumps(row)))


def line(stats, event, captured, spread, total):
    stats.add_pregame_lines([{'event_id': event, 'provider_id': '1', 'provider': 'Book', 'phase': 'pregame',
                              'captured_at': captured.isoformat(), 'start': None, 'state': 'pre', 'spread': spread,
                              'total': total, 'home_ml': None, 'away_ml': None, 'home_spread_odds': None,
                              'away_spread_odds': None, 'over_odds': None, 'under_odds': None, 'open_spread': spread,
                              'open_total': 220.0, 'open_home_ml': None, 'open_away_ml': None}])


def test_next_game_line_and_current_takes_join_by_player(tmp_path):
    store = SQLiteStore(':memory:')
    tp.breakouts.init(store)
    pundits.init(store.db)
    minutes_trend.init(store)
    store.db.execute("INSERT INTO accounts VALUES('a','ESPN',1,2027,x'00')")
    frozen(store, 1, 'e2', NOW + timedelta(days=1))
    frozen(store, 1, 'e1', NOW + timedelta(hours=5))
    frozen(store, 2, 'e0', NOW - timedelta(hours=1))  # Already tipped: not shown.
    stats = StatsStore(tmp_path/'stats.sqlite3')
    line(stats, 'e1', NOW - timedelta(hours=3), -4.5, 224.0)
    line(stats, 'e1', NOW - timedelta(hours=1), -6.5, 226.5)
    stats.close()
    tp.role(store, 1, tp.T0 - timedelta(hours=1), name='Ann Able')
    tp.take(store, 'Ann Able', stance='add')
    tp.take(store, 'Ann Able', creator='Small Guy', stance='hold', item='youtube:y', published=tp.T0 + timedelta(minutes=30))
    report = eye_test.report(store, NOW, lines_file=tmp_path/'stats.sqlite3')
    ann = report['players']['1']
    assert ann['minutes_trend']['event_id'] == 'e1' and ann['minutes_trend']['points'] == 24.0
    assert 'minutes_context' not in ann and 'hot_start' not in ann
    assert ann['line'] == {'total': 226.5, 'spread': 6.5, 'open_total': 220.0, 'provider': 'Book',
                           'captured_at': (NOW - timedelta(hours=1)).isoformat()}
    assert [t['stance'] for t in ann['takes']] == ['hold']  # The earlier same-creator take is superseded.
    assert '2' not in report['players']
    later = eye_test.report(store, tp.T0 + timedelta(days=9), lines_file=tmp_path/'stats.sqlite3')
    assert later['players'] == {}  # Takes expire with their horizon; games already tipped drop out.
    store.close()


def test_missing_stats_store_is_no_lines(tmp_path):
    assert pregame_lines({'e1'}, tmp_path/'absent.sqlite3') == {}
    assert not (tmp_path/'absent.sqlite3').exists()


def test_autopilot_steps_get_the_eye_test_as_of_the_run():
    store = SQLiteStore(':memory:')
    tp.breakouts.init(store)
    pundits.init(store.db)
    minutes_trend.init(store)
    store.db.execute("INSERT INTO accounts VALUES('a','ESPN',1,2027,x'00')")
    frozen(store, 1, 'e1', NOW + timedelta(hours=5), mean_if_play=17.0)  # Add runs 3 FPTS under its baseline.
    store.db.execute('INSERT INTO minutes_trend_forecasts VALUES(?,?,?,?,?,?,?)',  # Frozen after the run: unseen.
                     ('a', 2027, 2, 'e1', (NOW + timedelta(hours=5)).isoformat(), (NOW + timedelta(hours=1)).isoformat(),
                      json.dumps({'event_id': 'e1', 'mean_if_play': 30.0, 'baseline_if_play': 20.0})))
    tp.role(store, 2, tp.T0 - timedelta(hours=1), name='Bo Bell')
    tp.take(store, 'Bo Bell', stance='hold')
    step = lambda add, drop: {'add': {'id': add, 'name': 'A'}, 'drop': {'id': drop, 'name': 'B'}, 'effective_date': '2026-11-01'}
    later = (NOW + timedelta(hours=1)).isoformat()
    review = {'as_of': (NOW + timedelta(hours=2)).isoformat(),
              'runs': [{'recorded_at': NOW.isoformat(), 'status': 'shadow_swap', 'step': step(1, 2)},
                       {'recorded_at': later, 'status': 'skip', 'step': step(3, 4)},
                       {'recorded_at': later, 'status': 'skip', 'step': None}],
              'hindsight': [{**step(1, 2), 'recorded_at': NOW.isoformat(), 'settled': True, 'delta': -6.0},
                            {**step(3, 4), 'recorded_at': later, 'settled': False, 'delta': None}],
              'hold_bar': {'players': [{'id': 1}, {'id': 2}, {'id': 4}]}}
    notes = eye_test.autopilot(store, review)
    first, second = notes['steps']
    assert first['call'] == 'caution' and first['add']['swing'] == -1 and first['drop']['swing'] == 0
    assert first['caution'] == ['add minutes trend below baseline', 'drop: Small Guy hold']
    assert second['call'] == 'quiet'
    assert notes['summary']['caution'] == {'steps': 1, 'settled': 1, 'add_won': 0, 'mean_delta': -6.0}
    assert notes['summary']['quiet'] == {'steps': 1, 'settled': 0, 'add_won': 0, 'mean_delta': None}
    rerun = {**review, 'runs': [*review['runs'], {'recorded_at': later, 'status': 'skip', 'step': step(1, 2)}]}
    again = eye_test.autopilot(store, rerun)['steps'][-1]  # A repeated step gets its own run's signals:
    assert 'drop minutes trend below baseline' not in again['caution']  # the drop's freeze is now known.
    assert again['drop']['swing'] == 1 and first['drop']['swing'] == 0
    assert eye_test.autopilot(store, rerun)['summary']['caution']['steps'] == 1  # ...and is scored once.
    holds = notes['holds']  # As of the review: player 2's later freeze now counts; 4 has no signal.
    assert set(holds) == {'1', '2'} and holds['1']['swing'] == -1 and holds['2']['swing'] == 1
    assert eye_test.verdict({'swing': 1, 'takes': []}, {'swing': 0, 'takes': [{'creator': 'X', 'stance': 'drop'}]})['call'] == 'agrees'
    store.close()


def test_recent_fpts_keeps_the_last_settled_box_lines_in_league_scoring(tmp_path):
    store = SQLiteStore(':memory:')
    tp.breakouts.init(store)
    pundits.init(store.db)
    minutes_trend.init(store)
    store.db.execute("INSERT INTO accounts VALUES('a','ESPN',1,2027,x'00')")
    scoring = [{'stat_id': 0, 'points': 1.0}, {'stat_id': 6, 'points': 1.5}]
    store.db.execute('INSERT INTO breakout_forecasts VALUES(?,?,?,?,?,?,?,NULL,NULL)',
                     ('a', 2027, 1, 'f', 'v', NOW.isoformat(), json.dumps({'scoring': scoring})))

    def game(i, tip, observed=None, **extra):
        row = {'stats': {'0': 10.0 + i, '6': 2.0}, 'dnp': False, 'minutes': 30.0, 'event_id': f'e{i}',
               'tipoff': tip.isoformat(), 'observed_at': (observed or tip + timedelta(hours=3)).isoformat(), **extra}
        store.db.execute('INSERT INTO breakout_games VALUES(?,?,?,?,?)', ('a', 2027, 7, f'e{i}', json.dumps(row)))
    for i in range(12):
        game(i, NOW - timedelta(days=13 - i))
    game(12, NOW - timedelta(hours=10), stats={}, dnp=True, minutes=0)
    game(13, NOW - timedelta(hours=1), observed=NOW + timedelta(hours=2))  # Box not observed yet.
    rows = eye_test.report(store, NOW, lines_file=tmp_path/'stats.sqlite3')['recent_fpts']['7']
    assert len(rows) == eye_test.RECENT and rows[0]['fpts'] == 16.0 and rows[-2]['fpts'] == 24.0
    assert rows[-1] == {'date': rows[-1]['date'], 'minutes': 0, 'fpts': None, 'dnp': True}
    store.close()
