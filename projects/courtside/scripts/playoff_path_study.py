"""playoff-path-study-v1: wins for top 4, March tanking and rest, playoff volume, when to hold.

Research only (docs/playoff-path-study.md). Reads the nbastats research store through the DuckDB
CLI, the saved season-v2.1 capture in the Courtside database (read-only) and replays leagues with
research/league_sim. Writes JSON under research/playoff-path/. No forecast, lineup, autopilot,
trade gate or publish path reads anything here.

    .venv/bin/python -I scripts/playoff_path_study.py --part all
    .venv/bin/python -I scripts/playoff_path_study.py --part q4 --seasons holdout

Parts: q1v2 (season-v2.1 seed wins), q2 (March vs Oct-Feb), q4 (league replays: the Q1 generic
league, Q3 credited starts and the Q4 hold policies), report (rebuild the summary JSON).
"""
from __future__ import annotations

import argparse
import gzip
import json
import math
import os
import sqlite3
import sys
import time
from collections import defaultdict
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass
from datetime import date, timedelta
from pathlib import Path
from statistics import NormalDist
from typing import Iterable, Mapping, Sequence

import numpy as np
from scipy.stats import t as student_t

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT), str(ROOT / 'backend')]

from research.league_sim.data import _query, _quote, load_ages, load_seasons  # noqa: E402
from research.league_sim.league import (OPPONENT, STARTING_SLOTS, STREAM_MARGIN, STREAM_PER_DAY,  # noqa: E402
                                        STREAM_SPOTS, League, eligible, make_draws)
from research.league_sim.projections import build_tables, preseason  # noqa: E402
from research.league_sim.rules import SCORING, LeagueRules  # noqa: E402

OUT = ROOT / 'research' / 'playoff-path'
DATA = Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home() / '.local/share/courtside'))
STATS = DATA / 'nba-stats'
RULES = LeagueRules()

# Fixed before any Q4 result was read (registered in research/playoff-path/protocol.json).
PROTOCOL = {
    'id': 'playoff-path-study-v1',
    'registered': '2026-11-12',
    'seed': 1113,
    'q2_seasons': [2022, 2023, 2024, 2025, 2026],
    'q4_dev': [2022, 2023, 2024, 2025],
    'q4_holdout': 2026,
    'replications': 200,
    'policies': {
        'never': 'stream both rotating spots all season and through the playoff rounds (the opponents\' policy)',
        'deadline': 'from 10 days before the first playoff day (Feb 19 against a Mar 1 start), the two '
                    'rotating spots become playoff holds',
        'deadline-2w': 'the same switch 24 days before the playoffs',
        'deadline-4w': 'the same switch 38 days before the playoffs',
        'deadline-8w': 'the same switch 66 days before the playoffs',
    },
    'hold_rule': 'rotating spots = the two lowest rest-of-season values on the roster (as the stream policy). '
                 'Each day after the switch, for each unpinned rotating spot: the free agent with the highest '
                 'hold value replaces it if it beats the incumbent by 10 points, else the incumbent is pinned. '
                 'Hold value = shrunk ppg x min(1, shrunk availability) x team games in the two playoff rounds '
                 'x March factor. A pin is released after 4 straight missed team games and refilled the same '
                 'way. Pinned spots are never streamed; with both pinned the team stops streaming, playoffs '
                 'included. Adds come from the same matchup budget.',
    'march_factor': 'ratio of March 1-28 to pre-Feb-19 fantasy points per team game, pooled by the player\'s '
                    'team class on the decision day (conference rank 1-4, 5-6, 7-10, 11-15) and age group '
                    '(<=23, 24-29, >=30), shrunk toward 1 by 400 pre-window team games, fitted on seasons before '
                    'the replayed one only (2022 replays use 1.0: no earlier normal March in the store)',
    'hold_margin': 10.0,
    'release_after_missed': 4,
    'metrics': ['P(top 4)', 'P(title)', 'regular-season wins', 'points per playoff round'],
    'intervals': 'paired differences against never by replication (common random numbers); dev: mean of '
                 'season values +/- t(0.975, 3) x SD / sqrt(4); holdout: +/- 1.96 SE over replications',
    'decision_rule': 'a policy beats never only if its dev paired P(title) interval excludes 0 and the holdout '
                     'agrees in sign with an interval excluding 0',
}
POLICY_SWITCH_DAYS = {'never': None, 'deadline': 10, 'deadline-2w': 24, 'deadline-4w': 38, 'deadline-8w': 66}
HOLD_SPOTS = 2

EAST = frozenset({1, 2, 4, 5, 8, 11, 14, 15, 17, 18, 19, 20, 27, 28, 30})   # ESPN team ids
CLASSES = ('top', 'mid', 'bubble', 'lottery')
AGE_GROUPS = ('young', 'prime', 'veteran')
ROLES = ('star', 'starter', 'bench')
MARCH = ((3, 1), (3, 28))       # the real league's two playoff rounds: Mar 1-14 and Mar 15-28
ROUNDS = (((3, 1), (3, 14)), ((3, 15), (3, 28)))
DEADLINE = (2, 19)
FACTOR_PRIOR_GAMES = 400.0


# -- small reusable pieces (tests/test_playoff_path_study.py) --

def wilson(k: float, n: int, z: float = 1.96) -> tuple[float, float]:
    if not n:
        return (math.nan, math.nan)
    p = k / n
    centre = (p + z * z / (2 * n)) / (1 + z * z / n)
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / (1 + z * z / n)
    return (max(0.0, centre - half), min(1.0, centre + half))


def conference_class(rank: int) -> str:
    """Conference rank (1 = best) to the class used throughout: seeds 1-4, 5-6, play-in, lottery."""
    return 'top' if rank <= 4 else 'mid' if rank <= 6 else 'bubble' if rank <= 10 else 'lottery'


def age_group(age: float | None) -> str:
    if age is None:
        return 'prime'
    return 'young' if age <= 23 else 'veteran' if age >= 30 else 'prime'


def conference_ranks(results: Iterable[tuple[date, int, bool]], before: date) -> dict[int, int]:
    """Team -> conference rank by win share over games strictly before `before` (ties by team id)."""
    wins: dict[int, int] = defaultdict(int)
    games: dict[int, int] = defaultdict(int)
    for day, team, won in results:
        if day < before:
            games[team] += 1
            wins[team] += won
    ranks = {}
    for conf in (EAST, None):
        teams = [t for t in games if (t in EAST) == (conf is not None)]
        teams.sort(key=lambda t: (-wins[t] / games[t], t))
        ranks.update({t: k + 1 for k, t in enumerate(teams)})
    return ranks


def top_k_given_wins(samples: Iterable[tuple[float, bool]]) -> dict[float, tuple[int, int]]:
    """Final wins -> (trials, trials in the top k), from (wins, made_top_k) pairs."""
    table: dict[float, list[int]] = defaultdict(lambda: [0, 0])
    for wins, made in samples:
        table[wins][0] += 1
        table[wins][1] += bool(made)
    return {w: (n, k) for w, (n, k) in sorted(table.items())}


def shrunk_ratio(after: float, before: float, before_games: float, prior_games: float) -> float:
    """after/before ratio of per-team-game rates, shrunk toward 1 by prior_games of the before rate."""
    if before <= 0:
        return 1.0
    rate = before / before_games
    return (after + prior_games * rate) / (before + prior_games * rate) if before_games else 1.0


def across(values: Sequence[float]) -> tuple[float, float]:
    """Mean and t half-width with seasons as the independent units."""
    x = np.asarray(values, dtype=float)
    if len(x) < 2:
        return float(x.mean()), math.nan
    return float(x.mean()), float(student_t.ppf(0.975, len(x) - 1) * x.std(ddof=1) / math.sqrt(len(x)))


def _q(x: Sequence[float], qs=(0.1, 0.25, 0.5, 0.75, 0.9)) -> dict[str, float]:
    a = np.asarray(x, dtype=float)
    return {f'p{int(q * 100)}': float(np.quantile(a, q)) for q in qs} | {'mean': float(a.mean()), 'n': int(a.size)}


def _d(year: int, md: tuple[int, int]) -> date:
    return date(year, *md)


# -- Q1 from season-v2.1 --

def q1_v2(db_path: Path, captured_at: str | None, team_id: int) -> dict:
    """Re-run the saved season-v2.1 capture (same inputs, seed and scale) and keep per-trial seeds."""
    from courtside import forecast_model as assumptions
    from courtside import season_v2
    db = sqlite3.connect(db_path.resolve().as_uri() + '?mode=ro', uri=True)
    sql = ('SELECT payload FROM season_replays ' + ('WHERE captured_at=? ' if captured_at else '')
           + 'ORDER BY captured_at DESC')
    cap = None
    for (raw,) in db.execute(sql, (captured_at,) if captured_at else ()):
        cap = json.loads(raw)
        if (cap.get('season_v2') or {}).get('v2_scaled') and cap.get('season_v2_inputs'):
            break   # the latest capture whose season-v2.1 arm was computed
        cap = None
    if cap is None:
        raise SystemExit('no season-v2.1 capture with saved inputs')
    shadow = cap['season_v2']
    inputs = cap['season_v2_inputs']
    inputs = {**inputs, 'slot_counts': {int(k): v for k, v in inputs['slot_counts'].items()}}
    params = season_v2.load_parameters()
    trials, current = shadow['trials'], cap['matchup_id']
    draws, _ = season_v2.simulate_scores({**inputs, 'pool': None}, params, cap['calendar'], current,
                                         cap['scoring_date'], trials=trials, seed=shadow['seed'],
                                         absence=params['absence'],
                                         out_later=assumptions.SEASON_V2_CURRENT_PLAY['OUT_later'])
    scale = params['dispersion']['scales']['2w+']
    teams, fixed, rules = inputs['rosters'], cap['fixed'], inputs['rules']
    pairs = {int(k): v for k, v in inputs['pairings'].items()}
    count = len(teams)
    # season_v2.summarize's regular-season rule, per trial: scaled margins decide each week.
    from courtside.season_calibration import scale_margins
    margins = {}
    for week, pairings in pairs.items():
        for a, b in pairings:
            bank = fixed[a] - fixed[b] if week == current else 0
            m = [draws[week - 1][a][t] - draws[week - 1][b][t] + bank for t in range(trials)]
            margins[week, a, b] = scale_margins([m], scale)[0]
    seed_wins = [[] for _ in range(count)]   # wins of the team in seed k, per trial
    team_final = [[] for _ in range(count)]  # (wins, top4) per team
    for trial in range(trials):
        wins = [t['record']['wins'] + .5 * t['record'].get('ties', 0) for t in teams]
        points = [t['record']['pointsFor'] for t in teams]
        for week, pairings in pairs.items():
            for a, b in pairings:
                m = margins[week, a, b][trial]
                y = .5 if m == 0 else float(m > 0)
                wins[a] += y
                wins[b] += 1 - y
            points = [p + draws[week - 1][i][trial] + (fixed[i] if week == current else 0)
                      for i, p in enumerate(points)]
        order = sorted(range(count), key=lambda i: (-wins[i], -points[i], teams[i]['id']))
        for k, i in enumerate(order):
            seed_wins[k].append(wins[i])
            team_final[i].append((wins[i], k < rules['playoffs']))
    ours = next(i for i, t in enumerate(teams) if t['id'] == team_id)
    check = {t['id']: round(100 * sum(m for _, m in team_final[i]) / trials, 2) for i, t in enumerate(teams)}
    saved = {t['id']: t['playoff_pct'] for t in shadow['v2_scaled']['teams']}
    played = sum(teams[ours]['record'].get(k, 0) for k in ('wins', 'losses', 'ties'))
    remaining = rules['regular'] - played
    our_table = top_k_given_wins(team_final[ours])
    league_table = top_k_given_wins(x for per in team_final for x in per)
    return {
        'captured_at': cap['captured_at'], 'scoring_date': cap['scoring_date'], 'matchup_id': current,
        'trials': trials, 'scale_2w': scale, 'reproduces_saved_playoff_pct': check == saved,
        'our_team': {'id': teams[ours]['id'], 'record': teams[ours]['record'], 'remaining_weeks': remaining},
        'seed_wins': {str(k + 1): _q(seed_wins[k]) | {'dist': _dist(seed_wins[k])} for k in range(6)},
        'p_top4_given_wins_ours': {str(w): {'n': n, 'p': k / n, 'ci': wilson(k, n)} for w, (n, k) in our_table.items()},
        'p_top4_given_wins_league': {str(w): {'n': n, 'p': k / n, 'ci': wilson(k, n)} for w, (n, k) in league_table.items()},
        'our_wins': _q([w for w, _ in team_final[ours]]) | {'p_top4': sum(m for _, m in team_final[ours]) / trials},
        'teams': [{'id': t['id'], 'wins': t['record']['wins'], 'losses': t['record']['losses'],
                   'expected_wins': float(np.mean([w for w, _ in team_final[i]])),
                   'p_top4': sum(m for _, m in team_final[i]) / trials} for i, t in enumerate(teams)],
    }


def _dist(x: Sequence[float]) -> dict[str, float]:
    a = np.asarray(x)
    return {str(v): float(np.mean(a == v)) for v in np.unique(a)}


def wins_needed(table: Mapping[str, Mapping], have: float, remaining: int, levels=(0.5, 0.8, 0.9, 0.95)) -> dict:
    """Smallest final win total whose P(top 4) reaches each level, with remaining-week rates."""
    out = {}
    for level in levels:
        w = next((float(k) for k, v in sorted(table.items(), key=lambda kv: float(kv[0]))
                  if v['n'] >= 30 and v['p'] >= level), None)
        out[str(level)] = None if w is None else {
            'final_wins': w, 'from_remaining': w - have,
            'weekly_rate': (w - have) / remaining if remaining else None}
    return out


# -- Q2: March against Oct-Feb --

@dataclass
class Line:
    season: int
    day: date
    game: int
    player: int
    person: int | None
    team: int
    starter: bool
    played: bool
    minutes: float
    fpts: float


def load_lines(seasons: Sequence[int]) -> list[Line]:
    score = ' + '.join(f'({w} * coalesce({k}, 0))' for k, w in SCORING.items())
    paths = ', '.join(_quote(STATS / 'clean' / 'box' / f'season={s}' / '*.parquet') for s in seasons)
    sql = f"""SELECT season, game_date, game_id, espn_athlete_id, person_id, espn_team_id,
        coalesce(starter, false) AS starter,
        (NOT coalesce(did_not_play, false) AND coalesce(minutes, 0) > 0) AS played,
        coalesce(minutes, 0) AS minutes, {score} AS fpts
      FROM read_parquet([{paths}]) WHERE season_type = 2 AND espn_athlete_id IS NOT NULL
        AND espn_team_id BETWEEN 1 AND 30"""
    return [Line(int(r['season']), date.fromisoformat(r['game_date']), int(r['game_id']), int(r['espn_athlete_id']),
                 int(r['person_id']) if r['person_id'] not in ('', 'NULL') else None, int(r['espn_team_id']), r['starter'] == 'true',
                 r['played'] == 'true', float(r['minutes']), float(r['fpts']) if r['played'] == 'true' else 0.0)
            for r in _query(sql)]


def load_team_results(seasons: Sequence[int]) -> dict[int, list[tuple[date, int, bool]]]:
    paths = ', '.join(_quote(STATS / 'clean' / 'box' / f'season={s}' / '*.parquet') for s in seasons)
    sql = f"""WITH t AS (SELECT season, game_id, game_date, espn_team_id AS team, sum(coalesce(pts, 0)) AS pts
        FROM read_parquet([{paths}]) WHERE season_type = 2 AND espn_team_id BETWEEN 1 AND 30 GROUP BY ALL)
      SELECT a.season, a.game_date, a.team, (a.pts > b.pts) AS won
      FROM t a JOIN t b ON a.game_id = b.game_id AND a.team <> b.team"""
    out: dict[int, list] = defaultdict(list)
    for r in _query(sql):
        out[int(r['season'])].append((date.fromisoformat(r['game_date']), int(r['team']), r['won'] == 'true'))
    return dict(out)


def load_injury_days(seasons: Sequence[int]) -> dict[tuple[int, date], tuple[str, str]]:
    """(NBA person id, game date) -> (last status, last reason) on that day's official reports."""
    paths = ', '.join(_quote(STATS / 'clean' / 'injury_reports' / f'season={s}' / '*.parquet') for s in seasons)
    sql = f"""SELECT person_id, game_date, arg_max(status, report_datetime) AS status,
        arg_max(reason, report_datetime) AS reason
      FROM read_parquet([{paths}]) WHERE person_id IS NOT NULL AND game_date IS NOT NULL GROUP BY ALL"""
    return {(int(r['person_id']), date.fromisoformat(r['game_date'])): (r['status'], r['reason'] or '')
            for r in _query(sql)}


def _rest_reason(reason: str) -> bool:
    r = reason.lower()
    return 'rest' in r.split(';')[0] or 'management' in r or 'load' in r


@dataclass
class PlayerSeason:
    season: int
    player: int
    team: int
    cls: str            # Feb 19 conference class
    final_cls: str      # end-of-season conference class
    age: str
    role: str
    pre_games: int      # team games before Feb 19
    pre_gp: int
    pre_min: float
    pre_fpts: float
    mar_games: int      # team games Mar 1-28
    mar_gp: int
    mar_min: float
    mar_fpts: float
    late_games: int     # team games Mar 29 - end
    late_gp: int
    late_fpts: float
    last_played: date | None
    games_after_last: int   # team games after the last played game
    feb_rest_flag: bool     # Rest / Injury Management on a Feb 1-28 report
    out_into_march: bool    # missed the team's last 3 games before Mar 1
    shutdown_reason: str    # rest | injury | unlisted | '' (no shutdown)


def player_seasons(lines: Sequence[Line], results: Mapping[int, list], ages: Mapping[int, Mapping[int, float]],
                   injuries: Mapping[tuple[int, date], tuple[str, str]]) -> list[PlayerSeason]:
    by_season: dict[int, list[Line]] = defaultdict(list)
    for x in lines:
        by_season[x.season].append(x)
    out = []
    for season, rows in sorted(by_season.items()):
        year = season
        deadline, m0, m1 = _d(year, DEADLINE), _d(year, MARCH[0]), _d(year, MARCH[1])
        feb1 = date(year, 2, 1)
        ranks_feb = conference_ranks(results[season], deadline)
        ranks_end = conference_ranks(results[season], date(year, 12, 31))
        team_days: dict[int, list[date]] = defaultdict(list)
        for d_, t, _ in results[season]:
            team_days[t].append(d_)
        for t in team_days:
            team_days[t].sort()
        per: dict[int, list[Line]] = defaultdict(list)
        for x in rows:
            per[x.player].append(x)
        # Star cut: top 30 FPTS per played game before Feb 19 among players with >= 25 such games.
        pre_means = {}
        for p, xs in per.items():
            gp = [x.fpts for x in xs if x.played and x.day < deadline]
            if len(gp) >= 25:
                pre_means[p] = sum(gp) / len(gp)
        stars = set(sorted(pre_means, key=pre_means.get, reverse=True)[:30])
        for p, xs in per.items():
            xs.sort(key=lambda x: x.day)
            pre = [x for x in xs if x.day < deadline]
            if not pre:
                continue
            team = pre[-1].team
            days = team_days[team]
            joined = min(x.day for x in xs if x.team == team)   # a traded player's games start on arrival
            pre_games = sum(joined <= d_ < deadline for d_ in days)
            pre_played = [x for x in pre if x.played and x.team == team]
            pre_all = [x for x in pre if x.played]
            if len(pre_all) < 10:
                continue
            mpg = sum(x.minutes for x in pre_all) / len(pre_all)
            starts = sum(x.starter for x in pre_all) / len(pre_all)
            role = 'star' if p in stars else 'starter' if starts >= 0.5 and mpg >= 24 else \
                'bench' if mpg >= 12 else None
            if role is None:
                continue
            later = [x for x in xs if x.day >= deadline]
            if later and any(x.team != team for x in later):
                continue  # moved after the deadline (buyouts): no clean March denominator
            mar = [x for x in later if m0 <= x.day <= m1 and x.played]
            late = [x for x in later if x.day > m1 and x.played]
            played_days = [x.day for x in xs if x.played and x.team == team]
            last = max(played_days) if played_days else None
            after = sum(d_ > last for d_ in days) if last else len(days)
            shutdown = ''
            if last and after >= 5:
                reasons = [injuries.get((pre[-1].person, d_)) for d_ in days if d_ > last] if pre[-1].person else []
                listed = [r for r in reasons if r and r[0] == 'Out']
                shutdown = 'unlisted' if not listed else \
                    'rest' if sum(_rest_reason(r[1]) for r in listed) * 2 >= len(listed) else 'injury'
            person = pre[-1].person
            feb_flag = bool(person) and any(
                (st == 'Out' and _rest_reason(rs)) for d_ in days if feb1 <= d_ < m0
                for st, rs in [injuries.get((person, d_), ('', ''))])
            before_march = [d_ for d_ in days if d_ < m0][-3:]
            played_set = set(played_days)
            out_into = len(before_march) == 3 and not any(d_ in played_set for d_ in before_march)
            out.append(PlayerSeason(
                season, p, team, conference_class(ranks_feb.get(team, 15)), conference_class(ranks_end.get(team, 15)),
                age_group(ages.get(season, {}).get(p)), role, pre_games, len(pre_played),
                sum(x.minutes for x in pre_played), sum(x.fpts for x in pre_played),
                sum(m0 <= d_ <= m1 for d_ in days), len(mar), sum(x.minutes for x in mar), sum(x.fpts for x in mar),
                sum(d_ > m1 for d_ in days), len(late), sum(x.fpts for x in late), last, after,
                feb_flag, out_into, shutdown))
    return out


def _cluster_boot(rows: Sequence[PlayerSeason], stat, b: int = 400, seed: int = 7) -> tuple[float, float, float]:
    """Statistic with a 95% bootstrap interval over team-season clusters."""
    clusters: dict[tuple[int, int], list[PlayerSeason]] = defaultdict(list)
    for r in rows:
        clusters[r.season, r.team].append(r)
    keys = list(clusters)
    if not keys:
        return (math.nan, math.nan, math.nan)
    point = stat(rows)
    rng = np.random.default_rng(seed)
    draws = []
    for _ in range(b):
        pick = rng.integers(0, len(keys), len(keys))
        sample = [r for k in pick for r in clusters[keys[k]]]
        v = stat(sample)
        if not math.isnan(v):
            draws.append(v)
    lo, hi = (np.quantile(draws, [0.025, 0.975]) if draws else (math.nan, math.nan))
    return (point, float(lo), float(hi))


def _share(rows, gp: str, games: str) -> float:
    g = sum(getattr(r, games) for r in rows)
    return sum(getattr(r, gp) for r in rows) / g if g else math.nan


def _ratio_per_team_game(rows, a: str = 'mar') -> float:
    pre = sum(r.pre_fpts for r in rows) / max(1, sum(r.pre_games for r in rows))
    after = sum(getattr(r, f'{a}_fpts') for r in rows) / max(1, sum(getattr(r, f'{a}_games') for r in rows))
    return after / pre if pre else math.nan


def _mpg_ratio(rows) -> float:
    both = [r for r in rows if r.pre_gp and r.mar_gp]
    if not both:
        return math.nan
    return (sum(r.mar_min for r in both) / sum(r.mar_gp for r in both)) / (
        sum(r.pre_min for r in both) / sum(r.pre_gp for r in both))


def q2(ps: list[PlayerSeason]) -> dict:
    res: dict = {'n_player_seasons': len(ps), 'seasons': sorted({r.season for r in ps})}
    cells = {}
    for by in ('cls', 'final_cls'):
        for c in CLASSES:
            for role in ROLES + ('all',):
                rows = [r for r in ps if getattr(r, by) == c and (role == 'all' or r.role == role)]
                if len(rows) < 10:
                    continue
                cells[f'{by}:{c}:{role}'] = {
                    'n': len(rows), 'team_seasons': len({(r.season, r.team) for r in rows}),
                    'played_share_pre': _share(rows, 'pre_gp', 'pre_games'),
                    'played_share_mar': _cluster_boot(rows, lambda s: _share(s, 'mar_gp', 'mar_games')),
                    'played_share_late': _cluster_boot(rows, lambda s: _share(s, 'late_gp', 'late_games')),
                    'mpg_ratio_mar': _cluster_boot(rows, _mpg_ratio),
                    'fpts_per_team_game_ratio_mar': _cluster_boot(rows, _ratio_per_team_game),
                    'fpts_per_team_game_ratio_late': _cluster_boot(rows, lambda s: _ratio_per_team_game(s, 'late')),
                }
    res['cells'] = cells
    # Shutdowns: stars and starters who played >= 60% before Feb 19, last game >= 5 team games early.
    core = [r for r in ps if r.role in ('star', 'starter') and r.pre_games and r.pre_gp / r.pre_games >= 0.6]
    shut = [r for r in core if r.shutdown_reason]
    by_week = defaultdict(int)
    for r in shut:
        by_week[(r.last_played - _d(r.season, (2, 1))).days // 7] += 1
    res['shutdowns'] = {
        'core_n': len(core), 'shutdown_n': len(shut),
        'rate': len(shut) / len(core), 'rate_ci': wilson(len(shut), len(core)),
        'by_class': {c: _rate([r for r in core if r.cls == c], lambda r: bool(r.shutdown_reason)) for c in CLASSES},
        'started_before_mar28': _rate(shut, lambda r: r.last_played < _d(r.season, (3, 28))),
        'started_before_mar1': _rate(shut, lambda r: r.last_played < _d(r.season, (3, 1))),
        'reason': {k: sum(r.shutdown_reason == k for r in shut) for k in ('rest', 'injury', 'unlisted')},
        'last_game_week_from_feb1': {str(k): v for k, v in sorted(by_week.items())},
        'last_game_quantiles': _date_quantiles([(r.last_played - _d(r.season, (3, 1))).days for r in shut]),
    }
    # Signals by Mar 1 for losing March (played < 50% of Mar 1-28 team games), stars and starters.
    def lost(r):
        return r.mar_games > 0 and r.mar_gp / r.mar_games < 0.5
    core_m = [r for r in core if r.mar_games]
    signals = {
        'lottery_feb19': lambda r: r.cls == 'lottery',
        'top4_feb19': lambda r: r.cls == 'top',
        'feb_rest_or_management': lambda r: r.feb_rest_flag,
        'out_last3_before_mar1': lambda r: r.out_into_march,
        'veteran_30plus': lambda r: r.age == 'veteran',
        'veteran_on_lottery': lambda r: r.age == 'veteran' and r.cls == 'lottery',
    }
    res['base_lost_march'] = _rate(core_m, lost)
    res['signals'] = {name: {'with': _rate([r for r in core_m if f(r)], lost),
                             'without': _rate([r for r in core_m if not f(r)], lost)} for name, f in signals.items()}
    res['signal_walk_forward'] = _signal_walk_forward(core_m, lost)
    # Young risers against veteran shutdowns, lottery teams (Feb 19 class), all roles.
    lot = [r for r in ps if r.cls == 'lottery']
    res['tanking_age'] = {}
    for g in AGE_GROUPS:
        rows = [r for r in lot if r.age == g]
        res['tanking_age'][g] = {
            'n': len(rows),
            'played_share_pre': _share(rows, 'pre_gp', 'pre_games'),
            'played_share_mar': _cluster_boot(rows, lambda s: _share(s, 'mar_gp', 'mar_games')),
            'mpg_ratio_mar': _cluster_boot(rows, _mpg_ratio),
            'fpts_per_team_game_ratio_mar': _cluster_boot(rows, _ratio_per_team_game),
            'fpts_per_team_game_ratio_late': _cluster_boot(rows, lambda s: _ratio_per_team_game(s, 'late')),
            'risers_5': _rate([r for r in rows if r.mar_games],
                              lambda r: r.mar_fpts / r.mar_games - r.pre_fpts / r.pre_games >= 5),
        }
    res['factor_walk_forward'] = factor_walk_forward(ps)
    return res


def _rate(rows, f) -> dict:
    k = sum(bool(f(r)) for r in rows)
    return {'n': len(rows), 'k': k, 'p': k / len(rows) if rows else math.nan, 'ci': wilson(k, len(rows))}


def _date_quantiles(days_from_mar1: Sequence[int]) -> dict:
    if not days_from_mar1:
        return {}
    qs = np.quantile(days_from_mar1, [0.1, 0.25, 0.5, 0.75, 0.9])
    return {f'p{p}': f'Mar 1 {int(v):+d} d' for p, v in zip((10, 25, 50, 75, 90), qs)}


def _signal_walk_forward(rows, lost) -> dict:
    """Held-out Brier: base rate vs a rate table on (out_last3, feb_rest, lottery), fitted on earlier seasons."""
    out = {}
    for s in sorted({r.season for r in rows}):
        train = [r for r in rows if r.season < s]
        test = [r for r in rows if r.season == s]
        if len({r.season for r in train}) < 2:
            continue
        base = sum(map(lost, train)) / len(train)
        key = lambda r: (r.out_into_march, r.feb_rest_flag, r.cls == 'lottery')
        cell: dict = defaultdict(lambda: [0, 0])
        for r in train:
            cell[key(r)][0] += 1
            cell[key(r)][1] += lost(r)
        def pred(r):
            n, k = cell.get(key(r), (0, 0))
            return (k + 10 * base) / (n + 10)
        y = np.array([float(lost(r)) for r in test])
        out[str(s)] = {'n': len(test), 'brier_base': float(np.mean((y - base) ** 2)),
                       'brier_signals': float(np.mean((y - np.array([pred(r) for r in test])) ** 2)),
                       'lost_rate': float(y.mean())}
    return out


def fit_march_factor(ps: Sequence[PlayerSeason], before: int) -> dict[tuple[str, str], float]:
    """(class, age group) -> shrunk March/pre FPTS-per-team-game ratio from seasons < before."""
    train = [r for r in ps if r.season < before and r.mar_games]
    out = {}
    for c in CLASSES:
        for g in AGE_GROUPS:
            rows = [r for r in train if r.cls == c and r.age == g]
            pre = sum(r.pre_fpts for r in rows)
            pre_games = sum(r.pre_games for r in rows)
            # March points scaled to the pre window's team games so the ratio compares rates.
            mar_rate = sum(r.mar_fpts for r in rows) / max(1, sum(r.mar_games for r in rows))
            out[c, g] = shrunk_ratio(mar_rate * pre_games, pre, pre_games, FACTOR_PRIOR_GAMES) if rows else 1.0
    return out


def factor_walk_forward(ps: Sequence[PlayerSeason]) -> dict:
    """Held-out check of the March factor: per-player March FPTS per team game, MAE vs factor 1."""
    out = {}
    for s in sorted({r.season for r in ps}):
        if s - 1 not in {r.season for r in ps}:
            continue
        f = fit_march_factor(ps, s)
        test = [r for r in ps if r.season == s and r.mar_games and r.pre_games]
        y = np.array([r.mar_fpts / r.mar_games for r in test])
        base = np.array([r.pre_fpts / r.pre_games for r in test])
        adj = np.array([b * f[r.cls, r.age] for b, r in zip(base, test)])
        out[str(s)] = {'n': len(test), 'mae_flat': float(np.mean(np.abs(y - base))),
                       'mae_factor': float(np.mean(np.abs(y - adj))),
                       'factors': {f'{c}/{g}': round(v, 3) for (c, g), v in f.items()}}
    return out


# -- Q3 and Q4: league replays --

class HoldLeague(League):
    """League where team 0 switches its two rotating spots to playoff holds `switch` days before
    the first playoff day. Every other team, and team 0 before the switch, streams as in league_sim."""

    def __init__(self, *args, switch_days: int | None, march: Mapping[tuple[str, str], float],
                 cls_by_day: Sequence[Mapping[int, str]], age_of: Mapping[int, str], team_of: np.ndarray, **kw):
        super().__init__(*args, **kw)
        t = self.t
        first = next(p.start for p in t.periods if p.kind == 'playoff')
        last = t.periods[-1].end
        self.switch = None if switch_days is None else max(0, _day_index(t.days, t.days[first] - timedelta(days=switch_days)))
        self.pgames = t.has_game[first:last + 1].sum(axis=0)
        self.march, self.cls_by_day, self.age_of, self.team_of = march, cls_by_day, age_of, team_of
        self.pins: set[int] = set()
        self.missed = np.zeros(len(t.players), dtype=np.int32)
        self.seen_day = -1
        self.hold_log: list[tuple[int, int, int]] = []   # (day, add or kept, drop or -1)
        self.released = 0

    def _hold_value(self, i: int, p: int) -> float:
        j = self.t.index[p]
        cls = self.cls_by_day[i].get(int(self.team_of[i, j]), 'lottery')
        factor = self.march.get((cls, self.age_of.get(p, 'prime')), 1.0)
        return float(self.t.ppg[i, j] * min(1.0, self.t.avail[i, j]) * self.pgames[j] * factor)

    def _observe(self, i: int) -> None:
        t = self.t
        while self.seen_day < i - 1:   # only days strictly before today
            d = self.seen_day + 1
            g = t.has_game[d]
            self.missed = np.where(g & t.played[d], 0, np.where(g, self.missed + 1, self.missed))
            self.seen_day = d

    def _stream(self, i: int, k: int, fa_order: list[int]) -> None:
        if k != 0 or self.switch is None or i < self.switch:
            return super()._stream(i, k, fa_order)
        self._observe(i)
        team = self.teams[0]
        for p in list(self.pins):
            if p not in team.roster or self.missed[self.t.index[p]] >= PROTOCOL['release_after_missed']:
                self.pins.discard(p)
                self.released += p in team.roster
        while len(self.pins) < HOLD_SPOTS:
            free = [p for p in team.roster if p not in self.pins]
            spot = min(sorted(free, key=lambda p: (self._ros(i, p), p))[:HOLD_SPOTS - len(self.pins)],
                       key=lambda p: (self._hold_value(i, p), p))
            add = None
            if team.adds_left > 0:
                cands = [p for p in self.t.players if p not in self.rostered and self.waiver_until.get(p, -1) <= i]
                cands.sort(key=lambda p: (-self._hold_value(i, p), p))
                add = next((p for p in cands if self._available(i, p, team, spot)), None)
            if add is not None and self._hold_value(i, add) >= self._hold_value(i, spot) + PROTOCOL['hold_margin']:
                self._swap(i, 0, add, spot)
                self.pins.add(add)
                self.hold_log.append((i, add, spot))
            else:
                self.pins.add(spot)
                self.hold_log.append((i, spot, -1))
        # Stream only the rotating spots left unpinned (none while both are pinned).
        spots = HOLD_SPOTS - len(self.pins)
        for _ in range(STREAM_PER_DAY if spots else 0):
            if team.adds_left <= 0:
                return
            owner = self.lineup(i, team.roster)
            open_slots = {STARTING_SLOTS[s] for s in range(len(STARTING_SLOTS)) if s not in owner}
            if not open_slots:
                return
            starters = set(owner.values())
            free = sorted((p for p in team.roster if p not in self.pins), key=lambda p: (self._ros(i, p), p))[:spots]
            drops = [p for p in free if p not in starters]
            if not drops:
                return
            drop = min(drops, key=lambda p: (self._week(i, p), p))
            add = next((p for p in fa_order if self._available(i, p, team, drop)
                        and eligible(self.positions.get(p)) & open_slots), None)
            if add is None or self._week(i, add) < self._week(i, drop) + STREAM_MARGIN:
                return
            self._swap(i, 0, add, drop)


def _day_index(days: Sequence[date], d: date) -> int:
    from bisect import bisect_left
    return bisect_left(days, d)


def standings_all(league: League) -> dict:
    """Every team's wins and points, seeds, playoff round points and the champion (league_sim rules)."""
    t, rules = league.t, league.rules
    T = rules.teams
    wins = [0.0] * T
    points = [0.0] * T
    regular = [k for k, p in enumerate(t.periods) if p.kind == 'regular']
    for w, kp in enumerate(regular):
        for a, b in league.draws.schedule[w]:
            pa = league.teams[a].period_points.get(kp, 0.0)
            pb = league.teams[b].period_points.get(kp, 0.0)
            wins[a] += 1.0 if pa > pb else 0.5 if pa == pb else 0.0
            wins[b] += 1.0 if pb > pa else 0.5 if pa == pb else 0.0
        for k in range(T):
            points[k] += league.teams[k].period_points.get(kp, 0.0)
    seeds = sorted(range(T), key=lambda k: (-wins[k], -points[k], k))[:rules.playoff_teams]
    alive = seeds
    matchups = []
    for kp in (k for k, p in enumerate(t.periods) if p.kind == 'playoff'):
        nxt = []
        for a, b in zip(alive[:len(alive) // 2], alive[::-1][:len(alive) // 2]):
            pa = league.teams[a].period_points.get(kp, 0.0)
            pb = league.teams[b].period_points.get(kp, 0.0)
            matchups.append((kp, a, b, pa, pb))
            nxt.append(a if pa >= pb else b)
        alive = sorted(nxt, key=seeds.index)
    return {'wins': wins, 'points': points, 'seeds': seeds, 'champion': alive[0], 'matchups': matchups,
            'round_points': {k: [league.teams[x].period_points.get(kp, 0.0) for kp, p in enumerate(t.periods)
                                 if p.kind == 'playoff'] for k, x in enumerate(range(T))}}


_WORLD: dict = {}


def _init(world: dict) -> None:
    _WORLD.update(world)


def _replicate(job: tuple[int, int]) -> list[dict]:
    season, rep = job
    w = _WORLD[season]
    tables, pre, positions = w['tables'], w['pre'], w['positions']
    draws = make_draws(np.random.default_rng([PROTOCOL['seed'], season, rep]), len(tables.players),
                       len(tables.days), RULES)
    rows = []
    playoff = [k for k, p in enumerate(tables.periods) if p.kind == 'playoff']
    for policy, switch in POLICY_SWITCH_DAYS.items():
        lg = HoldLeague(tables, pre, positions, RULES, draws, OPPONENT, None, record=policy == 'never',
                        switch_days=switch, march=w['march'], cls_by_day=w['cls_by_day'], age_of=w['age_of'],
                        team_of=w['team_of'])
        lg.run()
        st = standings_all(lg)
        row = {'season': season, 'rep': rep, 'policy': policy, 'wins': st['wins'][0], 'points': st['points'][0],
               'top4': 0 in st['seeds'], 'title': st['champion'] == 0, 'seed': st['seeds'].index(0) + 1 if 0 in st['seeds'] else None,
               'round_points': st['round_points'][0], 'adds': lg.teams[0].adds,
               'pins_added': sum(1 for _, _, d in lg.hold_log if d >= 0), 'pins_kept': sum(1 for _, _, d in lg.hold_log if d < 0),
               'released': lg.released}
        # Points in each playoff round, for the semifinal opponent comparison under the same draws.
        row['round_won'] = [None, None]
        for kp, a, b, pa, pb in st['matchups']:
            if 0 in (a, b):
                r = playoff.index(kp)
                row['round_won'][r] = (pa >= pb) if a == 0 else (pb > pa)
        if policy == 'never':
            row['league_wins'] = st['wins']
            row['league_points'] = [round(x, 1) for x in st['points']]
            row['seed_wins'] = [st['wins'][k] for k in sorted(range(RULES.teams), key=lambda k: (-st['wins'][k], -st['points'][k], k))]
            row['playoff_matchups'] = [(playoff.index(kp), round(pa, 1), round(pb, 1)) for kp, a, b, pa, pb in st['matchups']]
            row['starts'] = _credited(lg, playoff)
        rows.append(row)
    return rows


def _credited(lg: League, playoff: Sequence[int]) -> list[list[tuple[int, float]]]:
    """Per playoff round, per team: (credited starts, points) from the lineup log."""
    t = lg.t
    out = [[[0, 0.0] for _ in range(RULES.teams)] for _ in playoff]
    for entry in lg.log:
        if entry[0] != 'lineup':
            continue
        _, i, k, owner = entry
        kp = t.period_of[i]
        if kp not in playoff:
            continue
        r = playoff.index(kp)
        for _, p in owner:
            j = t.index[p]
            if t.played[i, j]:
                out[r][k][0] += 1
                out[r][k][1] += float(t.fpts[i, j])
    return [[(a, round(b, 1)) for a, b in team] for team in out]


def build_world(seasons: Sequence[int], ps: Sequence[PlayerSeason], results: Mapping[int, list]) -> dict:
    loaded = load_seasons(STATS, seasons)
    ages = load_ages(STATS)
    world = {}
    for y, season in loaded.items():
        pre = preseason(season)
        tables = build_tables(season, pre, RULES)
        # Each day's conference class from games strictly before it.
        res = results[y]
        cls_by_day = []
        cache: dict[date, dict[int, str]] = {}
        for d in tables.days:
            if d not in cache:
                cache[d] = {t: conference_class(r) for t, r in conference_ranks(res, d).items()}
            cls_by_day.append(cache[d])
        team_of = _team_of(season, tables)
        age_of = {p: age_group(ages.get(y, {}).get(p)) for p in tables.players}
        march = fit_march_factor(ps, y) if any(r.season < y for r in ps) else {}
        world[y] = {'tables': tables, 'pre': pre, 'positions': season.positions, 'cls_by_day': cls_by_day,
                    'team_of': team_of, 'age_of': age_of, 'march': march}
    return world


def _team_of(season, tables) -> np.ndarray:
    """Team per day and player: the next listed team, the simulator's own roster rule."""
    D, P = len(tables.days), len(tables.players)
    day_ix = {d: i for i, d in enumerate(tables.days)}
    by_player: dict[int, list] = defaultdict(list)
    for r in season.rows:
        by_player[r.player].append((day_ix[r.day], r.team))
    out = np.full((D, P), -1, dtype=np.int64)
    for p, xs in by_player.items():
        xs.sort()
        j, k = tables.index[p], 0
        for i in range(D):
            while k < len(xs) - 1 and xs[k][0] < i:
                k += 1
            out[i, j] = xs[k][1]
    return out


def simulate(seasons: Sequence[int], reps: int, workers: int, ps, results) -> list[dict]:
    world = build_world(seasons, ps, results)
    jobs = [(y, r) for y in seasons for r in range(reps)]
    with ProcessPoolExecutor(workers, initializer=_init, initargs=(world,)) as pool:
        return [row for rows in pool.map(_replicate, jobs, chunksize=2) for row in rows]


# -- summaries of the replays --

def q1_sim(rows: Sequence[dict]) -> dict:
    never = [r for r in rows if r['policy'] == 'never']
    seed = {str(k + 1): _q([r['seed_wins'][k] for r in never]) for k in range(6)}
    pairs = [(w, i in _seeds_of(r)) for r in never for i, w in enumerate(r['league_wins'])]
    table = top_k_given_wins(pairs)
    return {'leagues': len(never), 'seasons': sorted({r['season'] for r in never}), 'seed_wins': seed,
            'p_top4_given_wins': {str(w): {'n': n, 'p': k / n, 'ci': wilson(k, n)} for w, (n, k) in table.items()}}


def _seeds_of(r: dict) -> set[int]:
    order = sorted(range(len(r['league_wins'])), key=lambda k: (-r['league_wins'][k], -r['league_points'][k], k))
    return set(order[:RULES.playoff_teams])


def q3_sim(rows: Sequence[dict]) -> dict:
    never = [r for r in rows if r['policy'] == 'never']
    starts, pts = [], []
    for r in never:
        for rnd in r['starts']:
            for s, p in rnd:
                starts.append(s)
                pts.append(p)
    s, p = np.array(starts, float), np.array(pts, float)
    slope, intercept = np.polyfit(s, p, 1)
    r2 = float(np.corrcoef(s, p)[0, 1] ** 2)
    pps = p / np.maximum(1, s)
    var = np.var(np.log(p[p > 0]))
    v_starts = np.var(np.log(s[p > 0]))
    v_pps = np.var(np.log(pps[p > 0]))
    margins = np.array([a - b for r in never for _, a, b in r['playoff_matchups']])
    sigma = float(np.std(margins, ddof=1))
    per_start = float(np.mean(pps))
    nd = NormalDist()
    # A typical playoff matchup: even teams, margin ~ N(0, sigma). +x points moves P(win) by Phi(x/sigma) - 1/2.
    value = {f'+{g} start': {'points': g * per_start, 'p_win': nd.cdf(g * per_start / sigma) - 0.5} for g in (1, 2, 3)}
    value_slope = {'+1 start (regression slope)': {'points': float(slope), 'p_win': nd.cdf(slope / sigma) - 0.5}}
    # Per-season spread of a team's own schedule (team-round) against points.
    return {'team_rounds': int(s.size), 'credited_starts': _q(s), 'round_points': _q(p),
            'points_per_start': _q(pps), 'slope_points_per_start': float(slope), 'intercept': float(intercept),
            'r2_points_on_starts': r2, 'log_variance': {'points': float(var), 'starts': float(v_starts),
                                                         'points_per_start': float(v_pps)},
            'playoff_margin_sd': sigma, 'playoff_matchups': int(margins.size), 'value_of_games': value | value_slope}


def q3_schedule(results: Mapping[int, list]) -> dict:
    """Games per NBA team in the literal Mar 1-14 and Mar 15-28 windows of past seasons."""
    out = {}
    for s, res in sorted(results.items()):
        days: dict[int, set[date]] = defaultdict(set)
        for d, t, _ in res:
            days[t].add(d)
        per = {}
        for name, (a, b) in zip(('mar1_14', 'mar15_28'), ROUNDS):
            counts = [sum(_d(s, a) <= d <= _d(s, b) for d in ds) for ds in days.values()]
            per[name] = {'min': min(counts), 'max': max(counts), 'mean': float(np.mean(counts)),
                         'dist': {str(c): counts.count(c) for c in sorted(set(counts))}}
        both = [sum(_d(s, MARCH[0]) <= d <= _d(s, MARCH[1]) for d in ds) for ds in days.values()]
        per['mar1_28'] = {'min': min(both), 'max': max(both), 'mean': float(np.mean(both)),
                          'dist': {str(c): both.count(c) for c in sorted(set(both))}}
        out[str(s)] = per
    return out


def q4(rows: Sequence[dict]) -> dict:
    by = defaultdict(dict)
    for r in rows:
        by[r['season'], r['policy']][r['rep']] = r
    seasons = sorted({r['season'] for r in rows})
    dev = [s for s in PROTOCOL['q4_dev'] if s in seasons]
    hold = PROTOCOL['q4_holdout'] if PROTOCOL['q4_holdout'] in seasons else None
    out = {'dev': dev, 'holdout': hold, 'policies': {}}
    for policy in POLICY_SWITCH_DAYS:
        entry = {'per_season': {}}
        for s in seasons:
            base, cur = by[s, 'never'], by[s, policy]
            keys = sorted(set(base) & set(cur))
            n = len(keys)
            def paired(f):
                d = np.array([f(cur[k]) - f(base[k]) for k in keys], float)
                return float(d.mean()), float(1.96 * d.std(ddof=1) / math.sqrt(n)) if n > 1 else math.nan
            made = [cur[k] for k in keys if cur[k]['top4']]
            entry['per_season'][str(s)] = {
                'n': n, 'top4': sum(cur[k]['top4'] for k in keys) / n, 'title': sum(cur[k]['title'] for k in keys) / n,
                'title_ci': wilson(sum(cur[k]['title'] for k in keys), n),
                'wins': float(np.mean([cur[k]['wins'] for k in keys])),
                'd_top4': paired(lambda r: float(r['top4'])), 'd_title': paired(lambda r: float(r['title'])),
                'd_wins': paired(lambda r: r['wins']),
                'd_round_points': paired(lambda r: sum(r['round_points'])),
                'title_given_top4': (sum(r['title'] for r in made) / len(made)) if made else math.nan,
                'adds': float(np.mean([cur[k]['adds'] for k in keys])),
                'pins_added': float(np.mean([cur[k]['pins_added'] for k in keys])),
                'released': float(np.mean([cur[k]['released'] for k in keys])),
            }
        for metric in ('top4', 'title', 'wins', 'title_given_top4'):
            entry[metric] = across([entry['per_season'][str(s)][metric] for s in dev]) if dev else None
        for metric in ('d_top4', 'd_title', 'd_wins', 'd_round_points'):
            entry[metric] = across([entry['per_season'][str(s)][metric][0] for s in dev]) if dev else None
        pooled = [r for s in dev for r in by[s, policy].values()]
        entry['pooled_dev_title'] = {'n': len(pooled), 'p': sum(r['title'] for r in pooled) / max(1, len(pooled)),
                                     'ci': wilson(sum(r['title'] for r in pooled), len(pooled))}
        if hold:
            entry['holdout'] = entry['per_season'][str(hold)]
        out['policies'][policy] = entry
    return out


ANCHORS = {'nov15': (11, 15), 'jan15': (1, 15), 'feb19': (2, 19)}
TIERS = {'core': (1, 120), 'fringe': (121, 200)}   # by season-to-date FPTS per played game


def churn(lines: Sequence[Line], results: Mapping[int, list]) -> dict:
    """How often a hold made on an anchor date is still healthy and in role in Mar 1-28.

    Eligible: >= 10 played games before the anchor and >= 7 of his team's last 10 games played.
    Survives: >= 70% of his anchor team's Mar 1-28 games played, with FPTS per played game at least
    85% of his pre-anchor mean. Tiers rank pre-anchor FPTS per played game (120 = 12 teams x 10
    starters; 121-200 is the streaming tier)."""
    by_season: dict[int, list[Line]] = defaultdict(list)
    for x in lines:
        by_season[x.season].append(x)
    out: dict = {}
    for name, md in ANCHORS.items():
        for tier, (lo, hi) in TIERS.items():
            per_season = {}
            for s, rows in sorted(by_season.items()):
                anchor = date(s - 1 if md[0] >= 8 else s, *md)
                m0, m1 = _d(s, MARCH[0]), _d(s, MARCH[1])
                team_days: dict[int, list[date]] = defaultdict(list)
                for d_, t, _ in results[s]:
                    team_days[t].append(d_)
                per: dict[int, list[Line]] = defaultdict(list)
                for x in rows:
                    per[x.player].append(x)
                cand = {}
                for p, xs in per.items():
                    pre = sorted((x for x in xs if x.day < anchor), key=lambda x: x.day)
                    played = [x for x in pre if x.played]
                    if len(played) < 10:
                        continue
                    team = pre[-1].team
                    last10 = sorted(d_ for d_ in team_days[team] if d_ < anchor)[-10:]
                    mine = {x.day for x in played if x.team == team}
                    if sum(d_ in mine for d_ in last10) < 7:
                        continue
                    cand[p] = (team, sum(x.fpts for x in played) / len(played))
                ranked = sorted(cand, key=lambda p: -cand[p][1])[lo - 1:hi]
                k = n = 0
                for p in ranked:
                    team, mean = cand[p]
                    games = [d_ for d_ in team_days[team] if m0 <= d_ <= m1]
                    mar = [x for x in per[p] if m0 <= x.day <= m1 and x.played and x.team == team]
                    n += 1
                    k += bool(games) and len(mar) / len(games) >= 0.7 and \
                        sum(x.fpts for x in mar) / len(mar) >= 0.85 * mean
                per_season[str(s)] = k / n if n else math.nan
            vals = [v for v in per_season.values() if not math.isnan(v)]
            out[f'{name}:{tier}'] = {'per_season': per_season, 'mean': across(vals), 'n_per_season': hi - lo + 1}
    return out


def _read_rows(path: Path) -> list[dict]:
    with gzip.open(path, 'rt') as f:
        return [json.loads(x) for x in f]


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--part', choices=('q1v2', 'q2', 'q4', 'report', 'all'), default='all')
    ap.add_argument('--seasons', choices=('dev', 'holdout', 'all'), default='all')
    ap.add_argument('--reps', type=int, default=PROTOCOL['replications'])
    ap.add_argument('--workers', type=int, default=max(1, (os.cpu_count() or 2) - 2))
    ap.add_argument('--captured-at', default=None)
    ap.add_argument('--team-id', type=int, default=3, help="our ESPN team id (the owner's)")
    args = ap.parse_args(argv)
    OUT.mkdir(parents=True, exist_ok=True)
    proto = OUT / 'protocol.json'
    if not proto.exists():
        proto.write_text(json.dumps(PROTOCOL, indent=1) + '\n')
    elif json.loads(proto.read_text()) != PROTOCOL:
        raise SystemExit('protocol.json differs from PROTOCOL: the registered protocol is frozen')
    start = time.time()
    if args.part in ('q1v2', 'all'):
        res = q1_v2(DATA / 'courtside.sqlite3', args.captured_at, args.team_id)
        res['wins_needed'] = wins_needed(res['p_top4_given_wins_ours'], res['our_team']['record']['wins'],
                                         res['our_team']['remaining_weeks'])
        (OUT / 'q1-season-v2.json').write_text(json.dumps(res, indent=1, default=float))
        print(f'q1v2 done {time.time() - start:.0f}s', flush=True)
    ps = None
    if args.part in ('q2', 'q4', 'all'):
        seasons = PROTOCOL['q2_seasons']
        results = load_team_results(seasons)
        lines = load_lines(seasons)
        ages = load_ages(STATS)
        injuries = load_injury_days(seasons)
        ps = player_seasons(lines, results, ages, injuries)
        print(f'q2 data {len(ps)} player-seasons {time.time() - start:.0f}s', flush=True)
    if args.part in ('q2', 'all'):
        res = q2(ps)
        res['churn'] = churn(lines, results)
        res['schedule'] = q3_schedule(results)
        (OUT / 'q2-march.json').write_text(json.dumps(res, indent=1, default=str))
        print(f'q2 done {time.time() - start:.0f}s', flush=True)
    if args.part in ('q4', 'all'):
        seasons = {'dev': PROTOCOL['q4_dev'], 'holdout': [PROTOCOL['q4_holdout']],
                   'all': PROTOCOL['q4_dev'] + [PROTOCOL['q4_holdout']]}[args.seasons]
        rows_path = OUT / 'replays.jsonl.gz'
        saved = _read_rows(rows_path) if rows_path.exists() else []
        fresh = simulate(seasons, args.reps, args.workers, ps, load_team_results(PROTOCOL['q2_seasons']))
        saved = [r for r in saved if r['season'] not in seasons] + fresh
        with gzip.open(rows_path, 'wt') as f:
            f.writelines(json.dumps(r) + '\n' for r in sorted(saved, key=lambda r: (r['season'], r['rep'], r['policy'])))
        print(f'q4 replays {len(fresh)} {time.time() - start:.0f}s', flush=True)
    if args.part in ('q4', 'report', 'all'):
        rows = _read_rows(OUT / 'replays.jsonl.gz')
        summary = {'protocol': PROTOCOL['id'], 'q1_sim': q1_sim(rows), 'q3_sim': q3_sim(rows), 'q4': q4(rows)}
        (OUT / 'replay-summary.json').write_text(json.dumps(summary, indent=1, default=float))
        print(f'report done {time.time() - start:.0f}s', flush=True)


if __name__ == '__main__':
    main()
