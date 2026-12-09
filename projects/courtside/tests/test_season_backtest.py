"""Synthetic research fixtures; no live DB, ESPN or fitted private artifacts."""
import copy
import json
from pathlib import Path
import sqlite3

import pytest

from courtside import season_backtest as sb


SCORING = [{'stat_id': 0, 'points': 1}]


def artifact(season=2025, periods=range(1, 25)):
    players = []
    for team in (1, 2):
        for i in range(5):
            pid = team * 10 + i
            players.append({'id': pid, 'eligibleSlots': [0], 'injuryStatus': 'ACTIVE', 'stats': [
                {'seasonId': season, 'statSourceId': 0, 'statSplitTypeId': 5,
                 'scoringPeriodId': p, 'proTeamId': team, 'externalId': f'game-{p}',
                 'stats': {'42': 1, '28': 48, '0': pid + p % 5}}
                for p in periods]})
    return {'season': season, 'grade': 'after_the_fact', 'retrieved_at': '2026-11-02T00:00:00Z',
            'source': 'espn_player_period', 'players': players}


def load(tmp_path, a=None, name='raw.json'):
    a = a or artifact()
    p = tmp_path / name
    p.write_text(json.dumps(a))
    return sb.load_season(p, a['season'], SCORING)


def diagnostic_data(tmp_path):
    data = load(tmp_path)
    for key in ('T0', 'T1', 'T2', 'T3', 'T4'):
        data['tests'][key]['status'] = 'pass'
    return data


def test_empty_blocks_and_retrieval_metadata_never_change_observations_or_features(tmp_path):
    a = artifact()
    original = load(tmp_path, a)
    for p in a['players']:
        p.update(injuryStatus='OUT', eligibleSlots=[13], ownership={'percentOwned': 100})
        p['stats'].extend([{'seasonId': 2025, 'statSourceId': 0, 'statSplitTypeId': 5,
                            'scoringPeriodId': t, 'proTeamId': 999, 'externalId': 'wrong', 'stats': {}}
                           for t in (2, 8, 99)])
        p['stats'].append({'seasonId': 2025, 'statSourceId': 1, 'statSplitTypeId': 0,
                           'stats': {'0': 1000000}, 'appliedAverage': 1000000})
    changed = load(tmp_path, a, 'changed.json')
    assert changed['rows'] == original['rows'] and changed['tests'] == original['tests']
    prior = sb.prior_means(original)
    assert sb.features(changed, prior, 15, 7) == sb.features(original, prior, 15, 7)
    for data in (original, changed):
        for test in data['tests'].values():
            test['status'] = 'pass'
    assert sb.absence_diagnostic(changed, resamples=20) == sb.absence_diagnostic(original, resamples=20)


@pytest.mark.parametrize('window', [None, 7, 28])
def test_changing_or_deleting_future_rows_cannot_change_features(tmp_path, window):
    data = load(tmp_path)
    prior = sb.prior_means(data)
    expected = sb.features(data, prior, 14, window)
    changed = copy.deepcopy(data)
    changed['rows'] = [{**r, 'points': -999999, 'team': 999} if r['period'] >= 14 else r for r in data['rows']]
    assert sb.features(changed, prior, 14, window) == expected
    changed['rows'] = [r for r in data['rows'] if r['period'] < 14]
    assert sb.features(changed, prior, 14, window) == expected


def test_grade_and_wrong_season_refused(tmp_path):
    a = artifact()
    a['grade'] = 'verified_pregame'
    with pytest.raises(ValueError):
        load(tmp_path, a)
    p = tmp_path / 'wrong.json'
    p.write_text(json.dumps(artifact(2026)))
    with pytest.raises(ValueError):
        sb.load_season(p, 2025, SCORING)


def test_incomplete_boxes_and_missing_scoring_are_not_outcomes(tmp_path):
    a = artifact()
    for p in a['players'][:5]:
        p['stats'][11]['stats']['28'] = 10
    a['players'][6]['stats'][12]['stats'].pop('0')
    data = load(tmp_path, a)
    assert not any(r['team'] == 1 and r['period'] == 12 for r in data['rows'])
    assert not any(r['player'] == 21 and r['period'] == 13 for r in data['rows'])
    assert data['tests']['T2']['status'] == 'insufficient'
    assert data['tests']['T3']['status'] == 'insufficient'


def test_team_change_voids_same_horizon_for_all_predictions(tmp_path):
    data = load(tmp_path)
    prior = sb.prior_means(data)
    for r in data['rows']:
        if r['player'] == 10 and r['period'] >= 17:
            r['team'] = 2
    for window in sb.WINDOWS:
        rows, voided = sb.horizon_rows(data, prior, 15, '4w', window)
        assert voided == 1 and 10 not in {r['player'] for r in rows}


def test_d1_bracketing_minutes_and_empty_rows(tmp_path):
    data = diagnostic_data(tmp_path)
    # Keep complete team boxes by adding a sixth (played) player before removal.
    for r in list(data['played']):
        if r['player'] == 11:
            data['played'].append({**r, 'player': 15})
    data['played'] = [r for r in data['played'] if not (r['player'] == 10 and r['period'] in (13, 14))]
    report = sb.absence_diagnostic(data, resamples=20)
    assert report['status'] == 'pass' and report['inferred_absences'] == 2
    assert report['spell_distribution']['games']['counts'] == {2: 1}
    assert report['feeds_fit_or_default'] is False and 'not DNP or injury' in report['label']
    assert 'lower bound' in report['limitation']
    # No later played row: terminal absences cannot enter either numerator/denominator.
    terminal = copy.deepcopy(data)
    terminal['played'] = [r for r in terminal['played'] if not (r['player'] == 10 and r['period'] > 12)]
    assert sb.absence_diagnostic(terminal, resamples=20)['inferred_absences'] == 0
    low_role = copy.deepcopy(data)
    for r in low_role['played']:
        if r['player'] == 10 and r['period'] < 13:
            r['minutes'] = 14
    assert sb.absence_diagnostic(low_role, resamples=20)['inferred_absences'] == 0


def test_d1_incomplete_box_and_team_change_do_not_certify_absence(tmp_path):
    data = diagnostic_data(tmp_path)
    data['played'] = [r for r in data['played'] if not (r['player'] == 10 and r['period'] in (13, 14))]
    data['team_games'][1] = [(p, g, False if p in (13, 14) else c) for p, g, c in data['team_games'][1]]
    assert sb.absence_diagnostic(data, resamples=20)['inferred_absences'] == 0
    data['team_games'][1] = [(p, g, True) for p, g, _ in data['team_games'][1]]
    for r in data['played']:
        if r['player'] == 10 and r['period'] >= 15:
            r['team'] = 2
    assert sb.absence_diagnostic(data, resamples=20)['inferred_absences'] == 0


def test_fit_never_opens_heldout_and_rejects_heldout_in_training_slot(tmp_path, monkeypatch):
    fit_path, prior_path = tmp_path / 'fit.json', tmp_path / 'prior.json'
    fit_path.write_text(json.dumps(artifact(2025)))
    prior_path.write_text(json.dumps(artifact(2024)))
    actual = Path.read_bytes
    opened = []
    def guarded(path):
        opened.append(path)
        assert '2026' not in path.name
        return actual(path)
    monkeypatch.setattr(Path, 'read_bytes', guarded)
    fitted, _, _ = sb.fit(fit_path, prior_path, SCORING)
    assert opened == [fit_path, prior_path]
    assert fitted['noise'] is None  # Two-team synthetic fixture is insufficient.
    fit_path.write_text(json.dumps(artifact(2026)))
    with pytest.raises(ValueError):
        sb.fit(fit_path, prior_path, SCORING)


def test_positive_form_fit_and_holdout_keep_conditional_cohorts(tmp_path, monkeypatch):
    paths = {}
    for year in (2024, 2025, 2026):
        p = tmp_path / f'{year}.json'
        p.write_text(json.dumps(artifact(year, range(1, 70))))
        paths[year] = p
    monkeypatch.setattr(sb, 'usable', lambda data: True)
    monkeypatch.setattr(sb, 'cohort_tests', lambda *args: {
        'T5': sb.check(True, 'Synthetic sample'), 'T6': sb.check(True, 'Synthetic sample'), 'T8': sb.check(True, 'Synthetic sample')})
    monkeypatch.setattr(sb, 'absence_diagnostic', lambda *a, **k: pytest.fail('D1 entered a fit/evaluation'))
    fitted, training, _ = sb.fit(paths[2025], paths[2024], SCORING)
    assert all(fitted['form'].values())
    assert fitted['noise_online_player_games'] > 0
    frozen = sb.canonical(fitted)
    data = sb.load_season(paths[2026], 2026, SCORING)
    report = sb.evaluate(data, training, fitted, resamples=10)
    assert all(r['status'] == 'pass' for r in report['horizons'].values())
    assert report['horizons']['1w']['scores']['blend']['mae']['estimate'] is not None
    assert not report['promotion_eligible'] and report['preseason_gate'] == 'unverified_stop'
    assert sb.canonical(fitted) == frozen


def test_conditional_noise_uses_pre_cutoff_prediction_residuals():
    rows = [{'player': p, 'period': g + 1, 'cutoff': (g // 3) * 7 + 1,
             'mean': 10 + p / 10, 'residual': (-1 if g % 2 else 1) * (5 + p / 100)}
            for p in range(150) for g in range(30)]
    result = sb.fit_noise(rows)
    assert result['players'] == 150 and result['pairs'] > 0
    assert result['sd_scale'] > 0 and result['sd_power'] is not None
    assert sb.fit_noise(rows[:30]) is None


def test_d1_spells_break_at_unknown_boxes_and_ignore_off_days(tmp_path):
    data = diagnostic_data(tmp_path)
    data['played'] = [r for r in data['played'] if not (r['player'] == 10 and r['period'] in (13, 14, 15))]
    data['team_games'][1] = [(p, g, p != 14) for p, g, _ in data['team_games'][1]]
    report = sb.absence_diagnostic(data, resamples=10)
    assert report['spell_distribution']['games']['counts'] == {1: 2}
    data['team_games'][1] = [(p, g, True) for p, g, _ in data['team_games'][1] if p != 14]
    report = sb.absence_diagnostic(data, resamples=10)
    assert report['spell_distribution']['games']['counts'] == {2: 1}


def test_fetch_allowlist_single_attempt_even_after_failure(tmp_path):
    calls, waits = [], []
    def fetch(account, year):
        calls.append(year)
        if year == 2024:
            raise RuntimeError('server detail must not escape')
        return artifact(year)
    with pytest.raises(ValueError):
        sb.fetch_once(tmp_path, 2026, {}, fetcher=fetch, sleep=waits.append)
    assert sb.fetch_once(tmp_path, 2024, {}, fetcher=fetch, sleep=waits.append) == (None, 'failed')
    assert sb.fetch_once(tmp_path, 2024, {}, fetcher=fetch, sleep=waits.append) == (None, 'already_attempted')
    path, status = sb.fetch_once(tmp_path, 2025, {}, fetcher=fetch, sleep=waits.append)
    assert status == 'fetched'
    assert sb.fetch_once(tmp_path, 2025, {}, fetcher=fetch, sleep=waits.append)[1] == 'cached'
    assert calls == [2024, 2025] and all(20 <= n <= 60 for n in waits)
    assert path.stat().st_mode & 0o777 == 0o600
    assert tmp_path.stat().st_mode & 0o777 == 0o700
    assert 'server detail' not in (tmp_path / 'fetch-2024-failed.json').read_text()


def test_calendar_fallback_is_only_on_failed_check_and_single_request(tmp_path):
    a = artifact()
    p = tmp_path / 'raw.json'
    p.write_text(json.dumps(a))
    calls = []
    def schedule(year):
        calls.append(year)
        return {'games': [{'id': f'game-{day}', 'date': (sb.date.fromisoformat(sb.OPENERS[year]) + sb.timedelta(days=day - 1)).isoformat()}
                          for day in range(1, 25)]}
    data = sb.load_season(p, 2025, SCORING, calendar_dir=tmp_path / 'calendar', allow_calendar_fetch=True,
                          calendar_fetcher=schedule, sleep=lambda _: None)
    assert data['tests']['T4']['status'] == 'pass' and calls == [2025]
    again = sb.load_season(p, 2025, SCORING, calendar_dir=tmp_path / 'calendar', allow_calendar_fetch=True,
                           calendar_fetcher=schedule, sleep=lambda _: None)
    assert again['tests']['T4'] == data['tests']['T4'] and calls == [2025]
    assert not sb.verified_calendar(data, {'season': 2025, 'grade': 'after_the_fact', 'payload': {'games': [{'id': 'game-1', 'date': '1900-01-01'}]}})
    assert sb.calendar_once(tmp_path / 'none', 2024, enabled=False, fetcher=schedule) is None
    def failed(year):
        calls.append(year)
        raise RuntimeError('private detail')
    assert sb.calendar_once(tmp_path / 'failed', 2024, enabled=True, fetcher=failed, sleep=lambda _: None) is None
    assert sb.calendar_once(tmp_path / 'failed', 2024, enabled=True, fetcher=failed, sleep=lambda _: None) is None
    assert calls == [2025, 2024]


def test_look_reservations_are_append_only_and_count_spec_changes(tmp_path):
    p = tmp_path / 'looks.jsonl'
    for spec in ('a', 'a', 'b'):
        r = sb.append_event(p, {'event': 'look_started', 'spec_hash': spec})
    assert r['look_count'] == 3 and r['spec_look_count'] == 1
    assert len(p.read_text().splitlines()) == 3
    assert p.stat().st_mode & 0o777 == 0o600
    sb.private_write(tmp_path / 'fit.json', {'frozen': True})
    with pytest.raises(FileExistsError):
        sb.private_write(tmp_path / 'fit.json', {'frozen': False})


def test_player_cluster_ranges_do_not_treat_repeated_players_as_new_samples():
    single = [(1, 1, 0, 1), (2, 8, 10, 1)]
    repeated = single * 30
    assert sb.clustered_ratio(single, resamples=50)['player_cluster_90'] == sb.clustered_ratio(repeated, resamples=50)['player_cluster_90']


def test_command_missing_sources_uses_read_only_db_and_stdout_has_no_fit(tmp_path, monkeypatch, capsys):
    from courtside import cli
    from courtside.storage import SQLiteStore
    db_path = tmp_path / 'courtside.sqlite3'
    db = sqlite3.connect(db_path)
    db.execute('CREATE TABLE snapshots(kind,captured_at,payload)')
    db.execute('INSERT INTO snapshots VALUES(?,?,?)', ('espn-league-latest', 'now', json.dumps({'scoring_items': [{'statId': 0, 'points': 1}]})))
    db.commit(); db.close()
    before = db_path.read_bytes()
    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path))
    monkeypatch.setattr(SQLiteStore, '__init__', lambda *a, **k: pytest.fail('Writable source store constructed'))
    monkeypatch.setattr('urllib.request.urlopen', lambda *a, **k: pytest.fail('Unexpected network'))
    monkeypatch.setattr('sys.argv', ['courtside', 'season-backtest'])
    cli.main()
    report = json.loads(capsys.readouterr().out)
    assert set(report) == {'output', 'sufficiency', 'preseason_gate', 'fit', 'D1'}
    assert report['fit'] == 'insufficient' and report['preseason_gate'] == 'failed'
    assert db_path.read_bytes() == before
    out = Path(report['output'])
    assert all(p.stat().st_mode & 0o777 == 0o600 for p in out.iterdir())
    assert out.stat().st_mode & 0o777 == 0o700


@pytest.mark.parametrize('with_coverage', [False, True])
def test_run_freezes_fit_before_opening_heldout_and_counts_every_look(tmp_path, monkeypatch, with_coverage):
    db = sqlite3.connect(tmp_path / 'courtside.sqlite3')
    db.execute('CREATE TABLE snapshots(kind,captured_at,payload)')
    db.execute('INSERT INTO snapshots VALUES(?,?,?)', ('espn-league-latest', 'now', json.dumps({'scoring_items': [{'statId': 0, 'points': 1}]})))
    db.commit(); db.close()
    inputs = tmp_path / 'research' / 'season-v2-inputs'
    inputs.mkdir(parents=True)
    for year in (2024, 2025, 2026):
        (inputs / f'espn-{year}-player-response.json').write_text(json.dumps(artifact(year)))
    out = tmp_path / 'out'
    original = sb.load_season
    def guard(path, year, scoring, **options):
        assert options.get('coverage_summaries') == (tmp_path / 'summaries' if with_coverage else None)
        if year == 2026:
            assert (out / 'fit-2025.json').is_file()
            ledger = [json.loads(line) for line in (inputs / 'heldout-runs.jsonl').read_text().splitlines()]
            assert ledger[-1]['event'] == 'look_started'
        return original(path, year, scoring, **options)
    monkeypatch.setattr(sb, 'load_season', guard)
    for number in (1, 2):
        sb.run(root=tmp_path, out=out, resamples=10,
               coverage_summaries=tmp_path / 'summaries' if with_coverage else None)
        manifest = json.loads((out / 'manifest.json').read_text())
        assert manifest['look']['look_count'] == number
        assert manifest['look']['spec_look_count'] == number
        out = tmp_path / 'second'
    with pytest.raises(FileExistsError):
        sb.run(root=tmp_path, out=tmp_path / 'second', resamples=10)


def test_nested_output_inside_git_is_refused_before_writes(tmp_path):
    checkout = Path(__file__).resolve().parents[1]
    with pytest.raises(ValueError, match='outside git'):
        sb.run(root=tmp_path, out=checkout / '.venv' / 'uncreated-nested' / 'research-output')


def test_calendar_shared_reader_keeps_public_url_timeout_and_no_redirect(tmp_path, monkeypatch):
    import urllib.request
    from espn.espn_client import API_BASE
    calls = []
    class Opener:
        def open(self, *args, **kwargs):
            pytest.fail('Unexpected network')
    no_redirect_opener = Opener()
    def opener(handler):
        assert handler.redirect_request(None, None, None, None, None, None) is None
        return no_redirect_opener
    def public_json(url, *, timeout, opener):
        calls.append(url)
        assert timeout == 30 and opener == no_redirect_opener.open
        return {'proTeamSchedules': []}
    monkeypatch.setattr(urllib.request, 'build_opener', opener)
    monkeypatch.setattr('espn.reads.public_json', public_json)
    artifact = sb.calendar_once(tmp_path / 'calendar', 2025, enabled=True, sleep=lambda _: None)
    assert artifact['payload'] == {'proTeamSchedules': []}
    assert sb.calendar_once(tmp_path / 'calendar', 2025, enabled=True)['payload'] == artifact['payload']
    assert calls == [f'{API_BASE}/seasons/2025?view=proTeamSchedules']
