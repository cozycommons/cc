"""One registered scoring pass. Saves only counts and aggregate errors."""
from __future__ import annotations

import json
import random
from collections import defaultdict
from datetime import timedelta
from pathlib import Path
from statistics import mean, stdev

from courtside.research_looks import record
from research.league_sim.data import BoxRow, load_rows
from research.team_switch.board import STATS, anchors


def season_errors(games: list[BoxRow]) -> tuple[int, list[tuple[int, float, float]]]:
    cases = anchors(games)
    players = defaultdict(list)
    for g in sorted(games, key=lambda g: g.day):
        if g.played:
            players[g.player].append(g)
    errors = []
    for s in cases:
        following = [g for g in players[s.player] if s.day < g.day <= s.day + timedelta(days=28)][:5]
        if len(following) == 5 and all(g.team == s.new_team for g in following):
            target = mean(g.fpts for g in following)
            errors.append((s.player, abs(s.baseline - target), abs(s.candidate - target)))
    return len(cases), errors


def score() -> dict:
    looks = [record('team-switch-v1', split, reused=True, note='One pass; third new-team appearance.')
             for split in ('box-history:2013-2025', 'box-form:2026')]
    seasons = {}
    heldout = defaultdict(list)
    for year in range(2020, 2027):
        rows, _ = load_rows(STATS, [year])
        n, errors = season_errors(rows[year])
        gap = [a-b for _, a, b in errors]
        seasons[year] = {'eligible': n, 'unresolved': n-len(errors), 'scored': len(errors),
                         'observed_mae': mean(a for _, a, _ in errors) if errors else None,
                         'shadow_mae': mean(b for _, _, b in errors) if errors else None,
                         'advantage': mean(gap) if gap else None}
        if year == 2026:
            for player, a, b in errors:
                heldout[player].append(a-b)
    dev = [s['advantage'] for y, s in seasons.items() if y < 2026 and s['scored']]
    interval = None
    cleared = None
    if len(dev) == 6:
        width = 2.57058 * stdev(dev) / 6**0.5
        interval = [mean(dev)-width, mean(dev)+width]
        if heldout:
            cleared = interval[0] > 0 and mean(dev) >= 0.5 and seasons[2026]['advantage'] > 0
    bands = None
    if heldout:
        clusters = list(heldout.values())
        rng = random.Random(1126)
        draws = sorted(mean(x for group in rng.choices(clusters, k=len(clusters)) for x in group)
                       for _ in range(2000))
        bands = [draws[49], draws[1949]]
    return {'version': 'team-switch-v1', 'looks': looks, 'seasons': seasons,
            'dev_advantage': mean(dev) if len(dev) == 6 else None, 'dev_interval': interval,
            'heldout_players': len(heldout), 'heldout_interval': bands, 'cleared_bar': cleared}


if __name__ == '__main__':
    out = Path(__file__).with_name('results.json')
    with out.open('x') as stream:
        json.dump(score(), stream, indent=2)
        stream.write('\n')
