"""This league's rules, from ESPN mSettings saved in the Radar snapshot (read 2026-11-12)."""
from __future__ import annotations

from dataclasses import dataclass
from typing import Mapping

# FPTS = PTS + REB + 2 AST + 4 STL + 4 BLK - 2 TO + 2 FGM - FGA + FTM - FTA + 3PM
SCORING: Mapping[str, float] = {'pts': 1, 'reb': 1, 'ast': 2, 'stl': 4, 'blk': 4, 'tov': -2,
                                'fgm': 2, 'fga': -1, 'ftm': 1, 'fta': -1, 'fg3m': 1}

# lineupSlotCounts {0 PG:1, 1 SG:1, 2 SF:1, 3 PF:1, 4 C:1, 5 G:1, 6 F:1, 11 UTIL:3, 12 BE:3, 13 IR:1}.
# Scarcest first, as espn.lineup.SLOT_PRIORITY orders them for matching.
STARTING_SLOTS: tuple[str, ...] = ('C', 'PG', 'SG', 'SF', 'PF', 'G', 'F', 'UTIL', 'UTIL', 'UTIL')
POSITIONAL_SLOTS: tuple[str, ...] = STARTING_SLOTS[:7]

# Box scores carry one listed position. ESPN grants many players two positions (PG/SG, PF/C);
# this approximation is stricter than ESPN for those players.
ELIGIBLE: Mapping[str, frozenset[str]] = {
    'PG': frozenset({'PG', 'G', 'UTIL'}),
    'SG': frozenset({'SG', 'G', 'UTIL'}),
    'G': frozenset({'PG', 'SG', 'G', 'UTIL'}),
    'SF': frozenset({'SF', 'F', 'UTIL'}),
    'PF': frozenset({'PF', 'F', 'UTIL'}),
    'F': frozenset({'SF', 'PF', 'F', 'UTIL'}),
    'C': frozenset({'C', 'UTIL'}),
}
UTIL_ONLY = frozenset({'UTIL'})


def eligible(position: str | None) -> frozenset[str]:
    return ELIGIBLE.get(position or '', UTIL_ONLY)


def fantasy_points(box: Mapping[str, float]) -> float:
    return float(sum(weight * box[key] for key, weight in SCORING.items()))


@dataclass(frozen=True)
class LeagueRules:
    teams: int = 12
    roster: int = 13            # 10 starters + 3 bench; the IR slot is not simulated
    regular_weeks: int = 19     # matchupPeriodCount 19, matchupPeriodLength 1 week
    playoff_teams: int = 4      # playoffTeamCount 4, seeded by H2H record then points
    playoff_round_weeks: int = 2  # playoffMatchupPeriodLength 2
    adds_per_game_day: int = 1  # matchupAcquisitionLimit 1 per scoring period: 7 a normal week
    max_centers: int = 4        # positionLimits {"5": 4}: at most four C on a roster
    waiver_days: int = 1        # waiverHours 24: a dropped player is unavailable the next day

    @property
    def playoff_weeks(self) -> int:
        rounds = (self.playoff_teams - 1).bit_length()
        return rounds * self.playoff_round_weeks
