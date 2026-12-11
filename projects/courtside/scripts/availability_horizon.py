"""Offline pooled horizon fit from cached boxes; no production database or network.

2022 selects the decay time from a fixed grid; 2023–2025 score it unchanged.
Played origin is a healthy proxy, not a retrospective ACTIVE designation.
"""
import argparse
from collections import defaultdict
from datetime import date
import json
import math
from pathlib import Path
from games_missed_history import build
from rest_risk_history import query


def study(root):
    records = build(root)
    eligible = {(r['season'], r['pid']) for r in records if r['minutes'] >= 20 and r['played'] >= 10}
    path = str(root).replace("'", "''")
    boxes = query(f"SELECT DISTINCT season,game_date,team_id,athlete_id,coalesce(minutes,0) mins FROM read_parquet('{path}/player_box_202[2345]@*.parquet') WHERE season_type=2 AND team_id BETWEEN 1 AND 30")
    teams, players = defaultdict(set), defaultdict(dict)
    for b in boxes:
        s, t, pid = int(b['season']), int(b['team_id']), int(b['athlete_id'])
        day = date.fromisoformat(b['game_date'][:10]).toordinal()
        teams[s, t].add(day)
        if (s, pid) in eligible:
            players[s, t, pid][day] = float(b['mins']) > 0
    counts = defaultdict(lambda: [0, 0])
    for (s, t, pid), played in players.items():
        days = sorted(teams[s, t])
        for i, origin in enumerate(days):
            if not played.get(origin):
                continue
            for target in days[i+1:]:
                k = target-origin
                counts[s, k][0] += 1
                counts[s, k][1] += played.get(target, False)
    def league(year):
        rs = [r for r in records if r['season'] <= year and (r['season'], r['pid']) in eligible]
        return sum(r['played'] for r in rs)/sum(r['games'] for r in rs)
    def score(year, tau, floor):
        n = loss = old = 0
        for (s, k), (total, plays) in counts.items():
            if s != year:
                continue
            p = floor+(.945-floor)*math.exp(-max(0, k-1)/tau)
            loss += plays*(1-p)**2+(total-plays)*p*p
            old += plays*.03**2+(total-plays)*.97**2
            n += total
        return {'n': n, 'curve_brier': loss/n, 'flat_brier': old/n}
    grid = (7, 14, 30, 60, 120)
    tau = min(grid, key=lambda t: score(2022, t, league(2022))['curve_brier'])
    return {'tau_days': tau, 'grid': {t: score(2022,t,league(2022)) for t in grid},
            'long_run': league(2025), 'long_run_player_seasons': len(eligible),
            'long_run_games': sum(r['games'] for r in records if (r['season'],r['pid']) in eligible),
            'walk_forward': {y: {'floor': league(y-1), **score(y,tau,league(y-1))} for y in (2023,2024,2025)},
            'by_horizon': {f'{lo}-{hi}': {'n': sum(n for (s,k),(n,p) in counts.items() if lo<=k<=hi),
                'played': sum(p for (s,k),(n,p) in counts.items() if lo<=k<=hi)} for lo,hi in ((1,3),(4,7),(8,14),(15,30),(31,60),(61,120),(121,250))}}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', required=True, type=Path)
    args = parser.parse_args()
    print(json.dumps(study(args.source), indent=2))
