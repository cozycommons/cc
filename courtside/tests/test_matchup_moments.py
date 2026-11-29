"""Moment scoring (courtside.moments) and the historical replay (research/matchup_moments)."""
from dataclasses import replace
import json
from pathlib import Path
import sqlite3
import sys

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from courtside import moments  # noqa: E402
from courtside.backtest import init_replays  # noqa: E402
from research.league_sim.league import League, make_draws  # noqa: E402
from research.league_sim.projections import build_tables, preseason  # noqa: E402
from research.league_sim.rules import LeagueRules  # noqa: E402
from research.league_sim.synthetic import synthetic_season  # noqa: E402
from research.matchup_moments.replay import Moments, replay  # noqa: E402

RULES = LeagueRules()


def _row(day, state=None, fraction=1, through='2026-11-08'):
    player = {'id': 1, 'mean': 20.0, 'p_play': 1.0}
    if fraction < 1:
        player['remaining_fraction'] = fraction
    today = {'date': day, 'players': [[player], [dict(player, id=2)]]}
    if state:
        today['state'] = state
    return {'date': day, 'through': through, 'days': [today]}


def test_buckets_count_today_until_its_games_finish():
    assert moments.bucket(_row('2026-11-02', 'projected')) == (7, 'pre')
    assert moments.bucket(_row('2026-11-02', 'live')) == (7, 'live')
    assert moments.bucket(_row('2026-11-07')) == (2, 'pre')           # league rows carry no state
    assert moments.bucket(_row('2026-11-07', fraction=.5)) == (2, 'live')
    assert moments.bucket(_row('2026-11-07', 'final')) == (1, 'pre')  # tonight done: tomorrow's pregame
    assert moments.label(*moments.bucket(_row('2026-11-08', 'final'))) == '0d'
    assert moments.order(['1d pre', '0d', '7d live', '7d pre', '2d live']) == ['7d pre', '7d live', '2d live', '1d pre', '0d']


def test_one_forecast_per_matchup_and_bucket_the_first():
    events = [{'cluster': 'a', 'stamp': '2026-11-03T09:00', 'rank': 1, 'bucket': '6d pre', 'p': {'v2': .9}, 'y': 1},
              {'cluster': 'a', 'stamp': '2026-11-03T08:00', 'rank': 1, 'bucket': '6d pre', 'p': {'v2': .6}, 'y': 1},
              {'cluster': 'a', 'stamp': '2026-11-03T08:00', 'rank': 0, 'bucket': '6d pre', 'p': {'v2': .7}, 'y': 1},
              {'cluster': 'a', 'stamp': '2026-11-03T20:00', 'rank': 1, 'bucket': '6d live', 'p': {'v2': .8}, 'y': 1},
              {'cluster': 'w1', 'matchup': 'm1', 'stamp': '0', 'bucket': '7d pre', 'p': {'v2': .5}, 'y': 0},
              {'cluster': 'w1', 'matchup': 'm2', 'stamp': '0', 'bucket': '7d pre', 'p': {'v2': .5}, 'y': 1}]
    kept = moments.first_per_bucket(events)
    assert sorted(e['p']['v2'] for e in kept if e['cluster'] == 'a') == [.7, .8]   # earliest; league row wins a tie
    assert len([e for e in kept if e['cluster'] == 'w1']) == 2                    # matchups, not clusters, dedupe


def test_repeats_inside_a_cluster_do_not_narrow_the_interval():
    rng = np.random.default_rng(5)
    base = [{'cluster': c, 'p': {'v2': float(rng.uniform(.5, .9))}, 'y': int(rng.random() < .6)} for c in range(30)]
    brier = lambda e: (e['p']['v2'] - e['y'])**2
    once = moments.mean_interval(base, brier, draws=500)
    tenfold = moments.mean_interval([dict(e) for e in base for _ in range(10)], brier, draws=500)
    assert once == pytest.approx(tenfold)
    # Spread across 300 independent clusters, the same values give a far narrower interval.
    iid = moments.mean_interval([dict(e, cluster=(e['cluster'], k)) for e in base for k in range(10)], brier, draws=500)
    assert iid[1] - iid[0] < .5 * (once[1] - once[0])


def test_slope_reads_overconfidence():
    rng = np.random.default_rng(1)
    truth = rng.uniform(.3, .7, 4000)
    y = (rng.random(4000) < truth).astype(int)
    stretched = 1/(1+np.exp(-3*np.log(truth/(1-truth))))   # says 0.9 when truth is 0.75
    slope = moments.calibration_slope(list(zip(stretched, y)))['slope']
    assert .25 < slope < .45


def _replay_db(tmp_path):
    db = sqlite3.connect(tmp_path / 'courtside.sqlite3')
    init_replays(db)
    week = {'through': '2026-11-08', 'matchup_start': '2026-11-02', 'team_ids': [3, 9], 'cv': .5, 'bias': .1,
            'trials': 400, 'seed': 71}
    league = dict(week, version='scenario-v2', date='2026-11-02', scores=[0, 0], model_chance=60, public_chance=55.0,
                  days=[{'date': '2026-11-02', 'players': [[{'id': 1, 'mean': 30, 'p_play': 1}], [{'id': 2, 'mean': 20, 'p_play': 1}]]}])
    db.execute('INSERT INTO simulation_league_replays VALUES(?,?,?,?,?,?,?,?)',
               ('acct', 2027, 3, 9, 3, '2026-11-02', '2026-11-02T08:00:00+00:00', json.dumps(league)))
    for stamp, state, fraction in (('2026-11-02T08:00:00+00:00', 'projected', 1), ('2026-11-02T09:00:00+00:00', 'projected', 1),
                                   ('2026-11-03T01:00:00+00:00', 'live', .5), ('2026-11-03T02:00:00+00:00', 'live', .25)):
        row = dict(week, date='2026-11-02', scores=[0, 0], days=[_row('2026-11-02', state, fraction)['days'][0]])
        db.execute('INSERT INTO simulation_replays VALUES(?,?,?,?,?)', ('acct', 2027, 3, stamp, json.dumps(row)))
    unfinished = dict(week, date='2026-11-10', through='2026-11-15', scores=[0, 0], days=_row('2026-11-10')['days'])
    db.execute('INSERT INTO simulation_replays VALUES(?,?,?,?,?)', ('acct', 2027, 4, '2026-11-10T08:00:00+00:00', json.dumps(unfinished)))
    db.execute('INSERT INTO simulation_outcomes VALUES(?,?,?,?,?,?,?)', ('acct', 2027, 3, 9, 3, '[1100, 1200]', '2026-11-09'))
    db.commit()
    return tmp_path / 'courtside.sqlite3'


def test_live_report_scores_first_capture_per_bucket_read_only(tmp_path):
    path = _replay_db(tmp_path)
    report = moments.read_only_report(path)
    assert report['events'] == 2 and report['clusters'] == 1 and report['skipped']['pending'] == 1
    pre = report['v2_normal_coin']['7d pre']
    live = report['v2_normal_coin']['7d live']
    assert pre['n'] == 1 and pre['v2']['brier'] == pytest.approx(.4**2)   # league row: team 3 is away and won
    assert live['n'] == 1 and report['v2_v1_normal_coin_pregame']['7d pre']['v1']['brier'] == pytest.approx(.45**2)


@pytest.fixture(scope='module')
def world():
    season = synthetic_season(seed=3)
    pre = preseason(season)
    return season, pre, build_tables(season, pre, RULES)


def _forecasts(season, pre, tables, through):
    draws = make_draws(np.random.default_rng(2), len(tables.players), len(tables.days), RULES)
    league = League(tables, pre, season.positions, RULES, draws, ('market', 'stream'))
    seen = Moments(trials=200)
    league.run(seen.observe)
    return [{k: v for k, v in f.items()} for f in seen.pending if f['i'] <= through]


def test_a_forecast_at_day_t_sees_nothing_after_t(world):
    season, pre, tables = world
    cut = len(tables.days) // 2
    rng = np.random.default_rng(9)
    future = [r if r.day < tables.days[cut] else replace(r, played=bool(rng.random() < .5), fpts=float(rng.normal(30, 20)))
              for r in season.rows]
    other = build_tables(replace(season, rows=future), pre, RULES)
    before, after = _forecasts(season, pre, tables, cut), _forecasts(season, pre, other, cut)
    assert before and before == after
    assert any(f['i'] == cut for f in before)


def test_replay_scores_every_regular_day_and_splits_the_error(world):
    season, pre, tables = world
    draws = make_draws(np.random.default_rng(2), len(tables.players), len(tables.days), RULES)
    rows = replay(League(tables, pre, season.positions, RULES, draws, ('market', 'stream')), 200)
    regular = [p for p in tables.periods if p.kind == 'regular']
    assert len(rows) <= sum(p.end - p.start + 1 for p in regular) * RULES.teams // 2
    assert {r['days_left'] for r in rows} <= set(range(1, 8)) and all(0 <= r['v2'] <= 1 for r in rows)
    for r in rows:
        for s in range(2):
            part = r['parts'][s]
            # Realized minus frozen expectation = availability + mean + roster changes, exactly.
            assert r['final'][s] - r['expected'][s] == pytest.approx(
                part['availability'] + part['mean'] + part['roster'], abs=1e-3)
