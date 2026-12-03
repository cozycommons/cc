"""luck-neutral-v1 research core: component box lines and the as-of luck-neutral value.

A made shot is worth far more than a miss under this league's scoring (rules.SCORING): a two adds 4 FPTS
over a miss, a three 6, a free throw 2. Luck-neutral FPTS keep every attempt, rebound, assist, steal, block
and turnover as played and replace only the makes with expected makes at the player's as-of skill rate.
Constants are fixed in protocol-forecast.json; nothing here is fitted.
"""
from __future__ import annotations

from collections import defaultdict
from datetime import date, timedelta
from pathlib import Path

from research.league_sim.data import CLEAN_FIRST_SEASON, _latest_raw, _query, _quote, _season_sql
from research.league_sim.rules import SCORING

STATS = Path.home() / '.local/share/courtside/nba-stats'
KINDS = ('two', 'three', 'ft')
# FPTS a make adds over a miss: points plus the made-shot terms (the attempt is charged either way).
SWING = {'two': 2 * SCORING['pts'] + SCORING['fgm'],
         'three': 3 * SCORING['pts'] + SCORING['fgm'] + SCORING['fg3m'],
         'ft': SCORING['pts'] + SCORING['ftm']}
PRIOR = {'two': 100.0, 'three': 300.0, 'ft': 30.0}   # pseudo-attempts at last season's league rate
HISTORY_SEASONS = 2                                   # earlier seasons counted in a player's skill, full weight
# observed-v1.1 as shipped (backend/courtside/autopilot.py)
OBSERVED_GAMES, OBSERVED_MIN, OBSERVED_DAYS = 5, 3, 15
COLD_GAMES, COLD_TRAILING, COLD_FLOOR, COLD_SHARE, COLD_PERSIST = 10, 5, 20.0, 0.8, 0.25

_CLEAN = dict(fgm='fgm', fga='fga', fg3m='fg3m', fg3a='fg3a', ftm='ftm', fta='fta', pts='pts', reb='reb', ast='ast',
              stl='stl', blk='blk', tov='tov')
_RAW = dict(fgm='field_goals_made', fga='field_goals_attempted', fg3m='three_point_field_goals_made',
            fg3a='three_point_field_goals_attempted', ftm='free_throws_made', fta='free_throws_attempted',
            pts='points', reb='rebounds', ast='assists', stl='steals', blk='blocks', tov='turnovers')


def _sql(stats: Path, year: int) -> str:
    # team_id IS NOT NULL drops All-Star weekend exhibitions, which the clean layer files under season_type 2
    # with an ESPN team id only (research.league_sim.data._rows_sql filters the same way).
    names = _CLEAN if year >= CLEAN_FIRST_SEASON else _RAW
    fp = ' + '.join(f'({w} * {names[k]})' for k, w in SCORING.items())
    complete = ' AND '.join(f'{names[k]} IS NOT NULL' for k in names)
    cols = ', '.join(f'coalesce({names[k]}, 0) AS {k}' for k in ('fgm', 'fga', 'fg3m', 'fg3a', 'ftm', 'fta'))
    if year >= CLEAN_FIRST_SEASON:
        return f"""SELECT {year} AS season, game_date AS day, espn_athlete_id AS player, espn_team_id AS team,
            (NOT coalesce(did_not_play, false) AND coalesce(minutes, 0) > 0 AND {complete}) AS played,
            coalesce(minutes, 0) AS minutes, coalesce({fp}, 0) AS fp, {cols}
          FROM read_parquet({_quote(stats / 'clean' / 'box' / f'season={year}' / '*.parquet')})
          WHERE season_type = 2 AND team_id IS NOT NULL AND espn_athlete_id IS NOT NULL"""
    files = '[' + ', '.join(_quote(p) for p in _latest_raw(stats, 'player_box', range(year - 1, year + 2))) + ']'
    return f"""SELECT {year} AS season, day, player, team, played, minutes, fp, fgm, fga, fg3m, fg3a, ftm, fta FROM (
          SELECT game_date AS day, athlete_id AS player, team_id AS team,
            (NOT coalesce(did_not_play, false) AND coalesce(try_cast(minutes AS DOUBLE), 0) > 0 AND {complete}) AS played,
            coalesce(try_cast(minutes AS DOUBLE), 0) AS minutes, coalesce({fp}, 0) AS fp, {cols},
            row_number() OVER (PARTITION BY athlete_id, game_id ORDER BY filename DESC) AS k
          FROM read_parquet({files}, union_by_name = true, filename = true)
          WHERE season_type = 2 AND team_id BETWEEN 1 AND 30 AND athlete_id IS NOT NULL
            AND {_season_sql('game_date')} = {year}) WHERE k = 1"""


def load(year: int, stats: Path = STATS):
    """One season for scoring plus the skill history before it.

    Returns (games, team_days, history, league):
    games {player: [(day, team, minutes, fp, m2, a2, m3, a3, mf, af)]} played games of `year`, by day;
    team_days {team: sorted game days}; history {player: [m2, a2, m3, a3, mf, af]} over the two earlier
    seasons; league {kind: rate} from the season before (all players)."""
    sql = ' UNION ALL '.join(_sql(stats, y) for y in range(year - HISTORY_SEASONS, year + 1))
    games, team_days = defaultdict(list), defaultdict(set)
    history = defaultdict(lambda: [0.0] * 6)
    last = [0.0] * 6
    for r in _query(sql):
        season, played = int(r['season']), r['played'] == 'true'
        day, player, team = date.fromisoformat(r['day']), int(r['player']), int(r['team'])
        if season == year:
            team_days[team].add(day)
        if not played:
            continue
        fgm, fga, m3, a3, mf, af = (float(r[k]) for k in ('fgm', 'fga', 'fg3m', 'fg3a', 'ftm', 'fta'))
        line = (fgm - m3, fga - a3, m3, a3, mf, af)
        if season == year:
            games[player].append((day, team, float(r['minutes']), float(r['fp']), *line))
        else:
            history[player] = [a + b for a, b in zip(history[player], line)]
            if season == year - 1:
                last = [a + b for a, b in zip(last, line)]
    for rows in games.values():
        rows.sort()
    league = {kind: last[2 * k] / last[2 * k + 1] for k, kind in enumerate(KINDS)}
    return dict(games), {t: sorted(d) for t, d in team_days.items()}, dict(history), league


def skill(totals, league):
    """{kind: rate}: makes and attempts shrunk toward the league rate at PRIOR pseudo-attempts."""
    return {kind: (totals[2 * k] + PRIOR[kind] * league[kind]) / (totals[2 * k + 1] + PRIOR[kind])
            for k, kind in enumerate(KINDS)}


def luck(lines, rates):
    """FPTS from makes over expectation, summed over box lines (m2, a2, m3, a3, mf, af)."""
    return sum(SWING[kind] * (sum(g[2 * k] for g in lines) - rates[kind] * sum(g[2 * k + 1] for g in lines))
               for k, kind in enumerate(KINDS))


def observed(days, values, day, cold=True):
    """observed-v1.1 per played game on any per-game values through `day`; None under its 3-game minimum.
    cold=False is observed-v1 (the halfway blend alone)."""
    window = [i for i, d in enumerate(days) if d > day - timedelta(days=OBSERVED_DAYS)][-OBSERVED_GAMES:]
    if len(window) < OBSERVED_MIN:
        return None
    n, total = len(values), sum(values)
    recent = sum(values[i] for i in window)
    trailing_games = n - len(window)
    if cold and n >= COLD_GAMES and trailing_games >= COLD_TRAILING:
        trailing, now = (total - recent) / trailing_games, recent / len(window)
        if trailing >= COLD_FLOOR and now <= COLD_SHARE * trailing:
            return max(0.0, trailing - COLD_PERSIST * (trailing - now))
    return max(0.0, (recent / len(window) + total / n) / 2)


def read(played, history, league, day):
    """Both values for one player after his games through `day` (`played` holds only those games).

    Returns None under observed-v1's minimum, else dict(observed, neutral, window, season_luck, window_luck,
    rates, attempts): `observed` is the shipped value on FPTS, `neutral` the same rule on luck-neutral FPTS."""
    days = [g[0] for g in played]
    base = observed(days, [g[3] for g in played], day)
    if base is None:
        return None
    totals = list(history) if history else [0.0] * 6
    for g in played:
        for k in range(6):
            totals[k] += g[4 + k]
    rates = skill(totals, league)
    neutral = [g[3] - luck([g[4:]], rates) for g in played]
    window = [i for i, d in enumerate(days) if d > day - timedelta(days=OBSERVED_DAYS)][-OBSERVED_GAMES:]
    return dict(observed=base, neutral=observed(days, neutral, day), window=len(window),
                window_luck=sum(played[i][3] - neutral[i] for i in window) / len(window),
                season_luck=sum(g[3] - x for g, x in zip(played, neutral)) / len(played),
                rates=rates, attempts=totals[1] + totals[3])
