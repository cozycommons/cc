"""Synthetic coverage-only import: no fit, live stores, credentials or network."""
import json
from pathlib import Path
import sqlite3

import pytest
from courtside import season_coverage as sc
from courtside import season_backtest as sb

RULES = [{'stat_id': sid, 'points': 1} for sid in (11, 14, 16, 0, 6, 15, 17, 3, 13, 1, 2)]
LABELS = ['MIN', 'PTS', 'FG', '3PT', 'FT', 'REB', 'AST', 'TO', 'STL', 'BLK', 'OREB', 'DREB']
VALUES = ['48', '10', '4-8', '1-3', '1-2', '4', '3', '2', '1', '0', '1', '3']
STATS = {'28': 48, '42': 1, '0': 10, '13': 4, '14': 8, '17': 1, '18': 3, '15': 1,
         '16': 2, '6': 4, '3': 3, '11': 2, '2': 1, '1': 0, '4': 1, '5': 3}


def setup(tmp_path, season=2025, scoring=RULES):
    players, teams = [], []
    for team in (1, 2):
        athletes = []
        for i in range(5):
            pid = team * 10 + i
            athletes.append({'athlete': {'id': str(pid)}, 'didNotPlay': False, 'stats': list(VALUES)})
            if pid == 14:
                continue  # Explicitly absent from retained catalog, causing T2 failure.
            players.append({'id': pid, 'stats': [{'seasonId': season, 'statSourceId': 0,
                'statSplitTypeId': 5, 'scoringPeriodId': 1, 'proTeamId': team,
                'externalId': '123', 'stats': dict(STATS)}]})
        teams.append({'team': {'id': str(team)}, 'statistics': [{'labels': list(LABELS), 'athletes': athletes}]})
    artifact = {'season': season, 'grade': 'after_the_fact', 'retrieved_at': '2026-11-02T00:00:00Z',
                'source': 'espn_player_period', 'players': players}
    path = tmp_path / f'raw-{season}.json'
    path.write_text(json.dumps(artifact))
    payload = {'header': {'id': '123', 'competitions': [{'id': '123', 'status': {'type': {'completed': True}}}]},
               'boxscore': {'players': teams}}
    directory = tmp_path / f'summaries-{season}'
    directory.mkdir()
    data = sc.read_pool(path, season)
    cache(directory, data, payload)
    return path, artifact, payload, directory, data


def cache(directory, data, payload, game='123'):
    raw = json.dumps(payload).encode()
    stem = f'{data["season"]}-{game}'
    (directory / f'summary-{stem}.json').write_bytes(raw)
    claim = {'season': data['season'], 'game': game, 'url': sc.URL + game,
             'source_sha256': data['source']['sha256'], 'at': '2026-11-02T00:00:00Z', 'retry_allowed': False}
    (directory / f'claim-{stem}.json').write_text(json.dumps(claim))
    (directory / f'provenance-{stem}.json').write_text(json.dumps({**claim, 'summary_sha256': sc.sha(raw),
         'retrieved_at': '2026-11-02T00:01:00Z', 'grade': 'after_the_fact'}))


def test_exact_all_current_stat_mapping_and_separate_immutable_import(tmp_path):
    path, _, _, directory, data = setup(tmp_path)
    before = {p: p.read_bytes() for p in (path, *directory.iterdir())}
    result = sc.coverage_report(data, directory, RULES)
    assert result['T2']['before_complete'] == 1 and result['T2']['complete'] == 2
    assert result['T3']['status'] == 'pass' and result['conflicts'] == []
    assert len(result['overlaps']) == 9
    assert all(not r['scoring_mismatch_stat_ids'] and r['minutes_match'] for r in result['overlaps'])
    [row] = result['imported_rows']
    # Every one of the eleven cached current scoring IDs is tested against raw stats.
    assert set(result['supplemental_scoring']['stat_ids']) == {str(r['stat_id']) for r in RULES}
    assert all(sc.number(row['stats'][str(rule['stat_id'])]) == STATS[str(rule['stat_id'])] for rule in RULES)
    assert row['points'] == sum(STATS[str(r['stat_id'])] for r in RULES)
    assert row['source']['source'] == sc.SOURCE and row['source']['game'] == '123'
    assert row['source']['sha256'] == sc.sha((directory / 'summary-2025-123.json').read_bytes())
    assert row['source']['retrieved_at'] and row['retained_source_sha256'] == data['source']['sha256']
    assert all(p.read_bytes() == content for p, content in before.items())
    assert data['boxes']['123', 1].keys() == {10, 11, 12, 13}
    assert result['preseason_gate'] == 'unverified_stop' and not result['promotion_eligible']


@pytest.mark.parametrize('sid', [999, 0, 14])
def test_any_unmapped_or_missing_stat_makes_new_rows_completeness_only(tmp_path, sid):
    path, _, payload, directory, data = setup(tmp_path)
    rules = RULES + [{'stat_id': 999, 'points': 0}] if sid == 999 else RULES
    if sid != 999:
        label = 'PTS' if sid == 0 else 'FG'
        group = payload['boxscore']['players'][0]['statistics'][0]
        index = group['labels'].index(label)
        group['athletes'][-1]['stats'][index] = 'unknown'
        cache(directory, data, payload)
    result = sc.coverage_report(data, directory, rules)
    assert result['T2']['complete'] == 2
    assert result['supplemental_scoring']['status'] == 'insufficient'
    assert result['T3']['status'] == ('insufficient' if sid == 999 else 'pass')
    assert result['imported_rows'] and all(r['points'] is None and r['completeness_only']
        and not r['scoring_eligible'] for r in result['imported_rows'])
    # Existing E1/E2 data loaders have no automatic coverage/report consumer.
    original = sb.load_season(path, 2025, rules)
    assert 14 not in {r['player'] for r in original['played'] + original['rows']}
    assert not any(r['team'] == 1 for r in original['rows'])


@pytest.mark.parametrize('kind', ['minutes', 'scoring', 'missing', 'in_pool'])
def test_conflicts_reported_without_overriding_retained_sources(tmp_path, kind):
    path, artifact, payload, directory, data = setup(tmp_path)
    if kind == 'in_pool':
        artifact['players'].append({'id': 14, 'stats': [{'seasonId': 2025, 'statSourceId': 0,
            'statSplitTypeId': 5, 'scoringPeriodId': 1, 'proTeamId': 1, 'externalId': '123', 'stats': {}}]})
        path.write_text(json.dumps(artifact))
        data = sc.read_pool(path, 2025)
    else:
        group = payload['boxscore']['players'][1]['statistics'][0]
        if kind == 'minutes': group['athletes'][0]['stats'][0] = '48:01'
        if kind == 'scoring': group['athletes'][0]['stats'][1] = '11'
        if kind == 'missing': group['athletes'][0]['didNotPlay'] = True
    cache(directory, data, payload)
    result = sc.coverage_report(data, directory, RULES)
    assert result['conflicts'] and not result['imported_rows']
    assert result['T2']['complete'] == 1
    assert data == sc.read_pool(path, 2025)


def test_empty_rows_metadata_and_dnp_never_establish_played_or_absence(tmp_path):
    path, artifact, payload, directory, data = setup(tmp_path)
    baseline = sc.coverage_report(data, directory, RULES)
    for player in artifact['players']:
        player.update(injuryStatus='OUT', eligibleSlots=[13], ownership={'percentOwned': 100})
        player['stats'].extend([{'seasonId': 2025, 'statSourceId': 0, 'statSplitTypeId': 5,
             'scoringPeriodId': 99, 'proTeamId': 999, 'externalId': 'empty', 'stats': stats}
             for stats in ({}, {'42': 0})])
    path.write_text(json.dumps(artifact)); changed = sc.read_pool(path, 2025)
    assert changed['boxes'] == data['boxes'] and sc.affected(changed) == ['123']
    # Zero minutes corroborate an explicit retained GP>0 only; they create no new row.
    group = payload['boxscore']['players'][0]['statistics'][0]
    group['athletes'].append({'athlete': {'id': '9999'}, 'didNotPlay': False, 'stats': ['0'] + VALUES[1:]})
    group['athletes'].append({'athlete': {'id': '8888'}, 'didNotPlay': True, 'stats': []})
    cache(directory, changed, payload)
    result = sc.coverage_report(changed, directory, RULES)
    assert [r['player'] for r in result['imported_rows']] == [14]
    assert baseline['T2'] == result['T2']


def test_no_minute_rounding_tolerance_or_T2_relaxation(tmp_path):
    assert sc.minutes('1:30') == sc.minutes('1.5')
    assert sc.minutes('48:01') != sc.minutes('48')
    rows = {n: {'minutes': sc.number('46.999')} for n in range(5)}
    assert not sc.complete(rows)
    rows = {n: {'minutes': sc.number('60')} for n in range(4)}
    assert not sc.complete(rows)
    _, _, payload, directory, data = setup(tmp_path)
    for r in payload['boxscore']['players'][1]['statistics'][0]['athletes']:
        r['stats'][0] = '46.9'
    cache(directory, data, payload)
    result = sc.coverage_report(data, directory, RULES)
    assert result['conflicts'][0]['kind'] == 'summary_incomplete'


@pytest.mark.parametrize('mutation', ['identity', 'final', 'team', 'raw_hash', 'source_hash', 'claim'])
def test_provenance_identity_final_and_scope_fail_closed(tmp_path, mutation):
    _, _, payload, directory, data = setup(tmp_path)
    if mutation == 'identity': payload['header']['id'] = 'wrong'
    if mutation == 'final': payload['header']['competitions'][0]['status']['type']['completed'] = False
    if mutation == 'team': payload['boxscore']['players'][0]['team']['id'] = '3'
    cache(directory, data, payload)
    if mutation in ('identity', 'final', 'team'):
        result = sc.coverage_report(data, directory, RULES)
        assert not result['imported_rows'] and result['conflicts']
    else:
        path = directory / ('claim-2025-123.json' if mutation == 'claim' else 'provenance-2025-123.json')
        meta = json.loads(path.read_bytes())
        meta[{'raw_hash': 'summary_sha256', 'source_hash': 'source_sha256', 'claim': 'retry_allowed'}[mutation]] = 'wrong'
        path.write_text(json.dumps(meta))
        with pytest.raises(ValueError): sc.coverage_report(data, directory, RULES)
    with pytest.raises(ValueError): sc.cached_summary(directory, data, 'unapproved')
    with pytest.raises(ValueError): sc.cached_summary(directory, {**data, 'season': 2024}, '123')


def test_offline_cli_no_network_live_writes_fit_heldout_look_or_source_changes(tmp_path, monkeypatch, capsys):
    from courtside import cli
    from courtside.storage import SQLiteStore
    root = tmp_path / 'data'; root.mkdir()
    summaries = tmp_path / 'summaries'
    for year in (2024, 2025, 2026):
        folder = root / 'research' / ('learned-parameters-2026-11-01' if year == 2026 else 'season-v2-inputs')
        folder.mkdir(parents=True, exist_ok=True)
        fixture = tmp_path / str(year); fixture.mkdir()
        path, artifact, _, directory, _ = setup(fixture, year)
        # 2024 is complete and needs no public summaries.
        if year == 2024:
            artifact['players'].append({'id': 14, 'stats': [dict(artifact['players'][0]['stats'][0], stats=dict(STATS))]})
            path.write_text(json.dumps(artifact))
        (folder / f'espn-{year}-player-response.json').write_bytes(path.read_bytes())
        if year != 2024:
            summaries.mkdir(exist_ok=True)
            for p in directory.iterdir(): (summaries / p.name).write_bytes(p.read_bytes())
    ledger = root / 'research/season-v2-inputs/heldout-runs.jsonl'
    ledger.write_text('{"event":"look_started","look_count":1}\n{"event":"look_finished"}\n')
    dbpath = root / 'courtside.sqlite3'
    db = sqlite3.connect(dbpath)
    db.execute('CREATE TABLE snapshots(kind,captured_at,payload)')
    db.execute('INSERT INTO snapshots VALUES(?,?,?)', ('espn-league-latest', 'now', json.dumps({
        'scoring_items': [{'statId': r['stat_id'], 'points': r['points']} for r in RULES]})))
    db.commit(); db.close()
    before = {p: p.read_bytes() for p in root.rglob('*') if p.is_file()}
    def forbidden(*a, **k): pytest.fail('Unauthorized work from coverage path')
    monkeypatch.setattr(SQLiteStore, '__init__', forbidden)
    for name in ('run', 'fit', 'evaluate', 'append_event', 'fetch_once', 'calendar_once'):
        monkeypatch.setattr(sb, name, forbidden)
    monkeypatch.setattr('urllib.request.urlopen', forbidden)
    monkeypatch.setattr('urllib.request.OpenerDirector.open', forbidden)
    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(root))
    out = tmp_path / 'output'
    monkeypatch.setattr('sys.argv', ['courtside', 'season-coverage', '--summaries', str(summaries), '--out', str(out)])
    cli.main(); stdout = json.loads(capsys.readouterr().out)
    assert stdout == {'output': str(out), 'preseason_gate': 'unverified_stop', 'fit_or_evaluation': 'not_run'}
    assert all(p.read_bytes() == raw for p, raw in before.items())
    assert out.stat().st_mode & 0o777 == 0o700
    assert all(p.stat().st_mode & 0o777 == 0o600 for p in out.iterdir())
    assert not any('fit' in p.name or 'heldout' in p.name for p in out.iterdir())
    with pytest.raises(FileExistsError): sc.report(root=root, summaries=summaries, out=out)
    with pytest.raises(ValueError): sc.report(root=root, summaries=summaries, out=Path(__file__).parent / 'forbidden')


def test_unknown_summary_minutes_are_reported_and_never_inferred_played(tmp_path):
    _, _, payload, directory, data = setup(tmp_path)
    group = payload['boxscore']['players'][0]['statistics'][0]
    group['athletes'].append({'athlete': {'id': '9999'}, 'didNotPlay': False, 'stats': ['--'] + VALUES[1:]})
    cache(directory, data, payload)
    result = sc.coverage_report(data, directory, RULES)
    assert result['unresolved_summary_rows'] == [{'game': '123', 'team': 1, 'player': 9999, 'kind': 'unknown_minutes'}]
    assert result['T2']['complete'] == 2 and [r['player'] for r in result['imported_rows']] == [14]
    # If that same unreadable row is a retained played athlete, it conflicts.
    group['athletes'][0]['stats'][0] = '--'
    cache(directory, data, payload)
    result = sc.coverage_report(data, directory, RULES)
    assert not result['imported_rows'] and any(r['kind'] == 'played_minutes_conflict' for r in result['conflicts'])


def test_public_fetch_exact_scope_one_request_private_claim_and_no_retry(tmp_path):
    _, _, payload, _, data = setup(tmp_path)
    directory = tmp_path / 'fetched'
    calls, waits = [], []
    def transport(url):
        assert (directory / 'claim-2025-123.json').exists()
        calls.append(url)
        return json.dumps(payload).encode()
    for other in ('456', '123?secret=bad'):
        with pytest.raises(ValueError): sc.fetch_summary_once(directory, data, other, transport=transport, sleep=waits.append)
    with pytest.raises(ValueError): sc.fetch_summary_once(directory, {**data, 'season': 2024}, '123', transport=transport)
    path, status = sc.fetch_summary_once(directory, data, '123', transport=transport, sleep=waits.append)
    assert status == 'fetched' and path.read_bytes() == json.dumps(payload).encode()
    assert sc.fetch_summary_once(directory, data, '123', transport=transport)[1] == 'cached'
    assert calls == [sc.URL + '123'] and len(waits) == 1 and 20 <= waits[0] <= 60
    assert directory.stat().st_mode & 0o777 == 0o700
    assert all(p.stat().st_mode & 0o777 == 0o600 for p in directory.iterdir())
    failed = tmp_path / 'failed'
    def failure(url):
        calls.append(url)
        raise RuntimeError('Do not reveal server exceptions')
    assert sc.fetch_summary_once(failed, data, '123', transport=failure, sleep=lambda _: None) == (None, 'failed')
    assert sc.fetch_summary_once(failed, data, '123', transport=failure) == (None, 'already_attempted')
    assert calls == [sc.URL + '123'] * 2
    assert 'Do not reveal' not in (failed / 'failure-2025-123.json').read_text()
    interrupted = tmp_path / 'interrupted'; interrupted.mkdir()
    (interrupted / 'claim-2025-123.json').write_text('{}')
    assert sc.fetch_summary_once(interrupted, data, '123', transport=failure) == (None, 'already_attempted')


def test_public_reader_preserves_timeout_no_redirect_and_retained_hash(tmp_path, monkeypatch):
    _, _, payload, _, data = setup(tmp_path)
    import urllib.request
    calls = []
    class Opener:
        def open(self, *args, **kwargs):
            pytest.fail('Unexpected network')
    no_redirect_opener = Opener()
    def opener(handler):
        assert handler.redirect_request(None, None, None, None, None, None) is None
        return no_redirect_opener
    exact_bytes = b'\n ' + json.dumps(payload).encode() + b'\n'
    def public_bytes(url, *, timeout, opener):
        calls.append(url)
        assert timeout == 30 and opener == no_redirect_opener.open
        return exact_bytes
    monkeypatch.setattr(urllib.request, 'build_opener', opener)
    monkeypatch.setattr('espn.reads.public_bytes', public_bytes)
    directory = tmp_path / 'real-transport'
    path, status = sc.fetch_summary_once(directory, data, '123', sleep=lambda _: None)
    assert status == 'fetched' and path.read_bytes() == exact_bytes
    raw, provenance = sc.cached_summary(directory, data, '123')
    assert provenance['sha256'] == sc.sha(raw)
    assert calls == [sc.URL + '123']


def test_opt_in_backtest_overlay_keeps_complete_only_rows_out_of_points(tmp_path):
    path, _, _, directory, _ = setup(tmp_path)
    original = sb.load_season(path, 2025, RULES)
    assert original['tests']['T2']['complete_boxes'] == 1
    patched = sb.load_season(path, 2025, RULES, coverage_summaries=directory)
    assert patched['tests']['T2']['complete_boxes'] == 2
    assert patched['tests']['T3']['status'] == 'pass'
    assert 14 in {r['player'] for r in patched['rows']}
    assert next(r for r in patched['rows'] if r['player'] == 14)['source']['source'] == sc.SOURCE
    rules = RULES + [{'stat_id': 999, 'points': 1}]
    complete_only = sb.load_season(path, 2025, rules, coverage_summaries=directory)
    assert complete_only['tests']['T2']['complete_boxes'] == 2
    assert complete_only['tests']['T3']['status'] == 'insufficient'
    assert complete_only['coverage']['supplemental_scoring']['status'] == 'insufficient'
    assert next(r for r in complete_only['coverage']['completeness_only_rows'] if r['player'] == 14)['points'] is None
    assert not any(r['player'] == 14 for r in complete_only['played'])
    assert not any(r['player'] == 14 for r in complete_only['rows'])
    assert not sb.usable(complete_only)
    assert sb.load_season(path, 2025, RULES) == original  # Default remains original-only.


def test_conflicting_new_player_day_quarantines_both_games(tmp_path):
    path, artifact, payload, directory, _ = setup(tmp_path)
    # Two source games on the same period; never invent which new player row wins.
    for player in artifact['players']:
        player['stats'].append(dict(player['stats'][0], externalId='456'))
    path.write_text(json.dumps(artifact))
    data = sc.read_pool(path, 2025)
    cache(directory, data, payload)
    other = json.loads(json.dumps(payload))
    other['header']['id'] = '456'; other['header']['competitions'][0]['id'] = '456'
    raw = json.dumps(other).encode()
    (directory / 'summary-2025-456.json').write_bytes(raw)
    claim = {'season': 2025, 'game': '456', 'url': sc.URL + '456', 'at': '2026-11-02T00:00:00Z',
             'retry_allowed': False, 'source_sha256': data['source']['sha256']}
    (directory / 'claim-2025-456.json').write_text(json.dumps(claim))
    (directory / 'provenance-2025-456.json').write_text(json.dumps({**claim, 'grade': 'after_the_fact',
         'retrieved_at': '2026-11-02T00:01:00Z', 'summary_sha256': sc.sha(raw)}))
    result = sc.coverage_report(data, directory, RULES)
    assert not result['imported_rows'] and result['T2']['complete'] == 2
    assert {'kind': 'conflicting_summary_player_day', 'player': 14, 'period': 1,
            'games': ['123', '456']} in result['conflicts']


def completeness_only_season(tmp_path, season=2025):
    path, artifact, payload, directory, _ = setup(tmp_path, season)
    for player in artifact['players']:
        template = player['stats'][0]
        player['stats'] = [dict(template, scoringPeriodId=p, externalId=str(122 + p)) for p in range(1, 43)]
    path.write_text(json.dumps(artifact))
    pool = sc.read_pool(path, season)
    for period in range(1, 43):
        summary = json.loads(json.dumps(payload))
        game = str(122 + period)
        summary['header']['id'] = game
        summary['header']['competitions'][0]['id'] = game
        if period == 1:
            # Only the new athlete lacks a mapped stat. Every raw row remains
            # fully scored, while the global supplemental gate fails all imports.
            summary['boxscore']['players'][0]['statistics'][0]['athletes'][-1]['stats'][1] = '--'
        cache(directory, pool, summary, game)
    return path, artifact, directory, sb.load_season(path, season, RULES, coverage_summaries=directory)


@pytest.mark.parametrize('season', [2025, 2026])
def test_completeness_only_repairs_T2_without_entering_features_cohorts_outcomes_or_priors(tmp_path, season):
    path, _, _, data = completeness_only_season(tmp_path, season)
    original = sb.load_season(path, season, RULES)
    assert original['tests']['T2']['complete_boxes'] == 42
    assert data['tests']['T2']['complete_boxes'] == 84
    assert data['tests']['T3']['status'] == 'pass'
    assert data['tests']['T3']['excluded_scoring_rows'] == 0
    gate = data['coverage']['supplemental_scoring']
    assert gate['status'] == 'insufficient' and gate['reasons']
    coverage_rows = data['coverage']['completeness_only_rows']
    assert len(coverage_rows) == 42 and all(r['player'] == 14 and r['points'] is None for r in coverage_rows)
    assert all(r['player'] != 14 for r in data['played'] + data['rows'])
    prior = sb.prior_means(data)
    # In particular, these 2025 supplemental observations cannot become a 2026 prior.
    assert 14 not in prior and len(prior) == 9
    assert all(r['n'] == 42 for r in prior.values())
    with_prior = {**prior, 14: {'mean': 100, 'n': 42}}
    features = sb.features(data, with_prior, 22)
    assert len(features) == 9 and 14 not in features
    assert all(r['played_before'] == 21 for r in features.values())
    assert sb.cohort_tests(data)['T6']['players'] == 9
    assert sb.cohort_tests(data, with_prior)['T6']['players'] == 9
    outcomes, _ = sb.horizon_rows(data, with_prior, 22, '4w')
    assert len(outcomes) == 9 and all(r['player'] != 14 for r in outcomes)
    assert all(o['player'] != 14 and o['points'] is not None for r in outcomes for o in r['outcomes'])


def test_completeness_only_never_creates_D1_role_brackets_or_spells(tmp_path):
    import copy
    _, _, _, data = completeness_only_season(tmp_path)
    # Satisfy unrelated schedule gates on this two-team synthetic fixture.
    for key in ('T0', 'T1', 'T3', 'T4'):
        data['tests'][key]['status'] = 'pass'
    coverage_rows = data['coverage']['completeness_only_rows']
    data['coverage']['completeness_only_rows'] = [r for r in coverage_rows if r['period'] != 20]
    report = sb.absence_diagnostic(data, resamples=10)
    assert report['status'] == 'pass' and report['inferred_absences'] == 0
    assert report['spells'] == 0
    # Positive control: if this were trusted played history, its long-minute
    # brackets around period20 would create a spell. Coverage metadata cannot.
    trusted = copy.deepcopy(data)
    trusted['played'].extend(dict(r, completeness_only=False) for r in data['coverage']['completeness_only_rows'])
    assert sb.absence_diagnostic(trusted, resamples=10)['inferred_absences'] == 1


def test_synthetic_E2_residual_pipeline_never_receives_completeness_only_rows(tmp_path, monkeypatch):
    path, artifact, directory, _ = completeness_only_season(tmp_path)
    prior = json.loads(json.dumps(artifact))
    prior['season'] = 2024
    prior['players'].append(dict(prior['players'][0], id=14))
    for p in prior['players']:
        for block in p['stats']:
            block['seasonId'] = 2024
    prior_path = tmp_path / 'prior-2024.json'
    prior_path.write_text(json.dumps(prior))
    monkeypatch.setattr(sb, 'usable', lambda data: True)
    monkeypatch.setattr(sb, 'cohort_tests', lambda *args: {
        key: sb.check(True, 'Synthetic E2 pipeline fixture') for key in ('T5', 'T6', 'T8')})
    residuals = []
    def inspect_noise(rows):
        residuals.extend(rows)
        return None
    monkeypatch.setattr(sb, 'fit_noise', inspect_noise)
    # Only synthetic temp files enter this test; no actual historical fit runs.
    sb.fit(path, prior_path, RULES, coverage_summaries=directory)
    assert residuals and all(r['player'] != 14 and r['points'] is not None for r in residuals)
