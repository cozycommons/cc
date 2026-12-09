"""Synthetic as-of evidence. No credentials, ESPN, or production database."""
import importlib.util
import json
from pathlib import Path
import sqlite3
import subprocess
import sys

import pytest

SPEC = importlib.util.spec_from_file_location('form_study', Path(__file__).resolve().parents[1]/'scripts/free_agent_form_study.py')
study = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(study)
SCORING = [{'stat_id': 0, 'points': 1.0}, {'stat_id': 11, 'points': -2.0}]
AT = study.utc('2026-11-01T12:00:00Z')
UNTIL = study.utc('2026-11-05T12:00:00Z')


def game(n, pts=20, *, observed=None, dnp=False, stats=None):
    tip = study.utc(f'2026-10-{n:02d}T22:00:00Z')
    return {'tip': tip, 'observed': observed or tip + study.timedelta(hours=3),
            'event_id': str(n), 'dnp': dnp, 'stats': stats if stats is not None else {'0': pts, '11': 1}}


def future(pid=1, *, dnp=False):
    return {**game(31, 32, dnp=dnp), 'tip': study.utc('2026-11-01T22:00:00Z'),
            'observed': study.utc('2026-11-02T02:00:00Z'), 'event_id': f'next-{pid}'}


def fixture():
    cards = [{'id': p, 'name': str(p), 'status': 'FREEAGENT', 'injury': 'ACTIVE',
              'projection': 25 if p == 1 else None, 'games_remaining_matchup': 1} for p in (1, 2)]
    return {'captures': [{'at': AT, 'source': 'free_agent_snapshots', 'matchup': 2,
                          'through': '2026-11-01', 'pool': cards}],
            'calendars': [], 'scoring': [(AT, SCORING)], 'schedules': [], 'radars': [], 'source_counts': {},
            'lines': {p: [game(25), game(27), game(29), future(p)] for p in (1, 2)}}


def test_form_rejects_future_backfills_incomplete_scores_and_dnp():
    lines = [game(20), game(22), game(24), game(26), game(28), game(30, 100),
             game(31, 900, observed=AT+study.timedelta(hours=1)),
             game(29, stats={'0': 999}), game(27, dnp=True)]
    form = study.history(lines, AT, SCORING)
    assert form['value'] == 34  # Last five: four 18s and 98, not the future backfill.
    assert form['last5_games'] == 5
    assert study.history(lines[:2], AT, SCORING)['value'] is None
    assert study.history(lines, AT+study.timedelta(days=40), SCORING)['value'] is None


def test_equal_tip_is_not_history_and_offsets_are_compared_as_times():
    g = game(31, 900, observed=AT)
    g['tip'] = AT
    assert study.history([game(25), game(27), g], AT, SCORING)['value'] is None
    assert study.utc('2026-11-01T04:00:00-08:00') == AT


def test_paired_and_missing_projection_are_separate_and_dnp_is_zero():
    data = fixture()
    data['lines'][1][-1] = future(dnp=True)
    rows, _, _ = study.replay(data, UNTIL)
    paired = next(r for r in rows if r['cohort'] == 'paired' and r['horizon'] == 'next_game')
    missing = next(r for r in rows if r['cohort'] == 'no_espn' and r['horizon'] == 'next_game')
    assert paired['actual'] == 0 and paired['dnp']
    assert paired['predictions'] == {'espn': 25, 'form': 18, 'blend50': 21.5}
    assert missing['predictions'] == {'espn': None, 'form': 18, 'blend50': None}
    summary = study.summarize([paired], 100, 1)
    assert summary['basis']['espn']['bias']['mean'] == 25
    assert summary['basis']['espn']['mae']['ci95'] is None


def test_rest_of_matchup_requires_closed_horizon_exact_count_and_complete_scores():
    data = fixture()
    assert len([r for r in study.replay(data, UNTIL)[0] if r['horizon'] == 'rest_of_matchup']) == 2
    data['captures'][0]['through'] = '2026-11-08'
    assert not any(r['horizon'] == 'rest_of_matchup' for r in study.replay(data, UNTIL)[0])
    data['captures'][0]['through'] = '2026-11-01'
    data['captures'][0]['pool'][0]['games_remaining_matchup'] = 2
    data['lines'][2][-1]['stats'] = {'0': 30}
    assert not any(r['horizon'] == 'rest_of_matchup' for r in study.replay(data, UNTIL)[0])


def test_first_capture_per_player_day_is_chosen_without_looking_at_outcome_or_form():
    data = fixture()
    later = {**data['captures'][0], 'at': AT+study.timedelta(hours=1)}
    data['captures'].append(later)
    data['lines'][1][2]['observed'] = later['at']
    rows, _, exclusions = study.replay(data, UNTIL)
    assert all(r['player_id'] == 2 for r in rows)
    assert exclusions['next_game_no_form'] == 1


def test_next_game_does_not_jump_over_a_known_missing_box():
    data = fixture()
    data['captures'][0]['pool'][0]['season_dates'] = ['2026-11-02', '2026-11-04']
    data['lines'][1][-1]['tip'] = study.utc('2026-11-04T22:00:00Z')
    assert not any(r['player_id'] == 1 and r['horizon'] == 'next_game' for r in study.replay(data, UNTIL)[0])


def test_next_game_does_not_jump_over_a_missing_box_later_on_the_capture_day():
    data = fixture()
    data['captures'][0]['pool'][0]['season_dates'] = ['2026-11-01', '2026-11-04']
    data['lines'][1][-1]['tip'] = study.utc('2026-11-04T22:00:00Z')
    assert not any(r['player_id'] == 1 and r['horizon'] == 'next_game' for r in study.replay(data, UNTIL)[0])


def test_day_bootstrap_keeps_blocks_paired_and_does_not_treat_rows_as_days():
    values = [('a', -3)]*50 + [('b', 5)]
    result = study.block_mean(values, 1000, 3)
    assert result['n'] == 51 and result['day_blocks'] == 2
    assert result['ci95'] == [-3, 5]
    assert result == study.block_mean(values, 1000, 3)
    rows = [{'day': d, 'actual': 0, 'player_id': i, 'events': [str(i)],
             'predictions': {'espn': 10, 'form': 12, 'blend50': 11}} for i, d in enumerate(['a', 'b'])]
    assert study.summarize(rows, 100, 1)['paired_mae_delta_vs_espn']['form']['ci95'] == [2, 2]


def test_load_uses_saved_scoring_and_cutoff_and_never_reads_credentials(tmp_path):
    path = tmp_path/'evidence.sqlite3'
    with sqlite3.connect(path) as db:
        db.executescript('''CREATE TABLE free_agent_snapshots(account_id,season,captured_at,matchup_id,payload);
        CREATE TABLE breakout_forecasts(account_id,season,player_id,payload);
        CREATE TABLE breakout_games(account_id,season,player_id,event_id,payload);''')
        for stamp in (AT, UNTIL+study.timedelta(days=1)):
            db.execute('INSERT INTO free_agent_snapshots VALUES(?,?,?,?,?)', ('a',2027,stamp.isoformat(),2,json.dumps({'pool': []})))
            db.execute('INSERT INTO breakout_forecasts VALUES(?,?,?,?)', ('a',2027,1,json.dumps({'captured_at':stamp.isoformat(),'scoring':SCORING})))
        g = {'tipoff': '2026-10-31T22:00:00Z', 'observed_at': '2026-11-06T12:00:00Z'}
        db.execute('INSERT INTO breakout_games VALUES(?,?,?,?,?)', ('a',2027,1,'e',json.dumps(g)))
    before = path.read_bytes()
    with sqlite3.connect(f'{path.as_uri()}?mode=ro', uri=True) as db:
        data = study.load(db, 'a', 2027, UNTIL)
        assert len(data['captures']) == len(data['scoring']) == 1
        assert not data['lines']
        with pytest.raises(sqlite3.OperationalError):
            db.execute('DELETE FROM free_agent_snapshots')
    proc = subprocess.run([sys.executable, str(SPEC.origin), '--db', str(path), '--as-of', UNTIL.isoformat(), '--bootstrap', '100'], capture_output=True, text=True)
    assert proc.returncode == 0, proc.stderr
    assert json.loads(proc.stdout)['read_only'] is True
    assert before == path.read_bytes()



def test_pool_ranking_is_independent_of_outcomes_and_missing_projection_can_win():
    data = fixture()
    data['lines'][2] = [game(25, 60), game(27, 60), game(29, 60)]
    _, ranks, _ = study.replay(data, UNTIL)
    paired = next(r for r in ranks if r['cohort'] == 'paired')
    expanded = next(r for r in ranks if r['cohort'] == 'expanded')
    assert paired['top']['form'] == 1
    assert expanded['top'] == {'espn': 1, 'form': 2, 'blend50': 1}


def test_radar_replay_requires_saved_baseline_and_top_match():
    from test_free_agent_form import snapshot, real_slates, NOW
    from test_radar import card, SETTINGS
    saved = snapshot([card(1, 10, slot=0), card(2, 8)], [card(11, 12), card(12, 15)])
    saved['pickup_assessment'] = study.pickup_assessment.assess_pickups(
        saved['roster_review'], saved['available'], real_slates(), {'settings': saved['league_settings']}, NOW, saved['rules'],
        saved['pickup_assessment']['matchup_through'], saved['market'])
    lines = [{**game(20, 60), 'tip': NOW-study.timedelta(days=i), 'observed': NOW-study.timedelta(days=i)+study.timedelta(hours=3)} for i in (5, 4, 3)]
    data = {'scoring': [(NOW-study.timedelta(days=10), SCORING)],
            'schedules': [(NOW, {s['date']: [1, 2] for s in real_slates()})], 'lines': {11: lines}}
    result = study.radar_ranking(saved, data)
    assert result['status'] == 'ok' and result['changed']['form']
    saved['market']['baseline']['points'] += 1
    assert study.radar_ranking(saved, data)['status'] == 'blocked'
