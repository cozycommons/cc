"""Offline clinical coverage audit; never used to tune or rescore candidates."""
from collections import defaultdict, Counter
import json
from pathlib import Path
import sqlite3
import sys
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'backend'))
from courtside.rest_risk_model import name_key
from rest_risk_history import query
from games_missed_v3_study import followup


def audit(root, rows, database):
    path=str(root).replace("'","''")
    boxes=query(f"SELECT DISTINCT season,game_date,team_id,athlete_id,coalesce(minutes,0) mins FROM read_parquet('{path}/player_box_202[23456]@*.parquet') WHERE season_type=2 AND team_id BETWEEN 1 AND 30 AND athlete_id IS NOT NULL")
    teams,players=defaultdict(set),defaultdict(dict)
    for b in boxes:
        s,t,p=int(b['season']),int(b['team_id']),int(b['athlete_id'])
        teams[s,t].add(b['game_date']);players[s,p][t,b['game_date']]=float(b['mins'])
    reports=query(f"SELECT DISTINCT season,cast(game_date as varchar) AS day,report_player_name AS name,reason,team,cast(report_datetime as varchar) AS stamp FROM read_parquet('{path}/injury_report_202[23456]@*.parquet',union_by_name=true) WHERE report_player_name IS NOT NULL")
    feed=defaultdict(list)
    for r in reports:
        if r['stamp'][:10]<r['day']:
            feed[int(r['season']),name_key(r['name']),r['day']].append(r)
    labels=defaultdict(set)
    for r in rows:labels[name_key(r['name'])].add(r['pid'])
    result=[]
    for r in rows:
        if r['shape']!='catastrophic' or r['season']<2022:continue
        games=players[r['season'],r['pid']]; ts={t for t,d in games}
        record=dict(pid=r['pid'],name=r['name'],season=r['season'])
        if len(ts)!=1 or len(labels[name_key(r['name'])])!=1:
            result.append(dict(record,unknown='multi-team tenure or ambiguous name'));continue
        days=sorted(teams[r['season'],next(iter(ts))]);spans=[];span=[]
        for day in days:
            if not any(d==day and m>0 for (t,d),m in games.items()):span.append(day)
            elif span:spans.append(span);span=[]
        if span:spans.append(span)
        longest=max(spans,key=len); reasons=Counter();matched=0
        for day in longest:
            rf=feed[r['season'],name_key(r['name']),day]
            if rf and len({x['team'] for x in rf})==1:
                matched+=1
                reasons[max(rf,key=lambda x:x['stamp'])['reason']]+=1
        result.append(dict(record,long_games=len(longest),matched_pregame_dates=matched,reasons=dict(reasons)))
    with sqlite3.connect(database.resolve().as_uri()+'?mode=ro',uri=True,timeout=30) as db:
        db.execute('PRAGMA query_only=ON')
        first=db.execute('SELECT min(observed_at),max(observed_at),count(*) FROM injury_feed_snapshots').fetchone()
    clinical_keys={(r['pid'],r['season']) for r in result if 'long_games' in r and sum(n for reason,n in r['reasons'].items() if 'Injury/Illness' in reason)>=.5*r['long_games']}
    return dict(clinically_supported_cases=len(clinical_keys), clinically_supported_followup=followup(rows,case_keys=clinical_keys), method='Unambiguous normalized name + game date; report strictly before midnight of game day; unique report team. No NBA/ESPN id join. Clinical reasons descriptive only.',espn_archive=list(first),cases=result)


if __name__=='__main__':
    root=Path.home()/'.local/share/courtside'
    rows=json.loads(Path('research/games-missed/wide-history.json').read_text())
    result=audit(root/'nba-stats/dataverse',rows,root/'courtside.sqlite3')
    Path('docs/games-missed-injury-audit-2026-11-12.json').write_text(json.dumps(result,indent=2)+'\n')
    print(json.dumps(dict(cases=len(result['cases']),covered=sum(r.get('matched_pregame_dates',0)>0 for r in result['cases']),espn=result['espn_archive'])))
