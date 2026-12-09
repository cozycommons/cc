"""As-of projections: a pre-season prior from earlier seasons, then a daily shrunk baseline.

Every constant here is declared in protocol.json before scoring and is not fitted or tuned on
simulated results. Preseason values read only earlier seasons. Daily tables are filled by a
clock: the row for day i is written before any box score dated day i or later is observed.
"""
from __future__ import annotations

from collections import defaultdict, deque
from dataclasses import dataclass
from datetime import date, timedelta
from statistics import median
from typing import Sequence

import numpy as np

from .data import AsOf, BoxRow, Season
from .rules import LeagueRules

SEASON_WEIGHTS = (5.0, 4.0, 3.0)   # last, two and three seasons back (Marcel-style)
PPG_PRIOR_GAMES = 15.0             # regress toward the population mean by 15 games
AVAIL_PRIOR_GAMES = 20.0           # and availability toward ROOKIE_AVAIL by 20 team games
ROOKIE_AVAIL = 0.70
DEFAULT_AGE = {True: 21.0, False: 27.0}   # rookie, veteran when no age is on file
EXPECTED_SEASON_GAMES = 82.0       # pre-season games are not read from the replayed schedule
INSEASON_PRIOR_GAMES = 10.0        # in-season shrink: (sum + 10 * prior) / (n + 10)
OUT_AFTER_MISSED = 2               # missed the team's last two games: treated as out today
FORM_GAMES, FORM_DAYS, FORM_MIN = 5, 15, 3
RECENT_GAMES, RECENT_DAYS, PRIOR_GAMES, PRIOR_MIN = 2, 7, 10, 3   # andre-policies-v1 minutes tables


def age_factor(age: float) -> float:
    """Fixed aging curve, not fitted: +2.5%/yr under 26, flat to 29, -3%/yr after, floor .7."""
    if age < 26:
        return 1 + 0.025 * (26 - age)
    if age > 29:
        return max(0.7, 1 - 0.03 * (age - 29))
    return 1.0


@dataclass(frozen=True)
class Preseason:
    ppg: float                 # age-adjusted, regressed fantasy points per played game
    avail: float               # share of team games expected to be played
    sd: float                  # game-to-game standard deviation (prior two seasons)
    age: float
    rookie: bool               # no earlier-season played game
    last_avail: float | None   # last season's raw availability, None if absent

    @property
    def games(self) -> float:
        return EXPECTED_SEASON_GAMES * self.avail

    @property
    def total(self) -> float:
        return self.ppg * self.games


def _season_length(rows: Sequence[BoxRow]) -> float:
    team_days: dict[int, set[date]] = defaultdict(set)
    for r in rows:
        team_days[r.team].add(r.day)
    return float(median(len(d) for d in team_days.values())) if team_days else EXPECTED_SEASON_GAMES


def preseason(season: Season) -> dict[int, Preseason]:
    """Projection for every pool player from earlier seasons only."""
    lengths = {s: _season_length(rows) for s, rows in season.history.items()}
    stats: dict[int, dict[int, list[float]]] = defaultdict(dict)   # player -> season -> fpts list
    for s, rows in season.history.items():
        for r in rows:
            if r.played:
                stats[r.player].setdefault(s, []).append(r.fpts)
    # Population mean and the rookie prior come from earlier seasons too.
    all_games = [x for per in stats.values() for games in per.values() for x in games]
    pop_mean = float(np.mean(all_games)) if all_games else 20.0
    debut: dict[int, int] = {}
    for p, per in stats.items():
        debut[p] = min(per)
    first_seasons = [float(np.mean(per[debut[p]])) for p, per in stats.items()
                     if debut[p] > min(season.history, default=season.year) and len(per[debut[p]]) >= 5]
    rookie_ppg = float(np.median(first_seasons)) if first_seasons else 0.6 * pop_mean

    out = {}
    for p in season.pool:
        per = stats.get(p, {})
        rookie = not per
        age = season.ages.get(p, DEFAULT_AGE[rookie])
        if rookie:
            out[p] = Preseason(rookie_ppg * age_factor(age), ROOKIE_AVAIL, 0.45 * rookie_ppg, age, True, None)
            continue
        wsum = wn = played = scheduled = 0.0
        for k, w in enumerate(SEASON_WEIGHTS):
            s = season.year - 1 - k
            if s not in season.history:
                continue
            games = per.get(s, [])
            wsum += w * sum(games)
            wn += w * len(games)
            played += w * len(games)
            scheduled += w * lengths[s]
        ppg = (wsum + PPG_PRIOR_GAMES * pop_mean) / (wn + PPG_PRIOR_GAMES)
        avail = min(1.0, (played + AVAIL_PRIOR_GAMES * ROOKIE_AVAIL) / (scheduled + AVAIL_PRIOR_GAMES))
        recent = per.get(season.year - 1, []) + per.get(season.year - 2, [])
        sd = float(np.std(recent)) if len(recent) >= 10 else 0.45 * ppg
        last = season.year - 1
        last_avail = len(per.get(last, [])) / lengths[last] if last in season.history else None
        out[p] = Preseason(ppg * age_factor(age), avail, sd, age, False, last_avail)
    return out


@dataclass
class Period:
    start: int        # first day index
    end: int          # last day index, inclusive
    kind: str         # 'regular' or 'playoff'
    round: int        # regular week number or playoff round, from 0


@dataclass
class Tables:
    """Per-day, per-player arrays. Row i holds what is known before day i's games, except
    `fpts` and `played`, which are day i's outcomes and are only read after lineups lock."""
    days: list[date]
    players: list[int]
    index: dict[int, int]
    ppg: np.ndarray          # shrunk in-season projection
    avail: np.ndarray        # shrunk share of team games played
    form: np.ndarray         # mean of the last 5 played games within 15 days; NaN under 3
    out: np.ndarray          # missed the team's last two games
    has_game: np.ndarray     # player's team plays today (schedule and roster knowledge)
    week_left: np.ndarray    # team games from today to the end of this matchup period
    season_left: np.ndarray  # team games from today to the last simulated day
    fpts: np.ndarray
    played: np.ndarray
    periods: list[Period]
    period_of: list[int]     # period index per day, -1 after the final
    # andre-policies-v1 (protocol-andre.json): minutes as known before day i; NaN when too few games.
    min_recent: np.ndarray | None = None   # mean of the last 2 played games, both within 7 days
    min_prior: np.ndarray | None = None    # mean of up to 10 played games before those (at least 3)
    min_season: np.ndarray | None = None   # season-to-date minutes per played game
    observed_ppg: np.ndarray | None = None  # observed-v1 points per played game, NaN when it falls back
    semifinal_games: np.ndarray | None = None  # known schedule for today's NBA club
    # luck-neutral-sim-v1 (research/luck/protocol-sim.json): named price tables shaped like observed_ppg.
    extra_ppg: dict[str, np.ndarray] | None = None
    # deadweek-v1 (protocol-deadweek-v1.json): team games in the next matchup period for today's NBA club, 0 after the last.
    next_left: np.ndarray | None = None
    # stream-since-v1 (protocol-stream-since.json): since.joined and since.report_out, filled for that study only.
    joined: np.ndarray | None = None
    report_out: np.ndarray | None = None


def matchup_periods(days: Sequence[date], rules: LeagueRules) -> list[Period]:
    """Week 1 runs from the opener through its Sunday, then Monday-Sunday weeks; weeks without a
    game are skipped. Regular weeks = min(19, weeks - playoff weeks); two 2-week playoff rounds."""
    weeks: list[list[int]] = []
    current = None
    for i, d in enumerate(days):
        monday = d - timedelta(days=d.weekday())
        if monday != current:
            weeks.append([])
            current = monday
        weeks[-1].append(i)
    regular = min(rules.regular_weeks, len(weeks) - rules.playoff_weeks)
    if regular < 2:
        raise ValueError('season too short for a regular season and playoffs')
    periods = [Period(w[0], w[-1], 'regular', k) for k, w in enumerate(weeks[:regular])]
    for r in range(rules.playoff_weeks // rules.playoff_round_weeks):
        chunk = weeks[regular + r * rules.playoff_round_weeks: regular + (r + 1) * rules.playoff_round_weeks]
        periods.append(Period(chunk[0][0], chunk[-1][-1], 'playoff', r))
    return periods


def build_tables(season: Season, pre: dict[int, Preseason], rules: LeagueRules) -> Tables:
    days = sorted({r.day for r in season.rows})
    players = sorted(season.pool)
    index = {p: j for j, p in enumerate(players)}
    D, P = len(days), len(players)
    day_ix = {d: i for i, d in enumerate(days)}
    periods = matchup_periods(days, rules)
    period_of = [-1] * D
    for k, per in enumerate(periods):
        for i in range(per.start, per.end + 1):
            period_of[i] = k
    last_day = periods[-1].end

    # Schedule and roster knowledge: which team a player is on, never how he played.
    plays: dict[int, set[int]] = defaultdict(set)
    rows_by_player: dict[int, list[BoxRow]] = defaultdict(list)
    for r in season.rows:
        plays[r.team].add(day_ix[r.day])
        rows_by_player[r.player].append(r)
    team_of = np.full((D, P), -1, dtype=np.int64)
    for p, rows in rows_by_player.items():
        rows.sort(key=lambda r: r.day)
        j, k = index[p], 0
        for i in range(D):
            while k < len(rows) - 1 and day_ix[rows[k].day] < i:
                k += 1
            # Team of the next listing on or after today, else the last one: the current club.
            team_of[i, j] = rows[k].team
    teams = sorted(plays)
    team_game = np.zeros((len(teams), D), dtype=bool)
    for t_i, t in enumerate(teams):
        team_game[t_i, sorted(plays[t])] = True
    team_pos = {t: k for k, t in enumerate(teams)}
    tix = np.vectorize(team_pos.get)(team_of)
    has_game = team_game[tix, np.arange(D)[:, None]]
    week_left = np.zeros((D, P), dtype=np.float32)
    season_left = np.zeros((D, P), dtype=np.float32)
    next_left = np.zeros((D, P), dtype=np.float32)
    cum = np.cumsum(team_game[:, ::-1], axis=1)[:, ::-1]   # games from day i to the end, per team
    semifinal = next(period for period in periods if period.kind == 'playoff')
    semifinal_team_games = team_game[:, semifinal.start:semifinal.end + 1].sum(axis=1)
    for i in range(D):
        end = periods[period_of[i]].end if period_of[i] >= 0 else i
        after_week = cum[:, end + 1] if end + 1 < D else 0
        after_season = cum[:, last_day + 1] if last_day + 1 < D else 0
        week_left[i] = (cum[:, i] - after_week)[tix[i]]
        season_left[i] = np.maximum(0, cum[:, i] - after_season)[tix[i]]
        k_next = period_of[i] + 1 if period_of[i] >= 0 else len(periods)
        if k_next < len(periods):
            nxt = periods[k_next]
            next_left[i] = team_game[:, nxt.start:nxt.end + 1].sum(axis=1)[tix[i]]

    ppg = np.zeros((D, P), dtype=np.float32)
    avail = np.zeros((D, P), dtype=np.float32)
    form = np.full((D, P), np.nan, dtype=np.float32)
    out = np.zeros((D, P), dtype=bool)
    observed_ppg = np.full((D, P), np.nan, dtype=np.float32)
    fpts = np.zeros((D, P), dtype=np.float32)
    played = np.zeros((D, P), dtype=bool)
    prior_ppg = np.array([pre[p].ppg for p in players], dtype=np.float64)
    prior_avail = np.array([pre[p].avail for p in players], dtype=np.float64)
    n = np.zeros(P)
    total = np.zeros(P)
    team_games = np.zeros(P)
    missed = np.zeros(P)
    recent: list[deque] = [deque(maxlen=FORM_GAMES) for _ in players]
    mins: list[deque] = [deque(maxlen=RECENT_GAMES + PRIOR_GAMES) for _ in players]
    min_total = np.zeros(P)
    min_recent = np.full((D, P), np.nan, dtype=np.float32)
    min_prior = np.full((D, P), np.nan, dtype=np.float32)
    min_season = np.full((D, P), np.nan, dtype=np.float32)
    asof = AsOf(season.rows)
    previous = None
    for i, d in enumerate(days):
        # Observe only rows strictly before today, then write today's decision row.
        got = np.zeros(P, dtype=bool)
        for r in asof.between(previous, d):
            j = index[r.player]
            if r.played:
                n[j] += 1
                total[j] += r.fpts
                recent[j].append((r.day, r.fpts))
                mins[j].append((r.day, r.minutes))
                min_total[j] += r.minutes
                got[j] = True
        if i:
            seen = has_game[i - 1]
            team_games += seen
            missed = np.where(got, 0, np.where(seen, missed + 1, missed))
        previous = d
        ppg[i] = (total + INSEASON_PRIOR_GAMES * prior_ppg) / (n + INSEASON_PRIOR_GAMES)
        avail[i] = (n + INSEASON_PRIOR_GAMES * prior_avail) / (team_games + INSEASON_PRIOR_GAMES)
        out[i] = missed >= OUT_AFTER_MISSED
        cutoff = d - timedelta(days=FORM_DAYS)
        for j, q in enumerate(recent):
            kept = [x for day, x in q if day >= cutoff]
            if len(kept) >= FORM_MIN:
                form[i, j] = sum(kept) / len(kept)
                observed_ppg[i, j] = max(0.0, (sum(kept) / len(kept) + total[j] / n[j]) / 2)
        recent_cut = d - timedelta(days=RECENT_DAYS)
        for j, q in enumerate(mins):
            if len(q) < RECENT_GAMES + PRIOR_MIN or q[-RECENT_GAMES][0] < recent_cut:
                continue
            last = [m for _, m in list(q)[-RECENT_GAMES:]]
            before = [m for _, m in list(q)[:-RECENT_GAMES]]
            min_recent[i, j] = sum(last) / RECENT_GAMES
            min_prior[i, j] = sum(before) / len(before)
        min_season[i] = np.where(n > 0, min_total / np.maximum(n, 1), np.nan)
    for r in season.rows:
        if r.played:
            fpts[day_ix[r.day], index[r.player]] = r.fpts
            played[day_ix[r.day], index[r.player]] = True
    return Tables(days, players, index, ppg, avail, form, out, has_game, week_left, season_left,
                  fpts, played, periods, period_of, min_recent, min_prior, min_season, observed_ppg,
                  semifinal_team_games[tix], next_left=next_left)
