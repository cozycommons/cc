"""handcuff-study-v1: is a backup's contingent role worth a roster spot? Offline, one pass.

Research only. No forecast, lineup, autopilot, acceptance or publish path reads this
script or its output. Production SQLite opens read-only; parquet reads go through the
DuckDB CLI. No network. Rules below were fixed before the first scored run
(docs/handcuff-study.md); nothing is tuned on either fold.
"""
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
import argparse
import bisect
import json
import os
from pathlib import Path
import random
import sqlite3
import statistics
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'backend'))
sys.path.insert(0, str(ROOT / 'scripts'))
from courtside import games_missed as gm  # noqa: E402
from courtside.saved_evidence import replay_inputs  # noqa: E402
from rest_risk_history import query  # noqa: E402

VERSION = 'handcuff-study-v1'
# Frozen rules (docs/handcuff-study.md#method).
STARTER_MINUTES = 28        # mean of last 10 played games
STARTER_SEASON_GAMES = 3    # played this season for the current team
SHRINK_GAMES = 10           # pseudo-games of the role prior in the uplift estimate
BASE_GAMES = 5              # with-starter games needed to set a backup's baseline
ROSTERED = 156              # 12 teams x 13 active slots; rank by recent FPTS/game
FORM_GAMES = 20
MIN_UPLIFT = 8.0            # policy ev-min8
RECENT_MISS_DAYS = 21       # policy recent-miss
TAIL_DAYS = 14              # spell games credited past the decision week
POLICIES = ('ev', 'ev-min8', 'risk', 'recent-miss')
KS = (1, 2, 3)
PAST_FOLD = (2024, 2025, 2026)
CURRENT_FOLD = (2027,)
BAR = 5.0
REACTION_HOURS = (0.5, 6.0)  # primary, sensitivity
DRAWS = 2000
SEED = 1112
STATS = {0: 'points', 1: 'blocks', 2: 'steals', 3: 'assists', 6: 'rebounds', 11: 'turnovers',
         13: 'field_goals_made', 14: 'field_goals_attempted', 15: 'free_throws_made',
         16: 'free_throws_attempted', 17: 'three_point_field_goals_made'}


def fpts(row, scoring):
    """League fantasy points for one box line; raises on a stat this mapping lacks."""
    total = 0.
    for item in scoring:
        column = STATS[item['stat_id']]
        total += item['points'] * float(row.get(column) or 0)
    return total


def missed_spells(team_dates, played_dates):
    """Consecutive team games without a played box, as lists of dates."""
    played, spells, run = set(played_dates), [], []
    for day in sorted(team_dates):
        if day in played:
            if run:
                spells.append(run)
            run = []
        else:
            run.append(day)
    if run:
        spells.append(run)
    return spells


def shrunk_uplift(raw, n_out, prior, k=SHRINK_GAMES):
    """Raw with/without uplift pulled toward the role prior by k pseudo-games."""
    return (n_out * raw + k * prior) / (n_out + k) if n_out else prior


def race_weights(n_games, p_lose, p_late):
    """Share of each spell game that holding wins over reacting after the news.

    Game one is also won when the news lands after that day's roster lock.
    """
    first = p_lose + (1 - p_lose) * p_late
    return [first] + [p_lose] * (n_games - 1) if n_games else []


def interval(clusters, draws=DRAWS, seed=SEED, shift=None):
    """Percentile bootstrap over clusters of values; shift() draws a baseline per resample."""
    clusters = [c for c in clusters if c]
    values = [v for c in clusters for v in c]
    if not values:
        return dict(n=0, clusters=0, mean=None, interval=None)
    rng = random.Random(seed)
    out = []
    for _ in range(draws):
        sample = [v for c in rng.choices(clusters, k=len(clusters)) for v in c]
        out.append(sum(sample) / len(sample) - (shift(rng) if shift else 0.))
    out.sort()
    centre = sum(values) / len(values)
    return dict(n=len(values), clusters=len(clusters), mean=centre,
                interval=[out[int(.025 * draws)], out[int(.975 * draws) - 1]])


def read_scoring(db):
    row = db.execute('SELECT payload FROM breakout_forecasts ORDER BY tipoff DESC LIMIT 1').fetchone()
    scoring = json.loads(row[0])['scoring']
    missing = {i['stat_id'] for i in scoring} - set(STATS)
    if missing:
        raise SystemExit(f'unmapped stat ids {sorted(missing)}')
    return scoring


def load_boxes(data, scoring):
    """Regular-season ESPN box lines 2021-22..today: one row per player per team game."""
    dv = str(data / 'nba-stats' / 'dataverse').replace("'", "''")
    cur = sorted((data / 'nba-stats' / 'archive' / 'espn_nba_player_boxscores').glob('*player_box_2027.parquet'))[-1]
    cols = ', '.join(sorted(set(STATS.values())))
    select = (f"SELECT season, cast(game_date AS varchar) AS \"day\", cast(game_date_time AS varchar) AS tip, team_id, athlete_id, "
              f"athlete_display_name AS name, athlete_position_abbreviation AS pos, coalesce(minutes,0) AS minutes, {cols}")
    where = 'WHERE season_type=2 AND team_id BETWEEN 1 AND 30 AND athlete_id IS NOT NULL'
    rows = query(f"{select} FROM read_parquet('{dv}/player_box_202[23456]@*.parquet', union_by_name=true) {where} "
                 f"UNION ALL {select} FROM read_parquet('{str(cur)}') {where}")
    for r in rows:
        r['season'], r['team_id'], r['athlete_id'] = int(r['season']), int(r['team_id']), int(r['athlete_id'])
        r['minutes'] = float(r['minutes'] or 0)
        r['fpts'] = fpts(r, scoring) if r['minutes'] > 0 else 0.
    return rows, cur.name


class League:
    """Box lines indexed for as-of reads."""

    def __init__(self, rows):
        self.team_dates = defaultdict(set)
        self.lines = defaultdict(dict)      # (season, team, pid) -> {day: (minutes, fpts)}
        self.by_player = defaultdict(list)  # pid -> [(day, season, team, minutes, fpts)]
        self.name, self.pos, self.tips = {}, {}, defaultdict(list)
        for r in rows:
            key = (r['season'], r['team_id'])
            self.team_dates[key].add(r['day'])
            self.lines[key + (r['athlete_id'],)][r['day']] = (r['minutes'], r['fpts'])
            self.name[r['athlete_id']], self.pos[r['athlete_id']] = r['name'], r['pos']
            if r['tip']:
                self.tips[r['day']].append(r['tip'])
        self.team_dates = {k: sorted(v) for k, v in self.team_dates.items()}
        for (season, team, pid), days in self.lines.items():
            for day, (m, f) in days.items():
                self.by_player[pid].append((day, season, team, m, f))
        for v in self.by_player.values():
            v.sort()
        self.roster = defaultdict(set)
        for (season, team, pid) in self.lines:
            self.roster[season, team].add(pid)
        self.seasons = sorted({s for s, _ in self.team_dates})

    def tenure(self, season, team, pid):
        days = self.lines[season, team, pid]
        return min(days), max(days)

    def played(self, season, team, pid):
        return [d for d, (m, _) in self.lines[season, team, pid].items() if m > 0]

    def history(self, pid, before, seasons):
        """Played lines before a day, in the given seasons, newest last."""
        rows = self.by_player.get(pid, [])
        cut = bisect.bisect_left(rows, (before,))
        return [r for r in rows[:cut] if r[1] in seasons and r[3] > 0]

    def current_team(self, pid, before, season):
        rows = [r for r in self.by_player.get(pid, []) if r[0] < before and r[1] == season]
        return (rows[-1][2], rows[-1][0]) if rows else (None, None)


_PAIRS = {}


def pair_obs(lg, season, team, s, b):
    """Shared team games of starter s and backup b: (day, s_out, b_fpts) with b on the roster."""
    if (season, team, s, b) not in _PAIRS:
        _PAIRS[season, team, s, b] = _pair_obs(lg, season, team, s, b)
    return _PAIRS[season, team, s, b]


def _pair_obs(lg, season, team, s, b):
    s0, s1 = lg.tenure(season, team, s)
    b0, b1 = lg.tenure(season, team, b)
    s_lines, b_lines = lg.lines[season, team, s], lg.lines[season, team, b]
    out = []
    for day in lg.team_dates[season, team]:
        if s0 <= day <= s1 and b0 <= day <= b1:
            sm = s_lines.get(day, (0, 0))[0]
            bm, bf = b_lines.get(day, (0, 0.))
            out.append((day, sm <= 0, bf if bm > 0 else 0.))
    return out


def group(pos):
    return 'C' if pos and 'C' in pos else 'G' if pos and 'G' in pos else 'F'


def bucket(minutes):
    return '<15' if minutes < 15 else '15-24' if minutes < 24 else '24+'


def role_priors(lg, target):
    """Pooled per-game uplift by role cell, from completed seasons target-3..target-1."""
    sums = defaultdict(lambda: [0., 0])
    for season in range(target - 3, target):
        for (sn, team), roster in lg.roster.items():
            if sn != season:
                continue
            starters = [p for p in roster if _mean_minutes(lg, sn, team, p) >= STARTER_MINUTES
                        and len(lg.played(sn, team, p)) >= 20]
            for s in starters:
                for b in roster - {s}:
                    obs = pair_obs(lg, sn, team, s, b)
                    on = [f for _, out, f in obs if not out]
                    off = [f for _, out, f in obs if out]
                    if len(on) < 10 or not off:
                        continue
                    base = sum(on) / len(on)
                    mins = _mean_minutes(lg, sn, team, b)
                    cellkey = (group(lg.pos.get(b)), group(lg.pos.get(s)) == group(lg.pos.get(b)), bucket(mins))
                    cell_ = sums[cellkey]
                    cell_[0] += sum(f - base for f in off)
                    cell_[1] += len(off)
    return {k: v[0] / v[1] for k, v in sums.items() if v[1]}


def _mean_minutes(lg, season, team, pid):
    played = [m for m, _ in lg.lines[season, team, pid].values() if m > 0]
    return sum(played) / len(played) if played else 0.


def miss_rates(gm_rows, target):
    """Games-missed-v2.1 per-game miss probability, fitted on seasons before target only."""
    rows = [r for r in gm_rows if r['season'] < target]
    league = 1 - sum(r['played'] for r in rows if gm.rotation(r)) / sum(r['games'] for r in rows if gm.rotation(r))
    cache = {}

    def rate(pid):
        if pid not in cache:
            est = gm.estimate(rows, pid, target)
            cache[pid] = (1 - est['share'], 'v2.1') if est else (league, 'league fallback')
        return cache[pid]
    return rate


def mondays(lg, season, last_day):
    days = sorted({d for (s, _), ds in lg.team_dates.items() if s == season for d in ds})
    first = date.fromisoformat(days[0])
    monday = first + timedelta(days=(7 - first.weekday()) % 7 or 7)
    end = date.fromisoformat(min(days[-1], last_day))
    out = []
    while monday + timedelta(days=6) <= end:
        out.append(monday)
        monday += timedelta(days=7)
    return out


def candidates(lg, season, monday, priors, rate):
    """Every (starter, free-agent-proxy backup) pair at a Monday decision, ex ante."""
    d = monday.isoformat()
    seasons = {season, season - 1}
    form = {}
    for pid, rows in lg.by_player.items():
        recent = lg.history(pid, d, seasons)[-FORM_GAMES:]
        if any(r[1] == season for r in recent) and len(recent) >= 3:
            form[pid] = sum(r[4] for r in recent) / len(recent)
    ranked = sorted(form, key=form.get, reverse=True)
    rostered = set(ranked[:ROSTERED])
    out = []
    for team in range(1, 31):
        key = (season, team)
        if key not in lg.team_dates:
            continue
        past = [x for x in lg.team_dates[key] if x < d]
        if not past:
            continue
        last = past[-1]
        roster = []
        for p in lg.roster[key]:
            now, seen = lg.current_team(p, d, season)
            if now == team and (monday - date.fromisoformat(seen)).days <= 10:
                roster.append(p)
        for s in roster:
            hist = lg.history(s, d, seasons)
            if (lg.lines[key + (s,)].get(last, (0, 0))[0] <= 0
                    or sum(1 for r in hist if r[1] == season and r[2] == team) < STARTER_SEASON_GAMES
                    or sum(r[3] for r in hist[-10:]) / len(hist[-10:]) < STARTER_MINUTES):
                continue
            p_miss, source = rate(s)
            recent_miss = any(x >= (monday - timedelta(days=RECENT_MISS_DAYS)).isoformat()
                              and lg.lines[key + (s,)].get(x, (0, 0))[0] <= 0
                              and lg.tenure(*key, s)[0] <= x for x in past)
            for b in roster:
                if b == s or b in rostered:
                    continue
                obs = [o for sn in sorted(seasons) for t in range(1, 31)
                       if (sn, t, s) in lg.lines and (sn, t, b) in lg.lines
                       for o in pair_obs(lg, sn, t, s, b) if o[0] < d]
                on = [f for _, out, f in obs if not out]
                off = [f for _, out, f in obs if out]
                if len(on) < BASE_GAMES:
                    continue
                base = sum(on) / len(on)
                raw = sum(off) / len(off) - base if off else 0.
                recent = lg.history(b, d, seasons)[-FORM_GAMES:]
                mins = statistics.mean(r[3] for r in recent) if recent else 0.
                cellkey = (group(lg.pos.get(b)), group(lg.pos.get(s)) == group(lg.pos.get(b)), bucket(mins))
                prior = priors.get(cellkey, 0.)
                uplift = shrunk_uplift(raw, len(off), prior)
                games = sum(1 for x in lg.team_dates[key] if d <= x <= (monday + timedelta(days=6)).isoformat())
                out.append(dict(season=season, monday=d, team=team, starter=s, backup=b, base=base,
                                raw=raw, n_on=len(on), n_off=len(off), prior=prior, uplift=uplift,
                                p_miss=p_miss, p_source=source, games=games, recent_miss=recent_miss,
                                ev=uplift * p_miss * games))
    return out


def pick(rows, policy, k):
    if policy == 'ev-min8':
        rows = [r for r in rows if r['uplift'] >= MIN_UPLIFT]
    if policy == 'recent-miss':
        rows = [r for r in rows if r['recent_miss']]
    if policy == 'risk':
        best = {}
        for r in rows:
            if r['uplift'] > 0 and (r['starter'] not in best or r['uplift'] > best[r['starter']]['uplift']):
                best[r['starter']] = r
        order = sorted(best.values(), key=lambda r: (-r['p_miss'], -r['uplift'], r['backup']))
    else:
        order = sorted((r for r in rows if r['ev'] > 0), key=lambda r: (-r['ev'], r['backup']))
    chosen, starters, backups = [], set(), set()
    for r in order:
        if r['starter'] in starters or r['backup'] in backups:
            continue
        chosen.append(r)
        starters.add(r['starter'])
        backups.add(r['backup'])
        if len(chosen) == k:
            break
    return chosen


def realized(lg, r, last_day):
    """Spell games of the starter that begin in the decision week, through the spell or the tail cap."""
    key = (r['season'], r['team'])
    monday = date.fromisoformat(r['monday'])
    sunday = (monday + timedelta(days=6)).isoformat()
    cap = min((monday + timedelta(days=6 + TAIL_DAYS)).isoformat(), last_day)
    t0, t1 = lg.tenure(*key, r['starter'])
    dates = [x for x in lg.team_dates[key] if t0 <= x <= t1]
    spells = [sp for sp in missed_spells(dates, lg.played(*key, r['starter'])) if r['monday'] <= sp[0] <= sunday]
    b_lines = lg.lines.get(key + (r['backup'],), {})
    out = []
    for sp in spells:
        games = [x for x in sp if x <= cap]
        excess = [(b_lines[x][1] if b_lines.get(x, (0, 0))[0] > 0 else 0.) - r['base'] for x in games]
        extra = max(0, (date.fromisoformat(games[-1]) - date.fromisoformat(sunday)).days) if games else 0
        out.append(dict(start=sp[0], games=len(games), excess=excess, extra_days=extra))
    return out


def net(spells, p_lose, p_late, stream):
    value = -stream
    for sp in spells:
        w = race_weights(len(sp['excess']), p_lose, p_late)
        value += sum(a * b for a, b in zip(w, sp['excess'])) - p_lose * stream * sp['extra_days'] / 7
    return value


def stream_baseline(db):
    """Marginal flex-slot value of fresh next-week plans: gain(F) - gain(F-1), mean per scoring day."""
    by_day, avg_day, steps = defaultdict(list), defaultdict(list), []
    for sd, m, payload in db.execute('SELECT scoring_date, matchup_id, payload FROM next_week_plans ORDER BY captured_at'):
        if m == 0:
            continue
        p = json.loads(payload)
        best = {}
        for c in p.get('curve') or []:
            best[c['flex_slots']] = max(best.get(c['flex_slots'], -1e9), c['gain'])
        if not best or max(best) == 0:
            continue
        top = max(best)
        by_day[sd].append(best[top] - best.get(top - 1, 0.))
        avg_day[sd].append(best[top] / top)
        steps += [s['gain'] for s in p.get('steps') or [] if isinstance(s, dict)]
    days = sorted(by_day)
    daily = [statistics.mean(by_day[d]) for d in days]
    avg = [statistics.mean(avg_day[d]) for d in days]
    rng = random.Random(SEED)
    draws = sorted(statistics.mean(rng.choices(daily, k=len(daily))) for _ in range(DRAWS))
    return dict(primary=statistics.mean(daily), interval=[draws[int(.025 * DRAWS)], draws[int(.975 * DRAWS) - 1]],
                days=dict(zip(days, [round(v, 2) for v in daily])), plans=sum(len(v) for v in by_day.values()),
                average_slot=statistics.mean(avg), average_slot_days=dict(zip(days, [round(v, 2) for v in avg])),
                step_gain=dict(mean=statistics.mean(steps), median=statistics.median(steps), n=len(steps)),
                daily=daily)


def race(db, lg, our_team):
    """Feed Out events for high-minute starters vs rival adds of their teammates (this season)."""
    snaps = db.execute('SELECT observed_at, payload FROM injury_feed_snapshots ORDER BY observed_at').fetchall()
    events, prev = [], None
    for observed, payload in snaps:
        players = json.loads(payload)['players']
        status = {int(k): v.get('status') for k, v in players.items()}
        if prev is not None:
            for pid, st in status.items():
                if st == 'Out' and prev.get(pid) != 'Out':
                    events.append((observed, pid))
        prev = status
    adds = []
    for occurred, payload in db.execute('SELECT occurred_at, payload FROM league_activity'):
        for a in json.loads(payload).get('actions', []):
            if a.get('kind') == 'ADD':
                adds.append((occurred / 1000, a['team_id'], a['player_id'], a['player']))
    lock = {d: min(datetime.fromisoformat(t) for t in ts) for d, ts in lg.tips.items()}
    rows = []
    for observed, s in events:
        t = datetime.fromisoformat(observed)
        day = t.astimezone(timezone(timedelta(hours=-8))).date().isoformat()
        team, last = lg.current_team(s, day, 2027)
        if team is None:
            continue
        hist = lg.history(s, day, {2026, 2027})[-10:]
        if not hist or sum(r[3] for r in hist) / len(hist) < STARTER_MINUTES:
            continue
        nxt = [x for x in lg.team_dates.get((2027, team), []) if x >= day]
        late = None
        if nxt and nxt[0] in lock:
            late = t > lock[nxt[0]]
        mates = {p for p in lg.roster[2027, team] if p != s and lg.current_team(p, day, 2027)[0] == team}
        hits = sorted((ts - t.timestamp()) / 3600 for ts, tid, pid, _ in adds
                      if pid in mates and tid != our_team and -48 <= (ts - t.timestamp()) / 3600 <= 72)
        rows.append(dict(observed=observed, starter=s, name=lg.name.get(s), team=team, late=late,
                         first_add_hours=hits[0] if hits else None, adds=len(hits)))
    return rows


def race_summary(rows):
    n = len(rows)
    times = [r['first_add_hours'] for r in rows if r['first_add_hours'] is not None]
    late = [r['late'] for r in rows if r['late'] is not None]
    lose = {str(h): sum(1 for x in times if x <= h) / n if n else None for h in REACTION_HOURS}
    return dict(events=n, with_teammate_add=len(times), before_news=sum(1 for x in times if x < 0),
                within={str(h): sum(1 for x in times if 0 <= x <= h) for h in (0.5, 2, 6, 24, 72)},
                quantiles=[round(x, 2) for x in statistics.quantiles(times, n=4)] if len(times) >= 4 else times,
                p_lose=lose, p_late=sum(late) / len(late) if late else None, late_n=len(late))


def evaluate(lg, folds, rates, priors, stream, p_lose, p_late, last_day):
    result, decisions = {}, []
    for fold, seasons in folds.items():
        per = {(pol, k): defaultdict(list) for pol in POLICIES for k in KS}
        upper = {(pol, k): defaultdict(list) for pol in POLICIES for k in KS}
        pool = []
        for season in seasons:
            for monday in mondays(lg, season, last_day):
                rows = candidates(lg, season, monday, priors[season], rates[season])
                pool += rows
                for pol in POLICIES:
                    chosen = pick(rows, pol, max(KS))
                    for i, r in enumerate(chosen):
                        spells = realized(lg, r, last_day)
                        v, u = net(spells, p_lose, p_late, 0.), net(spells, 1., 1., 0.)
                        decisions.append(dict(fold=fold, policy=pol, rank=i + 1, **{x: r[x] for x in (
                            'season', 'monday', 'team', 'starter', 'backup', 'uplift', 'p_miss', 'ev')},
                            starter_name=lg.name.get(r['starter']), backup_name=lg.name.get(r['backup']),
                            spells=len(spells), spell_games=sum(s['games'] for s in spells),
                            value=round(v, 2), upper=round(u, 2),
                            extra_days=sum(s['extra_days'] for s in spells)))
                        for k in KS:
                            if i < k:
                                cluster = (season, r['team'])
                                extra = sum(s['extra_days'] for s in spells)
                                per[pol, k][cluster].append((v, extra))
                                upper[pol, k][cluster].append((u, extra))
        def shifted(groups, lose, daily=stream['daily']):
            # Net per spot-week: holding value minus a stream baseline redrawn per resample.
            values = [[v for v, _ in c] for c in groups.values()]
            extras = [x for c in groups.values() for _, x in c]
            factor = 1 + lose * (sum(extras) / len(extras) / 7 if extras else 0)
            stats = interval(values, shift=lambda rng: factor * statistics.mean(rng.choices(daily, k=len(daily))))
            if stats['mean'] is not None:
                stats['mean'] -= factor * statistics.mean(daily)
            stats['gross'] = sum(v for c in values for v in c) / max(1, sum(len(c) for c in values))
            return stats
        result[fold] = dict(
            # weak_slot: sensitivity against the last three plan days only (two flex slots), not the bar.
            policies={f'{pol}:K{k}': dict(adjusted=shifted(per[pol, k], p_lose), upper_bound=shifted(upper[pol, k], 1.),
                                          weak_slot=shifted(per[pol, k], p_lose, stream['daily'][-3:]),
                                          weak_slot_upper=shifted(upper[pol, k], 1., stream['daily'][-3:]))
                      for pol in POLICIES for k in KS},
            uplift=uplift_summary(lg, pool, last_day), decision_weeks=len({(r['season'], r['monday']) for r in pool}))
    return result, decisions


def uplift_summary(lg, pool, last_day):
    """Ex-ante uplift of every candidate pair, and realized per-game excess by predicted tercile."""
    if not pool:
        return {}
    q = lambda xs: [round(x, 2) for x in statistics.quantiles(xs, n=10)] if len(xs) >= 10 else None
    latest = {}
    for r in pool:
        latest[r['season'], r['starter'], r['backup']] = r
    pairs = list(latest.values())
    scored = []
    for r in pool:
        for sp in realized(lg, r, last_day):
            scored.append((r['uplift'], sp['excess']))
    scored.sort(key=lambda t: t[0])
    terciles = []
    for i in range(3):
        part = scored[i * len(scored) // 3:(i + 1) * len(scored) // 3]
        games = [g for _, ex in part for g in ex]
        terciles.append(dict(predicted=statistics.mean(u for u, _ in part) if part else None,
                             realized_per_game=statistics.mean(games) if games else None, games=len(games)))
    return dict(candidate_rows=len(pool), pairs=len(pairs), deciles_shrunk=q([r['uplift'] for r in pairs]),
                deciles_raw=q([r['raw'] for r in pairs if r['n_off']]),
                n_off_deciles=q([r['n_off'] for r in pairs]), pairs_with_off_games=sum(1 for r in pairs if r['n_off']),
                p_miss_deciles=q([r['p_miss'] for r in pairs]), terciles=terciles)


def mamu(db, lg, rates, priors, last_day):
    """Worked example: Sandro Mamukelashvili, flagged 2026-11-12 06:30 PT, added by a rival 3.4 h later."""
    ids = [p for p, n in lg.name.items() if 'Mamukelashvili' in (n or '')]
    if not ids:
        return dict(covered=False)
    b = ids[0]
    adds = []
    for occurred, payload in db.execute('SELECT occurred_at, payload FROM league_activity'):
        for a in json.loads(payload).get('actions', []):
            if a.get('kind') in ('ADD', 'DROP') and a['player_id'] == b:
                adds.append(dict(at=datetime.fromtimestamp(occurred / 1000, timezone.utc).isoformat(),
                                 kind=a['kind'], team=a['team']))
    adds.sort(key=lambda a: a['at'])
    last_add = max((a['at'] for a in adds if a['kind'] == 'ADD'), default=None)
    team, _ = lg.current_team(b, '2026-11-12', 2027)
    mates = lg.roster[2027, team]
    feed = {}
    if last_add:
        row = db.execute('SELECT observed_at, payload FROM injury_feed_snapshots WHERE observed_at<=? '
                         'ORDER BY observed_at DESC LIMIT 1', (last_add,)).fetchone()
        feed = dict(observed=row[0], team=sorted((v['name'], v['status']) for k, v in json.loads(row[1])['players'].items()
                                                if int(k) in mates))
    # Decision as of the flag's morning: data before 2026-11-12, the week's games from that day.
    # Box data ends 2026-11-11, so the week's games are unknown here: rank by EV per team game.
    rows = candidates(lg, 2027, date(2026, 11, 12), priors[2027], rates[2027])
    order = sorted(rows, key=lambda r: (-r['uplift'] * r['p_miss'], r['backup']))
    recent = [r for r in order if r['recent_miss']]
    pairs = []
    for r in rows:
        if r['backup'] != b:
            continue
        pairs.append(dict({k: round(r[k], 2) if isinstance(r[k], float) else r[k] for k in (
            'uplift', 'raw', 'n_on', 'n_off', 'prior', 'base', 'p_miss', 'recent_miss')},
            starter=lg.name.get(r['starter']), ev_per_game=round(r['uplift'] * r['p_miss'], 2),
            ev_rank=order.index(r) + 1, recent_miss_rank=recent.index(r) + 1 if r in recent else None))
    top = [(lg.name.get(r['starter']), lg.name.get(r['backup']), round(r['uplift'] * r['p_miss'], 2)) for r in order[:5]]
    lines = sorted((d, m, round(f, 1)) for (sn, t, p), v in lg.lines.items() if p == b and sn == 2027 for d, (m, f) in v.items())
    return dict(covered=True, espn_id=b, team=team, transactions=adds, feed_at_add=feed, lines=lines, pairs=pairs,
                pairs_ranked=len(order), recent_miss_pairs=len(recent), top_by_ev_per_game=top,
                box_data_through=last_day, post_add_observable=last_day > '2026-11-12')


def fa_check(db, decisions):
    """Were current-fold picks really free agents? League rosters from the earliest saved plan payload.

    Plans first saved full league rosters on 2026-11-10, after both current-fold decisions,
    so this is an approximate check of the free-agent proxy, not a point-in-time one.
    """
    row = db.execute('SELECT captured_at, payload FROM add_path_plans WHERE payload LIKE ? OR payload LIKE ? '
                     'ORDER BY captured_at LIMIT 1', ('%"replay_inputs":{%', '%"replay_ref":{%')).fetchone()
    if not row:
        return dict(available=False)
    rostered = {e.get('playerId') for t in replay_inputs(db, json.loads(row[1]))['payload']['teams']
                for e in (t.get('roster') or {}).get('entries', [])}
    picks = {(d['monday'], d['backup']) for d in decisions if d['season'] == 2027}
    return dict(available=True, rosters_at=row[0], picks=len(picks),
                rostered=sorted(b for _, b in picks if b in rostered))


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--data', type=Path, default=Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home() / '.local/share/courtside')))
    ap.add_argument('--out', type=Path, default=ROOT / 'research' / 'handcuff' / 'handcuff-study-2026-11-12.json')
    args = ap.parse_args(argv)
    db = sqlite3.connect(f"file:{args.data / 'courtside.sqlite3'}?mode=ro", uri=True, timeout=10)
    db.execute('PRAGMA query_only=1')
    scoring = read_scoring(db)
    rows, current_file = load_boxes(args.data, scoring)
    lg = League(rows)
    last_day = max(d for (s, _), ds in lg.team_dates.items() if s == 2027 for d in ds)
    gm_rows = json.loads((ROOT / 'backend' / 'courtside' / 'games_missed_history.json').read_text())
    targets = PAST_FOLD + CURRENT_FOLD
    rates = {t: miss_rates(gm_rows, t) for t in targets}
    priors = {t: role_priors(lg, t) for t in targets}
    stream = stream_baseline(db)
    our_team = 3
    race_rows = race(db, lg, our_team)
    rs = race_summary(race_rows)
    p_lose, p_late = rs['p_lose'][str(REACTION_HOURS[0])], rs['p_late']
    folds = {'past (2023-24..2025-26)': PAST_FOLD, 'current (2026-27 to date)': CURRENT_FOLD}
    result, decisions = evaluate(lg, folds, rates, priors, stream, p_lose, p_late, last_day)
    passes = {}
    for name in result['current (2026-27 to date)']['policies']:
        checks = [result[f]['policies'][name]['adjusted'] for f in folds]
        passes[name] = all(c['mean'] is not None and c['mean'] >= BAR and c['interval'][0] > 0 for c in checks)
    out = dict(version=VERSION, generated=datetime.now(timezone.utc).isoformat(),
               sources=dict(boxes=['player_box_2022..2026 (dataverse)', current_file], box_data_through=last_day,
                            games_missed='packaged games_missed_history.json, seasons before each target',
                            plans='next_week_plans (matchup_id 0 excluded)', race='injury_feed_snapshots x league_activity'),
               rules=dict(starter_minutes=STARTER_MINUTES, starter_season_games=STARTER_SEASON_GAMES,
                          shrink_games=SHRINK_GAMES, base_games=BASE_GAMES, rostered=ROSTERED, form_games=FORM_GAMES,
                          min_uplift=MIN_UPLIFT, recent_miss_days=RECENT_MISS_DAYS, tail_days=TAIL_DAYS,
                          policies=POLICIES, ks=KS, bar=BAR, reaction_hours=REACTION_HOURS, draws=DRAWS, seed=SEED),
               stream=dict({k: v for k, v in stream.items() if k != 'daily'}),
               race=dict(summary=rs, events=race_rows, p_lose=p_lose, p_late=p_late),
               role_priors={str(t): {'|'.join(map(str, k)): round(v, 2) for k, v in priors[t].items()} for t in targets},
               folds=result, passes=passes, verdict='pass' if any(passes.values()) else 'fail',
               mamukelashvili=mamu(db, lg, rates, priors, last_day), free_agent_check=fa_check(db, decisions),
               decisions=decisions)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(out, indent=1, default=str) + '\n')
    print(json.dumps(dict(verdict=out['verdict'], stream={k: stream[k] for k in ('primary', 'interval', 'average_slot', 'step_gain')},
                          race=rs, passes=passes), indent=1, default=str))


if __name__ == '__main__':
    main()
