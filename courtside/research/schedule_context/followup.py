"""Three bounded litmus checks, fixed in protocol-followup.json before scoring."""
from __future__ import annotations

import argparse
from collections import defaultdict, deque
import json
from pathlib import Path
import signal
import time

import numpy as np

from research.backtest import asof
from research.backtest.harness import adjust, clustered, p_above
from research.backtest.run import require_committed
from research.momentum.run import read
from research.schedule_context.run import build, fit_predict, mean, ROOT
from courtside import research_looks

VERSION = 'schedule-context-litmus-v2'
PROTOCOL = Path(__file__).with_name('protocol-followup.json')


def directional(panel, raw):
    """Append direction-specific, risk-centered features from strictly prior dates."""
    frozen = {(r['season'], r['event'], r['team'], r['pid']): {**r, 'context': list(r['context'])} for r in panel}
    anchors = defaultdict(list)
    for key in frozen:
        anchors[key[:3]].append(key)
    days = defaultdict(lambda: defaultdict(lambda: defaultdict(dict)))
    for r in raw:
        days[r['d']][r['season'], r['game_id']][r['team']][r['pid']] = r
    teams = defaultdict(lambda: deque(maxlen=20))
    players = defaultdict(lambda: deque(maxlen=20))
    counts = [[0, 0, 0] for _ in range(5)]
    total, big = 0, 0
    risk_rows = []
    for day, events in sorted(days.items()):
        updates = []
        for (season, event), sides in sorted(events.items()):
            if len(sides) != 2:
                continue
            margins = {t:next((r['margin'] for r in rs.values() if r['margin'] is not None), None)
                       for t,rs in sides.items()}
            if any(m is None for m in margins.values()) or abs(sum(margins.values())) > .01:
                continue
            a,b = sorted(sides)
            for team, opponent in ((a,b),(b,a)):
                own, other = teams[season,team], teams[season,opponent]
                gap = mean(list(own))-mean(list(other))
                bucket = sum(gap >= edge for edge in (-10,-5,5,10))
                prior = (big+4)/(total+20)/2
                n, wins, losses = counts[bucket]
                win, lose = (wins+20*prior)/(n+20), (losses+20*prior)/(n+20)
                if len(own) >= 5 and len(other) >= 5:
                    risk_rows.append(dict(d=day, season=season, event=event, team=team, win=win, loss=lose,
                        prior=prior, actual_win=int(margins[team]>=20), actual_loss=int(margins[team]<=-20)))
                for key in anchors[season,event,team]:
                    r = frozen[key]
                    past = list(players[season,team,r['pid']])
                    close = [g for g in past if abs(g['margin'])<20]
                    winning = [g for g in past if g['margin']>=20]
                    losing = [g for g in past if g['margin']<=-20]
                    def response(group, target):
                        if not close or not group:
                            return 0.
                        return ((mean([g[target] for g in group])-mean([g[target] for g in close]))
                                *len(group)/(len(group)+5)*len(close)/(len(close)+5))
                    win_share, loss_share = len(winning)/max(1,len(past)), len(losing)/max(1,len(past))
                    centered = {t:(win-win_share)*response(winning,t)+(lose-loss_share)*response(losing,t)
                                for t in ('minutes','fpts')}
                    start, minutes = r['base'][5], r['baseline_minutes']
                    r['context'] += [win,lose,win*start,lose*start,win*minutes/36,lose*minutes/36,
                                     centered['minutes']/10,centered['fpts']/10,gap*minutes/360,
                                     (win-lose)*start,(win-lose)*(1-start)]
                    r['win_probability'], r['loss_probability'] = win, lose
                updates.append((season,team,sides[team],margins[team],bucket))
        for season,team,actuals,margin,bucket in updates:
            teams[season,team].append(margin)
            for pid,r in actuals.items():
                if r['played']:
                    players[season,team,pid].append(dict(minutes=r['minutes'],fpts=r['fpts'],margin=margin))
            counts[bucket][0] += 1
            counts[bucket][1] += int(margin>=20)
            counts[bucket][2] += int(margin<=-20)
            total += 1
            big += int(abs(margin)>=20)
    return [frozen[r['season'],r['event'],r['team'],r['pid']] for r in panel], risk_rows


def conditional(panel):
    rows = []
    for r in panel:
        if r['minutes'] <= 0:
            continue
        play = max(.1,r['base'][4])
        baseline_minutes, baseline_fpts = r['baseline_minutes']/play,r['baseline_fpts']/play
        base = [baseline_minutes/36,baseline_fpts/40,*r['base'][2:]]
        rows.append({**r,'baseline_minutes':baseline_minutes,'baseline_fpts':baseline_fpts,'base':base})
    return rows


def interval(values, rows):
    return clustered(values,[r['pid'] for r in rows],[r['d'] for r in rows])


def matched(rows):
    controls = defaultdict(list)
    for r in rows:
        if not r['blowout'] and r['minutes']>0:
            controls[r['season'],r['pid'],r['starter']].append(r)
    groups = defaultdict(list)
    for r in rows:
        if not r['blowout'] or r['minutes']<=0:
            continue
        pool = [c for c in controls[r['season'],r['pid'],r['starter']]
                if abs(c['d']-r['d'])<=28 and abs(c['baseline_minutes']-r['baseline_minutes'])<=3]
        pool = sorted(pool,key=lambda c:(abs(c['d']-r['d']),c['d']))[:3]
        if not pool:
            continue
        cell = ('starter' if r['starter'] else 'bench_mixed')+('_win' if r['final_margin']>=20 else '_loss')
        groups[cell].append({**{k:r[k] for k in ('pid','d','season')},'controls':len(pool),
            **{t:(r[t]-r['baseline_'+t])-mean([c[t]-c['baseline_'+t] for c in pool]) for t in ('minutes','fpts')}})
    result = {}
    for key in ('starter_win','starter_loss','bench_mixed_win','bench_mixed_loss'):
        cell = groups[key]
        gate = [r for r in cell if 2020<=r['season']<=2025]
        holdout = [r for r in cell if r['season']==2026]
        sign = -1 if key.startswith('starter') else 1
        if gate:
            stats = {t:interval([r[t] for r in gate],gate) for t in ('minutes','fpts')}
            p = p_above(sign*stats['minutes']['mean'],stats['minutes']['se'],0.)
        else:
            stats, p = {},1.
        result[key] = dict(rows=len(gate),stats=stats,raw_p=p,expected_sign=sign,
            exposed_2026={t:interval([r[t] for r in holdout],holdout) for t in ('minutes','fpts')} if holdout else {})
    corrected = adjust({k:r['raw_p'] for k,r in result.items()},list(result))
    for key,r in result.items():
        r['adjusted_p'] = corrected[key]
        r['meaningful_pattern'] = bool(r['rows']>=50 and corrected[key]<.05 and
            r['expected_sign']*r['stats']['minutes']['mean']>=1 and r['exposed_2026'] and
            r['expected_sign']*r['exposed_2026']['minutes']['mean']>0)
    return result


def predict(panel, original=None):
    scored = []
    originals = {(r['season'],r['event'],r['team'],r['pid']):r for r in original or []}
    for season in range(2016,2027):
        train = [r for r in panel if r['season']<season]
        test = [r for r in panel if r['season']==season]
        if len(train)<100 or not test:
            continue
        predictions = {(t,c):fit_predict(train,test,t,c) for t in ('minutes','fpts') for c in (False,True)}
        if original is not None:
            old_train = [originals[r['season'],r['event'],r['team'],r['pid']] for r in train]
            old_test = [originals[r['season'],r['event'],r['team'],r['pid']] for r in test]
            old = {t:fit_predict(old_train,old_test,t,True) for t in ('minutes','fpts')}
        for i,r in enumerate(test):
            out = {**{k:r[k] for k in ('pid','d','season','event','team','minutes','fpts')}}
            for t in ('minutes','fpts'):
                out[t+'_control'] = float(predictions[t,False][i])
                out[t+'_candidate'] = float(predictions[t,True][i])
                if original is not None:
                    out[t+'_v1'] = float(old[t][i])
            scored.append(out)
    return scored


def summary(rows, reference='control'):
    result = {'rows':len(rows)}
    for t in ('minutes','fpts'):
        control = [abs(r[t+'_'+reference]-r[t]) for r in rows]
        candidate = [abs(r[t+'_candidate']-r[t]) for r in rows]
        result[t] = dict(control_mae=mean(control),candidate_mae=mean(candidate),
            delta=interval(np.asarray(candidate)-control,rows)) if rows else None
    return result


def score(panel, raw):
    enriched, risk = directional(panel,raw)
    all_rows = {'conditional_play':predict(conditional(panel)), 'directional_centered':predict(enriched,panel)}
    predictions = {}
    pvalues = {}
    for name,rows in all_rows.items():
        gate = [r for r in rows if 2020<=r['season']<=2025]
        predictions[name] = dict(gate=summary(gate),exposed_2026=summary([r for r in rows if r['season']==2026]))
        if name=='directional_centered':
            predictions[name]['vs_v1'] = summary(gate,'v1')
        for t in ('minutes','fpts'):
            delta = predictions[name]['gate'][t]['delta']
            pvalues[name+':'+t] = p_above(-delta['mean'],delta['se'],0.)
    corrected = adjust(pvalues,list(pvalues))
    for name,result in predictions.items():
        result['checks'] = {}
        for t,bar in (('minutes',.15),('fpts',.25)):
            delta = result['gate'][t]['delta']
            result['gate'][t]['adjusted_p'] = corrected[name+':'+t]
            result['checks'][t] = bool(corrected[name+':'+t]<.05 and delta['mean']<=-bar and
                                      result['exposed_2026'][t]['delta']['mean']<0)
        result['passed'] = all(result['checks'].values())
    risk_gate = [r for r in risk if 2020<=r['season']<=2025]
    risk_score = clustered([sum((r[k]-r['actual_'+k])**2-(r['prior']-r['actual_'+k])**2
                                for k in ('win','loss'))/2 for r in risk_gate],None,[r['d'] for r in risk_gate])
    return dict(matched=matched(panel),predictions=predictions,directional_brier_delta=risk_score,
                promotion='none: three post-hoc checks on reused historical proxies'),all_rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--reuse',action='store_true',required=True)
    parser.add_argument('--harness-retry',action='store_true',help='one documented loss/lose reporting recovery; no candidate changes')
    parser.add_argument('--output',type=Path,required=True)
    parser.add_argument('--private-rows',type=Path,required=True)
    args = parser.parse_args()
    if args.output.exists() or args.private_rows.exists():
        parser.error('one batch: outputs already exist')
    if args.private_rows.resolve().is_relative_to(ROOT):
        parser.error('row output must be outside the repository')
    sha = require_committed([PROTOCOL,Path(__file__),Path(__file__).with_name('run.py')])
    previous = [r for r in research_looks.entries() if r['study']==VERSION]
    if previous and not (args.harness_retry and len(previous)==2):
        parser.error('this fixed batch is spent')
    if args.harness_retry and not previous:
        parser.error('harness retry requires the recorded original attempt')
    looks = [research_looks.record(VERSION,split,reused=True,note=('Harness-only retry: loss/lose reporting KeyError, no scored output or parameter changes' if args.harness_retry
                        else 'Exactly3 litmus checks; post-hoc to v1, no tuning'))
             for split in ('box-history:2013-2025','box-form:2026')]
    signal.alarm(20*60)
    start = time.monotonic()
    raw = read(asof.source_files(asof.DEFAULT_ROOT,2013,2026))
    panel,_ = build(raw)
    result,rows = score(panel,raw)
    result.update(version=VERSION,code_sha=sha,protocol=json.loads(PROTOCOL.read_text()),looks=looks,
                  elapsed_seconds=round(time.monotonic()-start,2),
                  harness_recovery=('Original attempt failed on loss/lose reporting KeyError before any result was printed/saved. One harness-only retry; identical candidates, parameters and scores.' if args.harness_retry else None))
    args.private_rows.parent.mkdir(parents=True,exist_ok=True)
    args.private_rows.write_text(json.dumps(rows))
    args.private_rows.chmod(0o600)
    args.output.parent.mkdir(parents=True,exist_ok=True)
    args.output.write_text(json.dumps(result,indent=2)+'\n')
    print(json.dumps({k:result[k] for k in ('matched','predictions','elapsed_seconds')},indent=2))


if __name__=='__main__':
    main()
