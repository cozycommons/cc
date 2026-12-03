"""returner-v1: an injured player's per-game value once he is back, from his own box lines. Unproven, display only.

Evidence: returner-value-v1 (research/returner/protocol.json, results-2026-11-15.json; box history 2004-2025,
reused split). A rotation player who left his last game hurt (minutes < 0.6 x his usual) came back at about his
season FPTS-per-minute rate times his last-5 minutes counting that exit game: bias -0.2 (dev) and -0.4 (confirm)
FPTS. Dropping the exit game overrated him by +3.4. Without an exit game, players came back below their
season average, more so the longer they sat (confirm-slice mean ratios below).

The stash board reads it; no forecast, lineup, autopilot, gate or publish path does.
"""
from __future__ import annotations

from statistics import median

VERSION = 'returner-v1'
EXIT = 0.6
MIN_PLAYED = 10   # the study's history requirement
# Confirm slice (2015-2025) mean of first-10-back FPTS / pre-absence season average, by team games missed.
RETURN_RATIO = ((5, 0.972), (10, 0.942), (20, 0.929), (None, 0.859))


def ratio(games_missed: int | None) -> float:
    """Return ratio for an absence of this many team games; unknown length takes the 11-20 bucket."""
    if games_missed is None:
        return RETURN_RATIO[2][1]
    for top, r in RETURN_RATIO:
        if top is None or games_missed <= top:
            return r
    return RETURN_RATIO[-1][1]


def value(games: list[tuple[float, float]], games_missed: int | None) -> dict | None:
    """(minutes, fpts) of his played games this season, oldest first -> his value once back, with its rule.

    An exit game (his last game, minutes under 0.6 x the median of the 10 before it) keeps counting: season
    rate x last-5 minutes. Otherwise the season average x the return ratio for the expected absence."""
    played = [(m, f) for m, f in games if m and m > 0 and f is not None]
    if len(played) < MIN_PLAYED:
        return None
    minutes = [m for m, _ in played]
    ref = median(minutes[-11:-1]) if len(minutes) > 1 else minutes[0]
    if minutes[-1] < EXIT * ref:
        rate = sum(f for _, f in played) / sum(minutes)
        recent = sum(minutes[-5:]) / len(minutes[-5:])
        return {'value': round(rate * recent, 2), 'rule': 'exit game counted: season rate x last-5 minutes',
                'version': VERSION, 'exit_game': True}
    average = sum(f for _, f in played) / len(played)
    r = ratio(games_missed)
    return {'value': round(average * r, 2), 'rule': f'season average x {r:.2f} back from {games_missed if games_missed is not None else "unknown"} games out',
            'version': VERSION, 'exit_game': False}
