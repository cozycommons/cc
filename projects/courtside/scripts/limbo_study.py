"""limbo-v1 study: when should a fantasy manager stop holding a player who is away with no timeline?

Protocol: research/limbo/protocol.json (registered before outcomes). Offline and read-only: the clean
parquet layer and the ESPN box archive through the DuckDB CLI.

  .venv/bin/python -I scripts/limbo_study.py            # build, fit 2020-23, score 2024-26 once
  .venv/bin/python -I scripts/limbo_study.py --reuse    # a later look, stamped weaker evidence
  .venv/bin/python -I scripts/limbo_study.py --v11      # limbo-v1.1: case features, model cases, walk-forward
  .venv/bin/python -I scripts/limbo_study.py --sensitivity   # limbo-sensitivity-v1: Murray's verdict over the kernel grid
  .venv/bin/python -I scripts/limbo_study.py --llm      # limbo-llm-weights-v1 from saved scores (no model calls)

Writes research/limbo/results.json (or results-lookN.json) and the frozen live model
backend/courtside/limbo_model.json (curves fit on every settled season 2020-2026 plus the curated
sitting cases). The live module (courtside/limbo.py) only reads that file.
"""
from __future__ import annotations

import argparse
import bisect
import csv
import io
import json
import math
import os
import random
import shutil
import subprocess
import sys
from collections import defaultdict
from datetime import date, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT/'backend'))
from courtside import absence, limbo, research_looks  # noqa: E402

OUT = ROOT/'research/limbo'
DATA = Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home()/'.local/share/courtside'))
CLEAN = DATA/'nba-stats/clean'
ARCHIVE = DATA/'nba-stats/archive/espn_nba_player_boxscores'
SPLIT = 'limbo:2024-2026'
FIT, TEST, SETTLED = (2020, 2021, 2022, 2023), (2024, 2025, 2026), (2020, 2021, 2022, 2023, 2024, 2025, 2026)
SHUTDOWN = (date(2020, 3, 12), date(2020, 7, 29))
EXCLUDE_WORDS = ('isolat', 'protocol', 'covid', 'reconditioning')
DRAWS, SEED = 2000, 1114
FPTS = ('pts + reb + 2*ast + 4*stl + 4*blk - 2*tov + 2*fgm - fga + ftm - fta + fg3m')


def duck(sql):
    tool = shutil.which('duckdb') or '/opt/homebrew/bin/duckdb'
    env = {k: v for k, v in os.environ.items() if k != 'AI_AGENT'}
    run = subprocess.run([tool, '-csv', '-nullvalue', '', '-c', sql], capture_output=True, text=True, env=env, check=True)
    return list(csv.DictReader(io.StringIO(run.stdout)))


def pq(table):
    return f"read_parquet('{CLEAN}/{table}/*/*.parquet', hive_partitioning=true)"


def load():
    listings = duck(f"""SELECT person_id, team_id, season, reason, category, first_seen, first_game_date d
        FROM {pq('injury_intervals')} WHERE status='Out' AND person_id IS NOT NULL
        AND first_game_date IS NOT NULL AND season BETWEEN 2020 AND 2026""")
    box = duck(f"""SELECT person_id, player_name, team_id, game_date, season_type, season, minutes, {FPTS} fpts
        FROM {pq('box')} WHERE season BETWEEN 2019 AND 2026 AND person_id IS NOT NULL AND team_id IS NOT NULL""")
    return listings, box


def limbo_category(reason, category):
    path = absence.diagnosis(reason, category)
    if not path or path[0] != 'nonmedical':
        return None
    text = f'{category or ""} {reason or ""}'.lower()
    if any(word in text for word in EXCLUDE_WORDS):
        return None
    cat = absence.category(path)
    return {'personal': 'away', 'not_with_team': 'away', 'suspension': 'suspension'}.get(cat)


def season_of(day):
    if day.year == 2020 and 8 <= day.month <= 10:
        return 2020
    return day.year + (day.month >= 8)


def build(listings, box):
    """Limbo spells per protocol.spell with outcomes per protocol.outcome."""
    team_games = defaultdict(set)              # (team, season) -> regular-season dates
    played = defaultdict(dict)                 # pid -> {date: fpts} regular season, minutes > 0
    minutes = defaultdict(dict)                # pid -> {date: minutes}
    seen = defaultdict(list)                   # pid -> [(date, team)]
    names = {}
    for r in box:
        day, team, pid, season = date.fromisoformat(r['game_date']), int(r['team_id']), int(r['person_id']), int(r['season'])
        names[pid] = r['player_name']
        seen[pid].append((day, team))
        if int(r['season_type']) != 2:
            continue
        team_games[(team, season)].add(day)
        if r['minutes'] and float(r['minutes']) > 0:
            played[pid][day] = float(r['fpts'])
            minutes[pid][day] = float(r['minutes'])
    team_dates = {k: sorted(v) for k, v in team_games.items()}
    played_days = {p: sorted(d) for p, d in played.items()}
    prior_ok = {}                              # (pid, season) -> >= 20 games at >= 15 min previous season
    by_season = defaultdict(list)
    for pid, days in minutes.items():
        for day, m in days.items():
            by_season[(pid, season_of(day))].append(m)
    for (pid, season), mins in by_season.items():
        prior_ok[(pid, season + 1)] = len(mins) >= 20 and sum(mins)/len(mins) >= 15

    groups = {}
    for r in listings:
        pid, team, season = int(r['person_id']), int(r['team_id']), int(r['season'])
        d = date.fromisoformat(r['d'])
        days = played_days.get(pid, [])
        i = bisect.bisect_left(days, d)
        ret = days[i] if i < len(days) else None
        if ret == d:
            continue
        dates = team_dates.get((team, season))
        if not dates:
            continue
        end = dates[-1]
        returned = ret is not None and ret <= end
        key = (pid, ret) if returned else (pid, 'censored', season)
        groups.setdefault(key, []).append((d, r['first_seen'], r['reason'], r['category'] or None, team, season))

    spells = []
    for key, items in groups.items():
        pid = key[0]
        items.sort()
        limbo_items = [(it, limbo_category(it[2], it[3])) for it in items]
        limbo_items = [(it, c) for it, c in limbo_items if c]
        if not limbo_items:
            continue
        cat = limbo_items[0][1]
        if any(absence.diagnosis(it[2], it[3]) is None for it in items[:1]):
            continue
        onset, _, reason, _, team, season = items[0]
        dates = team_dates[(team, season)]
        start = bisect.bisect_left(dates, onset)
        if start >= len(dates):
            continue
        before = dates[max(0, start-5):start]
        if len(before) == 5:
            if sum(x in played[pid] for x in before) < 3:
                continue
        elif not prior_ok.get((pid, season)):
            continue
        ret = key[1] if key[1] != 'censored' else None
        end = dates[-1]
        if onset <= SHUTDOWN[1] and (ret or end) >= SHUTDOWN[0]:
            continue
        horizon = (end - onset).days
        days_out = (ret - onset).days if ret else None
        stop = bisect.bisect_left(dates, ret) if ret else len(dates)
        traded = {h: int(any(onset < day <= onset+timedelta(days=h) and t != team for day, t in seen[pid])) for h in (60, 120)}
        games = played[pid]
        pre = [v for day, v in games.items() if onset-timedelta(days=30) <= day < onset]
        post = [v for day, v in games.items() if ret and ret <= day < ret+timedelta(days=30)]
        held = sorted((day, v) for day, v in games.items() if onset <= day <= end)
        spells.append({'pid': pid, 'name': names.get(pid), 'season': season, 'team': team,
                       'onset': onset.isoformat(), 'return': ret.isoformat() if ret else None,
                       'category': cat, 'reason': limbo_items[0][0][2], 'onset_reason': reason,
                       'days': days_out, 'horizon': horizon, 'games_missed': stop - start,
                       'traded60': traded[60], 'traded120': traded[120],
                       'pre': round(sum(pre)/len(pre), 2) if pre else None, 'pre_n': len(pre),
                       'post': round(sum(post)/len(post), 2) if len(post) >= 3 else None, 'post_n': len(post),
                       'held': [((day - onset).days, round(v, 1)) for day, v in held]})
    return spells


def replacement_levels():
    """r_s per protocol: mean FPTS/g of ranks 157-159 (>= 20 games) in season s-1, ESPN archive."""
    fp = ('points + rebounds + 2*assists + 4*steals + 4*blocks - 2*turnovers + 2*field_goals_made'
          ' - field_goals_attempted + free_throws_made - free_throws_attempted + three_point_field_goals_made')
    rows = duck(f"""WITH g AS (SELECT season, athlete_id, avg({fp}) v, count(*) n
            FROM read_parquet('{ARCHIVE}/*.parquet', union_by_name=true)
            WHERE season_type=2 AND minutes > 0 AND season BETWEEN 2004 AND 2026 GROUP BY 1, 2 HAVING count(*) >= 20),
        r AS (SELECT season, v, row_number() OVER (PARTITION BY season ORDER BY v DESC) k FROM g)
        SELECT season, avg(v) r FROM r WHERE k BETWEEN 157 AND 159 GROUP BY 1 ORDER BY 1""")
    return {int(r['season']) + 1: round(float(r['r']), 2) for r in rows}


def games_per_day(box, seasons):
    """Regular-season team games per team per calendar day, the 2020 shutdown and bubble left out."""
    games, span = set(), defaultdict(set)
    for r in box:
        day = date.fromisoformat(r['game_date'])
        if int(r['season_type']) != 2 or int(r['season']) not in seasons or day >= SHUTDOWN[0] and int(r['season']) == 2020:
            continue
        games.add((r['team_id'], day))
        span[int(r['season'])].add(day)
    days = sum((max(d) - min(d)).days + 1 for d in span.values())
    return round(len(games) / (30 * days), 4)


def value_ratio(spells, levels):
    """m = mean(post) / mean(pre) over rosterable spells with >= 3 games in both windows (protocol)."""
    both = [s for s in spells if s['pre'] is not None and s['pre_n'] >= 3 and s['post'] is not None
            and s['pre'] >= levels[s['season']]]
    if not both:
        return 1.0, 0
    return round(sum(s['post'] for s in both) / sum(s['pre'] for s in both), 4), len(both)


# ---- curated cases ---------------------------------------------------------------------------

def age_at(athlete, day, name=None):
    """Whole years at day from the ESPN player-core archive's date_of_birth (protocol-v1.1 'age')."""
    core = f"read_parquet('{DATA}/nba-stats/archive/espn_nba_player_core/*.parquet', union_by_name=true)"
    if athlete is None and name is None:
        return None
    where = f"athlete_id={int(athlete)}" if athlete is not None else f"full_name='{name.replace(chr(39), chr(39) * 2)}'"
    rows = duck(f"""SELECT max(date_of_birth) dob, count(DISTINCT date_of_birth) k FROM {core} WHERE {where}""")
    if not rows or not rows[0]['dob'] or int(rows[0]['k']) > 1:
        return None
    if not rows or not rows[0]['dob']:
        return None
    born = date.fromisoformat(rows[0]['dob'][:10])
    return day.year - born.year - ((day.month, day.day) < (born.month, born.day))


def motivation(team, season, day):
    """protocol-v1.1 team motivation: win share this season with >= 10 games before day, else last season."""
    table = f"read_parquet('{DATA}/nba-stats/archive/espn_nba_team_boxscores/*.parquet', union_by_name=true)"
    rows = duck(f"""SELECT season, count(*) g, sum(CASE WHEN team_winner THEN 1 ELSE 0 END) w FROM {table}
        WHERE season_type=2 AND team_abbreviation='{team}' AND season IN ({season}, {season - 1})
        AND (season={season - 1} OR game_date < '{day.isoformat()}') GROUP BY 1""")
    by = {int(r['season']): (int(r['w']), int(r['g'])) for r in rows}
    w, g = by.get(season, (0, 0))
    if g < 10:
        w, g = by.get(season - 1, (0, 0))
    if not g:
        return None
    share = w / g
    return 'contender' if share >= 0.600 else 'rebuilding' if share <= 0.400 else 'neutral'



def curated(cases):
    """Verify each case against the ESPN archive and derive days out, games missed and values."""
    fp = ('points + rebounds + 2*assists + 4*steals + 4*blocks - 2*turnovers + 2*field_goals_made'
          ' - field_goals_attempted + free_throws_made - free_throws_attempted + three_point_field_goals_made')
    out = []
    for case in cases:
        season, name = case['season'], case['player']
        rows = duck(f"""SELECT game_date, team_abbreviation t, minutes, athlete_id, {fp} fpts
            FROM read_parquet('{ARCHIVE}/*.parquet', union_by_name=true)
            WHERE athlete_display_name='{name.replace("'", "''")}' AND season={season} AND season_type=2
            ORDER BY 1""")
        teams = {t for t, _ in case['segments']}
        sched = duck(f"""SELECT DISTINCT team_abbreviation t, game_date FROM read_parquet('{ARCHIVE}/*.parquet', union_by_name=true)
            WHERE season={season} AND season_type=2 AND team_abbreviation IN ({','.join(f"'{t}'" for t in teams)})""")
        games = defaultdict(list)
        for r in sched:
            games[r['t']].append(date.fromisoformat(r['game_date']))
        for t in teams:
            if not games[t]:
                raise SystemExit(f'{name} {season}: no {t} schedule in the archive')
            games[t].sort()
        played = [(date.fromisoformat(r['game_date']), r['t'], float(r['fpts'])) for r in rows
                  if r['minutes'] and float(r['minutes']) > 0]
        old = case['segments'][0][0]
        season_start, season_end = games[old][0], games[old][-1]
        record = {k: case.get(k) for k in ('player', 'display', 'season', 'mode', 'mechanism', 'request', 'moved',
                                            'sources', 'unconfirmed', 'note', 'v1', 'initiator', 'initiator_why',
                                            'injured_at_request', 'injury_note', 'salary_usd', 'cap_usd',
                                            'salary_source')}
        record['display'] = case.get('display') or name
        record['salary_tier'] = (limbo.salary_tier(case.get('salary_usd'), case.get('cap_usd'))
                                 or case.get('salary_tier_inferred'))
        athlete = rows[0]['athlete_id'] if rows else None
        if case['mode'] == 'playing':
            req = case['request']
            start = date.fromisoformat(req) if len(req) == 10 else season_start
            move = date.fromisoformat(case['segments'][1][1]) if len(case['segments']) > 1 else season_end + timedelta(days=1)
            window = [d for d in games[old] if start <= d < move]
            mine = [d for d, t, _ in played if t == old and start <= d < move]
            unknown = case.get('window_unknown')
            record.update({'window': None if unknown else [start.isoformat(), (move - timedelta(days=1)).isoformat()],
                           'team_games_while_asking': None if unknown else len(window),
                           'played_while_asking': None if unknown else len(mine), 'in_curve': False,
                           'age': age_at(athlete, start), 'team_motivation': motivation(old, season, start),
                           'traded_in_season': len(case['segments']) > 1,
                           'returned': case.get('returned'), 'verified': True})
            if case.get('returned'):
                first = min((d for d, t, _ in played if t != old), default=None)
                if first is None or first.isoformat() != case['returned']:
                    raise SystemExit(f'{name} {season}: returned {case["returned"]} disagrees with box {first}')
            out.append(record)
            continue
        last = max((d for d, t, _ in played if t == old), default=None)
        if (last.isoformat() if last else None) != case['last_played']:
            raise SystemExit(f'{name} {season}: last_played {case["last_played"]} disagrees with box {last}')
        onset = next(d for d in games[old] if last is None or d > last)
        after = [d for d, t, _ in played if d > onset or (d == onset)]
        first = min(after, default=None)
        if (first.isoformat() if first else None) != case['returned']:
            raise SystemExit(f'{name} {season}: returned {case["returned"]} disagrees with box {first}')
        segs = [(t, date.fromisoformat(s) if s else onset) for t, s in case['segments']]
        missed = 0
        stop = first or date(9999, 1, 1)
        for i, (t, since) in enumerate(segs):
            until = segs[i+1][1] if i + 1 < len(segs) else stop
            missed += sum(1 for d in games[t] if max(since, onset) <= d < min(until, stop))
        pre = [v for d, t, v in played if onset - timedelta(days=30) <= d < onset]
        post = [v for d, t, v in played if first and first <= d < first + timedelta(days=30)]
        record.update({'onset': onset.isoformat(), 'last_played': case['last_played'], 'returned': case['returned'],
                       'days': (first - onset).days if first else None, 'horizon': (season_end - onset).days,
                       'team_games_missed': missed, 'returned_with_old_team': bool(first) and any(
                           d == first and t == old for d, t, _ in played),
                       'returned_after_move': bool(first) and len(segs) > 1 and first >= segs[1][1],
                       'pre': round(sum(pre)/len(pre), 1) if pre else None,
                       'post': round(sum(post)/len(post), 1) if len(post) >= 3 else None,
                       'season_games_played': len(played), 'verified': True,
                       'age': age_at(athlete, onset, None if athlete else name), 'team_motivation': motivation(old, season, onset),
                       'in_curve': case.get('initiator') in ('player', 'team'),
                       'held': [((d - onset).days, round(v, 1)) for d, t, v in played if onset <= d <= season_end]})
        out.append(record)
    return out


# ---- scoring ---------------------------------------------------------------------------------

def realized(spell, policy_day, r, g):
    """Bench-case points through the horizon: his FPTS while held, g*r per day after a drop."""
    days, horizon = spell['days'], spell['horizon']
    if policy_day is None or (days is not None and days < policy_day) or policy_day > horizon:
        return sum(v for d, v in spell['held'])
    held = sum(v for d, v in spell['held'] if d < policy_day)
    return held + g * r * (horizon - policy_day + 1)


def score(test, model, levels, g):
    rows = []
    for s in test:
        r = levels[s['season']]
        curve = model['curves'][s['category']]
        p = limbo.pivot_day(curve, s['pre'] * model['m'], r, g, s['horizon'])
        rows.append({'pid': s['pid'], 'name': s['name'], 'season': s['season'], 'category': s['category'],
                     'onset': s['onset'], 'days': s['days'], 'horizon': s['horizon'], 'pre': s['pre'], 'r': r,
                     'pivot': p, 'always_hold': realized(s, None, r, g), 'drop_14': realized(s, 14, r, g),
                     'limbo_v1': realized(s, p, r, g)})
    return rows


def bootstrap(rows, a, b):
    by = defaultdict(list)
    for row in rows:
        by[row['pid']].append(row[a] - row[b])
    keys = sorted(by)
    rng = random.Random(SEED)
    point = sum(sum(v) for v in by.values()) / len(rows)
    draws = []
    for _ in range(DRAWS):
        pick = [by[keys[rng.randrange(len(keys))]] for _ in keys]
        n = sum(len(v) for v in pick)
        draws.append(sum(sum(v) for v in pick) / n)
    draws.sort()
    return {'gap': round(point, 2), 'lo': round(draws[int(.025*DRAWS)], 2), 'hi': round(draws[int(.975*DRAWS)-1], 2)}


def curated_walk_forward(cases, g, r_fallback):
    """Descriptive: each sitting case scored with a sitting curve fit on earlier cases only (>= 3)."""
    sitting = sorted((c for c in cases if c['mode'] == 'sitting' and c['pre']), key=lambda c: c['onset'])
    rows = []
    for case in sitting:
        earlier = [c for c in cases if c['mode'] == 'sitting' and c['onset'] < case['onset']]
        if len(earlier) < 3:
            continue
        curve = limbo.fit_curve([(c['days'], c['horizon']) for c in earlier])
        r = r_fallback.get(case['season'])
        if r is None:
            continue
        p = limbo.pivot_day(curve, case['pre'], r, g, case['horizon'])
        rows.append({'player': case['display'], 'season': case['season'], 'onset': case['onset'],
                     'days': case['days'], 'horizon': case['horizon'], 'pre': case['pre'], 'r': r, 'pivot': p,
                     'n_fit': len(earlier), 'always_hold': round(realized(case, None, r, g), 1),
                     'drop_14': round(realized(case, 14, r, g), 1), 'limbo_v1': round(realized(case, p, r, g), 1)})
    return rows


CASE_KEYS = ('display', 'season', 'mode', 'mechanism', 'onset', 'returned', 'days', 'horizon', 'team_games_missed',
             'moved', 'pre', 'post', 'request', 'team_games_while_asking', 'played_while_asking',
             'returned_with_old_team', 'returned_after_move', 'sources', 'v1', 'in_curve', 'initiator',
             'initiator_why', 'age', 'salary_tier', 'team_motivation', 'injured_at_request', 'injury_note',
             'unconfirmed')


def walk_forward_v11(cases, g, levels, v1_only=False):
    """protocol-v1.1 evidence: each curve case scored on pooled and similarity curves of earlier cases only."""
    pool = [c for c in cases if c['in_curve'] and (c['v1'] or not v1_only)]
    rows = []
    for case in sorted(pool, key=lambda c: c['onset']):
        earlier = [c for c in pool if c['onset'] < case['onset']]
        r = levels.get(case['season'])
        if len(earlier) < 3 or not case['pre'] or r is None:
            continue
        pairs = [(c['days'], c['horizon']) for c in earlier]
        weights = [limbo.weight(c, case) for c in earlier]
        pooled, similar = limbo.fit_curve(pairs), limbo.fit_curve(pairs, weights)
        p_pool = limbo.pivot_day(pooled, case['pre'], r, g, case['horizon'])
        p_sim = limbo.pivot_day(similar, case['pre'], r, g, case['horizon'])
        rows.append({'player': case['display'], 'season': case['season'], 'initiator': case['initiator'],
                     'onset': case['onset'], 'days': case['days'], 'horizon': case['horizon'], 'pre': case['pre'],
                     'r': r, 'n_fit': len(earlier), 'effective_n': similar['effective_n'],
                     'pivot_pooled': p_pool, 'pivot_similar': p_sim,
                     'always_hold': round(realized(case, None, r, g), 1), 'drop_14': round(realized(case, 14, r, g), 1),
                     'pooled': round(realized(case, p_pool, r, g), 1), 'similar': round(realized(case, p_sim, r, g), 1)})
    keys = ('always_hold', 'drop_14', 'pooled', 'similar')
    total = {k: round(sum(r[k] for r in rows), 1) for k in keys}
    by = {who: {k: round(sum(r[k] for r in rows if r['initiator'] == who), 1) for k in keys} |
          {'n': sum(r['initiator'] == who for r in rows)} for who in ('player', 'team')}
    return {'n': len(rows), 'totals': total, 'by_initiator': by,
            'similar_minus_pooled': round(total['similar'] - total['pooled'], 1),
            'differ': sum(r['pivot_pooled'] != r['pivot_similar'] for r in rows), 'rows': rows}


def injury_questions(cases):
    """protocol-v1.1 descriptive injury questions over the curve cases (tiny n, no test)."""
    pool = [c for c in cases if c['in_curve']]
    out = {}
    for label, keep in (('real', lambda c: c['injured_at_request'] == 'real'),
                        ('listed', lambda c: c['injured_at_request'] == 'listed'),
                        ('none', lambda c: c['injured_at_request'] == 'none')):
        sub = [c for c in pool if keep(c)]
        back = sorted(c['days'] for c in sub if c['days'] is not None)
        out[label] = {'n': len(sub), 'cases': [f"{c['display']} {c['season']}" for c in sub],
                      'returned': len(back), 'median_days_returned': back[len(back) // 2] if back else None,
                      'move_to_debut_days': {f"{c['display']} {c['season']}": c.get('move_to_debut') for c in sub
                                             if c.get('move_to_debut') is not None},
                      'post_over_pre': [round(c['post'] / c['pre'], 2) for c in sub if c['post'] and c['pre']]}
    return out


def main_v11():
    """limbo-v1.1: case features, the similarity model's cases and profiles, walk-forward and injury questions.

    Reads only the box and player archives; never opens the official-report test split or its look counter.
    """
    raw = json.loads((OUT/'cases.json').read_text())
    cases = curated(raw['cases'])
    for c, src in zip(cases, raw['cases']):
        segs = src.get('segments') or []
        if c['mode'] == 'sitting' and c.get('returned') and len(segs) > 1 and segs[1][1]:
            c['move_to_debut'] = (date.fromisoformat(c['returned']) - date.fromisoformat(segs[1][1])).days
    model = json.loads((ROOT/'backend/courtside/limbo_model.json').read_text())
    v1 = [c for c in cases if c['mode'] == 'sitting' and c['v1']]
    check = limbo.fit_curve([(c['days'], c['horizon']) for c in v1])
    if check['s'] != model['curves']['sitting']['s']:
        raise SystemExit('the v1 cases no longer reproduce the frozen pooled sitting curve')
    live = []
    for p in raw.get('live', []):
        onset = date.fromisoformat(p['request'])
        live.append({**p, 'salary_tier': limbo.salary_tier(p.get('salary_usd'), p.get('cap_usd')),
                     'team_motivation': motivation(p['team'], season_of(onset), onset)})
    model['cases'] = [{k: c.get(k) for k in CASE_KEYS} for c in cases]
    model['live'] = live
    model['version_similar'] = limbo.VERSION_SIMILAR
    (ROOT/'backend/courtside/limbo_model.json').write_text(json.dumps(model, indent=1) + '\n')
    levels = replacement_levels()
    curve = [c for c in cases if c['in_curve']]
    result = {'id': 'limbo-v1.1', 'protocol': 'research/limbo/protocol-v1.1.json',
              'evidence': 'descriptive, tiny n: curated cases are public knowledge (never a holdout); walk-forward look 1 '
                          'under v1.1 on reused data (the v1 cases were walked forward 2026-11-14)',
              'g': model['g'], 'replacement_levels': levels,
              'cases': {'all': len(cases), 'sitting': sum(c['mode'] == 'sitting' for c in cases), 'in_curve': len(curve),
                        'by_initiator': {who: sum(c['initiator'] == who for c in curve) for who in ('player', 'team')},
                        'added_in_v1_1': {who: sum(c['initiator'] == who for c in curve if not c['v1'])
                                          for who in ('player', 'team')},
                        'kept_out': [f"{c['display']} {c['season']}" for c in cases if c['mode'] == 'sitting'
                                     and not c['in_curve']]},
              'pooled_check': 'the 16 v1 cases reproduce the frozen pooled curve exactly',
              'walk_forward': {'expanded': walk_forward_v11(cases, model['g'], levels),
                               'v1_cases': walk_forward_v11(cases, model['g'], levels, v1_only=True)},
              'injury': injury_questions(cases), 'live': live,
              'table': [{k: c.get(k) for k in ('display', 'season', 'mode', 'initiator', 'age', 'salary_tier',
                                                'team_motivation', 'injured_at_request', 'onset', 'returned', 'days',
                                                'team_games_missed', 'in_curve', 'v1')} for c in cases]}
    (OUT/'results-v1.1.json').write_text(json.dumps(result, indent=1) + '\n')
    print(json.dumps({k: result[k] for k in ('cases',)}, indent=1))
    for k in ('expanded', 'v1_cases'):
        w = result['walk_forward'][k]
        print(k, json.dumps({x: w[x] for x in ('n', 'totals', 'by_initiator', 'similar_minus_pooled', 'differ')}))


# limbo-sensitivity-v1 (research/limbo/protocol-sensitivity-v1.json): Murray's inputs as of 2026-11-14, fixed so a
# rerun is byte-identical. The live panel reruns the same sweep on each day's saved inputs.
SENSITIVITY_AS_OF = {'name': 'Dejounte Murray', 'today': '2026-11-14', 'onset': '2026-11-13', 'slot': 'ir',
                     'value': 29.49, 'replacement': 21.81}


def main_sensitivity():
    """Murray's verdict under every grid setting, the summary and the trait-by-trait case table. Model file only."""
    import time
    started = time.perf_counter()
    model = json.loads((ROOT/'backend/courtside/limbo_model.json').read_text())
    raw = json.loads((OUT/'cases.json').read_text())
    a = SENSITIVITY_AS_OF
    today, onset = date.fromisoformat(a['today']), date.fromisoformat(a['onset'])
    live = limbo.profile(model, a['name'], today)
    cases = limbo.curve_cases(model)
    t, horizon = (today - onset).days, (limbo.SEASON_END - onset).days
    sweep = limbo.sensitivity(cases, live, t, onset, horizon, a['value'], a['replacement'], model['g'], a['slot'])
    table = limbo.comparison(model, live)
    result = {'id': limbo.SENSITIVITY_VERSION, 'protocol': 'research/limbo/protocol-sensitivity-v1.json',
              'evidence': 'descriptive: reused public cases under 729 kernel settings; no new look on any held-out '
                          'split; promotes nothing and changes no weight',
              'as_of': {**a, 'days_in_limbo': t, 'g': model['g'], 'curve_cases': len(cases),
                        'profile': {k: live.get(k) for k in ('initiator', 'age', 'salary_tier', 'team_motivation',
                                                             'injured_at_request')}},
              'grid': {name: [label for label, _ in levels] for name, levels in limbo.GRID},
              'as_is': limbo.AS_IS, 'summary': sweep['summary'],
              'comparison': {**table, 'not_admitted': raw.get('excluded', [])}, 'settings': '<rows>'}
    rows = ',\n'.join('  ' + json.dumps(r, ensure_ascii=False) for r in sweep['rows'])   # one setting per line
    text = json.dumps(result, indent=1, ensure_ascii=False).replace('"<rows>"', f'[\n{rows}\n ]')
    (OUT/'sensitivity-v1.json').write_text(text + '\n')
    print(sweep['summary']['line'])
    print(f'{len(sweep["rows"])} settings in {time.perf_counter() - started:.2f} s')



def main_llm():
    """limbo-llm-weights-v1 from the saved score cache only (`courtside limbo --score-similarity --study` makes the
    calls): Murray's three curves, run and pass agreement, the walk-forward and call costs. Byte-identical rerun."""
    import sqlite3
    from courtside import limbo_llm
    db = sqlite3.connect(f"file:{DATA/'courtside.sqlite3'}?mode=ro", uri=True, timeout=60)
    model = json.loads((ROOT/'backend/courtside/limbo_model.json').read_text())
    snaps = limbo.load_situations()
    cases = limbo.curve_cases(model)
    a, st = SENSITIVITY_AS_OF, limbo_llm.STUDY
    today = date.fromisoformat(a['today'])
    key = f"player:{st['id']}"
    targets = limbo_llm.study_targets(model, snaps)
    llm = limbo.llm_weights(db, key, targets, cases, snaps)
    if llm is None or 'named' not in llm:
        raise SystemExit('Murray is not fully scored: run `courtside limbo --score-similarity --study` first')
    record = {'id': st['id'], 'name': a['name'], 'onset': a['onset'], 'espn': {'status': 'Out'}, 'role': 'ours'}
    news = {'status_class': 'away_from_team', 'summary': 'asked for a trade'}
    hold = {'players': [{'id': st['id'], 'value': a['value']}], 'replacement': {'level': a['replacement']}}
    p = limbo.assess(record, news, hold, model, today, llm)
    curves = {k: {**{x: v.get(x) for x in ('n', 'effective_n', 'from_today', 'by_deadline', 'band')},
                  'bench': {x: (v['bench'] or {}).get(x) for x in ('verdict', 'pivot', 'range', 'conservative')}}
              for k, v in p['curves'].items()}
    per_case = []
    for i, c in enumerate(cases):
        per_case.append({'case': limbo.case_id(c), 'hand_weight': limbo.weight(c, limbo.profile(model, a['name'], today)),
                         **{f'{ps}_run{run}': llm[ps]['runs'][run][i] for ps in limbo.PASSES for run in limbo.RUNS},
                         'anon_weight': llm['anon']['weights'][i], 'named_weight': llm['named']['weights'][i],
                         'anon_scores': llm['anon']['scores'][i], 'anon_rationale': llm['anon']['rationale'][i],
                         'named_rationale': llm['named']['rationale'][i]})
    per_case.sort(key=lambda r: (-r['anon_weight'], r['case']))

    # Walk-forward: each curve case on pooled, hand-kernel and LLM curves of earlier cases only (anonymized, run 1).
    levels = {int(k): v for k, v in json.loads((OUT/'results-v1.1.json').read_text())['replacement_levels'].items()}
    full = {f"{c['display']} {c['season']}": c for c in curated(json.loads((OUT/'cases.json').read_text())['cases'])}
    pool = sorted(cases, key=lambda c: c['onset'])
    rows, missing = [], []
    for i, case in enumerate(pool):
        earlier, spell = pool[:i], full[limbo.case_id(case)]
        r = levels.get(case['season'])
        if len(earlier) < 3 or not spell['pre'] or r is None:
            continue
        target = limbo.case_as_target(case, snaps, 'anon')
        keys = [(limbo.case_id(c), 'anon', 1, limbo.snapshot_hash(target, limbo.case_situation(c, snaps, 'anon'), 'anon'))
                for c in earlier]
        saved = limbo.saved_scores(db, f'case:{limbo.case_id(case)}', keys)
        if len(saved) < len(keys):
            missing.append(limbo.case_id(case))
            continue
        pairs = [(c['days'], c['horizon']) for c in earlier]
        g = model['g']
        curves_wf = {'pooled': limbo.fit_curve(pairs),
                     'hand': limbo.fit_curve(pairs, [limbo.weight(c, case) for c in earlier]),
                     'llm': limbo.fit_curve(pairs, [saved[k]['weight'] for k in keys])}
        pivots = {k: limbo.pivot_day(v, spell['pre'], r, g, case['horizon']) for k, v in curves_wf.items()}
        rows.append({'case': limbo.case_id(case), 'initiator': case['initiator'], 'days': case['days'],
                     'horizon': case['horizon'], 'pre': spell['pre'], 'r': r, 'n_fit': len(earlier),
                     'effective_n_llm': curves_wf['llm']['effective_n'],
                     **{f'pivot_{k}': v for k, v in pivots.items()},
                     'always_hold': round(realized(spell, None, r, g), 1), 'drop_14': round(realized(spell, 14, r, g), 1),
                     **{k: round(realized(spell, v, r, g), 1) for k, v in pivots.items()}})
    sums = ('always_hold', 'drop_14', 'pooled', 'hand', 'llm')
    walk = {'n': len(rows), 'missing_scores': missing, 'totals': {k: round(sum(x[k] for x in rows), 1) for k in sums},
            'llm_minus_hand': round(sum(x['llm'] - x['hand'] for x in rows), 1),
            'pivots_differ_llm_vs_hand': sum(x['pivot_llm'] != x['pivot_hand'] for x in rows), 'rows': rows}
    calls = [dict(zip(('model', 'status', 'calls', 'latency_s_total', 'latency_s_mean', 'cost_usd', 'cases',
                       'input_tokens', 'output_tokens'), row)) for row in db.execute(
        "SELECT model,status,count(*),round(sum(latency_s),1),round(avg(latency_s),1),round(sum(coalesce(cost_usd,0)),4),"
        "sum(cases),sum(json_extract(usage,'$.input_tokens')),sum(json_extract(usage,'$.output_tokens')) "
        "FROM limbo_llm_calls GROUP BY model,status ORDER BY model,status")]
    result = {'id': limbo.LLM_VERSION, 'rubric': 'research/limbo/rubric-v1.md', 'rubric_version': limbo.RUBRIC_VERSION,
              'rubric_sha': limbo_llm.RUBRIC_SHA, 'situations': 'backend/courtside/limbo_situations.json',
              'evidence': 'descriptive, tiny n: curated cases are public knowledge; anonymized situations hide names, '
                          'teams, seasons and every outcome, but a model may still recognize a famous case. Walk-forward '
                          'look 1 under limbo-llm-weights-v1, reused data. The hand kernel stays the verdict.',
              'as_of': {**a, 'status': st['status']},
              'agreement': {'anon_runs': llm['anon']['agreement'], 'named_runs': llm['named']['agreement'],
                            'named_vs_anon': llm.get('named_vs_anon'), 'unstable': llm['unstable']},
              'curves': curves, 'verdict_text': p['verdict_text'], 'sensitivity_llm': p['sensitivity'].get('llm'),
              'sensitivity_line': p['sensitivity']['line'], 'cases': per_case, 'walk_forward': walk, 'calls': calls}
    (OUT/'llm-weights-v1.json').write_text(json.dumps(result, indent=1, ensure_ascii=False) + '\n')
    print(p['sensitivity']['line'])
    print(json.dumps(result['agreement']))
    print(json.dumps({k: walk[k] for k in ('n', 'missing_scores', 'totals', 'llm_minus_hand', 'pivots_differ_llm_vs_hand')}))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--reuse', action='store_true')
    parser.add_argument('--check', action='store_true', help='build spells, cases and the fit only; no test outcome')
    parser.add_argument('--v11', action='store_true', help='limbo-v1.1: curated case features, model cases, '
                                                            'walk-forward; never touches the official-report split')
    parser.add_argument('--sensitivity', action='store_true', help='limbo-sensitivity-v1: the kernel grid for Murray '
                                                                     '(model file only, byte-identical on rerun)')
    parser.add_argument('--llm', action='store_true', help='limbo-llm-weights-v1 from saved scores (no model calls)')
    args = parser.parse_args()
    if args.llm:
        return main_llm()
    if args.sensitivity:
        return main_sensitivity()
    if args.v11:
        return main_v11()
    target = OUT/'results.json'
    prior = research_looks.look_count(SPLIT)
    if prior and not args.reuse:
        raise SystemExit(f'{SPLIT} already scored {prior}x; pass --reuse for a stamped later look')
    if prior:
        target = OUT/f'results-look{prior+1}.json'

    listings, box = load()
    spells = build(listings, box)
    levels = replacement_levels()
    g = games_per_day(box, FIT)
    cases = curated(json.loads((OUT/'cases.json').read_text())['cases'])

    fit = [s for s in spells if s['season'] in FIT]
    m, m_n = value_ratio(fit, levels)
    model = limbo.fit_model(fit, m=m, m_n=m_n)
    if args.check:
        fit_rosterable = [s for s in fit if s['pre'] is not None and s['pre'] >= levels[s['season']]]
        print(json.dumps({'spells': len(spells), 'fit': len(fit), 'fit_rosterable': len(fit_rosterable),
                          'test_count': sum(1 for s in spells if s['season'] in TEST), 'g': g, 'levels': levels,
                          'm': model['m'], 'm_n': model['m_n'],
                          'fit_curves': {k: limbo.curve_summary(v) for k, v in model['curves'].items()},
                          'cases': [{k: c.get(k) for k in ('display', 'season', 'mode', 'onset', 'returned', 'days',
                                                            'team_games_missed', 'pre', 'post', 'team_games_while_asking',
                                                            'played_while_asking')} for c in cases]}, indent=1))
        return
    test = [s for s in spells if s['season'] in TEST and s['pre'] is not None and s['pre'] >= levels[s['season']]]
    rows = score(test, model, levels, g)
    n = len(rows)
    means = {k: round(sum(r[k] for r in rows)/n, 2) for k in ('always_hold', 'drop_14', 'limbo_v1')}
    gaps = {'vs_always_hold': bootstrap(rows, 'limbo_v1', 'always_hold'),
            'vs_drop_14': bootstrap(rows, 'limbo_v1', 'drop_14')}
    passed = all(v['gap'] > 0 and v['lo'] > 0 for v in gaps.values())
    differ = [r for r in rows if len({round(r[k], 3) for k in ('always_hold', 'drop_14', 'limbo_v1')}) > 1]
    per_cat = {}
    for cat in ('away', 'suspension'):
        sub = [r for r in rows if r['category'] == cat]
        if sub:
            per_cat[cat] = {'n': len(sub), **{k: round(sum(r[k] for r in sub)/len(sub), 2)
                                                for k in ('always_hold', 'drop_14', 'limbo_v1')}}
    stamp = research_looks.record('limbo-v1', SPLIT, reused=True,
                                  note='reused: absence-v1 and the 11-08 severity-word study inspected overlapping '
                                       'official-report spells 2022-2026')
    look = stamp['look_count']

    def describe(group):
        out = {}
        for cat in ('away', 'suspension'):
            sub = [s for s in group if s['category'] == cat]
            ret = [s for s in sub if s['days'] is not None]
            ratio = [s['post']/s['pre'] for s in sub if s['post'] and s['pre'] and s['pre_n'] >= 3]
            longs = [s for s in sub if s['days'] is None or s['days'] > 14]
            out[cat] = {'n': len(sub), 'players': len({s['pid'] for s in sub}),
                        'median_days_returned': sorted(s['days'] for s in ret)[len(ret)//2] if ret else None,
                        'back_7': round(sum(1 for s in ret if s['days'] <= 7)/len(sub), 3) if sub else None,
                        'back_14': round(sum(1 for s in ret if s['days'] <= 14)/len(sub), 3) if sub else None,
                        'not_back_in_season': sum(1 for s in sub if s['days'] is None),
                        'traded60': round(sum(s['traded60'] for s in sub)/len(sub), 3) if sub else None,
                        'traded120': round(sum(s['traded120'] for s in sub)/len(sub), 3) if sub else None,
                        'post_over_pre_median': round(sorted(ratio)[len(ratio)//2], 3) if ratio else None,
                        'post_over_pre_n': len(ratio),
                        'over_14_days': [{k: s[k] for k in ('name', 'season', 'onset', 'return', 'days',
                                                             'reason', 'traded60', 'pre', 'post')} for s in longs]}
        return out

    sitting = [c for c in cases if c['mode'] == 'sitting']
    returned = [c for c in sitting if c['returned']]
    h1 = {'sitting_cases': len(sitting), 'returned_in_season': len(returned),
          'returned_with_old_team': sum(c['returned_with_old_team'] for c in sitting),
          'returned_only_after_a_move': sum(c['returned_after_move'] for c in returned),
          'never_back_in_season': [c['display'] + f" {c['season']}" for c in sitting if not c['returned']]}
    settled = [s for s in spells if s['season'] in SETTLED]
    live = limbo.fit_model(settled, cases_sitting=[(c['days'], c['horizon']) for c in sitting],
                           **dict(zip(('m', 'm_n'), value_ratio(settled, levels))))
    live.update({'g': games_per_day(box, SETTLED), 'fit_seasons': list(SETTLED),
                 'cases': [{k: c.get(k) for k in ('display', 'season', 'mode', 'mechanism', 'onset', 'returned', 'days',
                                                   'team_games_missed', 'moved', 'pre', 'post', 'request',
                                                   'team_games_while_asking', 'played_while_asking',
                                                   'returned_with_old_team', 'returned_after_move', 'sources')}
                           for c in cases]})
    (ROOT/'backend/courtside/limbo_model.json').write_text(json.dumps(live, indent=1) + '\n')

    result = {'id': 'limbo-v1', 'protocol': 'research/limbo/protocol.json', 'look_count': look, 'reused': True,
              'evidence': f'reused split, look {look}: weaker evidence, never a clean pass',
              'g': g, 'replacement_levels': levels, 'fit_model': {k: model[k] for k in ('m', 'm_n')},
              'fit_curves': {k: limbo.curve_summary(v) for k, v in model['curves'].items()},
              'live_curves': {k: limbo.curve_summary(v) for k, v in live['curves'].items()},
              'step1': {'fit': describe(fit), 'test': describe([s for s in spells if s['season'] in TEST]),
                        'all_settled': describe(spells)},
              'test': {'n': n, 'players': len({r['pid'] for r in rows}), 'spells_where_policies_differ': len(differ),
                       'mean_points_per_spell': means, 'gaps': gaps, 'per_category': per_cat,
                       'verdict': 'pass' if passed else 'fail',
                       'differ_rows': [{k: r[k] for k in ('name', 'season', 'category', 'onset', 'days', 'horizon',
                                                           'pre', 'r', 'pivot', 'always_hold', 'drop_14', 'limbo_v1')}
                                       for r in differ]},
              'curated': {'cases': cases, 'h1': h1, 'walk_forward': curated_walk_forward(cases, live['g'], levels)}}
    target.write_text(json.dumps(result, indent=1) + '\n')
    print(json.dumps({k: result['test'][k] for k in ('n', 'players', 'spells_where_policies_differ',
                                                      'mean_points_per_spell', 'gaps', 'per_category', 'verdict')},
                     indent=1))
    print(json.dumps(h1, indent=1))


if __name__ == '__main__':
    main()
