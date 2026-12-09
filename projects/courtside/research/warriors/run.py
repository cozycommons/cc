"""warriors-bench-jump-v1 (protocol.json). Run from the repository root: python -m research.warriors.run."""
from collections import defaultdict
from pathlib import Path
import json
import random

from research.league_sim.data import load_positions
from research.rotation_signals.boxes import STATS, seasons

HERE = Path(__file__).resolve().parent
GSW = 9
SCORED = range(2020, 2027)


def events(year, positions):
    teams, _ = seasons(year)
    out = []
    for team, calendar in teams.items():
        days = sorted(calendar)
        games = [calendar[d] for d in days]
        last = {}
        for j in range(10, len(days) - 11):
            prior = games[j - 10:j]
            per_team = defaultdict(float)
            for g in prior:
                for p, line in g.items():
                    per_team[p] += line[0] / 10
            regulars = {p for p, m in per_team.items() if m >= 22}
            missing = {p for p in regulars if p not in games[j] and p not in games[j + 1]}
            if not missing:
                continue
            for p in set(games[j]) & set(games[j + 1]):
                played = [g[p] for g in prior if p in g]
                if len(played) < 5:
                    continue
                avg = sum(x[0] for x in played) / len(played)
                if avg > 18 or games[j][p][0] < avg + 6 or games[j + 1][p][0] < avg + 6:
                    continue
                if p in last and j - last[p] < 10:
                    continue
                last[p] = j
                base_min = per_team[p]
                base_fp = sum(g[p][1] for g in prior if p in g) / 10
                run_min = (games[j][p][0] + games[j + 1][p][0]) / 2
                after = games[j + 2:j + 12]
                out_min = sum(g[p][0] for g in after if p in g) / 10
                out_fp = sum(g[p][1] for g in after if p in g) / 10
                back = any(sum(1 for g in after if r in g) >= 5 for r in missing)
                out.append({'season': year, 'team': team, 'pid': p, 'date': days[j].isoformat(),
                            'pos': positions.get(year, {}).get(p), 'gsw': team == GSW, 'back': back,
                            'run_gain': run_min - base_min, 'min_gain': out_min - base_min,
                            'fp_gain': out_fp - base_fp, 'base_min': base_min, 'base_fp': base_fp})
    return out


def mean(rows, key):
    return sum(r[key] for r in rows) / len(rows) if rows else None


def boot_diff(a, b, key, n=2000, seed=71):
    """GSW minus others, resampling player-season clusters."""
    def clusters(rows):
        c = defaultdict(list)
        for r in rows:
            c[(r['pid'], r['season'])].append(r)
        return list(c.values())
    ca, cb, rng, diffs = clusters(a), clusters(b), random.Random(seed), []
    for _ in range(n):
        ra = [r for c in rng.choices(ca, k=len(ca)) for r in c]
        rb = [r for c in rng.choices(cb, k=len(cb)) for r in c]
        diffs.append(mean(ra, key) - mean(rb, key))
    diffs.sort()
    return {'diff': round(mean(a, key) - mean(b, key), 2),
            'ci95': [round(diffs[int(.025 * n)], 2), round(diffs[int(.975 * n) - 1], 2)]}


def cell(rows):
    return {'n': len(rows), 'players': len({(r['pid'], r['season']) for r in rows}),
            **{k: round(mean(rows, k), 2) if rows else None for k in ('base_min', 'run_gain', 'min_gain', 'fp_gain')},
            'retained': round(mean(rows, 'min_gain') / mean(rows, 'run_gain'), 2) if rows else None}


def main():
    positions = load_positions(STATS, SCORED)
    rows = [e for year in SCORED for e in events(year, positions)]
    gsw, rest = [r for r in rows if r['gsw']], [r for r in rows if not r['gsw']]
    result = {'protocol': 'warriors-bench-jump-v1', 'seasons': [SCORED[0], SCORED[-1]],
              'gsw': cell(gsw), 'league': cell(rest),
              'gsw_minus_league_min_gain': boot_diff(gsw, rest, 'min_gain'),
              'gsw_minus_league_fp_gain': boot_diff(gsw, rest, 'fp_gain'),
              'splits': {name: {'gsw': cell([r for r in gsw if f(r)]), 'league': cell([r for r in rest if f(r)])}
                         for name, f in (('regular_back', lambda r: r['back']), ('still_out', lambda r: not r['back']),
                                         ('centers', lambda r: r['pos'] == 'C'))},
              'gsw_events': sorted(({k: (round(v, 1) if isinstance(v, float) else v) for k, v in r.items()
                                     if k in ('date', 'pid', 'pos', 'back', 'base_min', 'run_gain', 'min_gain', 'fp_gain')}
                                    for r in gsw), key=lambda r: r['date'])}
    d = result['gsw_minus_league_min_gain']
    result['verdict'] = ('warriors discount' if d['diff'] <= -2.0 and d['ci95'][1] < 0
                         else 'no warriors-specific effect: use the league number')
    (HERE / 'results.json').write_text(json.dumps(result, indent=1) + '\n')
    print(json.dumps({k: v for k, v in result.items() if k != 'gsw_events'}, indent=1))


if __name__ == '__main__':
    main()
