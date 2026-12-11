"""absence-v1 study: does a shrunk per-diagnosis games-missed distribution beat a pooled one?

Protocol: research/absence/protocol.json (registered before outcomes). Offline and read-only:
the clean parquet layer through the DuckDB CLI and courtside.sqlite3 opened `mode=ro`.

  .venv/bin/python -I scripts/absence_study.py            # select, score the test split once
  .venv/bin/python -I scripts/absence_study.py --reuse    # a later look, stamped weaker evidence
  .venv/bin/python -I scripts/absence_study.py --prior-only   # rebuild absence_prior.json only

Writes research/absence/results.json (or results-lookN.json) and, on a pass, the live prior
backend/courtside/absence_prior.json fit on every settled season (2020-2026). After a fail,
--prior-only writes the same file for prospective grading only; absence.PRIOR_SHOWN stays False.
"""
from __future__ import annotations

import argparse
import bisect
import csv
import io
import json
import os
import random
import shutil
import sqlite3
import subprocess
import sys
from collections import defaultdict
from datetime import date, datetime, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT/'backend'))
from courtside import absence, research_looks  # noqa: E402

PROTOCOL = ROOT/'research/absence/protocol.json'
OUT = ROOT/'research/absence'
DATA = Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home()/'.local/share/courtside'))
CLEAN = DATA/'nba-stats/clean'
SPLIT = 'absence:2024-2025'
FIT, TEST, SELECT_FIT, SELECT_VAL = (2020, 2021, 2022, 2023), (2024, 2025), (2020, 2021, 2022), (2023,)
SETTLED = (2020, 2021, 2022, 2023, 2024, 2025, 2026)
SHUTDOWN = (date(2020, 3, 12), date(2020, 7, 29))
DRAWS, SEED, MIN_GAIN = 2000, 1113, 0.10


def duck(sql):
    tool = shutil.which('duckdb') or '/opt/homebrew/bin/duckdb'
    env = {k: v for k, v in os.environ.items() if k != 'AI_AGENT'}
    run = subprocess.run([tool, '-csv', '-nullvalue', '', '-c', sql], capture_output=True, text=True, env=env, check=True)
    return list(csv.DictReader(io.StringIO(run.stdout)))


def load():
    pq = lambda t: f"read_parquet('{CLEAN}/{t}/*/*.parquet', hive_partitioning=true)"  # noqa: E731
    listings = duck(f"""SELECT person_id, team_id, season, reason, category, first_seen, first_game_date d
        FROM {pq('injury_intervals')} WHERE status='Out' AND person_id IS NOT NULL
        AND first_game_date IS NOT NULL AND season>=2020""")
    box = duck(f"""SELECT person_id, team_id, game_id, game_date, season_type, season, minutes
        FROM {pq('box')} WHERE season>=2020 AND person_id IS NOT NULL AND team_id IS NOT NULL""")
    archive = DATA/'nba-stats/archive/espn_nba_player_core'
    people = duck(f"""WITH c AS (SELECT athlete_id, any_value(date_of_birth) dob,
            any_value(position_abbreviation) pos FROM read_parquet('{archive}/*.parquet', union_by_name=true)
            WHERE season>=2015 GROUP BY 1)
        SELECT m.nba_person_id pid, m.espn_athlete_id eid, c.dob, c.pos
        FROM '{CLEAN}/maps/players.parquet' m LEFT JOIN c ON c.athlete_id=m.espn_athlete_id""")
    return listings, box, people


def build(listings, box, people):
    """Spells per protocol.spell, with outcomes per protocol.outcome."""
    team_games = defaultdict(dict)           # team -> {date: season_type}
    played = defaultdict(set)                # pid -> dates with minutes > 0
    seen = defaultdict(list)                 # pid -> [(date, team)] any box row
    season_end = {}
    for r in box:
        day, team, pid = date.fromisoformat(r['game_date']), int(r['team_id']), int(r['person_id'])
        team_games[team][day] = int(r['season_type'])
        if r['minutes'] and float(r['minutes']) > 0:
            played[pid].add(day)
        seen[pid].append((day, team))
        key = (team, int(r['season']))
        season_end[key] = max(season_end.get(key, day), day)
    team_dates = {t: sorted(g) for t, g in team_games.items()}
    played_sorted = {p: sorted(d) for p, d in played.items()}
    info = {int(p['pid']): p for p in people if p['pid']}

    groups = {}
    for r in listings:
        pid, team, season = int(r['person_id']), int(r['team_id']), int(r['season'])
        d = date.fromisoformat(r['d'])
        days = played_sorted.get(pid, [])
        i = bisect.bisect_left(days, d)
        ret = days[i] if i < len(days) else None
        if ret == d:
            continue
        end = season_end.get((team, season))
        if end is None:
            continue
        returned = ret is not None and ret <= end
        key = (pid, ret) if returned else (pid, 'censored', season)
        item = (d, r['first_seen'], r['reason'], r['category'] or None, team, season)
        groups.setdefault(key, []).append(item)

    spells = []
    for key, items in groups.items():
        pid = key[0]
        onset, _, reason, cat, team, season = min(items)
        path = absence.diagnosis(reason, cat)
        if path is None:
            continue
        ret = key[1] if key[1] != 'censored' else None
        dates = team_dates.get(team, [])
        start = bisect.bisect_left(dates, onset)
        if start >= len(dates) or team_games[team][dates[start]] != 2:
            continue
        before = [x for x in dates[max(0, start-5):start] if (team, season) in season_end
                  and _season(x) == season]
        if len(before) < 5 or sum(x in played[pid] for x in before) < 3:
            continue
        end = season_end[(team, season)]
        last = ret or end
        if onset <= SHUTDOWN[1] and last >= SHUTDOWN[0]:
            continue
        stop = bisect.bisect_left(dates, ret) if ret else bisect.bisect_right(dates, end)
        g = stop - start
        gc = min(g, absence.CAP) if ret else (absence.CAP if g >= absence.CAP else None)
        days_out = (ret - onset).days if ret else None
        backs = {}
        for h in (7, 14):
            if ret:
                backs[h] = int(days_out <= h)
            else:
                backs[h] = 0 if end > onset + timedelta(days=h) else None
        traded = any(onset < day <= onset + timedelta(days=60) and t != team for day, t in seen[pid])
        person = info.get(pid, {})
        spells.append({'pid': pid, 'season': season, 'team': team, 'onset': onset.isoformat(),
                       'return': ret.isoformat() if ret else None, 'reason': reason, 'path': path,
                       'g': g, 'gc': gc, 'days': days_out, 'back7': backs[7], 'back14': backs[14],
                       'traded60': int(traded), 'age': _age(person.get('dob'), onset),
                       'pos': _pos(person.get('pos'))})
    return spells


def _season(day):
    if day.year == 2020 and 8 <= day.month <= 10:
        return 2020
    return day.year + (day.month >= 8)


def _age(dob, onset):
    if not dob:
        return 'unknown'
    try:
        born = datetime.fromisoformat(dob.replace('Z', '+00:00')).date()
    except ValueError:
        return 'unknown'
    years = (onset - born).days/365.25
    return 'u25' if years < 25 else '25-30' if years <= 30 else '31+'


def _pos(pos):
    return {'PG': 'G', 'SG': 'G', 'G': 'G', 'SF': 'F', 'PF': 'F', 'F': 'F', 'C': 'C'}.get(pos or '', 'unknown')


def pooled(train):
    return absence.fit([{**s, 'path': ()} for s in train])


def predictions(model, spells, extra=None):
    return [absence.predict(model, s['path'], s.get(extra) if extra else None) for s in spells]


def score(spells, preds):
    rows = []
    for s, p in zip(spells, preds):
        rows.append({'pid': s['pid'], 'season': s['season'],
                     'ae': abs(p['median'] - s['gc']) if s['gc'] is not None else None,
                     'b7': (p['p7'] - s['back7'])**2 if s['back7'] is not None else None,
                     'b14': (p['p14'] - s['back14'])**2 if s['back14'] is not None else None,
                     'p7': p['p7'], 'p14': p['p14'], 'y7': s['back7'], 'y14': s['back14']})
    return rows


def mean(values):
    values = [v for v in values if v is not None]
    return sum(values)/len(values) if values else None


def paired(model_rows, base_rows, metric, rng):
    """Mean of model - baseline and a player-cluster bootstrap 95% interval."""
    by = defaultdict(list)
    for a, b in zip(model_rows, base_rows):
        if a[metric] is not None:
            by[a['pid']].append(a[metric] - b[metric])
    players = list(by)
    flat = [d for p in players for d in by[p]]
    if not flat:
        return {'n': 0}
    draws = []
    for _ in range(DRAWS):
        pick = [by[players[rng.randrange(len(players))]] for _ in players]
        total = sum(sum(x) for x in pick)
        count = sum(len(x) for x in pick)
        draws.append(total/count)
    draws.sort()
    return {'n': len(flat), 'players': len(players), 'gap': sum(flat)/len(flat),
            'interval': [draws[int(.025*DRAWS)], draws[int(.975*DRAWS)-1]],
            'model': mean(r[metric] for r in model_rows), 'baseline': mean(r[metric] for r in base_rows)}


def reliability(rows, key):
    bins = defaultdict(lambda: [0, 0.0, 0])
    for r in rows:
        if r['y' + key[1:]] is None:
            continue
        b = min(int(r[key]*10), 9)
        bins[b][0] += 1
        bins[b][1] += r[key]
        bins[b][2] += r['y' + key[1:]]
    return [{'bin': f'{b/10:.1f}-{(b+1)/10:.1f}', 'n': n, 'predicted': round(p/n, 3), 'observed': round(o/n, 3)}
            for b, (n, p, o) in sorted(bins.items())]


def nonmedical(spells, rng):
    """H3: personal / not-with-team spells against injury spells, Gc and traded60."""
    out = {}
    for name, subset in (('fit', [s for s in spells if s['season'] in FIT]),
                         ('test', [s for s in spells if s['season'] in TEST])):
        away = [s for s in subset if absence.category(s['path']) in ('personal', 'not_with_team')]
        hurt = [s for s in subset if s['path'][0] == 'injury']
        result = {'away_n': len(away), 'injury_n': len(hurt)}
        for field in ('gc', 'traded60'):
            a = [s for s in away if s[field] is not None]
            h = [s for s in hurt if s[field] is not None]
            if not a or not h:
                continue
            gaps = []
            pa, ph = _clusters(a, field), _clusters(h, field)
            for _ in range(DRAWS):
                gaps.append(_resample(pa, rng) - _resample(ph, rng))
            gaps.sort()
            result[field] = {'away': mean(s[field] for s in a), 'injury': mean(s[field] for s in h),
                             'gap': mean(s[field] for s in a) - mean(s[field] for s in h),
                             'interval': [gaps[int(.025*DRAWS)], gaps[int(.975*DRAWS)-1]]}
        result['supported_longer'] = bool(result.get('gc') and result['gc']['interval'][0] > 0)
        result['supported_trade'] = bool(result.get('traded60') and result['traded60']['interval'][0] > 0)
        result['examples'] = [{'pid': s['pid'], 'onset': s['onset'], 'reason': s['reason'], 'g': s['g'],
                               'returned': s['return'] is not None, 'traded60': s['traded60']}
                              for s in sorted(away, key=lambda s: -s['g'])[:8]] if name == 'test' else []
        out[name] = result
    return out


def _clusters(spells, field):
    by = defaultdict(list)
    for s in spells:
        by[s['pid']].append(s[field])
    return list(by.values())


def _resample(clusters, rng):
    pick = [clusters[rng.randrange(len(clusters))] for _ in clusters]
    return sum(sum(x) for x in pick)/sum(len(x) for x in pick)


def espn_baseline(spells, prior):
    """Baseline (a): ESPN's return date on 2027 spells since the feed archive began. Descriptive."""
    people = {int(p['eid']): int(p['pid']) for p in duck(
        f"SELECT espn_athlete_id eid, nba_person_id pid FROM '{CLEAN}/maps/players.parquet'")}
    db = sqlite3.connect(f"file:{DATA/'courtside.sqlite3'}?mode=ro", uri=True)
    snaps = [(row[0], json.loads(row[1])['players']) for row in
             db.execute('SELECT observed_at, payload FROM injury_feed_snapshots ORDER BY observed_at')]
    box = duck(f"""SELECT DISTINCT team_id, game_date FROM read_parquet('{CLEAN}/box/*/*.parquet',
        hive_partitioning=true) WHERE season=2027""")
    schedule = duck(f"""SELECT home_team_id, away_team_id, game_date FROM
        read_parquet('{CLEAN}/schedule_nba/*/*.parquet', hive_partitioning=true) WHERE season=2027""")
    team_days = defaultdict(set)
    for r in box:
        team_days[int(r['team_id'])].add(date.fromisoformat(r['game_date']))
    for r in schedule:
        for t in (r['home_team_id'], r['away_team_id']):
            if t:
                team_days[int(t)].add(date.fromisoformat(r['game_date']))
    rows, pending = [], 0
    for s in spells:
        if s['season'] != 2027 or s['onset'] < '2026-11-03':
            continue
        entry = None
        for observed, players in snaps:
            if observed[:10] > s['onset']:
                break
            for eid, rep in players.items():
                if people.get(int(eid)) == s['pid'] and rep.get('return_date'):
                    entry = rep
        if entry is None:
            continue
        onset, until = date.fromisoformat(s['onset']), date.fromisoformat(entry['return_date'])
        espn_g = sum(onset <= d < until for d in team_days[s['team']])
        if s['gc'] is None:
            pending += 1
            continue
        p = absence.predict(prior, s['path'])
        rows.append({'pid': s['pid'], 'onset': s['onset'], 'reason': s['reason'], 'g': s['gc'],
                     'espn': min(espn_g, absence.CAP), 'absence': p['median']})
    return {'n': len(rows), 'pending_unreturned': pending,
            'mae_espn': mean(abs(r['espn'] - r['g']) for r in rows),
            'mae_absence': mean(abs(r['absence'] - r['g']) for r in rows), 'rows': rows,
            'note': 'descriptive only: ESPN feed archived since 2026-11-03; box data through the clean build'}


def strip(model):
    """The live prior keeps groups with data only, rounded for a small file."""
    return {'version': absence.VERSION, 'k': model['k'], 'cap': model['cap'], 'extra': model['extra'],
            'seasons': list(SETTLED), 'groups': model['groups']}


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument('--reuse', action='store_true')
    parser.add_argument('--prior-only', action='store_true')
    args = parser.parse_args(argv)
    protocol = json.loads(PROTOCOL.read_text())
    spells = build(*load())
    eligible = [s for s in spells if s['season'] in SETTLED]
    by_season = defaultdict(int)
    for s in spells:
        by_season[s['season']] += 1
    if args.prior_only:
        chosen = json.loads((OUT/'results.json').read_text())['selection']['chosen']
        extra = {'M1': None, 'M2': 'age', 'M3': 'pos'}[chosen]
        absence.PRIOR_PATH.write_text(json.dumps(strip(absence.fit(eligible, extra)), separators=(',', ':')) + '\n')
        return
    target = OUT/'results.json'
    if target.exists() and not args.reuse:
        raise SystemExit('absence:2024-2025 already scored; pass --reuse for a stamped later look')
    rng = random.Random(SEED)

    # Selection on training data only: fit 2020-2022, validate 2023.
    sel_train = [s for s in spells if s['season'] in SELECT_FIT]
    sel_val = [s for s in spells if s['season'] in SELECT_VAL]
    candidates = {'M1': None, 'M2': 'age', 'M3': 'pos'}
    val = {}
    for name, extra in candidates.items():
        rows = score(sel_val, predictions(absence.fit(sel_train, extra), sel_val, extra))
        val[name] = mean(r['ae'] for r in rows)
    better = [n for n in ('M2', 'M3') if val[n] <= val['M1'] - MIN_GAIN]
    chosen = min(better, key=val.get) if better else 'M1'
    extra = candidates[chosen]

    stamp = research_looks.record('absence-v1', SPLIT, reused=True,
                                  note='test seasons 2024-2025 scored; diagnosis-vs-duration seen descriptively by '
                                       'injury_severity_study 2026-11-08' + ('; --reuse' if args.reuse else ''))
    train = [s for s in spells if s['season'] in FIT]
    test = [s for s in spells if s['season'] in TEST]
    model, base = absence.fit(train, extra), pooled(train)
    m_rows = score(test, predictions(model, test, extra))
    b_rows = score(test, [absence.predict(base, ()) for _ in test])
    result = {'mae': paired(m_rows, b_rows, 'ae', rng), 'brier14': paired(m_rows, b_rows, 'b14', rng),
              'brier7': paired(m_rows, b_rows, 'b7', rng)}
    for season in TEST:
        idx = [i for i, s in enumerate(test) if s['season'] == season]
        result[f'mae_{season}'] = paired([m_rows[i] for i in idx], [b_rows[i] for i in idx], 'ae', rng)
    bar = protocol['pass_bar']
    checks = {'mae': result['mae']['gap'] <= -0.5 and result['mae']['interval'][1] < 0,
              'brier14': result['brier14']['interval'][1] < 0,
              'recent_each': all(result[f'mae_{s}']['gap'] < 0 for s in TEST)}
    verdict = 'pass' if all(checks.values()) else 'fail'

    groups = defaultdict(list)
    for s, r in zip(test, m_rows):
        groups[absence.label(s['path'])].append((s, r))
    by_group = sorted(({'group': g, 'n': len(v), 'mean_gc': mean(s['gc'] for s, _ in v),
                        'back14': mean(s['back14'] for s, _ in v)} for g, v in groups.items()),
                      key=lambda x: -x['n'])[:25]
    prior = absence.fit(eligible, extra)
    output = {
        'study': 'absence-v1', 'protocol': str(PROTOCOL.relative_to(ROOT)), 'look': stamp,
        'run_at': datetime.now().astimezone().isoformat(timespec='seconds'),
        'spells_by_season': dict(sorted(by_season.items())),
        'selection': {'validation_mae_2023': val, 'chosen': chosen, 'rule': protocol['selection']},
        'test': {'n_spells': len(test), 'pooled_prediction': absence.predict(base, ()), **result},
        'checks': checks, 'bar': bar, 'verdict': verdict,
        'calibration': {'p14': reliability(m_rows, 'p14'), 'p7': reliability(m_rows, 'p7'),
                        'pooled_p14': reliability(b_rows, 'p14')},
        'test_groups': by_group,
        'nonmedical_H3': nonmedical(spells, rng),
        'espn_baseline_a': espn_baseline(spells, prior),
    }
    if args.reuse:
        target = OUT/f"results-look{stamp['look_count']}.json"
    target.write_text(json.dumps(output, indent=1, default=str) + '\n')
    if verdict == 'pass':
        absence.PRIOR_PATH.write_text(json.dumps(strip(prior), separators=(',', ':')) + '\n')
    print(json.dumps({k: output[k] for k in ('selection', 'checks', 'verdict')}, indent=1))
    print(json.dumps(output['test']['mae'], indent=1))


if __name__ == '__main__':
    main()
