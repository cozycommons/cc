"""Replay registered historical inputs once, or grade saved prospective trade return freezes."""
from __future__ import annotations

import argparse
from bisect import bisect_left, bisect_right
from collections import Counter, defaultdict
import csv
from dataclasses import dataclass
from datetime import date, timedelta
import hashlib
import io
import json
import os
from pathlib import Path
import random
import sqlite3
from statistics import mean, median
import subprocess
import sys
from threading import Timer

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'backend'))
from courtside import absence, forecast_model, research_looks, trade_return  # noqa: E402

OUT = ROOT / 'research/trade-return'
CLEAN = Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home() / '.local/share/courtside')) / 'nba-stats/clean'
WEEK = timedelta(days=7)
WINDOW = 4 * WEEK
SCORING = {'pts': 1, 'reb': 1, 'ast': 2, 'stl': 4, 'blk': 4, 'tov': -2,
           'fgm': 2, 'fga': -1, 'ftm': 1, 'fta': -1, 'fg3m': 1}


@dataclass(frozen=True)
class Spell:
    pid: int
    season: int
    body: str
    onset: date
    games: list[date]
    production: dict[date, tuple[float, float | None]]
    baseline_minutes: float
    baseline_fpts: float
    returned: int | None

    @property
    def observed_misses(self):
        return self.returned if self.returned is not None else len(self.games)


def duck(sql):
    run = subprocess.run(['duckdb', '-csv', '-nullvalue', '', '-c', sql], check=True,
                         capture_output=True, text=True)
    return csv.DictReader(io.StringIO(run.stdout))


def read(family, seasons):
    paths = [CLEAN / family / f'season={year}' / 'part.parquet' for year in seasons]
    return 'read_parquet([' + ','.join("'" + str(p).replace("'", "''") + "'" for p in paths) + '])'


def collect(seasons):
    team_days, played = defaultdict(set), defaultdict(dict)
    score = ' + '.join(f'({w} * {k})' for k, w in SCORING.items())
    for r in duck(f"""SELECT season, game_date, team_id, person_id, minutes, ({score}) AS fpts
                      FROM {read('box', seasons)} WHERE season_type=2 AND team_id IS NOT NULL"""):
        year, team, day = int(r['season']), int(r['team_id']), date.fromisoformat(r['game_date'])
        team_days[year, team].add(day)
        if r['person_id'] and r['minutes'] and float(r['minutes']) > 0:
            played[year, int(r['person_id'])][day] = (
                team, float(r['minutes']), float(r['fpts']) if r['fpts'] else None)
    team_days = {key: sorted(days) for key, days in team_days.items()}
    next_spell = {}
    for r in duck(f"""SELECT season, person_id, team_id, first_game_date, reason, category
                      FROM {read('injury_intervals', seasons)}
                      WHERE status='Out' AND person_id IS NOT NULL AND team_id IS NOT NULL
                        AND first_game_date IS NOT NULL
                      ORDER BY season, person_id, first_game_date, first_seen, reason"""):
        year, pid, team = (int(r[k]) for k in ('season', 'person_id', 'team_id'))
        onset = date.fromisoformat(r['first_game_date'])
        results = played[year, pid]
        if onset <= next_spell.get((year, pid), date.min) or onset in results:
            continue
        path = absence.diagnosis(r['reason'], r['category'] or None)
        if not path or path[0] != 'injury':
            continue
        days = team_days.get((year, team), [])
        i = bisect_left(days, onset)
        if i < 10 or i == len(days) or days[i] != onset:
            continue
        prior = [results[d][1:] for d in sorted(results) if d < onset and results[d][0] == team][-10:]
        if (len(prior) < 10 or sum(d in results and results[d][0] == team for d in days[i-10:i]) < 8
                or any(fpts is None for _, fpts in prior) or median(m for m, _ in prior) < 24):
            continue
        ppg = mean(fpts for _, fpts in prior)
        if ppg <= 0:
            continue
        switch = min((d for d, row in results.items() if d > onset and row[0] != team), default=date.max)
        if switch <= onset + WINDOW:
            continue
        future = days[i:bisect_left(days, switch)]
        if date(2020, 3, 11) - WINDOW <= onset <= date(2020, 7, 30):
            continue
        production = {d: results[d][1:] for d in future if d in results}
        returned = next((j for j, d in enumerate(future) if d in production), None)
        last = future[returned] if returned is not None else future[-1]
        if onset < date(2020, 3, 12) and last >= date(2020, 3, 12):
            continue
        next_spell[year, pid] = max(last, onset + WINDOW)
        yield Spell(pid, year, path[1] if len(path) > 1 else 'other', onset, future,
                    production, mean(m for m, _ in prior), ppg, returned)


def fit(spells, protocol):
    n = trade_return.CAP + 1
    risk = defaultdict(lambda: [0] * n)
    returns = defaultdict(lambda: [0] * n)
    pools = {k: [[[] for _ in range(trade_return.RAMP)] for _ in range(5)]
             for k in ('minutes', 'fpts')}
    for s in spells:
        for group in ('pooled', s.body):
            for g in range(1, min(n, s.observed_misses + int(s.returned is not None))):
                risk[group][g] += 1
            if s.returned is not None and s.returned < n:
                returns[group][s.returned] += 1
        if s.returned is not None:
            bucket = trade_return.ramp_bucket(s.returned)
            for j, (minutes, fpts) in enumerate(list(s.production.values())[:trade_return.RAMP]):
                pools['minutes'][bucket][j].append(min(2., minutes / s.baseline_minutes))
                if fpts is not None:
                    pools['fpts'][bucket][j].append(max(0., min(2., fpts / s.baseline_fpts)))
    pooled = [a / b if b else None for a, b in zip(returns['pooled'], risk['pooled'])]
    hazards = {'pooled': pooled}
    for group in sorted(risk.keys() - {'pooled'}):
        hazards[group] = [(a + 30*p) / (b + 30) if p is not None else None
                          for a, b, p in zip(returns[group], risk[group], pooled)]

    def ramp(buckets):
        priors = [mean(x for sample in column for x in sample) for column in zip(*buckets)]
        return [[(sum(xs) + 30*p) / (len(xs) + 30) for xs, p in zip(samples, priors)]
                for samples in buckets]

    return {'version': trade_return.VERSION, 'dev_seasons': protocol['dev_seasons'], 'spells': len(spells),
            'hazards': hazards, **{f'{k}_ramp': ramp(v) for k, v in pools.items()}}


def losses(spells, model):
    for s in spells:
        end = s.onset + WINDOW
        # At least one complete team box on/after day 28 establishes regular-season coverage.
        if s.games[-1] < end or any(f is None for d, (_, f) in s.production.items() if d <= end):
            continue
        dates = [d for d in s.games[1:] if d <= end]
        iso = [d.isoformat() for d in dates]
        reference = forecast_model.return_plan('OUT', None, s.onset, iso)
        ppg = s.baseline_fpts
        baseline = [ppg * forecast_model.availability('OUT', day, s.onset,
                    next_game=(i == 0), plan=reference)['p_play'] for i, day in enumerate(iso)]
        events = trade_return.injury_events(model, iso, 1, s.body)
        modeled = [ppg * p for p in trade_return.expected_games(model, events, len(dates))]
        observed = [s.production.get(d, (0, 0))[1] for d in dates]
        buckets = [((d - s.onset).days - 1) // 7 for d in dates]

        def weekly_error(prediction):
            return mean(abs(sum(p - y for p, y, b in zip(prediction, observed, buckets) if b == w))
                        for w in range(4))

        actual = any(d in s.production for d in dates if d <= s.onset + 2 * WEEK)
        p14 = sum(p for i, _, p in events if dates[i] <= s.onset + 2 * WEEK)
        base14 = 1.
        for i, d in enumerate(dates):
            if d <= s.onset + 2 * WEEK:
                base14 *= 1 - baseline[i] / ppg
        yield s, weekly_error(modeled), weekly_error(baseline), (p14-actual)**2, (1-base14-actual)**2


def clustered_interval(rows, protocol):
    by_player = defaultdict(list)
    for pid, modeled, baseline in rows:
        by_player[pid].append(modeled - baseline)
    totals = [(sum(v), len(v)) for v in by_player.values()]
    rng = random.Random(protocol['bootstrap']['seed'])
    draws = []
    for _ in range(protocol['bootstrap']['draws']):
        samples = rng.choices(totals, k=len(totals))
        draws.append(sum(v for v, _ in samples) / sum(n for _, n in samples))
    draws.sort()
    return [draws[int(.025*len(draws))], draws[int(.975*len(draws))-1]]


def summarize(rows, protocol):
    return {'spells': len(rows), 'players': len({r[0].pid for r in rows}), 'candidate_mae': mean(r[1] for r in rows),
            'baseline_mae': mean(r[2] for r in rows), 'delta': mean(r[1] - r[2] for r in rows),
            'ci95': clustered_interval(((s.pid, a, b) for s, a, b, _, _ in rows), protocol),
            'candidate_brier14': mean(r[3] for r in rows), 'baseline_brier14': mean(r[4] for r in rows)}


def grade_prospective(protocol):
    judge = date.fromisoformat(protocol['prospective']['judge_date'])
    if date.today() < judge:
        raise SystemExit(f'Prospective judge date: {judge}')
    season = judge.year
    db = sqlite3.connect((CLEAN.parents[1] / 'courtside.sqlite3').as_uri() + '?mode=ro', uri=True)
    deadline = Timer(19, db.interrupt)
    deadline.start()
    try:
        if not db.execute("SELECT 1 FROM sqlite_master WHERE name='trade_return_freezes'").fetchone():
            raise SystemExit('No trade return freezes have been saved.')
        freezes = [(pid, json.loads(raw)) for pid, raw in db.execute(
            'SELECT player_id,payload FROM trade_return_freezes WHERE season=? AND json_extract(payload,\'$.end\')<=?',
            (season, judge.isoformat()))]
    finally:
        deadline.cancel()
        db.close()
    score = ' + '.join(f'({w} * {k})' for k, w in SCORING.items())
    team_days, players = defaultdict(set), defaultdict(dict)
    for row in duck(f"""SELECT espn_team_id, espn_athlete_id, game_date, minutes, ({score}) AS fpts
                        FROM {read('box', [season])} WHERE season_type=2 AND espn_team_id IS NOT NULL"""):
        team, day = int(row['espn_team_id']), row['game_date']
        team_days[team].add(day)
        if row['espn_athlete_id'] and row['minutes'] and float(row['minutes']) > 0:
            players[int(row['espn_athlete_id'])][day] = (team, float(row['fpts']) if row['fpts'] else None)
    grouped, unsettled = defaultdict(list), Counter()
    for pid, freeze in freezes:
        cohort = ('injury' if freeze['injury'] else 'nonmedical') + (' dated' if freeze['dated'] else ' undated')
        start, end, team = (freeze[k] for k in ('start', 'end', 'pro_team'))
        days, results = team_days[team], players[pid]
        if (sorted(d for d in days if start <= d <= end) != freeze['dates'] or not any(d >= end for d in days)
                or any(t != team or p is None for d, (t, p) in results.items() if start <= d <= end)):
            unsettled[cohort] += 1
            continue
        actual = [results.get(d, (team, 0.))[1] for d in freeze['dates']]

        def error(key):
            residuals = [0.] * 4
            for week, prediction, observed in zip(freeze['buckets'], freeze[key], actual):
                residuals[week] += prediction - observed
            return mean(map(abs, residuals))

        grouped[cohort].append((pid, error('candidate'), error('baseline')))
    bar = protocol['bar']
    for cohort in sorted(set(grouped) | unsettled.keys()):
        rows = grouped[cohort]
        n_players = len({pid for pid, _, _ in rows})
        gap = mean(a - b for _, a, b in rows) if rows else None
        interval = clustered_interval(rows, protocol) if rows else None
        status = 'descriptive'
        if cohort.startswith('injury'):
            if len(rows) < bar['minimum_spells'] or n_players < bar['minimum_players']:
                status = 'inconclusive'
            else:
                status = 'pass' if gap <= bar['mae_delta_at_most'] and interval[1] < 0 else 'fail'
        print(json.dumps({'cohort': cohort, 'spells': len(rows), 'players': n_players,
                          'unsettled_or_changed': unsettled[cohort],
                          'candidate_mae': mean(a for _, a, _ in rows) if rows else None,
                          'baseline_mae': mean(b for _, _, b in rows) if rows else None,
                          'delta': gap, 'ci95': interval, 'status': status}))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--holdout', action='store_true', help='open the registered holdout once')
    modes.add_argument('--grade', action='store_true', help='score prospective freezes on the judge date')
    args = parser.parse_args()
    protocol_path = OUT / 'protocol-v1.json'
    protocol = json.loads(protocol_path.read_text())
    if args.grade:
        grade_prospective(protocol)
        return
    for name, sha in protocol['inputs_sha256'].items():
        with (CLEAN / name).open('rb') as stream:
            if hashlib.file_digest(stream, 'sha256').hexdigest() != sha:
                raise SystemExit(f'Registered input changed: {name}')
    dev = list(collect(protocol['dev_seasons']))
    model = fit(dev, protocol)
    dev_result = summarize(list(losses(dev, model)), protocol)
    if not args.holdout:
        print(json.dumps({'dev': dev_result, 'minutes_ramp': model['minutes_ramp'],
                          'fpts_ramp': model['fpts_ramp']}, indent=2))
        return
    subprocess.run(['git', 'diff', '--exit-code', 'HEAD', '--', str(protocol_path), __file__,
                    trade_return.__file__], cwd=ROOT, check=True)
    subprocess.run(['git', 'ls-files', '--error-unmatch', '--', __file__], cwd=ROOT, check=True,
                   stdout=subprocess.DEVNULL)
    split = 'trade-return:2024-2026'
    if research_looks.look_count(split):
        raise SystemExit('The single registered holdout look has already been opened.')
    stamp = research_looks.record(trade_return.VERSION, split, reused=True,
                                  note='Overlaps absence-v1, returner-value-v1 and the Astra audit.')
    seasons = protocol['holdout_seasons']
    rows = list(losses(collect(seasons), model))
    holdout = summarize(rows, protocol)
    per_season = {year: summarize([r for r in rows if r[0].season == year], protocol) for year in seasons}
    bar = protocol['bar']
    floor = holdout['spells'] >= bar['minimum_spells'] and holdout['players'] >= bar['minimum_players']
    passed = (floor and holdout['delta'] <= bar['mae_delta_at_most'] and holdout['ci95'][1] < 0
              and per_season[seasons[-1]]['delta'] < 0)
    verdict = 'passed' if passed else 'failed holdout' if floor and holdout['delta'] <= 0 else 'off'
    result = {'look': stamp, 'dev': dev_result, 'holdout': holdout, 'per_season': per_season, 'verdict': verdict}
    (OUT / 'results-v1.json').write_text(json.dumps(result, indent=2) + '\n')
    trade_return.MODEL_PATH.write_text(json.dumps({**model, 'verdict': verdict}, separators=(',', ':')) + '\n')
    print(json.dumps(result, indent=2))


if __name__ == '__main__':
    main()
