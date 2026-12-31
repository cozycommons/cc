"""Run one reproducible experiment per invocation, with an offline scorecard."""
import argparse
import csv
import fcntl
import hashlib
import html
import json
import math
import os
from pathlib import Path
import statistics
import subprocess
import time

TABLES = [(r, p) for p in (2, 3, 4) for r in ('classic', 'no_mercy')]
WIDTHS = (128, 256, 384)
SEARCH = ('live+pw=0.20', 'live+pw=0.35', 'live+adaptive', 'live+halving')


def experiment(index, smoke=False):
    rules, players = TABLES[index % len(TABLES)]
    round_id = index // len(TABLES)
    slot = round_id % (len(SEARCH) + 1)
    return dict(rules=rules, players=players, seed=90_000_000 + 10000 * index,
                iterations=1 if smoke else min(256, 16 << min(4, round_id // (len(SEARCH) + 1))),
                episodes=4 if smoke else 64, evaluation=2 if smoke else 48,
                deals=1 if smoke else 32, search=SEARCH[slot] if slot < len(SEARCH) else None)


def digest(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


def check_series(records, binary, model):
    if records and records[0]['binary'] != binary:
        raise ValueError('Engine changed. Start a new series.')
    if len(records) >= len(TABLES) and records[-len(TABLES)]['model'] != model:
        raise ValueError('Table network changed. Start a new series.')


def confirmation(previous, binary, model):
    block = previous[-len(SEARCH) * len(TABLES)::len(TABLES)]
    if (len(block) != len(SEARCH)
            or tuple(r['spec']['search'] for r in block) != SEARCH
            or any((r['binary'], r['model']) != (binary, model) for r in block)):
        raise ValueError('Search inputs changed during screening. Start a new series.')
    return max(block, key=lambda r: r['paired']['edge'])['spec']['search']


def paired(rows, spec):
    if [int(row['seed']) for row in rows] != list(range(spec['seed'], spec['seed'] + spec['deals'])):
        raise ValueError('Missing or repeated deal')
    if any(row['engine'] != spec['search'] for row in rows):
        raise ValueError('Wrong challenger')
    values = [100 * float(row['edge']) for row in rows]
    if not all(math.isfinite(x) and abs(x) <= 100 for x in values):
        raise ValueError('Invalid paired edge')
    # Seats within one deal share a deck. Estimate dispersion between deals only.
    error = statistics.stdev(values) / math.sqrt(len(values)) if len(values) > 1 else None
    def per_move(prefix):
        count = sum(int(row[prefix + 'looks']) for row in rows)
        if count == 0:
            return None
        return sum(float(row[prefix + 'ms']) for row in rows) / count

    return dict(edge=statistics.mean(values), deals=len(values), standard_error=error,
                ms=per_move(''), base_ms=per_move('base_'),
                changed=sum(int(row['changed']) for row in rows),
                games=len(values) * spec['players'])


def page(records, smoke=False):
    rows = []
    for record in reversed(records):
        spec = record['spec']
        cells = [spec['rules'].replace('_', ' ').title() + f" {spec['players']}P",
                 spec['seed'], spec['iterations'] * spec['episodes']]
        for width in WIDTHS:
            scores = record['actors'][str(width)]
            cells.append(f'{statistics.mean(scores.values()):.1%}')
        match = record['paired']
        error = match.get('standard_error')
        cells.extend([spec['search'], spec.get('phase', 'screen'), match['deals'],
                      f"{match['edge']:+.2f} pp", '—' if error is None else f"{error:.2f} pp"])
        for field in ('base_ms', 'ms'):
            cells.append('—' if match.get(field) is None else f'{match[field]:.1f}')
        rows.append('<tr>' + ''.join(f'<td>{html.escape(str(c))}</td>' for c in cells) + '</tr>')
    banner = '<strong>Smoke test only. These samples cannot rank bots.</strong>' if smoke else ''
    return """<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Deal research</title><style>
body{background:#f4f5ef;color:#18312c;font:16px system-ui;margin:5vw}
p{max-width:70ch;line-height:1.55}section{overflow:auto}table{border-collapse:collapse;
font-variant-numeric:tabular-nums;background:white;white-space:nowrap}
td,th{padding:14px;border-bottom:1px solid #dce2dd;text-align:right}th{background:#18483b;color:white}
td:first-child{text-align:left;font-weight:600}h1{letter-spacing:-.04em}</style>
<h1>Deal research</h1>""" + banner + """<p>Each width trains a separate PPO policy on the same episode budget.
Scores average each validation winner’s win rate on fresh deals against the same opponent pool.</p>
<p>The search columns test a separate change using the supplied live network.
Each deal rotates the challenger through every seat. The edge is in percentage points.
Every fifth pass repeats the strongest search setting on fresh deals. SE measures
sampling error across deals. Times are local milliseconds per decision. No setting is promoted automatically.</p>
<section><table><thead><tr><th>Format<th>Seed<th>Episodes per width<th>128<th>256<th>384<th>Search<th>Phase<th>Deals<th>Edge<th>SE<th>Base ms<th>Search ms
</tr></thead><tbody>""" + ''.join(rows) + '</tbody></table></section></html>'


def run(root, binary, models, smoke):
    records = [json.loads(p.read_text()) for p in sorted(root.glob('*/result.json'))]
    if any(r['spec']['seed'] != experiment(i)['seed'] for i, r in enumerate(records)):
        raise ValueError('Missing or reordered experiments')
    if sum(f.stat().st_size for f in root.glob('*/*') if f.is_file()) > 4 * 1024**3:
        raise RuntimeError('Archive this series before continuing beyond 4 GiB')
    spec = experiment(len(records), smoke)
    rules, players = spec['rules'], spec['players']
    model = models / f'{rules}_{players}p.mdsw'
    work = root / f'{len(records):08d}'
    work.mkdir(exist_ok=True)
    identity = dict(spec=spec, binary=digest(binary), model=digest(model))
    check_series(records, identity['binary'], identity['model'])
    spec['phase'] = 'screen'
    if spec['search'] is None:
        spec['search'] = confirmation(records, identity['binary'], identity['model'])
        spec['phase'] = 'repeat'
        if not smoke:
            spec['deals'] *= 4
    parent = len(records) - len(TABLES)
    inputs = {}
    if parent >= 0:
        for width in WIDTHS:
            checkpoint = root / f'{parent:08d}' / f'w{width}_best.mdn1'
            if digest(checkpoint) != records[parent]['weights'][str(width)]:
                raise ValueError('Parent weights changed')
            inputs[width] = checkpoint
        identity['parent'] = parent
        identity['initial_weights'] = records[parent]['weights']
    manifest = work / 'run.json'
    if manifest.exists() and json.loads(manifest.read_text()) != identity:
        raise ValueError('Inputs changed during an unfinished experiment. Use a new output directory.')
    if not manifest.exists():
        temp = manifest.with_suffix('.tmp')
        temp.write_text(json.dumps(identity))
        os.replace(temp, manifest)
    actors = {}
    weights = {}
    with (work / 'log.txt').open('a') as log:
        def invoke(*args):
            subprocess.run([binary, *map(str, args)], check=True, stderr=log, stdout=log)
        for width in WIDTHS:
            tag = f'w{width}'
            history = work / f'{tag}_history.json'
            if not history.exists() or not (json.loads(history.read_text()).get('heldout_win_rates') or {}).get('best'):
                invoke('train-ppo-pro', rules, players, spec['iterations'], spec['episodes'],
                       width, 1, work, tag, '--seed', spec['seed'], '--eval-games', spec['evaluation'],
                       *(['--init', inputs[width]] if inputs else []),
                       *(['--critic-warmup', 0] if smoke else []))
            data = json.loads(history.read_text())
            if ((data['ruleset'], data['num_players'], data['seed'], data['iteration'], data['hidden'])
                    != (rules, players, spec['seed'], spec['iterations'], width)):
                raise ValueError('Incomplete or mismatched training run')
            scores = data['heldout_win_rates']['best']
            if not scores or not all(0 <= value <= 1 for value in scores.values()):
                raise ValueError('Invalid evaluation result')
            weights[str(width)] = digest(work / f'{tag}_best.mdn1')
            actors[str(width)] = scores
        out = work / 'paired.csv'
        invoke('h2h', rules, players, spec['deals'], 1, '--model', model,
               '--seed', spec['seed'], '--base', 'live', '--champ', spec['search'], '--out', out)
    with out.open() as f:
        result = dict(**identity, actors=actors, weights=weights, paired=paired(list(csv.DictReader(f)), spec), finished=time.time())
    for file, content in [(work / 'result.json', json.dumps(result, indent=2)),
                          (root / 'index.html', page(records + [result], smoke))]:
        temp = file.with_suffix('.tmp')
        temp.write_text(content)
        os.replace(temp, file)
    print(work, result['paired'], flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--models', type=Path, required=True)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--binary', type=Path, default=Path('target/release/md-arena'))
    parser.add_argument('--smoke', action='store_true')
    args = parser.parse_args()
    root = args.out / ('smoke' if args.smoke else 'experiments')
    root.mkdir(parents=True, exist_ok=True)
    with (root / '.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        run(root, args.binary, args.models, args.smoke)
