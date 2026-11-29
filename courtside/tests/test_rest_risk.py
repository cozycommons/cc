"""The shadow learns only settled history and freezes without mutating prior predictions."""
from datetime import datetime, timedelta, timezone
import sqlite3

import pytest

from courtside import rest_risk as rr
from courtside.back_to_back import second_night

NOW = datetime(2026, 11, 10, tzinfo=timezone.utc)
F = {'cell': ('32+', '30+'), 'terms': [], 'missing_history': []}


def row(pid=1, played=0, **kwargs):
    return {'pid': pid, 'played': played, 'cell': F['cell'], 'terms': [],
            'tip': NOW-timedelta(days=2), 'settled': NOW-timedelta(days=1), **kwargs}


def test_cell_and_own_shrink_and_no_future_leak():
    rows = [row(2), row(1, 1)]
    league = (.03*20+1)/22
    cell = (league*20+1)/22
    result = rr.predict_v1(rows, 1, F, NOW)
    assert result['p_sit'] == pytest.approx(cell*8/9)
    assert rr.predict_v1(rows+[row(settled=NOW+timedelta(days=1))], 1, F, NOW) == result
    assert rr.predict_v1([], 1, F, NOW)['p_sit'] == pytest.approx(.03)


def test_missing_status_and_thin_term_are_omitted():
    f = {**F, 'terms': ['Rest'], 'missing_history': ['returned_7d']}
    result = rr.predict_v1([row(terms=['Rest'])], 1, f, NOW)
    assert 'Rest: 1/10 games; omitted' in result['omitted']
    assert 'returned_7d: no saved feed coverage' in result['omitted']
    assert result['p_sit'] == rr.predict_v1([row()], 1, F, NOW)['p_sit']


def test_supported_term_is_pooled_and_never_lowers_risk():
    rows = [row(pid=2, terms=['Rest']) for _ in range(10)]
    result = rr.predict_v1(rows, 1, {**F, 'terms': ['Rest']}, NOW)
    assert 0 <= result['p_sit'] <= 1
    assert result['terms'][-1]['term'] == 'Rest'


def test_second_night_missing_schedule_is_unknown():
    assert second_night({'2026-11-09': [1], '2026-11-10': [1]}, '2026-11-10', 1)
    assert not second_night({'2026-11-10': [1]}, '2026-11-10', 1)


def test_freezes_append_only_and_first_prediction_wins():
    db = sqlite3.connect(':memory:')
    result = {'computed_at': NOW.isoformat(), 'account_id': 'a', 'season': 2027,
              'players': [{'id': 1, 'date': '2026-11-10', 'p_sit': .2}]}
    # NOW is Nov 9 Pacific, so this is tomorrow's freeze.
    rr.save(db, result)
    result['players'][0]['p_sit'] = .8
    rr.save(db, result)
    assert db.execute('SELECT count(*) FROM rest_risk_runs').fetchone()[0] == 2
    assert '0.2' in db.execute('SELECT payload FROM rest_risk_freezes').fetchone()[0]
    for table in ('rest_risk_runs', 'rest_risk_freezes'):
        with pytest.raises(sqlite3.IntegrityError, match='append only'):
            db.execute(f'DELETE FROM {table}')


def test_metrics_player_bootstrap_and_empty_prospective():
    assert rr.metrics([])['ci95'] is None
    rows = [{'pid': i, 'played': 1, 'live': .97, 'shadow': .9} for i in range(4)]
    score = rr.metrics(rows)
    assert score['gap'] > 0
    assert score['ci95'][0] == pytest.approx(score['ci95'][1])


def historical(pid=1, played=1, season=2025, night='second', **kw):
    return dict(pid=pid, played=played, season=season, night=night, cell=F['cell'],
                day=f'{season}-03-10', live=.97, terms=[], missing_history=[], **kw)


def test_multiseason_shrink_and_recency():
    rows = [historical(pid=2, played=i%10 != 0) for i in range(100)]
    rows += [historical(played=i>=9, season=2022) for i in range(18)]
    fit = rr.Model(rows, 2027)
    r = fit.predict(historical())
    assert .1 < r['p_sit'] < .5
    assert r['terms'][1]['n'] == 18
    assert r['terms'][1]['weighted_n'] == pytest.approx(18*.8**5)
    assert r['terms'][1]['pseudo_games'] == 8


def test_first_second_and_baseline_are_separate():
    rows = [historical(pid=2,played=0,night='first') for _ in range(20)]
    rows += [historical(pid=2,played=1,night=n) for n in ('second','other') for _ in range(20)]
    fit = rr.Model(rows,2025)
    first = fit.predict(historical(night='first'))
    second = fit.predict(historical(night='second'))
    assert first['p_sit'] > second['p_sit']
    assert first['baseline_p_sit'] < first['p_sit']
    assert rr.night_of({'2026-11-10':[1],'2026-11-11':[1]},'2026-11-10',1)=='first'


def test_v2_unsupported_status_term_omitted():
    fit = rr.Model([historical()],2025)
    r = historical()
    r['terms'] = ['Rest']
    assert 'Rest: 0/10 games; omitted' in fit.predict(r)['omitted']


def test_loso_never_trains_on_held_out_player_outcomes():
    rows = [historical(played=0,season=2022),historical(played=1,season=2023)]
    result = rr.season_score(rows)
    assert len(result['seasons']) == 2
    # Held-out 2022 sees only the all-played 2023 fit, not its own sit.
    assert result['seasons'][0]['v2']['brier_shadow'] > .9


def test_offline_panel_keeps_missing_box_and_uses_only_pregame_reports(monkeypatch):
    import runpy
    from pathlib import Path
    module = runpy.run_path(str(Path(__file__).resolve().parents[1]/'scripts/rest_risk_history.py'))
    boxes = [dict(season='2025', team_id='1', athlete_id='1', athlete_display_name='Test Player',
                  game_date=day, minutes=mins) for day,mins in [('2025-01-01','30'),('2025-01-03','30')]]
    # A teammate establishes the second-night team game, with our player's box absent.
    boxes.append(dict(boxes[0], athlete_id='2',athlete_display_name='Other Player',game_date='2025-01-02'))
    reports = [dict(day='2025-01-02', name='Player, Test',status='Questionable',reason='Rest',stamp='2025-01-02 23:00:00')]
    replies = iter([boxes,[],reports])
    monkeypatch.setitem(module['build'].__globals__, 'query', lambda sql: next(replies))
    rows,_,repro = module['build'](Path('/unused'))
    target = next(r for r in rows if r['pid']==1 and r['day']=='2025-01-02')
    assert target['played'] == 0
    assert target['night'] == 'second'
    assert target['terms'] == []  # Same-day postgame listing must not leak.
    assert repro['Test Player'] == dict(n=1,sat=1,rate=1.)
