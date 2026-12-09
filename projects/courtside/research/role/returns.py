"""Borrowed-role return dates. Run once with --reuse on the committed protocol."""
import argparse
import csv
from bisect import bisect_left
from collections import Counter
from datetime import date
import hashlib
from io import StringIO
import json
from pathlib import Path
from statistics import mean
import subprocess

from research.backtest import asof, harness
from research.backtest.run import require_committed
from research.role.run import Seasons, lines_for, research_looks, role

PROTOCOL = Path(__file__).with_name('protocol-returns.json')
ARMS = ('current', 'latest_same_position', 'earliest_same_position')
FIRST, LAST = 2013, 2026
RETURN_DAYS, WINDOW, COOLDOWN = 28, 14, 42
GROUPS = {'PG': 'G', 'SG': 'G', 'G': 'G', 'SF': 'F', 'PF': 'F', 'F': 'F', 'C': 'C'}


def position_groups(position):
    import re

    return {GROUPS[p] for p in re.split(r'[^A-Z]+', position.upper()) if p in GROUPS}


def read(files):
    listing = ','.join("'" + str(f).replace("'", "''") + "'" for f in files)
    sql = f"""SELECT DISTINCT athlete_id pid, game_id, team_id team,
        CAST(game_date AS VARCHAR) AS day, minutes, athlete_position_abbreviation AS pos
        FROM read_parquet([{listing}]) WHERE season_type=2 AND team_id BETWEEN 1 AND 30
          AND athlete_id IS NOT NULL AND minutes>0 ORDER BY day, game_id, pid"""
    output = subprocess.run(['duckdb', '-no-agent', '-csv', '-c', sql], check=True, capture_output=True, text=True)
    rows, seen = [], set()
    for row in csv.DictReader(StringIO(output.stdout)):
        day = date.fromisoformat(row['day'])
        season = asof.season_of(day)
        pid, game_id = int(row['pid']), int(row['game_id'])
        if not FIRST <= season <= LAST:
            continue
        if (pid, game_id) in seen:
            raise ValueError(f'Conflicting player box for {pid}, {game_id}')
        seen.add((pid, game_id))
        rows.append({'pid': pid, 'game_id': game_id, 'team': int(row['team']), 'season': season,
                     'd': day.toordinal(), 'minutes': float(row['minutes']), 'pos': position_groups(row['pos'])})
    return rows


def absences(boxes, season, team, pid, day, recent, latest, positions):
    all_mates, same_position = [], []
    for mate in boxes.members[season, team] - {pid}:
        prior = boxes.before(season, mate, day)
        if not prior or prior[-1]['team'] != team or not day - 30 <= prior[-1]['d'] < latest:
            continue
        played = [g for g in prior if g['team'] == team]
        if mean(g['minutes'] for g in played[-5:]) < 15 or recent <= {g['d'] for g in played}:
            continue
        all_mates.append(mate)
        if positions & prior[-1]['pos']:
            same_position.append(mate)
    return all_mates, same_position


def episodes(boxes, season):
    players = sorted(pid for year, pid in boxes.games if year == season)
    days = [d for (year, _), dates in boxes.team_days.items() if year == season for d in dates]
    if not days:
        return
    start = min(days)
    monday = start + (-date.fromordinal(start).weekday()) % 7
    last_anchor = {}
    for day in range(monday, max(days) + 1, 7):
        for pid in players:
            if day - last_anchor.get(pid, 0) < COOLDOWN:
                continue
            prior = boxes.before(season, pid, day)
            if not prior or prior[-1]['d'] < day - WINDOW or not prior[-1]['pos']:
                continue
            team = prior[-1]['team']
            played = [g for g in prior if g['team'] == team]
            if len(played) < role.RECENT + role.MIN_PRIOR:
                continue
            team_days = boxes.team_before(season, team, played[0]['d'], day)
            row = role.classify(lines_for(played, team_days))
            if row.get('trend') != 'growing' or row['returning']:
                continue
            recent = {g['d'] for g in played[-role.RECENT:]}
            mates, same = absences(boxes, season, team, pid, day, recent, team_days[-1], prior[-1]['pos'])
            if same:
                last_anchor[pid] = day
                yield pid, day, team, mates, same


def minutes_change(games, back):
    before = [g['minutes'] for g in games if back - WINDOW <= g['d'] < back][-3:]
    after = [g['minutes'] for g in games if back <= g['d'] <= back + WINDOW][:3]
    if min(len(before), len(after)) < 2:
        return None
    return mean(before) - mean(after)


def score_season(boxes, season, counts):
    for pid, day, team, mates, same in episodes(boxes, season):
        counts['eligible'] += 1
        returns = {}
        for mate in mates:
            key = season, mate
            at = bisect_left(boxes.game_days[key], day)
            if at < len(boxes.games[key]):
                game = boxes.games[key][at]
                if game['team'] == team and game['d'] <= day + RETURN_DAYS:
                    returns[mate] = game['d']
        if len(returns) < len(mates):
            counts['return_missing'] += 1
            continue
        same_dates = [returns[mate] for mate in same]
        dates = (min(returns.values()), max(same_dates), min(same_dates))
        games = [g for g in boxes.games[season, pid] if min(dates) - WINDOW <= g['d'] <= max(dates) + WINDOW]
        if any(g['team'] != team for g in games):
            counts['subject_changed_team'] += 1
            continue
        changes = [minutes_change(games, d) for d in dates]
        if any(c is None for c in changes):
            counts['thin_windows'] += 1
            continue
        counts['scored'] += 1
        for arm, d in zip(ARMS[1:], dates[1:]):
            counts[f'{arm}_distinct'] += d != dates[0]
        counts['same_position_dates_distinct'] += dates[1] != dates[2]
        yield pid, day, dict(zip(ARMS, changes))


def score(boxes, seasons):
    counts = Counter()
    rows = [r for season in seasons for r in score_season(boxes, season, counts)]
    if not rows:
        return {'counts': dict(counts), 'arms': {}, 'comparisons': {}}
    players, days, drop = zip(*rows)
    arms = {arm: {'mean_drop': mean(r[arm] for r in drop), 'share_down_4': mean(r[arm] >= 4 for r in drop)}
            for arm in ARMS}
    comparisons = {}
    for arm, base in [(a, ARMS[0]) for a in ARMS[1:]] + [(ARMS[1], ARMS[2])]:
        effect = harness.clustered([r[arm] - r[base] for r in drop], players, days)
        comparisons[f'{arm} vs {base}'] = effect
    controls = [f'{a} vs {ARMS[0]}' for a in ARMS[1:]]
    p = {key: harness.p_above(comparisons[key]['mean'], comparisons[key]['se'], .5) for key in controls}
    for key, adjusted in harness.adjust(p, controls).items():
        comparisons[key]['holm_p_vs_half'] = adjusted
    return {'counts': dict(counts), 'arms': arms, 'comparisons': comparisons}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=asof.DEFAULT_ROOT)
    parser.add_argument('--reuse', action='store_true', required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    protocol = json.loads(PROTOCOL.read_text())
    if args.output.exists() or any(e['study'] == protocol['id'] for e in research_looks.entries()):
        raise SystemExit('The registered scoring pass has already been opened.')
    commit = require_committed([PROTOCOL, Path(__file__), Path(role.__file__)])
    protocol_sha = hashlib.sha256(PROTOCOL.read_bytes()).hexdigest()
    files = asof.source_files(args.root, FIRST, LAST)
    looks = [research_looks.record(protocol['id'], split, reused=True, note=f'protocol {protocol_sha[:12]}')
             for split in protocol['looks']]
    boxes = Seasons(read(files))
    result = {'protocol_sha256': protocol_sha, 'commit': commit, 'looks': looks,
              'sources': {f.name: asof.sha256(f) for f in files},
              'dev': score(boxes, range(FIRST, LAST)), 'holdout': score(boxes, (LAST,))}
    with args.output.open('x') as output:
        json.dump(result, output, indent=2, allow_nan=False)
        output.write('\n')


if __name__ == '__main__':
    main()
