"""One fixed offline survival-landmark check on the original188 saved summaries."""
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
import argparse
import hashlib
import json
import random
import signal
import sqlite3
import zlib

from research.live_returns.run import ROOT, episodes, fitted, wilson
from research.backtest.run import require_committed
from courtside import research_looks
from courtside.live_returns import participants, seconds

VERSION = 'live-return-timing-v1'
PROTOCOL = Path(__file__).with_name('timing-protocol.json')
LANDMARKS = tuple(range(0,720,60))


def timed_episodes(summary):
    rows,reason = episodes(summary)
    if reason:
        return [],reason
    plays = sorted(summary['plays'],key=lambda p:int(p.get('sequenceNumber',0)))
    out = []
    for row in rows:
        pid = row['player_id']
        anchor = next((i for i,p in enumerate(plays) if p.get('type',{}).get('text')=='Substitution'
            and p.get('period',{}).get('number')==4 and len(participants(p))>=2
            and participants(p)[1]==pid and seconds(p['clock']['displayValue'])==row['seconds_left']),None)
        if anchor is None:
            continue
        delay = None
        for p in plays[anchor+1:]:
            kind,ids = p.get('type',{}).get('text',''),participants(p)
            if (kind=='Substitution' and ids and ids[0]==pid) or (kind!='Substitution' and 'Technical' not in kind and pid in ids):
                delay = row['seconds_left']-seconds(p['clock']['displayValue'])
                break
        if delay is not None and delay<0:
            continue
        assert (delay is not None)==bool(row['returned'])
        out.append({**row,'delay':delay})
    return out,None


def at_risk(rows,elapsed):
    return [r for r in rows if r['seconds_left']>elapsed and (r['delay'] is None or r['delay']>elapsed)]


def cells(rows):
    result = {}
    for elapsed in LANDMARKS:
        risk = at_risk(rows,elapsed)
        pooled = (sum(r['returned'] for r in risk)+1)/(len(risk)+2)
        keys = sorted({r['context'] for r in rows})
        for key in keys:
            group = [r for r in risk if r['context']==key]
            n,yes = len(group),sum(r['returned'] for r in group)
            if n:
                result.setdefault(key,{})[str(elapsed)] = dict(n=n,returns=yes,interval=wilson(yes,n),
                    estimate=round((yes+20*pooled)/(n+20),5))
    return result


def validate(rows):
    games = sorted({(r['start'],r['event']) for r in rows})
    earlier = {g for _,g in games[:int(.7*len(games))]}
    train,test = [r for r in rows if r['event'] in earlier],[r for r in rows if r['event'] not in earlier]
    pooled,original = fitted(train)
    conditional = cells(train)
    gaps = defaultdict(list)
    for elapsed in (60,120,180,240,300):
        for row in at_risk(test,elapsed):
            cell = conditional.get(row['context'],{}).get(str(elapsed),{})
            if cell.get('n',0)<20:
                continue
            b = original.get(row['context'],{}).get('estimate',pooled)
            c = cell['estimate']
            gaps[row['event']].append((c-row['returned'])**2-(b-row['returned'])**2)
    if not gaps:
        return dict(passed=False,n=0,games=0,gap=None,interval=None)
    keys,rng = sorted(gaps),random.Random(1116)
    means = []
    for _ in range(1000):
        values = [v for key in rng.choices(keys,k=len(keys)) for v in gaps[key]]
        means.append(sum(values)/len(values))
    means.sort()
    values = [v for group in gaps.values() for v in group]
    interval = [means[25],means[974]]
    return dict(passed=len(values)>=100 and len(keys)>=20 and interval[1]<0,n=len(values),games=len(keys),
                gap=sum(values)/len(values),interval=interval)


def run(database):
    inventory = json.loads(Path(__file__).with_name('results-2026-11-15.json').read_text())['sources']
    assert len(inventory)==188
    rows,excluded = [],defaultdict(int)
    db = sqlite3.connect(database.resolve().as_uri()+'?mode=ro',uri=True)
    try:
        for source in inventory:
            entry = db.execute("SELECT body FROM raw WHERE source='espn' AND endpoint='summary' AND key=?",(source['event_id'],)).fetchone()
            if not entry or hashlib.sha256(entry[0]).hexdigest()!=source['sha256']:
                raise ValueError('Original source body unavailable; no substitution allowed')
            found,reason = timed_episodes(json.loads(zlib.decompress(entry[0])))
            if reason:excluded[reason]+=1
            rows.extend({**r,'event':source['event_id'],'start':source['start']} for r in found)
    finally:db.close()
    validation = validate(rows)
    now = datetime.now(timezone.utc).isoformat()
    frozen = dict(version=VERSION,available_after=now,source_through=max(s['start'] for s in inventory),
                  contexts=cells(rows),validation=validation)
    report = dict(version=VERSION,episodes=len(rows),excluded=dict(excluded),validation=validation,
                  evidence='Reused same-season outcomes; entertainment only; no weekly-odds calibration claim')
    return report,frozen


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--database',type=Path,default=Path.home()/'.local/share/courtside/nba-stats/stats.sqlite3')
    parser.add_argument('--output',type=Path,required=True)
    args = parser.parse_args()
    if args.output.exists() or any(r['study']==VERSION for r in research_looks.entries()):
        parser.error('one scoring pass already spent')
    sha = require_committed([PROTOCOL,Path(__file__),ROOT/'backend/courtside/live_return_timing.py'])
    look = research_looks.record(VERSION,'espn-summary:2027-10-20-through-11-14',reused=True,note='One fixed elapsed-bench landmark model, original188 source hashes')
    signal.alarm(120)
    report,frozen = run(args.database)
    report.update(protocol=json.loads(PROTOCOL.read_text()),code_sha=sha,look=look)
    args.output.write_text(json.dumps(report,indent=2)+'\n')
    (ROOT/'backend/courtside/live_return_timing_model.json').write_text(json.dumps(frozen,indent=2)+'\n')
    print(json.dumps(report['validation']))


if __name__=='__main__':main()
