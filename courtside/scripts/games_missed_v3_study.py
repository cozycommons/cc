"""One-pass, offline absence-shape experiment. Production SQLite is read-only.

Rules and acceptance frozen in docs/games-missed-v3-protocol.json. Wide history
is research only; the scored folds retain the exact packaged v2.1 history.
"""
from collections import defaultdict
import argparse
import json
import math
import random
from pathlib import Path
import sqlite3
import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'backend'))
from courtside import games_missed as gm
from games_missed_history import stitch
from rest_risk_history import query

CANDIDATES = ('recurrent', 'catastrophe', 'recent-recurrent', 'combined')


def shape(row, prior):
    spells = row.get('spells', [])
    catastrophic = bool(prior and gm.rotation(prior) and
                        max(spells, default=0) >= max(30, math.ceil(row['games']*.5)) and
                        max(spells, default=0) >= .75*sum(spells))
    return 'catastrophic' if catastrophic else 'recurrent' if sum(n >= 2 for n in spells) >= 3 else 'other'


def annotate(rows):
    index = {(r['pid'], r['season']): r for r in rows}
    return [dict(r, shape=shape(r, index.get((r['pid'], r['season']-1)))) for r in rows]


def build(root):
    path = str(root).replace("'", "''")
    boxes = query(f"SELECT DISTINCT season,game_date,team_id,athlete_id,athlete_display_name,coalesce(minutes,0) mins FROM read_parquet('{path}/player_box_*@*.parquet',union_by_name=true) WHERE season_type=2 AND team_id BETWEEN 1 AND 30 AND athlete_id IS NOT NULL AND season<=2026")
    ages = {(int(r['season']), r['player_name']): float(r['age']) for r in query(f"SELECT season,player_name,max(age) age FROM read_parquet('{path}/player_stats_advanced_*@*.parquet',union_by_name=true) WHERE season<=2026 GROUP BY ALL") if r['age']}
    teams, players = defaultdict(set), defaultdict(dict)
    for b in boxes:
        s,t,pid = int(b['season']), int(b['team_id']), int(b['athlete_id'])
        teams[s,t].add(b['game_date'])
        players[s,pid][t,b['game_date']] = b
    return annotate(stitch(players, teams, ages))


def mean(xs):
    return sum(xs)/len(xs) if xs else None


def summary(values):
    """Player-cluster percentile bootstrap; repeated case seasons stay together."""
    groups = defaultdict(list)
    for pid, v in values:
        groups[pid].append(v)
    if not groups:
        return dict(n=0, players=0, mean=None, interval=None)
    clusters = list(groups.values())
    rng = random.Random(12112)
    draws = sorted(mean([v for group in rng.choices(clusters,k=len(clusters)) for v in group]) for _ in range(2000))
    return dict(n=len(values), players=len(groups), mean=mean([v for _,v in values]), interval=[draws[49],draws[1949]])


def followup(rows, *, max_outcome=2026, case_keys=None):
    index = {(r['pid'],r['season']):r for r in rows}
    cases = [r for r in rows if r['shape']=='catastrophic' and
             (case_keys is None or (r['pid'],r['season']) in case_keys)]
    output = {}
    for lag in (1,2):
        for band in ('all','under 30','30-31','32+','unknown'):
            pairs=[]; absent=0; unmatched=0
            for case in cases:
                year=case['season']
                if year+lag>max_outcome:continue
                prior=index.get((case['pid'],year-1))
                group=gm.cell(prior,year)
                if band!='all' and group[0]!=band:continue
                outcome=index.get((case['pid'],year+lag))
                if outcome is None:
                    absent+=1;continue
                controls=[]
                for c in rows:
                    if c['season']!=year or c['pid']==case['pid'] or c['shape']=='catastrophic':continue
                    p=index.get((c['pid'],year-1)); o=index.get((c['pid'],year+lag))
                    if p and gm.rotation(p) and o and gm.cell(p,year)==group and abs(p['played']/p['games']-prior['played']/prior['games'])<=.15:
                        controls.append((abs(p['played']/p['games']-prior['played']/prior['games']),c['pid'],o))
                controls.sort(key=lambda t:(t[0],t[1]))
                controls=[o for _,_,o in controls[:5]]
                if not controls:
                    unmatched+=1;continue
                long=lambda r:float(max(r.get('spells',[]),default=0)>=max(30,math.ceil(.5*r['games'])))
                pairs.append(dict(pid=case['pid'],season=year,share=outcome['played']/outcome['games'],control=mean([o['played']/o['games'] for o in controls]),long=long(outcome),control_long=mean([long(o) for o in controls]),controls=len(controls)))
            output[f'{lag}:{band}']=dict(missing_outcome=absent,unmatched=unmatched,
                **{k:summary([(p['pid'],p[k]) for p in pairs]) for k in ('share','control','long','control_long')},
                share_gap=summary([(p['pid'],p['share']-p['control']) for p in pairs]),
                long_gap=summary([(p['pid'],p['long']-p['control_long']) for p in pairs]))
    return output


def candidate(rows,pid,target,variant,penalty):
    base=gm.estimate(rows,pid,target)
    if base is None:return None
    own=base['history']
    recurrent=sum(r.get('shape')=='recurrent' for r in own)>=2
    recency=.5 if variant in ('recent-recurrent','combined') else .8
    cat=variant in ('catastrophe','combined')
    weights=[recency**(target-r['season'])*(.25 if cat and r.get('shape')=='catastrophic' else 1.) for r in own]
    n=sum(w*r['games'] for w,r in zip(weights,own))
    p=(sum(w*r['played'] for w,r in zip(weights,own))+20*base['prior'])/(n+20)
    shrink=.8 if recurrent and variant!='catastrophe' else .5
    result=base['league']+shrink*(p-base['league'])
    back=penalty if cat and any(r['season']==target-1 and r.get('shape')=='catastrophic' for r in own) else 0.
    return max(0.,min(1.,result-back))


def score(rows,penalty):
    folds={}
    for year in (2025,2026):
        train=[r for r in rows if r['season']<year]
        scored=[]
        for r in rows:
            if r['season']!=year:continue
            b=gm.estimate(train,r['pid'],year)
            if b is None:continue
            h=b['history']; prior=sum(x['played'] for x in h)/sum(x['games'] for x in h)
            scored.append(dict(pid=r['pid'],prior=prior,y=r['played']/r['games'],baseline=b['share'],**{v:candidate(train,r['pid'],year,v,penalty) for v in CANDIDATES}))
        scored.sort(key=lambda r:(r['prior'],r['pid']))
        n=len(scored); dec=math.ceil(n*.1); quart=math.ceil(n*.25)
        bins={'bottom decile':scored[:dec],'bottom quartile':scored[:quart],'rest':scored[quart:]}
        baseline={name:{k:summary([(r['pid'],val(r)) for r in sample]) for k,val in [('predicted',lambda r:r['baseline']),('realized',lambda r:r['y']),('bias',lambda r:r['baseline']-r['y']),('mae',lambda r:abs(r['baseline']-r['y']))]} for name,sample in bins.items()}
        metrics={}
        for v in ('baseline',)+CANDIDATES:
            metrics[v]={}
            for name,sample in [('overall',scored),('quartile',scored[:quart])]:
                metrics[v][name]=dict(mae=summary([(r['pid'],abs(r[v]-r['y'])) for r in sample]),bias=summary([(r['pid'],r[v]-r['y']) for r in sample]),paired=summary([(r['pid'],abs(r[v]-r['y'])-abs(r['baseline']-r['y'])) for r in sample]))
        folds[year]=dict(n=n,bins=baseline,metrics=metrics)
    passes={}
    for v in CANDIDATES:
        results=[folds[y]['metrics'][v] for y in (2025,2026)]
        passes[v]=(all(x['overall']['paired']['mean']<=0 and x['quartile']['paired']['mean']<=0 for x in results)
                   and any(x['quartile']['paired']['interval'][1]<0 for x in results)
                   and all(abs(folds[y]['metrics'][v]['quartile']['bias']['mean'])<abs(folds[y]['metrics']['baseline']['quartile']['bias']['mean']) for y in (2025,2026)))
    return folds,passes


def run(root,database,output,wide_output):
    if output.exists():raise ValueError('One pass: output already exists')
    wide=build(root)
    wide_output.write_text(json.dumps(wide,separators=(',',':'))+'\n')
    follow=followup(wide)
    fit=followup([r for r in wide if 2002<=r['season']<2025],max_outcome=2024)
    penalty=max(0.,min(.25,-(fit['1:all']['share_gap']['mean'] or 0.)))
    rows=annotate(json.loads(Path(gm.__file__).with_name('games_missed_history.json').read_text()))
    folds,passes=score(rows,penalty)
    with sqlite3.connect(database.resolve().as_uri()+'?mode=ro',uri=True,timeout=30) as db:
        db.execute('PRAGMA query_only=ON')
        accounts=db.execute('SELECT count(*) FROM accounts').fetchone()[0]
        assert accounts==1
        live,target=gm.history(db)
    live=annotate(live)
    names=('Joel Embiid','Damian Lillard','Zion Williamson','Paul George','Trae Young','Jamal Murray','Kevin Durant','LeBron James','Bam Adebayo','Jalen Johnson')
    examples={}
    for name in names:
        pid=next(r['pid'] for r in live if r['name']==name)
        b=gm.estimate(live,pid,target)
        examples[name]={'baseline':b['share'] if b else None,**{v:candidate(live,pid,target,v,penalty) for v in CANDIDATES}}
    result=dict(folds=folds,passed=passes,followup=follow,fit=fit,penalty=penalty,examples=examples,accounts=accounts,coverage={y:{'rows':sum(r['season']==y for r in wide),'catastrophic':sum(r['season']==y and r['shape']=='catastrophic' for r in wide),'recurrent':sum(r['season']==y and r['shape']=='recurrent' for r in wide)} for y in sorted({r['season'] for r in wide})})
    with output.open('x') as f:json.dump(result,f,indent=2);f.write('\n')
    print(json.dumps(dict(passed=passes,penalty=penalty,coverage=result['coverage'])))


if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--descriptive-only',action='store_true',help='Widen follow-up evidence without fitting or rescoring any candidate')
    p.add_argument('--source',type=Path,required=True)
    p.add_argument('--database',type=Path,required=True)
    p.add_argument('--output',type=Path,required=True)
    p.add_argument('--wide-output',type=Path,required=True)
    a=p.parse_args()
    if a.descriptive_only:
        rows=build(a.source)
        a.wide_output.write_text(json.dumps(rows,separators=(',',':'))+'\n')
        with a.output.open('x') as f:
            json.dump(dict(followup=followup(rows),coverage={y:dict(rows=sum(r['season']==y for r in rows),catastrophic=sum(r['season']==y and r['shape']=='catastrophic' for r in rows)) for y in sorted({r['season'] for r in rows})}),f,indent=2)
            f.write('\n')
    else:
        run(a.source,a.database,a.output,a.wide_output)
