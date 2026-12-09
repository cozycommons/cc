"""march-v1.1 offline count tables (owner 2026-11-13): team tier on Feb 19 by conference rank now, and
each tier x role's fantasy points per team game in each fantasy-playoff round against before Feb 19.

Counts and ratios only, no fitted model. Reuses playoff-path-study-v1's data, conference-rank rule,
tiers (1-4 top, 5-6 mid, 7-10 bubble, 11-15 lottery), roles and player-season filter; seasons
2022-2026. The study's own `_mar` ratio is Mar 1-28 and `_late` is Mar 29 to season end, so neither
is a fantasy round: this script splits the same player-seasons into Mar 1-14 and Mar 15-28. Intervals
are the study's 95% team-season cluster bootstrap. Writes the research copy and the packaged copy
that runtime reads (runtime never reads parquet). Reused data: playoff-path look 2.

    .venv/bin/python -I scripts/march_tier_table.py
"""
import json
import sys
from collections import defaultdict
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT), str(ROOT / 'scripts'), str(ROOT / 'backend')]
from playoff_path_study import (CLASSES, ROLES, STATS, _cluster_boot, conference_class,  # noqa: E402
                                conference_ranks, load_injury_days, load_lines, load_team_results,
                                player_seasons)
from research.league_sim.data import load_ages  # noqa: E402

SEASONS = (2022, 2023, 2024, 2025, 2026)
CHECKPOINTS = ('11-01', '11-15', '12-01', '12-15', '01-01', '01-15', '02-01', '02-15')
WINDOWS = {'early': ((3, 1), (3, 14)), 'late': ((3, 15), (3, 28))}


def checkpoint(season, md):
    month, day = map(int, md.split('-'))
    return date(season - 1 if month >= 7 else season, month, day)


def tier_table(results):
    table = {}
    for md in CHECKPOINTS:
        pairs = []
        for season in SEASONS:
            final = conference_ranks(results[season], date(season, 2, 19))
            early = conference_ranks(results[season], checkpoint(season, md))
            pairs += [(early[t], conference_class(final[t])) for t in early if t in final]
        rows = []
        for rank in range(1, 16):
            cell = [tier for r, tier in pairs if abs(r - rank) <= 1]
            rows.append({'rank': rank, 'n': len(cell), 'p': {c: round(cell.count(c) / len(cell), 3) for c in CLASSES}})
        table[md] = rows
    return table


def ratio_table(ps, lines, results):
    """Per player-season, FPTS and team games in each round, then the study's pooled ratio per cell."""
    fpts, games = defaultdict(float), defaultdict(int)
    team_days = {s: defaultdict(set) for s in SEASONS}
    for s in SEASONS:
        for d_, t, _ in results[s]:
            team_days[s][t].add(d_)
    keys = {(r.season, r.player): r.team for r in ps}
    for x in lines:
        team = keys.get((x.season, x.player))
        if team is None or x.team != team or not x.played:
            continue
        for w, (a, b) in WINDOWS.items():
            if date(x.season, *a) <= x.day <= date(x.season, *b):
                fpts[x.season, x.player, w] += x.fpts
    for r in ps:
        for w, (a, b) in WINDOWS.items():
            games[r.season, r.player, w] = sum(date(r.season, *a) <= d_ <= date(r.season, *b) for d_ in team_days[r.season][r.team])

    def stat(w):
        def ratio(rows):
            pre = sum(r.pre_fpts for r in rows) / max(1, sum(r.pre_games for r in rows))
            after = sum(fpts[r.season, r.player, w] for r in rows) / max(1, sum(games[r.season, r.player, w] for r in rows))
            return after / pre if pre else float('nan')
        return ratio

    def cell(rows, w):
        point, lo, hi = _cluster_boot(rows, stat(w))
        return {'ratio': round(point, 3), 'interval': [round(lo, 3), round(hi, 3)], 'n': len(rows),
                'team_seasons': len({(r.season, r.team) for r in rows})}
    out = {w: {c: {role: cell([r for r in ps if r.cls == c and r.role == role], w) for role in ROLES}
               for c in CLASSES} for w in WINDOWS}
    league = {w: cell(ps, w) for w in WINDOWS}
    return out, league


def main():
    results = load_team_results(SEASONS)
    lines = load_lines(SEASONS)
    ps = player_seasons(lines, results, load_ages(STATS), load_injury_days(SEASONS))
    ratios, league = ratio_table(ps, lines, results)
    out = {'version': 'march-tiers-v1', 'seasons': list(SEASONS),
           'basis': 'Tier: count share of team-seasons in each conference class on Feb 19 (1-4 top, 5-6 mid, 7-10 '
                    'bubble, 11-15 lottery), by conference rank on the checkpoint date (win share, ties by team id), '
                    'ranks pooled ±1. Ratios: playoff-path-study-v1 player-seasons (Feb 19 class, study role), '
                    'FPTS per team game in Mar 1-14 (early) and Mar 15-28 (late) over before Feb 19, 95% team-season '
                    'cluster bootstrap. Counts and ratios, not a fit. Reused data: playoff-path look 2.',
           'checkpoints': tier_table(results), 'ratios': ratios, 'league': league}
    text = json.dumps(out, indent=1) + '\n'
    (ROOT / 'research/march/tiers.json').write_text(text)
    (ROOT / 'backend/courtside/march_tiers.json').write_text(text)
    for w in WINDOWS:
        print(w, 'league', league[w]['ratio'], {c: {r: ratios[w][c][r]['ratio'] for r in ROLES} for c in CLASSES})
    print([(r['rank'], r['p']) for r in out['checkpoints']['11-15']])


if __name__ == '__main__':
    main()
