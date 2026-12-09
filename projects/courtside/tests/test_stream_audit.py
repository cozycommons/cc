from copy import deepcopy
import json
import sqlite3

import pytest

from courtside import saved_evidence, stream_audit
from courtside.storage import SQLiteStore

ACCOUNT = {'id':'owner', 'season':2027}
STAMP = '2026-11-02T08:00:00+00:00'


def player(pid, actual, *, minutes=20, start='2026-11-01T23:00:00Z', state='post'):
    return {'id':pid, 'name':f'P{pid}', 'actual':actual, 'slot':0,
            'box':{'min':minutes}, 'game':{'state':state,'start':start},
            'expected':9999, 'pregame_expected':8888}


def snapshot():
    return {'season':2027, 'captured_at':STAMP, 'date':'2026-11-01', 'matchup_id':2,
            'matchup_start':'2026-10-26','through':'2026-11-01', 'team_ids':[3,6],
            'performance':[{'date':'2026-11-01','state':'final',
                'players':[[player(1,20),player(2,0,minutes=0),player(4,None)], [player(10,90)]],
                'lineup':[{'left_out':[player(3,100)]},{'left_out':[]}]}]}


def event(pid, kind, stamp='2026-11-01T18:00:00+00:00', team=3):
    from datetime import datetime
    return {'date':int(datetime.fromisoformat(stamp).timestamp()*1000),
            'actions':[{'kind':kind,'team_id':team,'player_id':pid,'player':f'P{pid}'}]}


def fixture(events=None):
    store=SQLiteStore(':memory:')
    store.db.execute('CREATE TABLE league_activity(account_id,season,event_id,occurred_at,payload)')
    for i,e in enumerate(events or []):
        store.db.execute('INSERT INTO league_activity VALUES(?,?,?,?,?)',
                         (ACCOUNT['id'],ACCOUNT['season'],str(i),e['date'],json.dumps(e)))
    store.db.commit()
    return store


def test_final_post_acquisition_starters_only_unknown_is_not_zero_and_no_private_forecasts():
    store=fixture([event(1,'ADD'),event(2,'ADD'),event(3,'ADD'),event(10,'ADD',team=6)])
    source=snapshot(); before=deepcopy(source)
    stream_audit.capture(store,ACCOUNT,source)
    result=stream_audit.report(store.db,ACCOUNT['id'],2027,2)
    assert result['final_days']==1 and result['credited_games']==2
    assert result['post_acquisition_credited_games']==2
    assert result['post_acquisition_points']==20
    assert result['post_acquisition_dnp_zeros']==1
    assert len(result['unknown_credited_results'])==1
    assert result['adds_used_observed']==3
    raw=store.db.execute('SELECT payload FROM credited_day_snapshots').fetchone()[0]
    assert '9999' not in raw and '8888' not in raw and 'expected' not in raw
    assert source==before
    assert result['no_move_counterfactual'] is None
    store.close()


def test_live_days_and_nonfinal_games_cannot_enter_actuals():
    store=fixture([event(1,'ADD')]); source=snapshot()
    source['performance'][0]['state']='live'
    stream_audit.capture(store,ACCOUNT,source)
    assert stream_audit.report(store.db,'owner',2027)['final_days']==0
    source['performance'][0]['state']='final'
    source['performance'][0]['players'][0][0]['game']['state']='in'
    stream_audit.capture(store,ACCOUNT,source)
    result=stream_audit.report(store.db,'owner',2027)
    assert result['post_acquisition_points']==0
    assert any(p['id']==1 for p in result['unknown_credited_results'])
    store.close()


def test_points_before_acquisition_or_after_drop_and_previous_matchup_adds_are_excluded():
    store=fixture([event(1,'ADD','2026-11-02T00:00:00+00:00'),
                   event(2,'ADD','2026-10-25T18:00:00+00:00'),
                   event(3,'ADD'),event(3,'DROP','2026-11-01T20:00:00+00:00')])
    source=snapshot();source['performance'][0]['players'][0].append(player(3,15))
    stream_audit.capture(store,ACCOUNT,source)
    result=stream_audit.report(store.db,'owner',2027)
    assert result['credited_points']==35
    assert result['post_acquisition_credited_games']==0
    store.close()


def test_corrections_append_and_latest_final_wins_without_double_counting():
    store=fixture([event(1,'ADD')]);source=snapshot()
    stream_audit.capture(store,ACCOUNT,source)
    source['captured_at']='2026-11-02T08:01:00+00:00'
    stream_audit.capture(store,ACCOUNT,source)
    assert store.db.execute('SELECT count(*) FROM credited_day_snapshots').fetchone()[0]==1
    source['performance'][0]['players'][0][0]['actual']=25
    stream_audit.capture(store,ACCOUNT,source)
    assert store.db.execute('SELECT count(*) FROM credited_day_snapshots').fetchone()[0]==2
    assert stream_audit.report(store.db,'owner',2027)['post_acquisition_points']==25
    with pytest.raises(sqlite3.IntegrityError):
        store.db.execute('DELETE FROM credited_day_snapshots')
    assert stream_audit.report(store.db,'other',2027)['credited_games']==0
    store.close()


def test_frozen_hypothetical_comparison_requires_complete_outcomes_and_pregame_capture():
    store=fixture();source=snapshot();stream_audit.capture(store,ACCOUNT,source)
    plan={'version':'add-path-v1','our_team_id':3,'lock':{'state':'open'},
          'baseline':{'days':[{'date':'2026-11-01','points':25,'starters':[1,2]}]},
          'plan':{'days':[{'date':'2026-11-01','points':40,'starters':[1,99]}]}}
    saved_evidence.append(store.db,'add_path_plans',ACCOUNT,'2026-11-01T15:00:00+00:00',
                          '2026-11-01',2,plan)
    results=stream_audit.report(store.db,'owner',2027)['frozen_comparisons']
    assert results[0]['complete'] and results[0]['actual_points']==20
    assert not results[1]['complete'] and results[1]['actual_points'] is None
    assert results[1]['missing']==[{'date':'2026-11-01','id':99}]
    # Late captures cannot masquerade as pregame forecasts for today.
    plan['lock']['state']='locked'
    saved_evidence.append(store.db,'add_path_plans',ACCOUNT,'2026-11-02T01:00:00+00:00',
                          '2026-11-01',2,plan)
    late=stream_audit.report(store.db,'owner',2027)['frozen_comparisons'][-2:]
    assert all(not r['complete'] and 'pregame' in r['reason'] for r in late)
    store.close()


def test_cli_audit_opens_database_read_only_without_espn(tmp_path, monkeypatch, capsys):
    from courtside import cli
    root=tmp_path/'private';root.mkdir()
    monkeypatch.setenv('COURTSIDE_DATA_DIR',str(root))
    store=SQLiteStore()
    # No cookie or credential material is needed for this local report.
    store.db.execute("INSERT INTO accounts VALUES('owner','test',1,2027,x'00')")
    store.db.commit()
    source=snapshot();stream_audit.capture(store,ACCOUNT,source);store.close()
    original=sqlite3.connect
    opened=[]
    def connect(path,*args,**kwargs):
        opened.append(str(path))
        return original(path,*args,**kwargs)
    monkeypatch.setattr(sqlite3,'connect',connect)
    monkeypatch.setattr('sys.argv',['courtside','stream-audit','--matchup','2'])
    def forbidden(*args,**kwargs): raise AssertionError('No ESPN client allowed')
    monkeypatch.setattr(cli,'EspnClient',forbidden)
    cli.main()
    result=json.loads(capsys.readouterr().out)
    assert result['read_only'] and result['credited_games']==2
    assert opened and all('mode=ro' in p for p in opened)


def test_unknown_result_is_attributed_to_its_acquisition_without_becoming_zero():
    store=fixture([event(4,'ADD')])
    stream_audit.capture(store,ACCOUNT,snapshot())
    result=stream_audit.report(store.db,'owner',2027)
    row=next(a for a in result['acquisitions'] if a['id']==4)
    assert row['credited_games']==0 and row['points']==0
    assert row['unknown_credited_games']==1
    assert result['unknown_credited_results'][0]['acquired_at']==row['acquired_at']
    store.close()
