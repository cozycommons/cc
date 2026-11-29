"""Display how a midseason team switch changed a player's minutes and scoring basis."""
from __future__ import annotations

import argparse
from collections import defaultdict
from dataclasses import dataclass
from datetime import date, timedelta
from itertools import groupby
from pathlib import Path
from statistics import mean

from courtside import autopilot
from research.league_sim.data import BoxRow, load_rows

STATS = Path.home() / '.local/share/courtside/nba-stats'


@dataclass(frozen=True)
class Switch:
    player: int
    day: date
    old_team: int
    new_team: int
    old_minutes: float
    new_minutes: float
    season_rate: float
    baseline: float
    candidate: float


def anchors(rows: list[BoxRow]) -> list[Switch]:
    players = defaultdict(list)
    for row in rows:
        if row.played:
            players[row.player].append(row)
    switches = []
    for player, games in players.items():
        history = []
        previous = []
        for team, group in groupby(sorted(games, key=lambda g: g.day), key=lambda g: g.team):
            stint = list(group)
            first = stint[:3]
            if (len(previous) >= 10 and len(first) == 3
                    and (first[-1].day - first[0].day).days < 15
                    and mean(g.fpts for g in previous) >= 15):
                past = history + first
                cutoff = first[-1].day - timedelta(days=15)
                recent = [g for g in past[-5:] if g.day > cutoff]
                points = sum(g.fpts for g in past)
                rate = points / sum(g.minutes for g in past)
                inputs = {'players': {player: (points, len(past))},
                          'recent': {player: (sum(g.fpts for g in recent), len(recent))},
                          'observed': autopilot.COLD_VERSION}
                # A numeric projection unlocks the observed branch, which discards its value.
                card, = autopilot.apply_realized([{'id': player, 'projection': 0.0}], inputs, 1)
                minutes = mean(g.minutes for g in first)
                switches.append(Switch(player, first[-1].day, previous[-1].team, team,
                                       mean(g.minutes for g in previous), minutes, rate,
                                       card['projection'], max(0, minutes * rate)))
            history.extend(stint)
            previous = stint
    return switches


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--season', type=int, required=True, help='NBA season end year')
    parser.add_argument('--as-of', type=date.fromisoformat, help='include boxes through this date')
    args = parser.parse_args()
    rows, names = load_rows(STATS, [args.season])
    games = [g for g in rows.get(args.season, []) if not args.as_of or g.day <= args.as_of]
    print('team-switch-v1 | unproven | snapshot after third new-team appearance')
    print('Date        Player                    ESPN teams  Min old→new    FP/min   Observed   Shadow')
    cases = sorted(anchors(games), key=lambda s: (s.day, s.player), reverse=True)
    for s in cases:
        print(f'{s.day}  {names[s.player]:24} {s.old_team:2} → {s.new_team:<2}      '
              f'{s.old_minutes:4.1f} → {s.new_minutes:4.1f}    {s.season_rate:5.2f}'
              f'     {s.baseline:5.1f}    {s.candidate:5.1f}')
    if not cases:
        print('No qualifying midseason switches in the available boxes.')


if __name__ == '__main__':
    main()
