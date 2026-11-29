"""teammate-out-v1: private display-only opportunity; never a decision input."""
import json
import os
import sqlite3
import shutil
import subprocess
from statistics import median
from datetime import datetime, timedelta, timezone
from pathlib import Path

from . import fraud_watch as fw, minutes_trend as mt, tags

VERSION = 'teammate-out-v1'
JUDGE = '2026-12-15'
# ESPN scoring ids, identical to box-line league scoring (not NBA person ids).
STATS = {0: 'pts', 1: 'blk', 2: 'stl', 3: 'ast', 6: 'reb', 11: 'tov',
         13: 'fgm', 14: 'fga', 15: 'ftm', 16: 'fta', 17: 'fg3m'}


def query(sql):
    # launchd jobs run without Homebrew on PATH; agent mode changes duckdb's output (as in tags.py).
    tool = shutil.which('duckdb') or '/opt/homebrew/bin/duckdb'
    env = {k: v for k, v in os.environ.items() if k != 'AI_AGENT'}
    result = subprocess.run([tool, '-json', '-c', sql], capture_output=True, text=True, timeout=60, env=env)
    if result.returncode:
        raise ValueError(f'Clean box query failed: {result.stderr[:500]}')
    return json.loads(result.stdout or '[]')


def historical(scoring, before, root=None):
    """Paired same-season/team differences, with stint-bracketed absence proxies.

    No network, raw writes or outcome dates at/after the decision. Unmapped
    canonical ids are irrelevant here: both sides explicitly use ESPN ids.
    """
    root = Path(root or os.environ.get('COURTSIDE_DATA_DIR', Path.home()/'.local/share/courtside'))
    path = root / 'nba-stats/clean/box/season=*/*.parquet'
    if not list((root/'nba-stats/clean/box').glob('season=*/*.parquet')):
        return []
    if not scoring or any(s['stat_id'] not in STATS for s in scoring):
        return []
    points = '+'.join(f"({float(s['points'])}*{STATS[s['stat_id']]})" for s in scoring)
    path_sql = str(path).replace("'", "''")
    return query(f"""
      WITH b AS (SELECT *, {points} fp FROM read_parquet('{path_sql}',hive_partitioning=true)
        WHERE season>=2020 AND season_type=2 AND game_date < DATE '{before.date().isoformat()}'),
      stars AS (SELECT espn_athlete_id star, espn_team_id team, season,
        min(game_date) lo,max(game_date) hi,avg(minutes) vac_min,avg(fga) vac_fga
        FROM b WHERE minutes>0 GROUP BY ALL HAVING count(*)>=5 AND avg(minutes)>=28 AND avg(fga)>=15),
      paired AS (SELECT p.espn_athlete_id pid,p.player_name,p.season,s.star,s.team,s.vac_min,s.vac_fga,
          coalesce(t.minutes,0)>0 present,p.minutes,p.fga,p.fp
        FROM b p JOIN stars s ON p.espn_team_id=s.team AND p.season=s.season
          AND p.game_date BETWEEN s.lo AND s.hi AND p.espn_athlete_id<>s.star
        LEFT JOIN b t ON t.game_id=p.game_id AND t.espn_athlete_id=s.star
        WHERE p.minutes>0),
      a AS (SELECT pid,player_name,season,star,team,any_value(vac_min) vac_min,any_value(vac_fga) vac_fga,
        count(*) FILTER(WHERE present) n_with,count(*) FILTER(WHERE NOT present) n_without,
        avg(minutes) FILTER(WHERE present) base_min,avg(fp) FILTER(WHERE present) base_fp,
        avg(fga) FILTER(WHERE present) base_fga,
        avg(minutes) FILTER(WHERE NOT present)-avg(minutes) FILTER(WHERE present) dm,
        avg(fp) FILTER(WHERE NOT present)-avg(fp) FILTER(WHERE present) df,
        avg(fga) FILTER(WHERE NOT present)-avg(fga) FILTER(WHERE present) ds
        FROM paired GROUP BY pid,player_name,season,star,team)
      SELECT * FROM a WHERE n_with>=5 AND n_without>=5 AND df IS NOT NULL ORDER BY season,pid,star
    """)


def bucket(minutes):
    return 0 if minutes < 15 else 1 if minutes < 25 else 2


def estimate(history, pid, star, team, baseline_minutes):
    same = [h for h in history if h['pid']==pid and h['star']==star and str(h['team'])==str(team)]
    pool = same or [h for h in history if bucket(h['base_min'])==bucket(baseline_minutes)]
    if not pool or (not same and len(pool)<5):
        return None
    return {'source': 'same star' if same else 'comparable absence', 'comparisons': len(pool),
            'with_games': sum(h['n_with'] for h in pool), 'without_games': sum(h['n_without'] for h in pool),
            **{key: round(.5*sum(h[col] for h in pool)/len(pool), 2)
               for key,col in [('bump','df'),('minutes_bump','dm'),('shots_bump','ds')]}}


def spells(db, now):
    """Contiguous saved Out runs; an updated news timestamp cannot restart a spell."""
    current = {}
    if 'injury_feed_snapshots' not in mt.tables(db):
        return current
    for observed, raw in db.execute('SELECT observed_at,payload FROM injury_feed_snapshots WHERE observed_at<=? '
                                     'ORDER BY observed_at', (now.isoformat(),)):
        feed = json.loads(raw).get('players', {})
        out = {int(pid):r for pid,r in feed.items() if r.get('status')=='Out'}
        current = {pid: {**r, 'since': current[pid]['since'] if pid in current else
                         min(observed, r.get('date') or observed)} for pid,r in out.items()}
    return current


def compute(db, now, *, history=None, root=None):
    account = fw._account(db)
    result = {'version': VERSION, 'as_of': now.isoformat(), 'status': 'unavailable', 'players': [],
              'unproven': True, 'judge_on': JUDGE}
    if not account:
        return result
    aid, season = account
    saved = tags._preference(db, f'radar:{aid}:{season}') or {}
    if not saved.get('as_of') or not now-timedelta(hours=18)<=fw.utc(saved['as_of'])<=now:
        return {**result, 'reason': 'Radar unavailable or stale'}
    scoring = fw.league_scoring(db, aid, season)
    if not scoring:
        return result
    lines = {pid:[g for g in gs if g['tip']<now and g['observed']<=now]
             for pid,gs in mt.box_lines(db, aid, season).items()}
    active = spells(db, now)
    roles = fw.roles(db, aid, season, now)
    cards = {c['id']: c for c in saved.get('available', [])+saved.get('roster_review', [])}
    bench = tags._preference(db, f'workbench:{aid}:{season}') or {}
    if not bench.get('captured_at') or not now-timedelta(hours=18)<=fw.utc(bench['captured_at'])<=now:
        bench = {}
    for c in bench.get('players', []):
        if c['id'] not in cards and c['id'] in roles:
            cards[c['id']] = {**c, 'team': roles[c['id']].get('pro_team_id')}
    histories = {}
    for star, report in active.items():
        since = fw.utc(report['since'])
        ret = report.get('return_date')
        if ret and (datetime.fromisoformat(ret).date()-since.date()).days<14:
            continue
        prior = [g for g in lines.get(star,[]) if g['tip']<since and not g['dnp'] and g['minutes']>0][-10:]
        if len(prior)<5 or median(g['minutes'] for g in prior)<28 or fw.mean(g['fga'] for g in prior)<15:
            continue
        if history is None:
            histories.setdefault(report['since'], None)
            if histories[report['since']] is None:
                histories[report['since']] = historical(scoring, since, root)
        star_history = history if history is not None else histories[report['since']]
        for pid,c in cards.items():
            if pid==star or str(c.get('team'))!=str(report.get('team')) or c.get('injury') not in ('ACTIVE',None):
                continue
            games = [g for g in lines.get(pid,[]) if g['tip']<since and not g['dnp'] and g['minutes']>0
                     and fw.fpts(g,scoring) is not None][-10:]
            if len(games)<5:
                continue
            base_min = fw.mean(g['minutes'] for g in games)
            base_fp = fw.mean(fw.fpts(g,scoring) for g in games)
            if base_fp is None:
                continue
            prediction = estimate(star_history, pid, star, report['team'], base_min)
            if not prediction:
                continue
            tagged = prediction['bump']>=1 and prediction['minutes_bump']>=1
            result['players'].append({'id':pid,'name':c['name'], 'star_id':star,'star':report['name'],
                'since':report['since'], 'return_date':ret,'tagged':tagged,
                'score': max(.25,min(1,prediction['bump']/10)) if tagged else 0,
                'evidence': {**prediction,'baseline_games':len(games),'baseline_fpts':round(base_fp,2),
                    'baseline_minutes':round(base_min,2),'baseline_fga':round(fw.mean(g['fga'] for g in games),2),
                    'star':report['name'],'return_date':ret}})
    return {**result, 'status':'ok'}


def init(db):
    db.execute('CREATE TABLE IF NOT EXISTS teammate_out_runs (day TEXT PRIMARY KEY, captured_at TEXT, payload TEXT)')
    for action in ('UPDATE','DELETE'):
        db.execute(f"CREATE TRIGGER IF NOT EXISTS teammate_out_no_{action} BEFORE {action} ON teammate_out_runs "
                   "BEGIN SELECT RAISE(ABORT,'append only'); END")


def run(store, now=None):
    now = now or datetime.now(timezone.utc)
    init(store.db)
    day = now.astimezone(mt.ET).date().isoformat()
    if store.db.execute('SELECT 1 FROM teammate_out_runs WHERE day=?',(day,)).fetchone():
        return {'version':VERSION,'status':'already frozen'}
    result = compute(store.db, now)
    if result['status']=='ok':
        original = {}
        for raw, in store.db.execute('SELECT payload FROM teammate_out_runs ORDER BY captured_at'):
            for p in json.loads(raw)['players']:
                original.setdefault((p['id'],p['star_id'],p['since']),p)
        result['players'] = [original.get((p['id'],p['star_id'],p['since']),p) for p in result['players']]
        with store.db:
            store.db.execute('INSERT OR IGNORE INTO teammate_out_runs VALUES(?,?,?)',
                             (day,now.isoformat(),json.dumps(result)))
    return result


def scorecard(db, now):
    """One first freeze per spell; no daily pseudo-replication or early promotion."""
    if 'teammate_out_runs' not in mt.tables(db):
        return {'judge_on':JUDGE,'status':'pending','rows':[]}
    account = fw._account(db)
    if not account:
        return {'judge_on':JUDGE,'status':'unavailable','rows':[]}
    lines = mt.box_lines(db,*account)
    scoring = fw.league_scoring(db,*account)
    first = {}
    for at,raw in db.execute('SELECT captured_at,payload FROM teammate_out_runs WHERE captured_at<=? ORDER BY captured_at',
                             (now.isoformat(),)):
        for p in json.loads(raw)['players']:
            first.setdefault((p['id'],p['star_id'],p['since']), (at,p))
    rows = []
    for at,p in first.values():
        start = fw.utc(at)
        end = min(now,start+timedelta(days=28))
        returns = [g['tip'] for g in lines.get(p['star_id'],[]) if g['tip']>start and g['observed']<=now
                   and not g['dnp'] and g['minutes']>0]
        if returns:
            end = min(end,min(returns))
        for observed,raw in db.execute('SELECT observed_at,payload FROM injury_feed_snapshots WHERE observed_at>? '
                                       'AND observed_at<=? ORDER BY observed_at',(at,now.isoformat())):
            report = json.loads(raw).get('players',{}).get(str(p['star_id']),{})
            if report.get('status')!='Out':
                end = min(end,fw.utc(observed))
                break
        closed = end<now or now>=start+timedelta(days=28)
        gs = [g for g in lines.get(p['id'],[]) if start<g['tip']<end and g['observed']<=now
              and not g['dnp'] and g['minutes']>0 and scoring and fw.fpts(g,scoring) is not None]
        row = {'id':p['id'],'star_id':p['star_id'],'name':p['name'],'tagged':p['tagged'],
               'games':len(gs),'status':'pending' if not closed else 'insufficient' if len(gs)<3 else 'scored'}
        if closed and len(gs)>=3:
            e=p['evidence']
            delta=fw.mean(fw.fpts(g,scoring) for g in gs)-e['baseline_fpts']
            dm=fw.mean(g['minutes'] for g in gs)-e['baseline_minutes']
            row.update(delta=round(delta,2),minutes_delta=round(dm,2),hit=delta>=2 and dm>=2,
                       error=round(delta-e['bump'],2),minutes_error=round(dm-e['minutes_bump'],2),
                       squared_error_gain=round(delta**2-(delta-e['bump'])**2,2))
        rows.append(row)
    return {'judge_on':JUDGE,'status':'descriptive only','rows':rows,
            'spells':len(rows),'stars':len({r['star_id'] for r in rows})}


def report(store, now=None, *, root=None, live=False):
    """The latest saved run. Only `live` (the owner CLI) may compute one: the server never queries parquet."""
    now=now or datetime.now(timezone.utc)
    base={'version':VERSION,'status':'unavailable','players':[],'unproven':True,'read_only':True}
    if 'teammate_out_runs' in mt.tables(store.db):
        row=store.db.execute('SELECT payload FROM teammate_out_runs WHERE captured_at<=? ORDER BY captured_at DESC LIMIT 1',
                              (now.isoformat(),)).fetchone()
        if row:
            saved=json.loads(row[0])
            if fw.utc(saved['as_of'])>=now-timedelta(hours=36):
                active=spells(store.db,now)
                account=fw._account(store.db)
                lines=mt.box_lines(store.db,*account) if account else {}
                for pid in list(active):
                    if any(g['tip']>fw.utc(active[pid]['since']) and g['tip']<now and g['observed']<=now
                           and not g['dnp'] and g['minutes']>0 for g in lines.get(pid,[])):
                        del active[pid]
                base={**base,**saved,'players':[p for p in saved['players'] if p['star_id'] in active
                      and active[p['star_id']]['since']==p['since']]}
    if base['status']=='unavailable' and live:
        base={**base,**compute(store.db,now,root=root),'frozen':False}
    elif base['status']!='unavailable':
        base['frozen']=True
    return {**base,'scorecard':scorecard(store.db,now)}


def read_only_report(path=None):
    path=path or Path(os.environ.get('COURTSIDE_DATA_DIR',Path.home()/'.local/share/courtside'))/'courtside.sqlite3'
    from types import SimpleNamespace
    with sqlite3.connect(f'file:{path}?mode=ro',uri=True,timeout=30) as db:
        return report(SimpleNamespace(db=db),root=Path(path).parent,live=True)
