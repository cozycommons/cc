"""box-form v2: as-of loader, ledger and holdout guards, team-game targets, gate, synthetic pipeline."""
from datetime import date, timedelta
from functools import partial
from pathlib import Path
import subprocess
import sys

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from research.backtest import asof, harness, ledger, run  # noqa: E402


def _rows(seed=3, players=40, days=120):
    rng = np.random.default_rng(seed)
    start = date(2019, 11, 1).toordinal()
    rows, gid = [], 0
    for pid in range(players):
        for d in range(start, start+days):
            if rng.random() < .45:
                gid += 1
                rows.append({'pid': pid, 'game_id': gid, 'team': pid % 6 + 1, 'season': 2020, 'd': d,
                             'minutes': float(rng.integers(5, 40)), 'fpts': float(rng.normal(20, 8))})
    return rows


def test_asof_never_returns_a_row_on_or_after_the_decision_date():
    rows = _rows()
    view = asof.AsOf(rows)
    rng = np.random.default_rng(8)
    for _ in range(50):
        ts = int(rng.integers(min(r['d'] for r in rows)-2, max(r['d'] for r in rows)+3))
        stamp = date.fromordinal(ts)
        got = view.rows_before(stamp)
        assert all(r['d'] < ts for r in got)
        assert len(got) == sum(r['d'] < ts for r in rows)
        pid = int(rng.integers(40))
        assert (view.history(pid, ts).days < ts).all()
        assert all(r['d'] < ts for r in view.team_rows_before(pid % 6 + 1, 0, ts))
    # A datetime later on the same day still excludes that day's games.
    from datetime import datetime
    day = rows[100]['d']
    assert all(r['d'] < day for r in view.rows_before(datetime.combine(date.fromordinal(day), datetime.max.time())))


def test_season_follows_game_date_including_bubble():
    assert asof.season_of(date(2019, 10, 22)) == 2020
    assert asof.season_of(date(2020, 8, 14)) == 2020
    assert asof.season_of(date(2020, 12, 22)) == 2021
    assert asof.season_of(date(2026, 4, 12)) == 2026


def test_snapshot_choice_parses_dates_not_names(tmp_path):
    for name in ('player_box_2025@study-2026-11-12.parquet', 'player_box_2025@2026-11-20-07-32-32-EST.parquet'):
        (tmp_path/name).write_bytes(b'')
    # Lexically 'study-...' sorts last; the November 20 snapshot is newer.
    assert asof.source_files(tmp_path, 2025, 2025)[-1].name.startswith('player_box_2025@2026-11-20')


def test_team_game_target_counts_missed_games_as_zero():
    rows = [{'pid': 1, 'game_id': 1, 'team': 1, 'season': 2020, 'd': 10, 'minutes': 30., 'fpts': 30.}]
    rows += [{'pid': 2, 'game_id': g, 'team': 1, 'season': 2020, 'd': d, 'minutes': 30., 'fpts': 10.}
             for g, d in ((1, 10), (2, 12), (3, 14))]
    out = asof.Outcomes(rows)
    x = {'pid': 1, 'team': 1, 'day': 10}
    assert run.label(out, x, 100, 7, per_team=True) == pytest.approx(10.)   # 30 points over 3 team games
    assert run.label(out, x, 100, 7, per_team=False) == pytest.approx(30.)  # the old per-played-game view
    assert run.label(out, {**x, 'pid': 3}, 100, 7, per_team=True) == 0.     # never played: zero, not missing
    assert run.label(out, x, 15, 7, per_team=True) is None                  # season end censors


def test_clustered_with_one_cluster_keeps_every_key():
    s = harness.clustered([1., 2.], [1, 1], [0, 1])
    assert {'se', 'mde_80', 'players', 'date_blocks', 'ci'} <= set(s) and s['se'] is None


def test_one_sided_tests_against_the_bar():
    assert harness.p_above(1., .1, .5) < .001
    assert harness.p_above(.6, .1, .5) > .1
    assert harness.p_outside(-1., .1, .5) < .001 and harness.p_outside(.2, .1, .5) > .5


def test_romano_wolf_is_monotone_and_no_smaller_than_single_test():
    rng = np.random.default_rng(4)
    null = rng.normal(size=(2000, 5))
    t = [3., 2.5, 1., 0., -1.]
    adj = harness.romano_wolf(t, null)
    single = [float(np.mean(null[:, i] >= t[i])) for i in range(5)]
    assert all(a >= s - 1e-12 for a, s in zip(adj, single))
    assert adj[0] <= adj[1] <= adj[2] <= adj[3] <= adj[4]


def test_ledger_spends_a_holdout_once_and_counts_candidates(tmp_path):
    path = tmp_path/'ledger.jsonl'
    assert not ledger.holdout_opened(path, 'abc', 2026)
    ledger.append(path, {'event': 'holdout_opened', 'protocol_sha256': 'abc', 'holdout': 2026, 'candidates': 13})
    assert ledger.holdout_opened(path, 'abc', 2026) and not ledger.holdout_opened(path, 'def', 2026)
    ledger.append(path, {'event': 'scored', 'protocol_sha256': 'abc', 'holdout': 2026, 'candidates': 13})
    ledger.append(path, {'event': 'invalidated', 'candidates': 12})
    assert ledger.cumulative_candidates(path) == 25
    assert ledger.proposed_z(70) == pytest.approx(3.19, abs=.01)


def test_opened_holdout_refuses_without_reuse_and_records_a_reused_look(tmp_path, monkeypatch):
    from courtside import research_looks
    monkeypatch.setattr(research_looks, 'LOOKS', tmp_path/'looks.jsonl')
    path = tmp_path/'ledger.jsonl'
    assert run.holdout_gate('abc', False, path) == {}
    ledger.append(path, {'event': 'scored', 'protocol_sha256': 'abc', 'holdout': run.HOLDOUT, 'candidates': 36})
    with pytest.raises(SystemExit, match='already scored'):
        run.holdout_gate('abc', False, path)
    assert not research_looks.entries()
    assert run.holdout_gate('abc', True, path) == {'look_count': 1, 'reused': True, 'evidence': research_looks.WEAKER}
    assert run.holdout_gate('abc', True, path)['look_count'] == 2
    assert [e['split'] for e in research_looks.entries()] == [f'box-form:{run.HOLDOUT}']*2


def test_runner_refuses_uncommitted_or_dirty_protocol(tmp_path, monkeypatch):
    git = partial(subprocess.run, cwd=tmp_path, check=True, capture_output=True)
    git(['git', 'init', '-q'])
    git(['git', '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x'])
    monkeypatch.setattr(run, 'ROOT', tmp_path)
    protocol = tmp_path/'protocol.json'
    protocol.write_text('{}')
    with pytest.raises(SystemExit):
        run.require_committed([protocol])
    git(['git', 'add', 'protocol.json'])
    git(['git', '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'p'])
    assert len(run.require_committed([protocol])) == 40
    protocol.write_text('{"edited": true}')
    with pytest.raises(SystemExit):
        run.require_committed([protocol])


def _league(seed: int, drift: float):
    """30 teams x 12 players, seasons 2018-2021. drift > 0 plants persistent form (a random walk)."""
    rng = np.random.default_rng(seed)
    rows, gid = [], 0
    for season in range(2018, 2022):
        start = date(season-1, 11, 1).toordinal()
        level = rng.gamma(4, 5, size=360)
        for d in range(start, start+130):
            level = np.maximum(2, level + drift*rng.normal(size=360))
            for team in range(1, 31):
                if (d + team) % 2:
                    continue
                gid += 1
                for k in range(12):
                    pid = season*1000 + (team-1)*12 + k
                    if rng.random() < .85:
                        rows.append({'pid': pid, 'game_id': gid, 'team': team, 'season': season, 'd': d,
                                     'minutes': float(10+level[pid % 1000]), 'fpts': float(rng.normal(level[pid % 1000], 6))})
    return rows


def test_pipeline_runs_end_to_end_and_finds_a_planted_form_edge(monkeypatch):
    monkeypatch.setattr(run, 'joint', partial(harness.joint, draws=59))
    result = run.score(_league(5, drift=1.5))
    family = result['family']
    assert len(family) == 36
    a = next(f for f in family if f['rule'] == 'fitted5 vs shrunk')
    assert a['pooled_mean'] > 0  # persistent form beats the season mean when it exists
    d = next(f for f in family if f['rule'] == 'fitted5 top3 vs shrunk')
    assert d['pooled_mean'] > 0
    assert {f['verdict'] for f in family} <= {'supported', 'not supported (knife-edge)', 'ruled out', 'underpowered'}
