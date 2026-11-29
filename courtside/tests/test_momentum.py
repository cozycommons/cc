"""momentum-v1: the feature rule, its shrinkage, labels, the live as-of path and the daily freeze."""
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import sqlite3
import sys
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'backend'))
from courtside import momentum as mo  # noqa: E402


def g(minutes, fpts=None, starter=True, margin=5, use=15., team_use=100.):
    return {'played': True, 'minutes': minutes, 'fpts': minutes if fpts is None else fpts, 'starter': starter,
            'use': use, 'team_use': team_use, 'margin': margin}


def dnp(cd=False):
    return {'played': False, 'minutes': 0., 'cd': cd}


def model(coef=None):
    n = len(mo.FEATURES)
    coef = coef or {}
    return {'features': list(mo.FEATURES), 'mean': [0.] * n, 'sd': [1.] * n,
            'coef': [coef.get(k, 0.) for k in mo.FEATURES], 'intercept': 0.}


def test_too_few_played_games_has_no_trajectory():
    assert mo.features([g(30), dnp(), g(30)], 20, 30, mo.K) is None
    assert mo.features([g(30)] * 3, 20, 30, mo.K) is not None


def test_thin_samples_shrink_toward_the_prior_and_the_play_rate_applies():
    hot = mo.features([g(30, fpts=40)] * 3, 20., 30., mo.K)
    seasoned = mo.features([g(30, fpts=40)] * 30, 20., 30., mo.K)
    assert hot['base'] < seasoned['base'] < 40
    assert hot['base'] == pytest.approx((7 / 8) * (3 * 40 + 8 * 20) / 11)
    missed = mo.features([g(30, fpts=40)] * 3 + [dnp()] * 3, 20., 30., mo.K)
    assert missed['base'] < hot['base'] and missed['x']['out_now'] == 3


def test_minutes_slope_is_shrunk_by_its_own_noise():
    clean = mo.shrunk_slope([20, 21, 22, 23, 24, 25, 26, 27, 28, 29])
    noisy = mo.shrunk_slope([20, 33, 18, 30, 22, 35, 21, 33, 25, 38])
    assert clean == pytest.approx(1.0, abs=.01)
    raw, se = mo.slope([20, 33, 18, 30, 22, 35, 21, 33, 25, 38])
    assert 0 < noisy < .7 * raw and se > .5
    assert mo.shrunk_slope([20, 30, 25]) == 0.


def test_coach_dnps_count_and_only_injury_runs_make_an_absence():
    healthy_scratch = [g(25)] * 6 + [dnp(cd=True)] * 3 + [g(21, margin=-40), g(24, margin=-30), g(20)]
    f = mo.features(healthy_scratch, 20., 25., mo.K)
    assert f['x']['dnp_cd'] == 3 and f['x']['ret_ramp'] == 0 and f['x']['blowout5'] == .4
    injured = [g(25)] * 6 + [dnp()] * 3 + [g(21), g(24), g(20)]
    f = mo.features(injured, 20., 25., mo.K)
    assert f['x']['dnp_cd'] == 0 and f['x']['ret_ramp'] == 1


def test_close_game_minutes_discount_blowouts():
    lines = [g(30)] * 8 + [g(16, margin=-35), g(17, margin=28), g(30), g(31), g(29)]
    f = mo.features(lines, 25., 30., mo.K)
    assert f['x']['min_gap'] < -4          # raw minutes say shrinking
    assert abs(f['x']['close_gap']) < 1    # close games say steady


def test_teammates_out_now_and_back():
    recent = [1, 2, 3, 4, 5]
    mates = [{'minutes5': 30., 'days': {1, 2}},             # out now: missed the latest game and recent ones
             {'minutes5': 28., 'days': {1, 2, 5, 6}},       # back: missed 3 and 4, played the latest (6)
             {'minutes5': 10., 'days': set()}]             # too few minutes to matter
    assert mo.teammates(recent, 6, mates) == (30., 28.)


def test_labels_drivers_and_out():
    lines = [g(20)] * 10 + [g(32, fpts=45)] * 5
    f = mo.features(lines, 20., 20., mo.K)
    pred = mo.predict(model({'min_gap': .5}), f)
    assert mo.label(f, pred) == 'growing' and pred['momentum'] == pytest.approx(.5 * f['x']['min_gap'])
    assert mo.drivers(pred)[0]['why'] == 'minutes up'
    down = mo.predict(model({'min_gap': -.5}), f)
    assert mo.label(f, down) == 'shrinking'
    out = mo.features(lines + [dnp(), dnp()], 20., 20., mo.K)
    assert mo.label(out, mo.predict(model({'min_gap': .5}), out)) == 'out'


# -- live path on a fixture database -------------------------------------------------------------

T0 = datetime(2026, 11, 1, 0, 0, tzinfo=timezone.utc)
SCORING = [{'stat_id': 0, 'points': 1}, {'stat_id': 11, 'points': -2}]


def fixture_db(path, days=12):
    db = sqlite3.connect(path)
    db.execute('CREATE TABLE accounts (id TEXT, season INTEGER)')
    db.execute("INSERT INTO accounts VALUES ('acct', 2027)")
    db.execute('CREATE TABLE breakout_games (account_id TEXT, season INTEGER, player_id INTEGER, event_id TEXT, payload TEXT)')
    db.execute('CREATE TABLE lab_forecasts (account_id TEXT, season INTEGER, player_id INTEGER, payload TEXT)')
    db.execute('CREATE TABLE breakout_forecasts (account_id TEXT, season INTEGER, tipoff TEXT, payload TEXT)')
    db.execute('CREATE TABLE injury_feed_snapshots (observed_at TEXT PRIMARY KEY, feed_timestamp TEXT, '
               'content_hash TEXT, raw_sha256 TEXT, payload TEXT, raw BLOB)')
    db.execute("INSERT INTO breakout_forecasts VALUES ('acct', 2027, '2026-11-01', ?)", (json.dumps({'scoring': SCORING}),))
    # Team 1: players 1-5; team 2: players 11-15. Player 1 is a healthy scratch on day 8.
    for pid, team in [(p, 1) for p in range(1, 6)] + [(p, 2) for p in range(11, 16)]:
        db.execute("INSERT INTO lab_forecasts VALUES ('acct', 2027, ?, ?)",
                   (pid, json.dumps({'pro_team_id': team, 'captured_at': '2026-10-30T00:00:00+00:00'})))
    for d in range(days):
        tip = T0 + timedelta(days=d)
        for pid in list(range(1, 6)) + list(range(11, 16)):
            out = pid == 1 and d == 8
            payload = {'event_id': f'e{d}', 'tipoff': tip.isoformat(), 'observed_at': (tip + timedelta(hours=3)).isoformat(),
                       'dnp': out, 'minutes': 0 if out else 30, 'starter': True, 'fga': 10, 'fta': 2,
                       'stats': {} if out else {'0': 20 if pid < 10 else 18, '11': 1}}
            db.execute("INSERT INTO breakout_games VALUES ('acct', 2027, ?, ?, ?)", (pid, f'e{d}', json.dumps(payload)))
    # Saved feed lists nobody, so player 1's DNP is the coach's decision.
    db.execute("INSERT INTO injury_feed_snapshots VALUES ('2026-10-31T00:00:00+00:00', '', '', '', ?, x'')",
               (json.dumps({'players': {}}),))
    db.commit()
    return db


def test_live_lines_infer_teams_margins_and_coach_dnp(tmp_path):
    db = fixture_db(tmp_path/'a.sqlite3')
    assert db.execute('SELECT COUNT(*) FROM accounts').fetchone()[0] == 1
    now = T0 + timedelta(days=12)
    live = mo.Live(db, 'acct', 2027, now, SCORING)
    team, lines = live.lines(1)
    assert team == 1 and len(lines) == 12
    assert lines[0]['margin'] == 4 * 20 - 5 * 18 + 20   # team 1 sum minus team 2 sum
    assert lines[8]['played'] is False and lines[8]['cd'] is True
    assert lines[0]['team_use'] == pytest.approx(5 * (10 + .88 + 1))


def test_live_is_as_of_now(tmp_path):
    db = fixture_db(tmp_path/'a.sqlite3')
    now = T0 + timedelta(days=6, hours=1)   # game 6 tipped but is not observed yet
    live = mo.Live(db, 'acct', 2027, now, SCORING)
    assert len(live.lines(1)[1]) == 6
    m = {'k': mo.K, 'momentum': model({'min_gap': .5}), 'form': None, 'priors': {}}
    before = mo.evaluate(live, m, 1)
    db.execute("INSERT INTO breakout_games VALUES ('acct', 2027, 1, 'late', ?)",
               (json.dumps({'event_id': 'late', 'tipoff': (now + timedelta(days=1)).isoformat(),
                            'observed_at': (now + timedelta(days=1, hours=3)).isoformat(), 'dnp': False,
                            'minutes': 45, 'starter': True, 'fga': 30, 'fta': 0, 'stats': {'0': 60, '11': 0}}),))
    assert mo.evaluate(mo.Live(db, 'acct', 2027, now, SCORING), m, 1) == before


def test_snapshot_copies_without_writing(tmp_path):
    path = tmp_path/'a.sqlite3'
    fixture_db(path).close()
    stamp = path.stat().st_mtime_ns
    mem = mo.snapshot(path)
    assert mem.execute('SELECT COUNT(*) FROM breakout_games').fetchone()[0] == 120
    assert mem.execute('SELECT COUNT(*) FROM injury_feed_snapshots').fetchone()[0] == 1
    assert path.stat().st_mtime_ns == stamp


def test_run_freezes_once_per_day_and_is_append_only(tmp_path, monkeypatch):
    db = fixture_db(tmp_path/'a.sqlite3')
    monkeypatch.setattr(mo, 'load_model', lambda path=None: {'k': mo.K, 'momentum': model({'min_gap': .5}),
                                                             'form': None, 'priors': {}})
    now = T0 + timedelta(days=12)
    first = mo.run(SimpleNamespace(db=db), now)
    assert first['status'] == 'ok' and first['frozen'] == 10
    assert mo.run(SimpleNamespace(db=db), now + timedelta(hours=1))['status'] == 'already frozen'
    with pytest.raises(sqlite3.DatabaseError):
        db.execute('DELETE FROM momentum_runs')
    card = mo.scorecard(db, now + timedelta(days=20))
    assert card['scored_days'] == 1 and card['rows'] == 0  # no team games after the freeze: nothing graded
