"""Display-only opportunity: history eligibility, immutable freezes and prospective labels."""
import json
import sqlite3
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from courtside import teammate_out as t

NOW = datetime(2026,11,13,tzinfo=timezone.utc)


def pair(**kw):
    return dict(pid=2,star=1,team=9,base_min=20,n_with=10,n_without=5,df=8,dm=6,ds=4,**kw)


def test_same_star_and_comparable_estimates_are_shrunk_and_sample_limited():
    assert t.estimate([pair()],2,1,9,20)==dict(source='same star',comparisons=1,
        with_games=10,without_games=5,bump=4,minutes_bump=3,shots_bump=2)
    assert t.estimate([pair()],3,1,9,20) is None
    assert t.estimate([pair()]*5,3,1,9,20)['source']=='comparable absence'
    assert t.estimate([pair()]*5,3,1,9,30) is None


def database():
    db=sqlite3.connect(':memory:')
    db.execute('CREATE TABLE accounts(id TEXT, season INT)')
    db.execute("INSERT INTO accounts VALUES('a',2027)")
    db.execute('CREATE TABLE injury_feed_snapshots(observed_at TEXT,payload TEXT)')
    return db


def feed(db, at, status='Out', news=None):
    db.execute('INSERT INTO injury_feed_snapshots VALUES(?,?)',(at.isoformat(),json.dumps({'players':
        {'1':{'status':status,'date':(news or at).isoformat(),'team':9,'name':'Star','return_date':'2026-12-12'}}})))


def test_news_updates_do_not_restart_spell_and_return_ends_it():
    db=database()
    feed(db,NOW-timedelta(days=2))
    feed(db,NOW-timedelta(days=1))
    assert t.spells(db,NOW)[1]['since']==(NOW-timedelta(days=2)).isoformat()
    feed(db,NOW,'Active')
    assert not t.spells(db,NOW)
    feed(db,NOW+timedelta(days=1))
    assert t.spells(db,NOW+timedelta(days=1))[1]['since']==(NOW+timedelta(days=1)).isoformat()


def test_daily_run_is_immutable_and_report_does_not_create_tables(monkeypatch):
    db=database();store=SimpleNamespace(db=db)
    before=t.mt.tables(db)
    assert t.report(store,NOW)['status']=='unavailable'
    assert t.mt.tables(db)==before
    monkeypatch.setattr(t,'compute',lambda *a:dict(status='ok',version=t.VERSION,as_of=NOW.isoformat(),players=[]))
    t.run(store,NOW);t.run(store,NOW+timedelta(hours=1))
    assert db.execute('SELECT count(*) FROM teammate_out_runs').fetchone()[0]==1
    with pytest.raises(sqlite3.IntegrityError):
        db.execute('DELETE FROM teammate_out_runs')


def test_scores_once_per_spell_only_after_window_with_no_post_return_games(monkeypatch):
    db=database();t.init(db);feed(db,NOW)
    p=dict(id=2,name='Teammate',star_id=1,since=NOW.isoformat(),tagged=True,
           evidence=dict(baseline_fpts=20,baseline_minutes=20,bump=4,minutes_bump=3))
    for i in [0,1]:
        at=NOW+timedelta(days=i)
        db.execute('INSERT INTO teammate_out_runs VALUES(?,?,?)',(str(i),at.isoformat(),json.dumps({'players':[p]})))
    def game(day,points=25):
        return dict(tip=NOW+timedelta(days=day),observed=NOW+timedelta(days=day,hours=3),
                    dnp=False,minutes=24,stats={0:points})
    monkeypatch.setattr(t.mt,'box_lines',lambda *a:{2:[game(i) for i in [1,2,3,5]],1:[game(4)]})
    monkeypatch.setattr(t.fw,'league_scoring',lambda *a:[{'stat_id':0,'points':1}])
    assert t.scorecard(db,NOW+timedelta(days=2))['rows'][0]['status']=='pending'
    r=t.scorecard(db,NOW+timedelta(days=6))
    assert len(r['rows'])==1
    row=r['rows'][0]
    assert row['games']==3 and row['hit'] and row['delta']==5 and row['error']==1
    assert row['squared_error_gain']==24


def test_compute_uses_saved_pool_and_pre_absence_baselines(monkeypatch):
    db=database();feed(db,NOW-timedelta(days=1))
    db.execute('CREATE TABLE preferences(key TEXT,payload TEXT)')
    db.execute('INSERT INTO preferences VALUES(?,?)',('radar:a:2027',json.dumps({'as_of':NOW.isoformat(),
        'available':[{'id':2,'name':'Teammate','team':9,'injury':'ACTIVE'}]})))
    def game(day,minutes,fga):
        at=NOW-timedelta(days=day)
        return dict(tip=at,observed=at,dnp=False,minutes=minutes,fga=fga,stats={0:20})
    monkeypatch.setattr(t.mt,'box_lines',lambda *a:{1:[game(i,32,20) for i in range(2,8)],
        2:[game(i,20,8) for i in range(2,8)]+[game(.5,40,30)]})
    monkeypatch.setattr(t.fw,'league_scoring',lambda *a:[{'stat_id':0,'points':1}])
    monkeypatch.setattr(t.fw,'roles',lambda *a:{})
    r=t.compute(db,NOW,history=[pair()])
    assert r['players'][0]['tagged']
    assert r['players'][0]['evidence']['baseline_minutes']==20
    assert r['players'][0]['evidence']['baseline_games']==6


def test_clean_history_is_same_team_regular_season_and_strictly_past(tmp_path):
    import shutil
    if not shutil.which('duckdb'):
        pytest.skip('optional DuckDB CLI not installed')
    folder=tmp_path/'nba-stats/clean/box/season=2026'
    folder.mkdir(parents=True)
    # Ten star appearances bracket ten absences; teammate gains exactly ten minutes and points.
    t.query(f"""COPY (WITH days AS (SELECT i,DATE '2026-01-01'+i::INT d FROM range(20) r(i)),
      entries AS (SELECT i,d,1 pid,32 AS minutes,20 fga,40 pts FROM days WHERE i<5 OR i>=15
        UNION ALL SELECT i,d,2,CASE WHEN i<5 OR i>=15 THEN 20 ELSE 30 END,8,
        CASE WHEN i<5 OR i>=15 THEN 20 ELSE 30 END FROM days)
      SELECT i game_id,d game_date,2 season_type,2026 season,pid espn_athlete_id,
        'Player' player_name,9 espn_team_id,minutes,fga,pts FROM entries)
      TO '{folder}/part.parquet' (FORMAT PARQUET)""")
    scoring=[{'stat_id':0,'points':1}]
    rows=t.historical(scoring,datetime(2026,1,21,tzinfo=timezone.utc),tmp_path)
    assert len(rows)==1
    assert rows[0]['n_with']==10 and rows[0]['n_without']==10
    assert rows[0]['dm']==10 and rows[0]['df']==10
    assert not t.historical(scoring,datetime(2026,1,8,tzinfo=timezone.utc),tmp_path)


def test_repeated_daily_freezes_keep_first_spell_prediction(monkeypatch):
    db=database();store=SimpleNamespace(db=db)
    p=dict(id=2,star_id=1,since=NOW.isoformat(),evidence={'bump':4})
    def compute(db,now):
        return dict(status='ok',players=[dict(p,evidence={'bump':4 if now==NOW else 99})])
    monkeypatch.setattr(t,'compute',compute)
    t.run(store,NOW);t.run(store,NOW+timedelta(days=1))
    rows=db.execute('SELECT payload FROM teammate_out_runs ORDER BY day').fetchall()
    assert all(json.loads(raw)['players'][0]['evidence']['bump']==4 for raw, in rows)


def test_report_without_a_saved_run_never_computes_in_the_server_path(monkeypatch):
    import sqlite3
    from types import SimpleNamespace
    def boom(*a, **k):
        raise AssertionError('server path must not query parquet')
    monkeypatch.setattr(t, 'compute', boom)
    store = SimpleNamespace(db=sqlite3.connect(':memory:'))
    assert t.report(store, NOW)['status'] == 'unavailable'
