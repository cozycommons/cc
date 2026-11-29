"""Offline validation, persistence, privacy and read-time freshness contracts."""
import copy
import json
import sys
from datetime import datetime, timedelta, timezone

import pytest

from courtside import cli, scouting, trades
from courtside.storage import SQLiteStore

NOW = datetime(2026, 10, 25, 12, tzinfo=timezone.utc)


def note(pid=1):
    return {'player_id': pid, 'name': 'Fixture Player', 'researched_at': NOW.isoformat(),
            'verdict': 'neutral', 'role_change': 'unclear', 'injury_risk': 'low',
            'summary': 'Current role and health could not be verified.',
            'evidence': [{'source_type': 'official', 'title': 'Team report',
                          'url': 'https://www.nba.com/news/fixture', 'published': '2026-10-24',
                          'quote_or_paraphrase': 'A paraphrase, not a verified role promotion.'}]}


@pytest.fixture
def setup(tmp_path, monkeypatch):
    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path))
    monkeypatch.setattr('urllib.request.urlopen', lambda *a, **k: pytest.fail('No network allowed'))
    store = SQLiteStore()
    path = tmp_path / 'notes.json'
    yield store, path
    store.close()


def write(path, notes):
    path.write_text(json.dumps(notes))
    return path


def test_merge_replace_reopen_and_stale_without_deletion(setup):
    store, path = setup
    scouting.import_file(store, write(path, [note(1), note(2)]))
    updated = {**note(1), 'summary': 'Updated evidence.'}
    assert scouting.import_file(store, write(path, [updated])) == {'imported': 1}
    reopened = SQLiteStore(store.path)
    try:
        assert set(scouting.report(reopened, now=NOW)) == {'1', '2'}
        assert scouting.report(reopened, now=NOW)['1']['summary'] == 'Updated evidence.'
        assert scouting.report(reopened, now=NOW+timedelta(days=7))['1']['stale'] is False
        assert scouting.report(reopened, now=NOW+timedelta(days=7, microseconds=1))['1']['stale'] is True
        assert 'stale' not in reopened.get_preference('scouting')['1']
        assert scouting.report(reopened, player_ids=[], now=NOW) == {}
    finally:
        reopened.close()


@pytest.mark.parametrize('field,value', [
    ('player_id', True), ('player_id', 0), ('player_id', '1'), ('player_id', 1.5),
    ('name', ''), ('name', 'x'*121), ('summary', 'x'*241), ('summary', 'bad\ntext'),
    ('verdict', 'buy'), ('verdict', []), ('role_change', 'injury'), ('injury_risk', 'unknown'),
    ('researched_at', '2026-10-25'), ('researched_at', '2026-10-25T12:00:00'),
    ('researched_at', '2026-02-30T12:00:00Z'), ('evidence', {}), ('evidence', [note()['evidence'][0]]*21),
])
def test_invalid_note_import_is_atomic(setup, field, value):
    store, path = setup
    scouting.import_file(store, write(path, [note(1)]))
    original = store.get_preference('scouting')
    bad = {**note(3), field: value}
    with pytest.raises(ValueError):
        scouting.import_file(store, write(path, [note(2), bad]))
    assert store.get_preference('scouting') == original


@pytest.mark.parametrize('field,value', [
    ('source_type', 'reddit'), ('source_type', None), ('title', ''), ('title', 'x'*241),
    ('quote_or_paraphrase', 'x'*201), ('published', '2026-02-30'), ('published', '20261025'),
    ('url', 'http://example.com'), ('url', '//example.com'), ('url', 'javascript:alert(1)'),
    ('url', 'https://'), ('url', 'https://u:password@example.com'),
    ('url', 'https://example.com:abc'), ('url', 'https://example.com/white space'),
    ('url', 'https://example.com/\nheader'), ('url', 'https://example.com\\@evil.com'),
])
def test_invalid_evidence(setup, field, value):
    store, path = setup
    bad = note()
    bad['evidence'][0][field] = value
    with pytest.raises(ValueError):
        scouting.import_file(store, write(path, [bad]))
    assert store.get_preference('scouting') is None


def test_allowlists_duplicates_and_json_shape(setup):
    store, path = setup
    bad = note()
    for item in (bad, bad['evidence'][0]):
        item['extra'] = 'private'
        with pytest.raises(ValueError): scouting.import_file(store, write(path, [bad]))
        del item['extra']
    del bad['summary']
    with pytest.raises(ValueError): scouting.import_file(store, write(path, [bad]))
    for notes in ({'notes': [note()]}, [note(), note()], [None]):
        with pytest.raises(ValueError): scouting.import_file(store, write(path, notes))
    path.write_text('[{"player_id":1,"player_id":2}]')
    with pytest.raises(ValueError): scouting.import_file(store, path)
    path.write_text(' '*2_000_001)
    with pytest.raises(ValueError): scouting.import_file(store, path)
    valid = note()
    valid['evidence'][0]['published'] = None
    scouting.import_file(store, write(path, [valid]))


def test_cli_import_show_and_safe_failure(setup, monkeypatch, capsys):
    store, path = setup
    write(path, [note()])
    monkeypatch.setattr(sys, 'argv', ['courtside', 'scouting', 'import', str(path)])
    cli.main()
    assert json.loads(capsys.readouterr().out) == {'imported': 1}
    monkeypatch.setattr(sys, 'argv', ['courtside', 'scouting', 'show'])
    cli.main()
    output = json.loads(capsys.readouterr().out)
    assert output['1']['name'] == note()['name']
    assert type(output['1']['stale']) is bool
    path.write_text('SECRET_INVALID_JSON')
    monkeypatch.setattr(sys, 'argv', ['courtside', 'scouting', 'import', str(path)])
    with pytest.raises(SystemExit) as exc: cli.main()
    assert exc.value.code == 1
    output = capsys.readouterr()
    assert 'SECRET' not in output.out + output.err
    assert store.get_preference('scouting')['1'] == note()


def test_trade_response_limits_notes_to_present_players_and_does_not_mutate_saved_report(setup):
    store, path = setup
    store.db.execute("INSERT INTO accounts VALUES('fixture','fixture',1,2027,'unused')")
    store.db.commit()
    scouting.import_file(store, write(path, [note(pid) for pid in range(1, 8)]))
    assert trades.report(store, now=NOW)['scouting'] == {}
    saved = {'generated_at': NOW.isoformat(), 'player_lenses': [{'id': 1}],
             'trades': [{'give': [{'id': 2}], 'get': [{'id': 3}]}],
             'flagged_trades': [{'give': [{'id': 4}]}],
             'edge_trades': [{'get': [{'id': 5}]}], 'estimated': [{'id': 6}],
             'partners': [{'id': 7}]}
    original = copy.deepcopy(saved)
    store.set_preference('trades:fixture:2027', saved)
    response = trades.report(store, now=NOW+timedelta(days=8))
    assert set(response['scouting']) == {str(pid) for pid in range(1, 7)}
    assert all(n['stale'] for n in response['scouting'].values())
    assert store.get_preference('trades:fixture:2027') == original
    store.db.execute("UPDATE accounts SET season=2028")
    store.db.commit()
    assert trades.report(store, now=NOW)['scouting'] == {}
    store.db.execute('DELETE FROM accounts')
    store.db.commit()
    assert trades.report(store, now=NOW) == {}
