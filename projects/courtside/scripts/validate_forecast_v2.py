#!/usr/bin/env python3
"""Offline validation of a saved v1 preference. Opens runtime SQLite mode=ro only.

Run from this private checkout with .venv/bin/python scripts/validate_forecast_v2.py.
The legacy snapshot lacks full inputs: retain its selected starters/opponent lineup;
replan our swapped future roster from cached cards and the stored NBA schedule.
"""
import argparse
import copy
import hashlib
import json
import os
import sqlite3
from pathlib import Path

from courtside.forecast_model import SOURCE, fit_shrink, play_probability
from courtside.simulation import (paired_delta, public_basis, scenario_band,
                                 simulate, projected_lineup, chance_label)


def validate(db, *, trials=20000):
    rows = db.execute("SELECT key,payload FROM preferences WHERE key LIKE 'simulation:%'").fetchall()
    if len(rows) != 1:
        raise ValueError('Exactly one saved matchup preference is required')
    key, raw = rows[0]
    saved = json.loads(raw)
    if saved['version'] != 'scenario-v1':
        raise ValueError('This comparison requires the original saved scenario-v1 preference')
    aid = key.split(':', 1)[1]
    radar = json.loads(db.execute('SELECT payload FROM preferences WHERE key=?', (f'radar:{aid}:{saved["season"]}',)).fetchone()[0])
    schedule = json.loads(db.execute('SELECT payload FROM season_schedules WHERE season=?', (saved['season'],)).fetchone()[0])
    if radar['date'] != saved['date']:
        raise ValueError('Roster cards and saved matchup must share the scoring date')
    shrink = fit_shrink(db, aid, saved['season'], as_of=saved['captured_at'])
    statuses = {(day['date'], p['id']): p['injury'] for day in saved['performance'] for side in day['players'] for p in side}
    old = public_basis(saved['days'], saved['scores'], trials=trials)
    days = copy.deepcopy(saved['days'])
    for day in days:
        for side in day['players']:
            for p in side:
                status = statuses[day['date'], p['id']]
                p.update(mean=p['mean']*shrink['factor'], status=status, source=SOURCE, date=day['date'],
                         p_play=play_probability(status, day['date'], saved['date']))
    central = simulate(days, saved['scores'], trials=trials)
    bands = scenario_band(days, saved['scores'], shrink['factor'])
    chance = central['by_day'][-1]
    candidates = {p['id']: p for p in radar['available']}
    cards = radar['roster_review']
    means = {p['id']: p['mean'] for day in saved['days'] for side in day['players'] for p in side}
    totals = [round(score+sum(p['mean']*p['p_play'] for d in days for p in d['players'][side]))
              for side, score in enumerate(saved['scores'])]
    deltas = {}
    for pid in (5254165, 6478):
        candidate = candidates[pid]
        roster = [p for p in cards if p['id'] != 4278049] + [candidate]
        entries = []
        for p in roster:
            mean = means.get(p['id'], p.get('public_ppg'))
            if mean is None:
                raise ValueError('A cached public season mean is missing')
            entries.append({'playerId': p['id'], 'lineupSlotId': p['slot'], 'playerPoolEntry': {'player': {
                'id': p['id'], 'fullName': p['name'], 'injuryStatus': p['injury'], 'eligibleSlots': p['eligible'],
                'proTeamId': p['team'], 'stats': [{'seasonId': saved['season'], 'statSourceId': 1,
                                                'statSplitTypeId': 0, 'appliedAverage': mean}]}}})
        payload = {'seasonId': saved['season'], 'teams': [{'id': saved['team_ids'][0], 'roster': {'entries': entries}}]}
        changed = copy.deepcopy(days)
        next_games = {}
        for i, day in enumerate(changed):
            playing = schedule['days'][day['date']]
            games = {team: {'state': 'pre', 'start': day['date']+'T23:59:00Z'} for team in playing}
            for p in roster:
                if p['team'] in games:
                    next_games.setdefault(p['id'], day['date'])
            # Both candidates first play after the capture date; today's saved lineup stays fixed.
            if i == 0:
                if candidate['team'] in games:
                    raise ValueError('Same-day acquisition needs a separately verified lineup assumption')
                continue
            players, _, _ = projected_lineup(payload, [saved['team_ids'][0]], saved['period']+i, games, True,
                day=day['date'], as_of=saved['date'], shrink=shrink['factor'], next_games=next_games)
            day['players'][0] = players[0]
        deltas[candidate['name']] = paired_delta(days, changed, saved['scores'], trials=trials)
        deltas[candidate['name']]['added_dates'] = [d['date'] for d in changed if any(p['id'] == pid for p in d['players'][0])]
    return {'captured_at': saved['captured_at'], 'date': saved['date'], 'through': saved['through'],
            'scores': saved['scores'], 'snapshot_sha256': hashlib.sha256(raw.encode()).hexdigest(),
            'old': {'saved_chance': saved['days'][-1]['chance'], 'recomputed_chance': old['days'][-1]['chance'],
                    'band': [old['days'][-1]['low'], old['days'][-1]['high']]},
            'new': {'chance': chance, 'label': chance_label(chance),
                    'band': [min([chance]+[v[-1] for v in bands]), max([chance]+[v[-1] for v in bands])],
                    'projected_totals': totals, 'margin_80': central['margin_80']},
            'shrink': shrink, 'gafford_swaps': deltas,
            'validation_basis': 'Offline reconstruction from the v1 preference, dated performance statuses, cached public season means and NBA schedule. Original selected opponent starters retained. Our hypothetical future swaps use legal default league slots (PG/SG/SF/PF/C/G/F/3 UTIL, 3 bench, 1 IR); no same-day move assumed. No ESPN calls or database writes.'}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--db', type=Path, default=Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home()/'.local/share/courtside'))/'courtside.sqlite3')
    args = parser.parse_args()
    db = sqlite3.connect(args.db.resolve().as_uri()+'?mode=ro', uri=True)
    try:
        db.execute('PRAGMA query_only=ON')
        print(json.dumps(validate(db), indent=2))
    finally:
        db.close()


if __name__ == '__main__':
    main()
