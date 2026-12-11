import json
import stat
import io
import traceback
import urllib.error
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from threading import Thread
from types import SimpleNamespace

import pytest

from courtside import cli, publish, season, simulation
from courtside.storage import SQLiteStore


PRIVATE = ['Secret Player Zed', 'Bench Private', 'IR Private', 'league-private-92',
           'account-private-81', 'swid-private-73', 's2-private-64', 'cookie-private-55', '/private/edge.db', 'https://mystique-api.fantasy.espn.com/private-upload-sentinel.png',
           'PrivateSurnameSentinel', 'private-email@example.invalid', 'member-private-36']


@pytest.fixture
def saved(tmp_path, monkeypatch):
    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path/'data'))
    def forbidden(*args, **kwargs): pytest.fail('Publishing must only read the saved report')
    monkeypatch.setattr('urllib.request.urlopen', forbidden)
    monkeypatch.setattr(simulation, 'capture', forbidden)
    monkeypatch.setattr(simulation, 'run_once', forbidden)
    private = {'players':[{'id':91827364,'name':PRIVATE[0]}], 'league_id':PRIVATE[3],
               'account_id':PRIVATE[4], 'swid':PRIVATE[5], 'espn_s2':PRIVATE[6], 'cookies':PRIVATE[7],
               'swings':[{'private_swing_sentinel':'never_publish_swings'}],
               'decision_value':{'private_decision_sentinel':'never_publish_decisions'},
               'path':PRIVATE[8], 'lineup':{'bench':PRIVATE[1], 'IR':PRIVATE[2], 'left_out':PRIVATE[0]},
               'estimated':[PRIVATE[0]], 'lab':PRIVATE[0], 'radar':PRIVATE[0], 'breakouts':PRIVATE[0],
               'lastName':PRIVATE[10], 'email':PRIVATE[11], 'primaryOwner':PRIVATE[12],
               'owners':[PRIVATE[12]], 'members':[{'id':PRIVATE[12], 'firstName':'Jordan',
                                               'lastName':PRIVATE[10], 'displayName':PRIVATE[11]}]}
    entry = {**private, 'home':{'id':8675309001,'name':'Happy Hoop Home Club','abbrev':'HHC', **private},
             'away':{'id':8675309002,'name':'Away Aces','abbrev':'AA', **private}, 'ours':True,
             'scores':[3,12], 'projected_totals':[150,140], 'chance':62.5, 'low':55, 'high':70,
             'margin_80':[-20,40], 'trials':20000,
             'history':[{'date':'2026-10-21','actual':[-2,None], **private},
                        {'date':'2026-10-22','actual':[0,12]}, {'date':'2026-10-23','actual':[3,None]}],
             'days':[{'date':d,'expected':[30,20],'games':[1,1], **private}
                     for d in ('2026-10-22','2026-10-23','2026-10-24')]}
    for day in entry['history']:
        day['players'] = [[{'id':3202,'name':'Kevin Durant','points':0, **{k:v for k,v in private.items() if k != 'players'}}],
                          [{'id':2544,'name':'LeBron James','points':None}]]
    entry['home']['logo'] = 'https://g.espncdn.com/logo.svg'
    entry['away']['logo'] = 'https://mystique-api.fantasy.espn.com/private-upload-sentinel.png'
    entry['home']['manager_first'] = '  Jordan  '
    entry['away']['manager_first'] = 'Anne-Marie'
    failed = {**deepcopy(entry), 'error':PRIVATE[0] + PRIVATE[8]}
    report = {**private, 'season':2027, 'captured_at':datetime.now(timezone.utc).isoformat(),
              'date':'2026-10-23', 'matchup_start':'2026-10-20', 'through':'2026-10-25', 'matchup_id':7, 'league':[entry,failed]}
    store = SQLiteStore()
    store.save_account({'id':PRIVATE[4], 'season':2027, 'league_id':92,
                        'swid':PRIVATE[5], 'espn_s2':PRIVATE[6]})
    store.set_preference(f'simulation:{PRIVATE[4]}', report)
    for table in ('season_replays', 'free_agent_snapshots'):
        store.db.execute(f'INSERT INTO {table} VALUES(?,?,?,?,?,?,?)',
                         (PRIVATE[4], 2027, '2026-10-23', '2026-10-23', 7, PRIVATE[0], json.dumps(private)))
    store.db.commit()
    monkeypatch.setattr(store, 'get_account', forbidden)
    yield store, report, tmp_path/'public.json'
    store.close()


def test_private_v2_odds_never_reach_the_public_snapshot(saved):
    store,report,out = saved
    baseline = publish.publish(store,out)
    report = deepcopy(report)
    for entry in report['league']:
        entry['v2'] = {'version':'scenario-v2','chance':88.8,'projected_totals':[7777,6666],'estimated':[PRIVATE[0]],
                       'days':[{'date':'2026-10-23','expected':[5555,4444],'state':'projected','games':[9,9]}]}
    report['spread_shadow'] = {'chance': 99.123, 'label': 'SPREAD_PRIVATE_SENTINEL'}
    for entry in report['league']:
        entry['v2']['spread_shadow'] = report['spread_shadow']
    report['league_v2_captures'] = {'x':[{'captured_at':report['captured_at'],'chance':88.8}]}
    store.set_preference(f'simulation:{PRIVATE[4]}',report)
    result = publish.publish(store,out)
    assert {k:v for k,v in result.items() if k!='generated_at'} == {k:v for k,v in baseline.items() if k!='generated_at'}
    text = out.read_text()
    assert not any(value in text for value in ('scenario-v2','88.8','7777','5555','never_publish_swings','never_publish_decisions','SPREAD_PRIVATE_SENTINEL','99.123'))


def test_season_research_files_cannot_change_public_bytes(saved, monkeypatch):
    from courtside import season_backtest
    store, report, out = saved
    class FrozenDateTime(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime.fromisoformat(report['captured_at'])
    monkeypatch.setattr(publish, 'datetime', FrozenDateTime)
    publish.publish(store, out)
    baseline = out.read_bytes()
    research = Path(store.path).parent / 'research' / 'season-v2-inputs'
    research.mkdir(parents=True)
    (research / 'fit-2025.json').write_text('{"private_parameter_sentinel":"NEVER_PUBLISH_SEASON_RESEARCH"}')
    coverage = research.parent / 'season-v2-coverage-private'
    coverage.mkdir()
    (coverage / 'coverage-2026.json').write_text('{"source":"NEVER_PUBLISH_COVERAGE","imported_rows":[{"points":12345}]}')
    from courtside import season_coverage
    monkeypatch.setattr(season_coverage, 'report', lambda **kw: pytest.fail('Publish must not consume coverage research'))
    monkeypatch.setattr(season_backtest, 'run', lambda **kw: pytest.fail('Publish must not consume historical research'))
    publish.publish(store, out)
    assert out.read_bytes() == baseline
    assert b'NEVER_PUBLISH_SEASON_RESEARCH' not in baseline
    assert b'NEVER_PUBLISH_COVERAGE' not in baseline


def test_publish_allowlist_shape_sentinels_and_day_merge(saved):
    store,report,out = saved
    before = deepcopy(report)
    changes = store.db.total_changes
    result = publish.publish(store,out)
    assert json.loads(out.read_text()) == result
    assert stat.S_IMODE(out.stat().st_mode) == 0o644
    assert set(result) == {'version','generated_at','captured_at','matchup','label','names','teams','matchups'}
    assert set(result['matchup']) == {'id','ends'}
    assert result['version'] == 'public-v2' and result['names'] == 'abbrev'
    assert result['label'] == 'Uncalibrated model estimates, not betting odds'
    good,failed = result['matchups']
    assert set(good) == {'home','away','scores','projected_totals','chance','range','margin_80','days','odds_history'}
    assert set(failed) == {'home','away','unavailable'} and failed['unavailable'] is True
    for row in result['matchups']:
        assert row['home'] == 8675309001 and row['away'] == 8675309002
    assert all(set(t) == {'id','name','abbrev','logo'} for t in result['teams'])
    assert good['range'] == [55,70] and good['chance'] == 62.5
    for day in good['days']:
        assert set(day) == {'date','state','actual','expected','games'} | ({'players'} if day['state'] != 'projected' else set())
    assert [d['state'] for d in good['days']] == ['final','final','live','projected']
    assert [d['actual'] for d in good['days']] == [[-2,None],[0,12],[3,None],None]
    assert good['days'][0]['expected'] == good['days'][0]['games'] == [None,None]
    assert good['days'][1]['expected'] == [30,20]
    assert good['odds_history'] == []
    assert not any(value in out.read_text() for value in PRIVATE)
    assert report == before
    assert store.db.total_changes == changes


@pytest.mark.parametrize('mode,expected', [('real','Happy Hoop Home Club'),('abbrev','HHC'),('initials','HHH')])
def test_publish_name_modes(saved, mode, expected):
    store,report,out = saved
    result = publish.publish(store,out,names=mode)
    assert result['names'] == mode and result['teams'][0]['name'] == expected


@pytest.mark.parametrize('missing_abbrev', ['', None])
def test_publish_missing_abbrev_uses_initials(saved, missing_abbrev):
    store,report,out = saved
    if missing_abbrev is None: del report['league'][0]['home']['abbrev']
    else: report['league'][0]['home']['abbrev'] = missing_abbrev
    store.set_preference(f'simulation:{PRIVATE[4]}',report)
    assert publish.publish(store,out)['teams'][0]['name'] == 'HHH'


@pytest.mark.parametrize('problem', ['stale','refresh_error','no_league'])
def test_publish_cli_refuses_stale_or_missing_league_and_allows_override(saved, monkeypatch, capsys, problem):
    store,report,out = saved
    if problem == 'stale': report['captured_at'] = '2020-01-01T00:00:00+00:00'
    elif problem == 'no_league': del report['league']
    else: store.set_preference(f'simulation_status:{PRIVATE[4]}:2027',{'error':PRIVATE[7]})
    store.set_preference(f'simulation:{PRIVATE[4]}',report)
    monkeypatch.setattr(cli, 'SQLiteStore', lambda: store)
    monkeypatch.setattr(store, 'close', lambda: None)
    argv = ['courtside','publish','--out',str(out)]
    monkeypatch.setattr('sys.argv', argv)
    with pytest.raises(SystemExit) as error: cli.main()
    assert error.value.code == 1 and not out.exists()
    failure = capsys.readouterr()
    assert not failure.out and not any(value in failure.err for value in PRIVATE)
    monkeypatch.setattr('sys.argv', [*argv,'--allow-stale','--names','initials'])
    assert cli.main() == 0
    lines = capsys.readouterr().out.splitlines()
    assert len(lines) == 1
    assert json.loads(lines[0]) == {'version':'public-v2','captured_at':report['captured_at'],
                                   'matchups':len(report.get('league',[])), 'names':'initials'}


def test_publish_odds_history_uses_last_capture_per_los_angeles_date(saved, monkeypatch):
    store,report,out = saved
    rows = [{'captured_at':stamp,'chance':chance,'players':PRIVATE[0]} for stamp,chance in [
        ('2026-10-24T07:01:00Z',70), ('2026-10-23T23:00:00Z',40),
        ('2026-10-24T06:59:00Z',60), ('2026-10-23T01:00:00Z',30),
        ('2026-10-23T23:30:00-07:00',50)]]
    monkeypatch.setattr(store,'list_simulation_league_captures',lambda *args: {'8675309001-8675309002':rows})
    odds = publish.publish(store,out)['matchups'][0]['odds_history']
    assert odds == [{'date':'2026-10-22','chance':30}, {'date':'2026-10-23','chance':60},
                    {'date':'2026-10-24','chance':70}]
    assert all(set(row) == {'date','chance'} for row in odds)
    assert not any(value in out.read_text() for value in PRIVATE)


def test_publish_extras_keep_the_last_real_capture_per_hour(saved, monkeypatch):
    store,report,out = saved
    rows = [{'captured_at':stamp,'chance':chance} for stamp,chance in [
        ('2026-10-24T17:40:00Z',62), ('2026-10-24T17:05:00Z',58),
        ('2026-10-24T19:10:00Z',66), ('2026-10-24T10:59:00-07:00',61)]]
    monkeypatch.setattr(store,'list_simulation_league_captures',lambda *args: {'8675309001-8675309002':rows})
    odds = publish.publish(store,out,with_extras=True)['matchups'][0]['odds_history']
    # 17:59Z (10:59 PDT) is the last capture of that hour; 18:00Z had none and stays a gap.
    assert odds == [{'date':'2026-10-24','chance':61,'at':'2026-10-24T17:59:00Z'},
                    {'date':'2026-10-24','chance':66,'at':'2026-10-24T19:10:00Z'}]
    rows[:] = [{'captured_at':f'2026-10-{day:02d}T{hour:02d}:00:00Z','chance':50}
               for day in range(1,15) for hour in range(24)]
    assert len(publish.publish(store,out,with_extras=True)['matchups'][0]['odds_history']) == publish.MAX_ODDS_POINTS


def test_publish_trims_oldest_hourly_points_to_fit_the_size_limit(saved, monkeypatch):
    store,report,out = saved
    rows = [{'captured_at':f'2026-10-{day:02d}T{hour:02d}:00:00Z','chance':hour+day}
            for day in range(1,8) for hour in range(24)]
    monkeypatch.setattr(store,'list_simulation_league_captures',lambda *args: {'8675309001-8675309002':rows})
    full = publish.publish(store,out,with_extras=True)['matchups'][0]['odds_history']
    size = len(out.read_bytes())
    monkeypatch.setattr(publish,'MAX_SNAPSHOT_BYTES',size - 2000)
    trimmed = publish.publish(store,out,with_extras=True)['matchups'][0]['odds_history']
    assert len(out.read_bytes()) <= size - 2000
    assert 2 < len(trimmed) < len(full) and trimmed == full[-len(trimmed):]  # newest real points kept
    monkeypatch.setattr(publish,'MAX_SNAPSHOT_BYTES',100)
    with pytest.raises(ValueError, match='240 KB'):
        publish.publish(store,out,with_extras=True)


@pytest.mark.parametrize('existing', [False,True])
@pytest.mark.parametrize('failure', ['replace','fsync','serialize'])
def test_publish_failure_is_atomic_and_cleans_temporary_file(saved, monkeypatch, existing, failure):
    store,report,out = saved
    if existing: out.write_text('previous public snapshot')
    def fail(*args): raise OSError('fake disk failure')
    if failure == 'serialize':
        report['league'][0]['scores'] = [{'name':PRIVATE[0]},12]
        store.set_preference(f'simulation:{PRIVATE[4]}',report)
    else: monkeypatch.setattr(publish.os, 'replace' if failure == 'replace' else 'fsync', fail)
    with pytest.raises((OSError,ValueError)): publish.publish(store,out)
    if existing: assert out.read_text() == 'previous public snapshot'
    else: assert not out.exists()
    assert sorted(p.name for p in out.parent.iterdir()) == (['data','public.json'] if existing else ['data'])


TOKEN = 'private-publish-token-should-never-appear'
UPLOAD_URL = 'https://uploads.invalid/espn/public/predictions'


def publish_cli(saved, monkeypatch, *args):
    store,report,out = saved
    monkeypatch.setattr(cli, 'SQLiteStore', lambda: store)
    monkeypatch.setattr(store, 'close', lambda: None)
    monkeypatch.setattr('sys.argv', ['courtside', *args])
    return cli.main()


@pytest.mark.parametrize('with_season', [False, True])
def test_publish_managers_flag_off_preserves_exact_output(saved, monkeypatch, with_season):
    store, report, out = saved
    if with_season:
        fresh_season(store, report)
    class FrozenDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime(2026, 10, 24, tzinfo=timezone.utc)
    monkeypatch.setattr(publish, 'datetime', FrozenDatetime)
    before = publish.publish(store, out)
    original = out.read_bytes()
    for entry in report['league']:
        for side in ('home', 'away'):
            entry[side]['manager_first'] = 'Different'
        for day in entry['history']:
            for side in day['players']:
                for player in side:
                    player['expected'] = 47.5
                    player['acquired'] = {'how':'draft','round':11,'pick':130}
    store.set_preference(f'simulation:{PRIVATE[4]}', report)
    result = publish.publish(store, out, with_managers=False)
    assert result == before and out.read_bytes() == original
    assert all(set(team) == {'id','name','abbrev','logo'} for team in result['teams'])
    assert set(result) == {'version','generated_at','captured_at','names','label','matchup','teams','matchups'} | (
        {'season'} if with_season else set())
    assert all(set(player) == {'id','name','points'} for day in result['matchups'][0]['days']
               for side in day.get('players', []) for player in side)


@pytest.mark.parametrize('expected', [None, 0, -2.5, 47.25])
def test_publish_extras_observed_player_expectations_and_old_reports(saved, expected):
    store, report, out = saved
    for day in report['league'][0]['history']:
        day['players'][0][0]['expected'] = expected
    store.set_preference(f'simulation:{PRIVATE[4]}', report)
    result = publish.publish(store, out, with_extras=True)
    for day in result['matchups'][0]['days']:
        if day['state'] == 'projected':
            assert 'players' not in day
        else:
            assert day['players'][0][0]['expected'] == expected
            assert day['players'][1][0]['expected'] is None
            assert all(player['acquired'] is None for side in day['players'] for player in side)
            assert all(set(player) == {'id','name','points','expected','acquired'}
                       for side in day['players'] for player in side)


@pytest.mark.parametrize('acquired,expected', [
    ({'how':'draft','round':11,'pick':130}, {'how':'draft','round':11,'pick':130}),
    ({'how':'draft','round':1,'pick':1}, {'how':'draft','round':1,'pick':1}),
    ({'how':'add','round':11,'pick':130}, {'how':'add'}),
    ({'how':'trade'}, {'how':'trade'}),
    (None, None), ({}, None), ('DRAFT', None), ([], None),
    ({'how':'DRAFT','round':11,'pick':130}, None),
    ({'how':'draft','round':11}, None),
    *[({'how':'draft',key:value,other:11}, None)
      for key,other in (('round','pick'),('pick','round'))
      for value in (0, -1, True, '11', 11.0, None, float('inf'))],
])
def test_publish_extras_allowlists_acquisition_and_keeps_unknown_null(saved, acquired, expected):
    store, report, out = saved
    if isinstance(acquired, dict):
        acquired = {**acquired, 'league_id':PRIVATE[3], 'swid':PRIVATE[5], 'member_id':PRIVATE[12]}
    for day in report['league'][0]['history']:
        day['players'][0][0]['acquired'] = acquired
    store.set_preference(f'simulation:{PRIVATE[4]}', report)
    before = deepcopy(report)
    result = publish.publish(store, out, with_extras=True)
    for day in result['matchups'][0]['days']:
        if day['state'] == 'projected':
            assert 'players' not in day
        else:
            assert day['players'][0][0]['acquired'] == expected
            assert day['players'][1][0]['acquired'] is None  # Old saved player.
    assert not any(value in out.read_text() for value in PRIVATE)
    assert report == before


@pytest.mark.parametrize('invalid', [True, '12', float('nan'), float('inf')])
def test_publish_extras_rejects_invalid_player_expectations_atomically(saved, invalid):
    store, report, out = saved
    report['league'][0]['history'][0]['players'][0][0]['expected'] = invalid
    store.set_preference(f'simulation:{PRIVATE[4]}', report)
    out.write_text('previous')
    with pytest.raises(ValueError, match='finite number'):
        publish.publish(store, out, with_extras=True)
    assert out.read_text() == 'previous'


@pytest.mark.parametrize('mode', ['abbrev', 'initials'])
def test_publish_with_managers_other_name_modes_are_null(saved, mode):
    store, report, out = saved
    result = publish.publish(store, out, names=mode, with_managers=True)
    assert result['season_year'] == 2027 and type(result['season_year']) is int
    assert 'season' not in result
    assert all(team['manager'] is None for team in result['teams'])
    assert 'Jordan' not in out.read_text() and 'Anne-Marie' not in out.read_text()
    assert not any(secret in out.read_text() for secret in PRIVATE)


@pytest.mark.parametrize('flag', ['--with-extras', '--with-managers'])
def test_publish_with_managers_cli_season_year_and_first_names_only(saved, monkeypatch, capsys, flag):
    store, report, out = saved
    fresh_season(store, report)
    assert publish_cli(saved, monkeypatch, 'publish', '--out', str(out), '--names', 'real',
                       flag) == 0
    capsys.readouterr()
    payload = out.read_text()
    result = json.loads(payload)
    assert result['season_year'] == 2027 and type(result['season_year']) is int
    legacy = publish.publish(store, out, names='real')
    assert set(result) == set(legacy) | {'season_year'}
    assert result['season'] == legacy['season']
    assert set(result['season']) == {'weeks_remaining','playoff_teams','trials','modes','history','form_active'}
    assert [team['manager'] for team in result['teams']] == ['Jordan', 'Anne-Marie']
    assert all(set(team) == {'id','name','abbrev','logo','manager'} for team in result['teams'])
    assert result['matchups'][0]['days'][0]['players'][0][0]['expected'] is None
    assert not any(secret in payload for secret in PRIVATE)


@pytest.mark.parametrize('value', [None, True, '2027'])
def test_publish_with_managers_requires_integer_season_year(saved, value):
    store, report, out = saved
    report['season'] = value
    store.set_preference(f'simulation:{PRIVATE[4]}', report)
    out.write_text('previous public snapshot')
    with pytest.raises(ValueError, match='Expected a public integer id'):
        publish.publish(store, out, with_managers=True, allow_stale=True)
    assert out.read_text() == 'previous public snapshot'


def test_publish_with_managers_old_reports_and_season_only_teams_are_null(saved):
    store, report, out = saved
    for entry in report['league']:
        for side in ('home', 'away'):
            del entry[side]['manager_first']
    store.set_preference(f'simulation:{PRIVATE[4]}', report)
    forecast = fresh_season(store, report)
    for mode in forecast['modes'].values():
        mode['teams'][1]['id'] = 8675309003
    store.set_preference(f'season:{PRIVATE[4]}', forecast)
    result = publish.publish(store, out, names='real', with_managers=True)
    assert len(result['teams']) == 3
    assert all(team['manager'] is None for team in result['teams'])


@pytest.mark.parametrize('value,expected', [
    ('  Anne Marie  ', 'Anne Marie'), ("D'Andre", "D'Andre"), ('J.R.', 'J.R.'),
    ('Élodie', 'Élodie'), ('A'*40, 'A'*40), ('A'*41, None), ('', None), ('   ', None),
    ('- .', None), ('Name123', None), ('Name\tOther', None), ('Name\nOther', None),
    ('<script>', None), ('Name😀', None), ('secret@example.invalid', None),
    (None, None), (123, None), ({'firstName':'Jordan'}, None),
])
def test_publish_with_managers_validates_first_names(saved, value, expected):
    store, report, out = saved
    report['league'][0]['home']['manager_first'] = value
    store.set_preference(f'simulation:{PRIVATE[4]}', report)
    result = publish.publish(store, out, names='real', with_managers=True)
    assert result['teams'][0]['manager'] == expected
    assert not any(secret in out.read_text() for secret in PRIVATE)


@pytest.fixture
def transport(saved, monkeypatch):
    store,report,out = saved
    store.save_publish_token(TOKEN)
    calls, replies = [], []
    def open_request(request, timeout):
        calls.append((request, timeout))
        reply = replies.pop(0) if replies else 200
        if isinstance(reply, Exception): raise reply
        if reply != 200:
            raise urllib.error.HTTPError(request.full_url, reply, TOKEN, {}, io.BytesIO(TOKEN.encode()))
        snapshot = json.loads(request.data)
        body = {'stored':True, 'matchup_id':snapshot['matchup']['id'], 'generated_at':snapshot['generated_at']}
        response = io.BytesIO(json.dumps(body).encode())
        response.status = 200
        return response
    monkeypatch.setattr(publish.urllib.request, 'build_opener', lambda *handlers: SimpleNamespace(open=open_request))
    return calls, replies


def test_publish_token_cli_encrypts_reopens_and_clears(saved, monkeypatch, capsys):
    store,report,out = saved
    prompts = []
    def hidden(prompt):
        prompts.append(prompt)
        return TOKEN
    monkeypatch.setattr(cli.getpass, 'getpass', hidden)
    publish_cli(saved, monkeypatch, 'publish-token')
    assert prompts == ['Publish token: ']
    assert json.loads(capsys.readouterr().out) == {'publish_token':True}
    assert TOKEN.encode() not in Path(store.path).read_bytes()
    reopened = SQLiteStore()
    assert reopened.get_publish_token() == TOKEN
    reopened.close()
    publish_cli(saved, monkeypatch, 'status')
    output = capsys.readouterr()
    assert json.loads(output.out)['publish_token'] is True and TOKEN not in output.out + output.err
    publish_cli(saved, monkeypatch, 'publish-token', '--clear')
    assert json.loads(capsys.readouterr().out) == {'publish_token':False}
    assert store.get_publish_token() is None and store.status()['publish_token'] is False
    assert store.db.execute("SELECT payload FROM preferences WHERE key='publish_token'").fetchone() is None


def test_publish_token_prompt_failure_is_secret_safe(saved, monkeypatch, capsys):
    def failed(prompt): raise ValueError(TOKEN)
    monkeypatch.setattr(cli.getpass, 'getpass', failed)
    with pytest.raises(SystemExit) as error:
        publish_cli(saved, monkeypatch, 'publish-token')
    output = capsys.readouterr()
    assert error.value.code == 1 and TOKEN not in output.out + output.err + str(error.value)
    assert TOKEN not in ''.join(traceback.format_exception(error.value))


def test_publish_upload_sends_bearer_and_exact_file(saved, transport, monkeypatch, capsys):
    store,report,out = saved
    assert publish_cli(saved, monkeypatch, 'publish', '--out', str(out), '--upload', UPLOAD_URL) == 0
    calls,replies = transport
    (request,timeout), = calls
    assert request.full_url == UPLOAD_URL and request.method == 'POST' and timeout == 20
    assert request.get_header('Authorization') == 'Bearer ' + TOKEN
    assert request.get_header('Content-type') == 'application/json'
    assert request.data == out.read_bytes()
    output = capsys.readouterr()
    assert len(output.out.splitlines()) == 1 and TOKEN not in output.out + output.err
    assert json.loads(output.out) == {'uploaded':True, 'status':200, 'stored':True,
        'matchup_id':7, 'generated_at':json.loads(out.read_bytes())['generated_at']}


def test_publish_upload_env_uses_and_removes_temporary_file(saved, transport, monkeypatch, capsys):
    paths = []
    upload = publish.upload
    def inspect(store, url, out):
        paths.append(publish.Path(out))
        assert paths[-1].read_bytes()
        return upload(store, url, out)
    monkeypatch.setattr(publish, 'upload', inspect)
    monkeypatch.setenv('COURTSIDE_PUBLISH_URL', UPLOAD_URL)
    assert publish_cli(saved, monkeypatch, 'publish', '--upload') == 0
    assert len(paths) == 1 and not paths[0].exists() and not paths[0].parent.exists()
    assert not saved[2].exists() and len(transport[0]) == 1
    assert json.loads(capsys.readouterr().out)['uploaded'] is True


@pytest.mark.parametrize('url', ['http://uploads.invalid/upload', 'http://localhost.invalid/upload',
    'ftp://127.0.0.1/upload', 'https://', 'https://user:password@uploads.invalid/upload'])
def test_publish_upload_refuses_unsafe_url_without_request(saved, transport, monkeypatch, capsys, url):
    assert publish_cli(saved, monkeypatch, 'publish', '--out', str(saved[2]), '--upload', url) == 1
    assert json.loads(capsys.readouterr().out)['status'] == 'invalid_url' and not transport[0]


@pytest.mark.parametrize('status,attempts', [(401,1),(413,1),(422,1),(503,2),(500,2)])
def test_publish_upload_http_failures_exit_and_retry_policy(saved, transport, monkeypatch, capsys, status, attempts):
    calls,replies = transport
    replies.extend([status,status])
    assert publish_cli(saved, monkeypatch, 'publish', '--out', str(saved[2]), '--upload', UPLOAD_URL) == 1
    output = capsys.readouterr()
    assert len(calls) == attempts and len(output.out.splitlines()) == 1
    assert json.loads(output.out) == {'uploaded':False, 'status':status, 'stored':None,
                                    'matchup_id':None, 'generated_at':None}
    assert TOKEN not in output.out + output.err


@pytest.mark.parametrize('failure', [503, urllib.error.URLError(TOKEN), TimeoutError(TOKEN)])
def test_publish_upload_retries_once_then_succeeds(saved, transport, monkeypatch, capsys, failure):
    transport[1].append(failure)
    assert publish_cli(saved, monkeypatch, 'publish', '--out', str(saved[2]), '--upload', UPLOAD_URL) == 0
    assert len(transport[0]) == 2 and transport[0][0][0].data == transport[0][1][0].data
    output = capsys.readouterr()
    assert json.loads(output.out)['uploaded'] is True and TOKEN not in output.out + output.err


def test_publish_upload_connection_failure_is_secret_safe(saved, transport, monkeypatch, capsys):
    transport[1].extend([urllib.error.URLError(TOKEN), OSError(TOKEN)])
    assert publish_cli(saved, monkeypatch, 'publish', '--out', str(saved[2]), '--upload', UPLOAD_URL) == 1
    output = capsys.readouterr()
    assert len(transport[0]) == 2 and json.loads(output.out)['status'] == 'connection_error'
    assert TOKEN not in output.out + output.err


@pytest.mark.parametrize('missing', [True,False])
def test_publish_upload_missing_token_without_request(saved, transport, monkeypatch, capsys, missing):
    if missing: saved[0].save_publish_token(None)
    else: saved[0].set_preference('publish_token', 'invalid-ciphertext')
    with pytest.raises(SystemExit) as error:
        publish_cli(saved, monkeypatch, 'publish', '--out', str(saved[2]), '--upload', UPLOAD_URL)
    output = capsys.readouterr()
    assert error.value.code == 1 and not transport[0]
    assert json.loads(output.out)['status'] == ('missing_token' if missing else 'token_unavailable')
    assert 'publish-token' in output.err
    assert TOKEN not in output.out + output.err + str(error.value)


def test_publish_upload_stale_snapshot_never_requests(saved, transport, monkeypatch, capsys):
    store,report,out = saved
    report['captured_at'] = '2020-01-01T00:00:00+00:00'
    store.set_preference(f'simulation:{PRIVATE[4]}', report)
    with pytest.raises(SystemExit) as error:
        publish_cli(saved, monkeypatch, 'publish', '--out', str(out), '--upload', UPLOAD_URL)
    output = capsys.readouterr()
    assert error.value.code == 1 and not transport[0] and not out.exists()
    assert not output.out and TOKEN not in output.err + str(error.value)


@pytest.mark.parametrize('redirect', [False,True])
@pytest.mark.parametrize('host', ['127.0.0.1','localhost'])
def test_publish_upload_loopback_duplicate_and_redirect_refusal(saved, monkeypatch, capsys, redirect, host):
    store,report,out = saved
    store.save_publish_token(TOKEN)
    requests = []
    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = self.rfile.read(int(self.headers['Content-Length']))
            requests.append((dict(self.headers), body))
            snapshot = json.loads(body)
            self.send_response(302 if redirect else 200)
            if redirect: self.send_header('Location', '/redirect')
            self.end_headers()
            self.wfile.write(json.dumps({'stored':False, 'matchup_id':snapshot['matchup']['id'],
                                         'generated_at':snapshot['generated_at']}).encode())
        def do_GET(self):
            requests.append(('redirected', b''))
            self.send_response(200)
            self.end_headers()
        def log_message(self, *args): pass
    for key in ('HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','http_proxy','https_proxy','all_proxy'):
        monkeypatch.delenv(key, raising=False)
    server = HTTPServer(('127.0.0.1',0), Handler)
    worker = Thread(target=server.serve_forever, daemon=True)
    worker.start()
    try:
        url = f'http://{host}:{server.server_port}/espn/public/predictions'
        assert publish_cli(saved, monkeypatch, 'publish', '--out', str(out), '--upload', url) == (1 if redirect else 0)
        assert len(requests) == 1
        headers,body = requests[0]
        assert headers['Authorization'] == 'Bearer ' + TOKEN and body == out.read_bytes()
        output = capsys.readouterr()
        result = json.loads(output.out)
        assert result['status'] == (302 if redirect else 200)
        assert result['uploaded'] is (not redirect) and result['stored'] is (None if redirect else False)
        assert TOKEN not in output.out + output.err
    finally:
        server.shutdown()
        worker.join()
        server.server_close()


def fresh_season(store, report):
    modes = {}
    for mode in ('projections', 'balanced', 'hot'):
        modes[mode] = {'headline':PRIVATE[0], 'teams':[
            {**team, 'record_now':[2,1,0], 'expected_wins':10.2, 'playoff_pct':75,
             'title_pct':50, 'place_pct':[50,50], 'seed_pct':[50,25],
             'strength':{'private':PRIVATE[0]}, 'estimated':PRIVATE[0]}
            for team in (report['league'][0]['home'], report['league'][0]['away'])]}
    result = {'season':2027, 'captured_at':report['captured_at'], 'scoring_date':report['date'],
              'matchup_id':7, 'weeks_remaining':19, 'trials':10000,
              'modes':modes, 'form_evidence':{'8675309001':[]}, 'private':PRIVATE}
    store.save_season_forecast(PRIVATE[4], result)
    return result


def test_publish_v2_exact_nested_allowlist_and_fresh_season(saved):
    store, report, out = saved
    season = fresh_season(store, report)
    season['form_evidence']['8675309001'] = [{'actual':12,'source':PRIVATE[8]}]
    store.set_preference(f'season:{PRIVATE[4]}', season)
    result = publish.publish(store, out)
    assert set(result) == {'version','generated_at','captured_at','names','label','matchup','teams','matchups','season'}
    assert set(result['season']) == {'weeks_remaining','playoff_teams','trials','modes','history','form_active'}
    assert result['season']['playoff_teams'] == 2
    assert result['season']['form_active'] is True
    assert set(result['season']['modes']) == set(result['season']['history']) == {'projections','balanced','hot'}
    for rows in result['season']['modes'].values():
        for row in rows:
            assert set(row) == {'team','record','expected_wins','playoff_pct','title_pct','place_pct'}
            assert row['record'] == [2,1,0] and row['place_pct'] == [50,50]
            assert row['team'] in {t['id'] for t in result['teams']}
    for mode in result['season']['history'].values():
        assert set(mode) == {'8675309001','8675309002'}
        for points in mode.values():
            assert points == [{'date':'2026-10-23','playoff_pct':75}]
    assert result['teams'][0]['logo'] == 'https://g.espncdn.com/logo.svg'
    assert result['teams'][1]['logo'] is None
    for day in result['matchups'][0]['days']:
        if day['state'] == 'projected':
            assert 'players' not in day
        else:
            assert day['players'][0][0] == {'id':3202,'name':'Kevin Durant','points':0}
            assert day['players'][1][0] == {'id':2544,'name':'LeBron James','points':None}
            assert all(set(p) == {'id','name','points'} for side in day['players'] for p in side)
    assert not any(secret in out.read_text() for secret in PRIVATE)


@pytest.mark.parametrize('problem', ['missing','old','error','wrong_season'])
def test_publish_omits_missing_or_stale_season_even_with_allow_stale(saved, problem):
    store, report, out = saved
    if problem != 'missing':
        season = fresh_season(store, report)
        if problem == 'old': season['captured_at'] = '2020-01-01T00:00:00Z'
        if problem == 'wrong_season': season['season'] = 2028
        if problem == 'error': store.set_preference(f'season_status:{PRIVATE[4]}:2027', {'error':PRIVATE[0]})
        store.set_preference(f'season:{PRIVATE[4]}', season)
    assert 'season' not in publish.publish(store, out, allow_stale=True)


def test_publish_form_inactive_until_nonempty_evidence(saved):
    store, report, out = saved
    fresh_season(store, report)
    assert publish.publish(store, out)['season']['form_active'] is False


@pytest.mark.parametrize('limit', ['matchups','players','size'])
def test_publish_v2_limits_preserve_existing_file(saved, limit):
    store, report, out = saved
    out.write_text('previous')
    entry = report['league'][0]
    if limit == 'matchups': report['league'] = [entry]*21
    elif limit == 'players': entry['history'][0]['players'][0] *= 16
    else: entry['home']['logo'] = 'https://g.espncdn.com/' + 'x'*(240*1024)
    store.set_preference(f'simulation:{PRIVATE[4]}', report)
    with pytest.raises(ValueError): publish.publish(store, out)
    assert out.read_text() == 'previous'
    assert not list(out.parent.glob('.public.json.*'))


def test_publish_names_bounded_and_players_real_in_all_name_modes(saved):
    store, report, out = saved
    entry = report['league'][0]
    entry['home']['name'] = 'T'*90
    entry['history'][0]['players'][0][0]['name'] = 'P'*90
    store.set_preference(f'simulation:{PRIVATE[4]}', report)
    for mode in ('real','abbrev','initials'):
        result = publish.publish(store, out, names=mode)
        assert len(result['teams'][0]['name']) <= 60
        assert result['matchups'][0]['days'][0]['players'][0][0]['name'] == 'P'*60


def test_publish_pregame_has_no_players_and_unique_sorted_dates(saved):
    store, report, out = saved
    entry = report['league'][0]
    entry['days'].reverse()
    entry['days'].append({**entry['days'][1], 'state':'projected'})
    entry['history'].append(deepcopy(entry['history'][0]))
    store.set_preference(f'simulation:{PRIVATE[4]}', report)
    days = publish.publish(store, out)['matchups'][0]['days']
    assert [d['date'] for d in days] == sorted({d['date'] for d in days})
    assert days[2]['state'] == 'projected' and 'players' not in days[2]
    assert days[2]['actual'] is None


@pytest.mark.parametrize('with_extras', [False, True])
def test_publish_six_matchups_six_days_snapshot_size(saved, monkeypatch, with_extras):
    store, report, out = saved
    template = report['league'][0]
    report['league'] = []
    dates = [f'2026-10-{d}' for d in range(18,24)]
    for matchup in range(6):
        entry = deepcopy(template)
        for side, key in enumerate(('home','away')):
            tid = 2*matchup+side+1
            entry[key] = {'id':tid,'name':f'Fantasy Team {tid}','abbrev':f'T{tid}',
                          'logo':f'https://g.espncdn.com/teamlogos/nba/500/team{tid}.png'}
        entry['history'] = [{'date':day,'actual':[300,290],
            'players':[[{'id':3200+side*100+pid,'name':f'Basketball Player {pid}','points':25.5,
                        'acquired':{'how':'draft','round':11,'pick':130}}
                        for pid in range(10)] for side in range(2)]} for day in dates]
        entry['days'] = [{'date':day,'expected':[300,300],'games':[10,10]} for day in dates]
        report['league'].append(entry)
    season = fresh_season(store, report)
    for mode in season['modes'].values():
        mode['teams'] = [{**deepcopy(mode['teams'][side]), **entry[key], 'place_pct':[100/12]*12}
                        for entry in report['league'] for side,key in enumerate(('home','away'))]
    monkeypatch.setattr(publish.season,'report',lambda store, **kwargs: {**season,'stale':False})
    store.set_preference(f'simulation:{PRIVATE[4]}', report)
    publish.publish(store, out, with_extras=with_extras)
    size = out.stat().st_size
    print(f'six matchups × six observed days, ten starters/side, CDN logos + season: {size:,} bytes')
    assert 40000 < size < (publish.MAX_SNAPSHOT_BYTES if with_extras else 100000)


@pytest.mark.parametrize('with_extras', [False, True])
def test_private_trade_strategy_never_enters_public_snapshot(saved, with_extras):
    store, report, out = saved
    private_trade = {'workbench': {'players': [{'name': 'PRIVATE_WORKBENCH_SENTINEL'}], '_entries': []}, 'scouting': {'1': {'summary': 'PRIVATE_SCOUTING_SENTINEL'}},
                     'trades': [{'give': 'PRIVATE_TRADE_SENTINEL', 'get': 'PRIVATE_NEED_SENTINEL',
                               'our_gain': 99, 'their_gain': 1, 'acceptance': {'weakest_slot': 'C'}}],
                     'send_out_trades': [{'pitch': 'PRIVATE_SEND_OUT', 'stream_slot': {'public_value': 99}, 'partner_drop': {'name': 'PRIVATE_DROP'}}],
                     'flagged_trades': [], 'partners': [{'surplus': ['C'], 'need': ['PG']}],
                     'edge_trades': [{'pitch': 'PRIVATE_EDGE_PITCH', 'private_rationale': 'PRIVATE_ROLE_SIGNAL',
                                      'our_private_gain': 50, 'edge_confirmed': True, 'edge': 30}],
                     'player_lenses': [{'private_ppg': 99, 'evidence': 'PRIVATE_ROLE_SIGNAL',
                         'heat_score': 3, 'perceived_ppg': 42, 'market': 'unnoticed',
                         'market_inputs': {'percent_change': 5.4}, 'market_evidence': 'PRIVATE_HEAT_SENTINEL'}],
                     'heat_score': 3, 'perceived_ppg': 42, 'market': 'heating',
                     'market_inputs': {'percent_change': 5.4}, 'market_evidence': 'PRIVATE_HEAT_SENTINEL',
                     'our_perceived_gain': 20, 'partner_perceived_gain': 2, 'priced_in': True, 'priced_in_penalty': 12,
                     'rank_weight': .2, 'market_support': .1,
                     'edge_model': {'version': 'trade-role-v1', 'market_version': 'market-heat-v2'}}
    store.set_preference(f'trades:{PRIVATE[4]}:2027', private_trade)
    store.set_preference('scouting', private_trade['scouting'])
    store.set_preference(f'workbench:{PRIVATE[4]}:2027', private_trade['workbench'])
    # Even accidental embedding in a publish source must not bypass the allowlist.
    report.update(private_trade)
    report['league'][0].update(private_trade)
    report['league'][0]['home'].update(private_trade)
    store.set_preference(f'simulation:{PRIVATE[4]}', report)
    result = publish.publish(store, out, with_extras=with_extras)
    def keys(value):
        if isinstance(value, dict):
            return set(value) | set().union(*(keys(v) for v in value.values()), set())
        if isinstance(value, list):
            return set().union(*(keys(v) for v in value), set())
        return set()
    assert not {'workbench', '_entries', 'scouting', 'trades', 'flagged_trades', 'partners', 'our_gain', 'their_gain', 'acceptance', 'surplus', 'need',
                'send_out_trades', 'stream_slot', 'partner_drop', 'edge_trades', 'player_lenses', 'edge_model', 'our_private_gain', 'edge',
                'private_rationale', 'private_ppg', 'edge_confirmed', 'heat_score', 'perceived_ppg',
                'market', 'market_inputs', 'market_evidence', 'our_perceived_gain',
                'partner_perceived_gain', 'priced_in', 'priced_in_penalty', 'rank_weight', 'market_support'} & keys(result)
    assert 'PRIVATE_TRADE_SENTINEL' not in out.read_text()
    assert 'PRIVATE_WORKBENCH_SENTINEL' not in out.read_text()
    assert 'PRIVATE_NEED_SENTINEL' not in out.read_text()
    assert 'PRIVATE_EDGE_PITCH' not in out.read_text()
    assert 'PRIVATE_SEND_OUT' not in out.read_text()
    assert 'PRIVATE_DROP' not in out.read_text()
    assert 'PRIVATE_ROLE_SIGNAL' not in out.read_text()
    assert 'PRIVATE_HEAT_SENTINEL' not in out.read_text()
    assert 'PRIVATE_SCOUTING_SENTINEL' not in out.read_text()


@pytest.mark.parametrize('age_hours,keep', [(6.1, True), (11.9, True), (12.1, False)])
def test_publish_season_grace_window(saved, age_hours, keep):
    store, report, out = saved
    forecast = fresh_season(store, report)
    forecast['captured_at'] = (datetime.now(timezone.utc)-timedelta(hours=age_hours)).isoformat()
    store.set_preference(f'season:{PRIVATE[4]}', forecast)
    assert publish.season.report(store)['stale']
    assert ('season' in publish.publish(store, out)) is keep


def test_publish_skips_out_of_verified_bounds_even_if_report_source_is_dirty(saved,monkeypatch):
    store,report,out=saved
    dirty=deepcopy(report);dirty['matchup_start']='2026-10-22';dirty['stale']=False
    dirty['league'][0]['history'].append({'date':'2026-10-21','actual':[10,20]})
    monkeypatch.setattr(simulation,'report',lambda store:dirty)
    snapshot=publish.publish(store,out,with_extras=True)
    assert all('2026-10-22' <= day['date'] <= dirty['through'] for entry in snapshot['matchups'] for day in entry.get('days',[]))


def test_publish_requires_verified_boundary_after_legacy_deploy(saved,monkeypatch):
    store,report,out=saved
    old={**report,'stale':False};old.pop('matchup_start')
    monkeypatch.setattr(simulation,'report',lambda store:old)
    with pytest.raises(ValueError,match='verified matchup calendar'):
        publish.publish(store,out)


def test_missing_calendar_guard_records_safe_cause_and_success_clears_it(saved,monkeypatch):
    store,report,out=saved
    old={**report,'stale':False};old.pop('matchup_start')
    monkeypatch.setattr(simulation,'report',lambda store:old)
    with pytest.raises(publish.PublishGuardError,match='worker may be running older code'):
        publish.publish(store,out)
    assert store.get_preference('publish_status')['reason']=='missing_matchup_calendar'
    monkeypatch.setattr(simulation,'report',lambda store:{**report,'stale':False})
    publish.publish(store,out)
    assert store.get_preference('publish_status')=={}


def test_cli_prints_specific_safe_calendar_guard(saved,monkeypatch,capsys):
    store,report,out=saved
    monkeypatch.setattr(simulation,'report',lambda store:{k:v for k,v in {**report,'stale':False}.items() if k!='matchup_start'})
    monkeypatch.setattr('sys.argv',['courtside','publish','--out',str(out)])
    with pytest.raises(SystemExit):cli.main()
    error=capsys.readouterr().err
    assert 'worker may be running older code' in error
    assert 'matchup_start' in error and 'Public snapshot unavailable' not in error


@pytest.mark.parametrize('stale',[False,True])
def test_repaired_calendar_clears_old_guard_before_other_publish_failures(saved,monkeypatch,stale):
    store,report,out=saved
    store.set_preference('publish_status',{'reason':'missing_matchup_calendar'})
    monkeypatch.setattr(simulation,'report',lambda store:{**report,'stale':stale})
    # Fresh data gets as far as a missing output directory; stale data fails earlier.
    with pytest.raises((ValueError,OSError)):
        publish.publish(store,out.parent/'missing-directory'/'snapshot.json')
    assert store.get_preference('publish_status')=={}


@pytest.mark.parametrize('choice', ('season-v2.1', 'season-v1'))
@pytest.mark.parametrize('with_extras', (False, True))
@pytest.mark.parametrize('freeze_present', (False, True))
def test_season_v2_success_and_failure_cannot_change_public_bytes(saved, monkeypatch, with_extras, freeze_present, choice):
    from courtside.season_v2 import private_report
    store, simulation_report, out = saved
    live = fresh_season(store, simulation_report)
    live['roster_version'] = 'synthetic-roster'
    store.save_season_forecast(PRIVATE[4], live)
    class FrozenDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime.fromisoformat(live['captured_at'])
    monkeypatch.setattr(publish, 'datetime', FrozenDatetime)
    baseline_report = publish.publish(store, out, with_extras=with_extras)
    assert baseline_report['season']['modes']['balanced'][0]['expected_wins'] == 10.2
    baseline = out.read_bytes()
    shadow = {'version': 'season-v2', 'label': 'Season v2', 'range_label': '80% wins range',
              'captured_at': live['captured_at'], 'roster_version': live['roster_version'],
              'teams': [{**t, 'expected_wins': 18., 'wins_range_80': [16, 20],
                         'playoff_pct': 99., 'title_pct': 88.} for t in live['modes']['balanced']['teams']]}
    # A promotable season-v2.1 freeze: the scaled arm plus its 4w win probabilities.
    ids = [t['id'] for t in live['modes']['balanced']['teams']]
    from courtside import forecast_model
    stamp = datetime.fromisoformat(live['captured_at'])
    dispersion = {'arm': forecast_model.SEASON_V2_DISPERSION_ARM, 'scales': forecast_model.SEASON_V21_SCALES,
                  'candidate_sha256': forecast_model.SEASON_V21_CANDIDATE_SHA256}
    freeze = {**shadow, 'scoring_date': forecast_model.scoring_date(stamp), 'parameters': {'dispersion': dispersion},
              'v2_scaled': {'candidate_sha256': forecast_model.SEASON_V21_CANDIDATE_SHA256,
                            'teams': [{**t, 'playoff_pct': 77., 'place_pct': [60, 40]} for t in shadow['teams']]},
              'horizon_forecasts': {'4w': {'v2_scaled': {'win_probabilities': {f'7:{ids[0]}:{ids[1]}': .6}}}}} if freeze_present else None
    with store.db:
        store.db.execute('INSERT INTO season_replays VALUES(?,?,?,?,?,?,?)',
                         (PRIVATE[4], 2027, live['captured_at'], live['scoring_date'], 7,
                          'synthetic-roster', json.dumps({'season_v2': freeze, 'season_v2_inputs': {
                              'first_tipoff': (stamp+timedelta(hours=1)).isoformat()}})))
    assert (private_report(store.db) is None) is not freeze_present
    from courtside.season_v2 import set_forecast_choice
    set_forecast_choice(store, PRIVATE[4], choice, datetime.fromisoformat(live['captured_at']))
    private = season.report(store, now=datetime.fromisoformat(live['captured_at']))
    assert private['forecast']['fallback'] is not (freeze_present and choice == 'season-v2.1')
    publish.publish(store, out, with_extras=with_extras)
    assert out.read_bytes() == baseline


def test_season_availability_price_never_reaches_public_bytes(saved):
    store, report, out = saved
    baseline = publish.publish(store, out)
    report['season_risk'] = {'share': .13, 'version': 'GAMES_MISSED_PRIVATE_SENTINEL'}
    for entry in report['league']:
        entry['season_risk'] = report['season_risk']
    store.set_preference(f'simulation:{PRIVATE[4]}', report)
    result = publish.publish(store, out)
    assert {k:v for k,v in result.items() if k != 'generated_at'} == {k:v for k,v in baseline.items() if k != 'generated_at'}
    assert 'GAMES_MISSED_PRIVATE_SENTINEL' not in out.read_text()
