"""Paired entertainment scenarios on the captured simulator's common draws. No decisions."""
from math import sqrt


def fair_price(probability, trials):
    p = min(1.,max(0.,probability))
    noise = 1.96*sqrt(p*(1-p)/trials)
    return dict(probability=round(p*100,2),yes_cents=round(p*100,2),no_cents=round((1-p)*100,2),
                decimal=round(1/p,2) if p else None,
                american=round(-100*p/(1-p) if p>=.5 else 100*(1-p)/p) if 0<p<1 else None,
                simulation_interval=[round(max(0,p-noise)*100,2),round(min(1,p+noise)*100,2)],
                trials=trials,basis='Our weekly win; fair conversion without fees or spread')


def evaluate(result,days,coverage):
    from .simulation import _trial_totals, _stream, player_draws
    args = dict(cv=result['cv'],bias=result['bias'],trials=result['trials'],seed=result['seed'],
                streams=result.get('streams'),spread=result.get('spread',1))
    wins,margins = _trial_totals(days,result['scores'],**args)
    n = result['trials']
    probability = sum(wins[-1])/n
    ordered = sorted(margins)
    summary = dict(by_day=[round(sum(w)/n*100) for w in wins],
                   margin_80=[round(ordered[min(n-1,int(n*q))]) for q in (.1,.9)])
    price = fair_price(probability,n)
    lookup = {(side,p['id']):p for d in days if d['date']==result['date']
              for side,players in enumerate(d['players']) for p in players}
    original = {(side,p['id']):p for d in result['days'] if d['date']==result['date']
                for side,players in enumerate(d['players']) for p in players}
    scales = []
    for side in (0,1):
        rng = _stream(result['seed'],'team',side)
        scales.append([max(.2,rng.gauss(1,result['bias'])) for _ in range(n)])
    benches = sorted([r for r in coverage if r['covered'] and r['on_court'] is False and r.get('fouls')!=6],
                     key=lambda r:(-r['before'],r['side'],str(r['id'])))[:4]
    selected = {(r['side'],r['id']) for r in benches}
    for row in coverage:
        if not row['covered']:
            continue
        key = row['side'],row['id']
        p = lookup[key]
        draw = player_draws(p,result['date'],cv=result['cv'],trials=n,seed=result['seed'],spread=result.get('spread',1))
        values = [a*b for a,b in zip(draw,scales[row['side']])]
        ordered = sorted(values)
        row['remaining_80'] = [round(ordered[min(n-1,int(n*q))],1) for q in (.1,.9)]
        if key not in selected:
            continue
        full = player_draws(original[key],result['date'],cv=result['cv'],trials=n,seed=result['seed'],spread=result.get('spread',1))
        full = [a*b for a,b in zip(full,scales[row['side']])]
        sign = 1 if row['side']==0 else -1
        # Remove the exact contribution, including its negative tail. A done player is deterministic zero.
        done = [m-sign*v for m,v in zip(margins,values)]
        resumed = [m+sign*(f-v) for m,f,v in zip(margins,full,values)]
        row['if_done_chance'] = round(sum(m>1e-9 for m in done)/n*100,2)
        row['if_pace_chance'] = round(sum(m>1e-9 for m in resumed)/n*100,2)
        row['scenario_basis'] = 'Only this player changes: zero more points or captured clock pace. Others retain rotation estimates.'
    return summary,dict(version='live-desk-v1',price=price,margin_80=summary['margin_80'],
        scenario_limit=4,scenario_basis='Two conditional scenarios, not a fitted return-to-production model',
        uncertainty='Simulation noise only; model uncertainty is not included')
