"""One fixed, local-only chronological bench-return study. Never fits during serving."""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from datetime import datetime, timezone
import hashlib
import json
import math
from pathlib import Path
import random
import sqlite3
import sys
from time import monotonic
import zlib

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'backend'))
from courtside.live_returns import PERSONAL_FOULS, context, participants, seconds
from nbastats.garbage import player_games


def wilson(yes: int, n: int) -> list[float]:
    p, z = yes/n, 1.96
    center = (p + z*z/(2*n))/(1+z*z/n)
    half = z*math.sqrt(p*(1-p)/n + z*z/(4*n*n))/(1+z*z/n)
    return [round(center-half, 4), round(center+half, 4)]


def episodes(summary: dict) -> tuple[list[dict], str | None]:
    game = summary['header']['competitions'][0]
    plays = sorted(summary.get('plays', []), key=lambda p: int(p.get('sequenceNumber', 0)))
    if not game['status']['type'].get('completed') or not plays:
        return [], 'unfinished_or_missing_plays'
    if any(p.get('period', {}).get('number', 0) > 4 for p in plays):
        return [], 'overtime'
    if not any(p.get('type', {}).get('text') == 'End Game' for p in plays):
        return [], 'missing_end'
    if any('eject' in p.get('text', '').lower() for p in plays):
        return [], 'ejection'
    box = {}
    for side in summary.get('boxscore', {}).get('players', []):
        for block in side.get('statistics', []):
            for row in block.get('athletes', []):
                stats = dict(zip(block.get('names', []), row.get('stats', [])))
                if row.get('starter') and str(stats.get('PF', '')).isdigit():
                    box[str(row['athlete']['id'])] = int(stats['PF'])
    totals = Counter()
    for play in plays:
        if play.get('type', {}).get('text') in PERSONAL_FOULS:
            ids = participants(play)
            for pid in ids if play['type']['text'] == 'Double Personal Foul' else ids[:1]:
                totals[pid] += 1
    reconstructed = player_games(summary)
    eligible = {pid for pid, fouls in box.items() if totals[pid] == fouls
                and reconstructed.get(pid, {}).get('box_minutes') is not None
                and abs(reconstructed[pid]['pbp_minutes']-reconstructed[pid]['box_minutes']) <= 2}
    prefix, seen, found = Counter(), set(), []
    for i, play in enumerate(plays):
        kind, ids = play.get('type', {}).get('text'), participants(play)
        if kind in PERSONAL_FOULS:
            for pid in ids if kind == 'Double Personal Foul' else ids[:1]:
                prefix[pid] += 1
        if kind != 'Substitution' or len(ids) < 2 or play.get('period', {}).get('number') != 4:
            continue
        pid = ids[1]
        if pid not in eligible:
            continue
        left = seconds(play['clock']['displayValue'])
        margin = abs(float(play['homeScore'])-float(play['awayScore']))
        bucket = context(4, left, margin, prefix[pid])
        if not bucket or (pid, bucket) in seen:
            continue
        seen.add((pid, bucket))
        returned = False
        for later in plays[i+1:]:
            parts = participants(later)
            kind2 = later.get('type', {}).get('text', '')
            if (kind2 == 'Substitution' and parts and parts[0] == pid) or (
                    kind2 != 'Substitution' and 'Technical' not in kind2 and pid in parts):
                returned = True
                break
        found.append({'player_id': pid, 'context': bucket, 'returned': int(returned),
                      'seconds_left': left, 'fouls': prefix[pid]})
    return found, None


def fitted(rows: list[dict]) -> tuple[float, dict]:
    pooled = (sum(r['returned'] for r in rows)+1)/(len(rows)+2)
    groups = defaultdict(list)
    for row in rows:
        groups[row['context']].append(row['returned'])
    cells = {}
    for key, values in sorted(groups.items()):
        yes, n = sum(values), len(values)
        cells[key] = {'n': n, 'returns': yes, 'rate': round(yes/n, 4), 'interval': wilson(yes, n),
                      'estimate': round((yes+20*pooled)/(n+20), 5)}
    return pooled, cells


def run(database: Path) -> tuple[dict, dict]:
    started = monotonic()
    with sqlite3.connect(database.resolve().as_uri()+'?mode=ro', uri=True) as db:
        raw = db.execute("SELECT r.key,r.body,g.start FROM raw r JOIN games g ON r.key=g.event_id "
                         "WHERE r.source='espn' AND r.endpoint='summary' ORDER BY g.start,r.key").fetchall()
    if len(raw) > 188:
        raise ValueError('Inventory exceeds the registered 188-game budget; choose a new protocol')
    rows, excluded, sources = [], Counter(), []
    for event, body, start in raw:
        if monotonic()-started > 120:
            raise TimeoutError('Study budget exhausted')
        summary = json.loads(zlib.decompress(body))
        found, reason = episodes(summary)
        sources.append({'event_id': event, 'start': start, 'sha256': hashlib.sha256(body).hexdigest()})
        if reason:
            excluded[reason] += 1
        rows.extend(dict(row, event=event, start=start) for row in found)
    games = sorted({(r['start'], r['event']) for r in rows})
    train_games = {event for _, event in games[:int(.7*len(games))]}
    train = [r for r in rows if r['event'] in train_games]
    test = [r for r in rows if r['event'] not in train_games]
    if not train or not test:
        raise ValueError('No chronological train/test split')
    pooled, cells = fitted(train)
    gaps = defaultdict(list)
    baseline, candidate = [], []
    for row in test:
        prediction = cells.get(row['context'], {}).get('estimate', pooled)
        b, c = (pooled-row['returned'])**2, (prediction-row['returned'])**2
        baseline.append(b); candidate.append(c)
        gaps[row['event']].append(c-b)
    rng = random.Random(1115)
    keys = sorted(gaps)
    boot = []
    for _ in range(1000):
        values = [v for key in rng.choices(keys, k=len(keys)) for v in gaps[key]]
        boot.append(sum(values)/len(values))
    boot.sort()
    interval = [boot[25], boot[974]]
    passed = len(test) >= 100 and len(gaps) >= 20 and interval[1] < 0
    validation = {'passed': passed, 'test_episodes': len(test), 'test_games': len(gaps),
                  'baseline_brier': sum(baseline)/len(baseline), 'candidate_brier': sum(candidate)/len(candidate),
                  'gap_interval': interval, 'gap': (sum(candidate)-sum(baseline))/len(test)}
    all_pooled, all_cells = fitted(rows)
    now = datetime.now(timezone.utc).isoformat()
    frozen = {'version': 'live-returns-v1', 'available_after': now, 'source_through': max(s['start'] for s in sources),
              'validation': validation, 'pooled': all_pooled, 'contexts': all_cells}
    result = {'id': 'live-returns-v1', 'evidence': 'same-season archive, reused outcomes, display only',
              'protocol_sha256': hashlib.sha256((Path(__file__).with_name('protocol.json')).read_bytes()).hexdigest(),
              'source_games': len(raw), 'eligible_games': len(games), 'episodes': len(rows),
              'excluded_games': dict(excluded), 'train_episodes': len(train), 'train_games': len(train_games),
              'validation': validation, 'train_contexts': cells, 'test_contexts': fitted(test)[1],
              'all_contexts': all_cells, 'sources': sources}
    return result, frozen


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--database', type=Path, default=Path.home()/'.local/share/courtside/nba-stats/stats.sqlite3')
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    if args.output.exists():
        parser.error('This one-pass output already exists; no automatic rescore')
    result, frozen = run(args.database)
    args.output.write_text(json.dumps(result, indent=2)+'\n')
    (ROOT/'backend/courtside/live_returns_model.json').write_text(json.dumps(frozen, indent=2)+'\n')
    print(json.dumps({k: result[k] for k in ('source_games', 'eligible_games', 'episodes', 'validation', 'all_contexts')}))
