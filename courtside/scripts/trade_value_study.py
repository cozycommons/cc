"""Bounded trade-value study. Production source is opened read-only; output is stdout.

Five candidates, one final split, no final-split retuning. Daily 12:00 UTC cuts
use the latest dated pregame projection and only boxes observed before the cut.
Current roster membership defines the cohort (survivorship limitation).
"""
import argparse
import json
import random
import sqlite3
import sys
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'backend'))
from courtside import autopilot, learned, minutes_trend as mt
from courtside.forecast_model import fit_shrink
from courtside.games_missed import ReadView
from courtside.fraud_watch import latest_feed

SPLIT = datetime(2026, 11, 4, 12, tzinfo=timezone.utc)
KS = (5, 10, 20)
VARIANTS = ('a_projection', 'b_floor', 'c_blend', 'd_minutes_blend', 'e_recent_blend')


def predict(row, variant, k):
    base, adjusted, mean, n = row['base'], row['baseline'], row['mean'], row['n']
    if variant == 'a_projection':
        return base
    if variant == 'b_floor':
        return max(adjusted, mean) if n else adjusted
    if variant == 'e_recent_blend':
        mean, n = row['recent'], min(n, 5)
    if not n:
        return adjusted if variant == 'd_minutes_blend' else base
    projection = adjusted if variant == 'd_minutes_blend' else base
    return (n*mean+k*projection)/(n+k)


class AsOfBoxes:
    """Filter late-collected boxes even in the minutes tripwire's historical scorer."""
    def __init__(self, db, cut):
        self.db, self.cut = db, cut.isoformat()

    def execute(self, sql, parameters=()):
        if 'FROM breakout_games WHERE' in sql:
            sql += " AND json_extract(payload, '$.observed_at') <= ?"
            parameters = (*parameters, self.cut)
        return self.db.execute(sql, parameters)


def panel(db, now):
    aid, season = db.execute('SELECT id,season FROM accounts').fetchone()
    store = ReadView(db)
    saved = store.get_preference(f'workbench:{aid}:{season}', {})
    ids = {e['playerPoolEntry']['player']['id'] for e in saved['_entries']}
    lines = mt.box_lines(db, aid, season)
    captures = defaultdict(list)
    for (pid, _), cap in mt.captures(db, aid, season).items():
        if pid in ids and not cap['fa']:
            captures[pid].append(cap)
    for caps in captures.values():
        caps.sort(key=lambda c: c['captured'])
    first = min(c['captured'] for caps in captures.values() for c in caps)
    cut = first.replace(hour=12, minute=0, second=0, microsecond=0)
    rows = []
    while cut < now:
        available = {pid: [c for c in caps if c['captured'] <= cut] for pid, caps in captures.items()}
        latest = {pid: caps[-1] for pid, caps in available.items() if caps}
        top = set(sorted(latest, key=lambda pid: -latest[pid]['baseline'])[:50])
        shrink = fit_shrink(db, aid, season, as_of=cut.isoformat())['factor']
        minutes = autopilot.minutes_read(AsOfBoxes(db, cut), aid, season, cut,
                    {pid: (c['baseline'], c['projected_minutes']) for pid, c in latest.items()}, enabled=True)
        cards = autopilot.apply_minutes([{'id': pid, 'projection': c['baseline']} for pid, c in latest.items()], minutes)
        feed = latest_feed(db, cut)
        injuries = {pid: r.get('status') for pid, r in feed.items()}
        pundit = autopilot.pundit_read(store, list(latest), cut, injuries=injuries)
        cards = autopilot.apply_pundit(cards, pundit)
        adjusted = {p['id']: p['projection']*shrink for p in cards}
        for pid, cap in latest.items():
            scoring = cap['scoring']
            if not scoring:
                continue
            games = [(g, mt.points(g['stats'], scoring)) for g in lines.get(pid, [])
                     if not g['dnp'] and g['minutes'] > 0 and g['observed'] <= now]
            games = [(g, p) for g, p in games if p is not None]
            prior = [p for g, p in games if g['tip'] < cut and g['observed'] <= cut]
            after = [(g, p) for g, p in games if g['tip'] > cut]
            if len(after) < 5:
                continue
            rows.append(dict(id=pid, cut=cut.isoformat(), top=pid in top, n=len(prior),
                mean=sum(prior)/len(prior) if prior else None,
                recent=sum(prior[-5:])/len(prior[-5:]) if prior else None,
                base=cap['baseline']*shrink, baseline=adjusted[pid],
                shipped=adjusted[pid]*learned.value('active_play'), actual=sum(p for _, p in after[:5])/5,
                settled=max(g['observed'] for g, _ in after[:5]).isoformat(),
                actual10=sum(p for _, p in after[:10])/10 if len(after)>=10 else None))
        cut += timedelta(days=1)
    return rows


def summary(rows, name, k, target='actual'):
    rows = [r for r in rows if r[target] is not None]
    if not rows:
        return None
    errors, gains = [], defaultdict(list)
    for r in rows:
        pred = r[name] if name in ('baseline', 'shipped') else predict(r, name, k)
        error = pred-r[target]
        errors.append(error)
        gains[r['id']].append(abs(r['baseline']-r[target])-abs(error))
    # Cluster resampling preserves overlapping target windows within each player.
    clusters = list(gains.values())
    rng = random.Random(1041)
    boot = []
    for _ in range(2000):
        sample = rng.choices(clusters, k=len(clusters))
        boot.append(sum(sum(c) for c in sample)/sum(len(c) for c in sample))
    boot.sort()
    return dict(rows=len(rows), players=len(clusters), mae=sum(map(abs, errors))/len(errors),
                bias=sum(errors)/len(errors), gain_ci=[boot[50],boot[1949]])


def run(db, now):
    rows = panel(db, now)
    train = [r for r in rows if r['cut'] < SPLIT.isoformat() and r['settled'] < SPLIT.isoformat()]
    final = [r for r in rows if r['cut'] >= SPLIT.isoformat()]
    ks = {v: min(KS, key=lambda k: sum(abs(predict(r,v,k)-r['actual']) for r in train)) for v in VARIANTS}
    return dict(split=SPLIT.isoformat(), asof=now.isoformat(), train_rows=len(train), ks=ks,
        cuts=sorted({r['cut'] for r in final}),
        scores={name: {group: {target: summary([r for r in group_rows if not top or r['top']],name,ks.get(name,10), target)
                 for target in ('actual','actual10')} for group,group_rows,top in
                 (('all',rows,False),('final',final,False),('all_top50',rows,True),('final_top50',final,True))}
                 for name in ('baseline','shipped')+VARIANTS})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--as-of', required=True, help='UTC outcome cutoff; fixes the research snapshot')
    args = parser.parse_args()
    path = Path.home()/'.local/share/courtside/courtside.sqlite3'
    with sqlite3.connect(path.as_uri()+'?mode=ro',uri=True,timeout=10) as db:
        db.execute('PRAGMA query_only=ON')
        print(json.dumps(run(db, mt.utc(args.as_of)), indent=2))
