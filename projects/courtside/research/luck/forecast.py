"""luck-neutral-v1 (protocol-forecast.json). Run from the repository root: python -m research.luck.forecast."""
from __future__ import annotations

import json
from datetime import timedelta
from pathlib import Path

import numpy as np

from research.league_sim.run import across

from . import core

HERE = Path(__file__).resolve().parent
HORIZON, MIN_GAMES, MIN_MEAN, SPACING, MIN_FUTURE = 14, 5, 10.0, 5, 3
SUBSETS = {
    'all': lambda r: True,
    'hot': lambda r: r['trailing'] is not None and r['window_fp'] >= 1.2 * r['trailing'],
    'cold_domain': lambda r: r['cold'],
    'lucky': lambda r: r['window_luck'] >= 2,
    'unlucky': lambda r: r['window_luck'] <= -2,
    'stream_tier': lambda r: 15 <= r['season'] <= 30,
    'thin_history': lambda r: r['attempts'] < 300,
}


def anchors(year):
    games, team_days, history, league = core.load(year)
    last_day = max(max(d) for d in team_days.values())
    out = []
    for pid, played in games.items():
        next_ok = 0
        for i in range(MIN_GAMES - 1, len(played)):
            if i < next_ok:
                continue
            d, team = played[i][0], played[i][1]
            end = d + timedelta(days=HORIZON)
            if end > last_day:
                break
            upto = played[: i + 1]
            season = float(np.mean([g[3] for g in upto]))
            if season < MIN_MEAN:
                continue
            got = core.read(upto, history.get(pid), league, d)
            if got is None:
                continue
            future = [g for g in played[i + 1:] if d < g[0] <= end]
            if len(future) < MIN_FUTURE or any(g[1] != team for g in future):
                continue
            window = upto[-got['window']:]
            trailing = upto[: len(upto) - len(window)]
            window_fp = float(np.mean([g[3] for g in window]))
            trail = float(np.mean([g[3] for g in trailing])) if len(trailing) >= core.COLD_TRAILING else None
            neutral_season = season - got['season_luck']
            out.append(dict(
                observed=got['observed'], neutral=got['neutral'], season=season, window_fp=window_fp, trailing=trail,
                cold=bool(trail is not None and len(upto) >= core.COLD_GAMES and trail >= core.COLD_FLOOR
                          and window_fp <= core.COLD_SHARE * trail),
                window_luck=got['window_luck'], attempts=got['attempts'],
                actual=float(np.mean([g[3] for g in future])),
                future_luck=core.luck([g[4:] for g in future], got['rates']) / len(future),
                window_neutral_gap=(window_fp - got['window_luck']) - neutral_season))
            out[-1]['future_neutral_gap'] = out[-1]['actual'] - out[-1]['future_luck'] - neutral_season
            next_ok = i + SPACING
    return out


def slope(x, y):
    x, y = np.asarray(x), np.asarray(y)
    return float(np.cov(x, y, ddof=0)[0, 1] / x.var()) if len(x) > 2 and x.var() > 0 else None


def summarize(rows):
    out = {}
    for name, keep in SUBSETS.items():
        sub = [r for r in rows if keep(r)]
        if len(sub) < 20:
            continue
        a = np.array([r['actual'] for r in sub])
        cell = {'n': len(sub), 'actual': float(a.mean()),
                'window_luck': float(np.mean([r['window_luck'] for r in sub]))}
        for p in ('observed', 'neutral', 'season'):
            x = np.array([r[p] for r in sub])
            cell[f'{p}_rmse'] = float(np.sqrt(((x - a) ** 2).mean()))
            cell[f'{p}_mae'] = float(np.abs(x - a).mean())
            cell[f'{p}_bias'] = float((x - a).mean())
        cell['gain'] = cell['observed_rmse'] - cell['neutral_rmse']
        cell['mae_gain'] = cell['observed_mae'] - cell['neutral_mae']
        cell['luck_slope'] = slope([r['window_luck'] for r in sub], [r['future_luck'] for r in sub])
        cell['neutral_slope'] = slope([r['window_neutral_gap'] for r in sub], [r['future_neutral_gap'] for r in sub])
        out[name] = cell
    return out


def estimate(values):
    avg, hw = across(values)
    return [round(v, 3) for v in (avg, avg - hw, avg + hw)]


if __name__ == '__main__':
    from courtside.research_looks import record

    ledger = HERE.parent / 'looks.jsonl'
    import sys

    # The registered pass (results-forecast-before-exhibition-fix.json) ran while core.load still kept All-Star
    # weekend exhibition rows. `--repair` is the one disclosed rerun on the corrected loader: same protocol,
    # nothing tuned; the first pass stays the verdict of record if the two ever disagreed.
    note = ('Data repair rerun: All-Star exhibition rows dropped from the loader; protocol and constants unchanged.'
            if '--repair' in sys.argv else
            'One scoring pass per research/luck/protocol-forecast.json; boxes reused from rotation-heat-v1 and '
            'cold-slump-v1.')
    looks = [record('luck-neutral-v1', split, reused=True, path=ledger, note=note)
             for split in ('box-history:2013-2025', 'box-form:2026')]
    years = {y: summarize(anchors(y)) for y in range(2020, 2027)}
    dev = {}
    for cell in years[2020]:
        for key in years[2020][cell]:
            vals = [years[y].get(cell, {}).get(key) for y in range(2020, 2026)]
            if all(isinstance(v, (int, float)) for v in vals):
                dev[f'{cell}.{key}'] = estimate(vals)
    mean, lo, _ = dev['all.gain']
    exposed = years[2026]['all']['gain']
    verdict = ('pass' if lo > 0 and mean >= 0.25 and exposed > 0 else
               'fail: significant, below the useful bar' if lo > 0 and exposed > 0 else 'fail')
    (HERE / 'results-forecast.json').write_text(json.dumps(
        dict(protocol='research/luck/protocol-forecast.json', looks=looks, verdict=verdict, years=years, dev=dev),
        indent=2, allow_nan=False) + '\n')
    print(verdict, 'all gain', dev['all.gain'], '2026', round(exposed, 3))
    for cell in SUBSETS:
        if f'{cell}.gain' in dev:
            print(cell, 'n/season', dev[f'{cell}.n'][0], 'gain', dev[f'{cell}.gain'], 'mae gain', dev[f'{cell}.mae_gain'],
                  'bias obs', dev[f'{cell}.observed_bias'][0], 'neutral', dev[f'{cell}.neutral_bias'][0],
                  'luck slope', dev.get(f'{cell}.luck_slope', [None])[0],
                  'neutral slope', dev.get(f'{cell}.neutral_slope', [None])[0], '| 2026 gain',
                  round(years[2026].get(cell, {}).get('gain', float('nan')), 3))
