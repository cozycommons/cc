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
BRIER_TOLERANCE = 0.002
Z_SCORE = 2.2414
REPEAT_MIN_DEALS = 128
VERDICT_CLASS = {
    'Candidate passes': 'verdict-pass',
    'Promising (needs repeat)': 'verdict-promising',
    'Calibration regressed': 'verdict-regressed',
    'Lost to live': 'verdict-lost',
    'Inconclusive': 'verdict-inconclusive',
}


def format_label(rules, players):
    return f"{rules.replace('_', ' ').title()} {players}P"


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


def verdict(match, phase='screen'):
    brier_delta = match.get('brier_delta')
    if brier_delta is not None and brier_delta > BRIER_TOLERANCE:
        return 'Calibration regressed'
    error = match.get('standard_error')
    edge = match['edge']
    if error is not None and edge - Z_SCORE * error > 0:
        if phase == 'repeat' and match.get('deals', 0) >= REPEAT_MIN_DEALS:
            return 'Candidate passes'
        return 'Promising (needs repeat)'
    if error is not None and edge + Z_SCORE * error < 0:
        return 'Lost to live'
    return 'Inconclusive'


def confirmation(previous, binary, model):
    block = previous[-len(SEARCH) * len(TABLES)::len(TABLES)]
    if (len(block) != len(SEARCH)
            or tuple(r['spec']['search'] for r in block) != SEARCH
            or any((r['binary'], r['model']) != (binary, model) for r in block)):
        raise ValueError('Search inputs changed during screening. Start a new series.')

    def calibrated(record):
        delta = record['paired'].get('brier_delta')
        return delta is None or delta <= BRIER_TOLERANCE

    pool = [r for r in block if calibrated(r)] or block
    return max(pool, key=lambda r: r['paired']['edge'])['spec']['search']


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

    def brier_score(prefix):
        miss_key = prefix + 'miss'
        looks_key = prefix + 'looks'
        if not any(miss_key in row for row in rows):
            return None
        misses = []
        looks = []
        for row in rows:
            raw_miss = row.get(miss_key)
            if raw_miss is None or raw_miss == '':
                raise ValueError(f'Missing {miss_key}')
            miss = float(raw_miss)
            if not math.isfinite(miss) or miss < 0:
                raise ValueError(f'Invalid {miss_key}')
            raw_looks = row.get(looks_key)
            if raw_looks is None or raw_looks == '':
                raise ValueError(f'Missing {looks_key}')
            count = int(raw_looks)
            if count < 0:
                raise ValueError(f'Invalid {looks_key}')
            misses.append(miss)
            looks.append(count)
        total_looks = sum(looks)
        if total_looks == 0:
            return None
        return sum(misses) / total_looks

    brier = brier_score('')
    base_brier = brier_score('base_')
    brier_delta = brier - base_brier if brier is not None and base_brier is not None else None

    return dict(edge=statistics.mean(values), deals=len(values), standard_error=error,
                ms=per_move(''), base_ms=per_move('base_'),
                brier=brier, base_brier=base_brier, brier_delta=brier_delta,
                changed=sum(int(row['changed']) for row in rows),
                games=len(values) * spec['players'])


def load_records(root, hydrate=True):
    records = []
    for result_path in sorted(root.glob('*/result.json')):
        record = json.loads(result_path.read_text())
        if hydrate:
            match = record.get('paired')
            if isinstance(match, dict) and any(k not in match for k in ('brier', 'base_brier', 'brier_delta')):
                csv_path = result_path.parent / 'paired.csv'
                if csv_path.exists():
                    with csv_path.open() as f:
                        recomputed = paired(list(csv.DictReader(f)), record['spec'])
                    merged = dict(match)
                    for key in ('brier', 'base_brier', 'brier_delta'):
                        if key not in merged:
                            merged[key] = recomputed[key]
                    record = dict(record, paired=merged)
        records.append(record)
    return records


def write_atomic(file, content):
    temp = file.with_name(f'.{file.name}.{os.getpid()}.tmp')
    temp.write_text(content)
    os.replace(temp, file)


def live_models_section(models_dir):
    if models_dir is None:
        return ''
    models_path = Path(models_dir)
    cards = []
    for rules, players in TABLES:
        path = models_path / f'{rules}_{players}p.mdsw'
        label = format_label(rules, players)
        if path.is_file():
            size_mib = path.stat().st_size / (1024 * 1024)
            full_sha = digest(path)
            meta = (f'<span class="model-size">{size_mib:.2f} MiB</span>'
                    f'<code class="model-sha" title="{html.escape(full_sha)}">{html.escape(full_sha[:12])}</code>')
        else:
            meta = '<span class="model-missing">Missing</span>'
        cards.append(f'<div class="model-card"><div class="model-name">{html.escape(label)}</div>'
                     f'<div class="model-meta">{meta}</div></div>')
    return ('<section class="models"><h2>Current Live Models</h2>'
            '<div class="model-grid">' + ''.join(cards) + '</div></section>')


def page(records, smoke=False, models_dir=None):
    rows = []
    for record in reversed(records):
        spec = record['spec']
        phase = spec.get('phase', 'screen')
        cells = [format_label(spec['rules'], spec['players']),
                 spec['seed'], spec['iterations'] * spec['episodes']]
        for width in WIDTHS:
            scores = record['actors'][str(width)]
            cells.append(f'{statistics.mean(scores.values()):.1%}')
        match = record['paired']
        error = match.get('standard_error')
        cells.extend([spec['search'], phase, match['deals'],
                      f"{match['edge']:+.2f} pp", '—' if error is None else f"{error:.2f} pp"])
        for field in ('base_ms', 'ms'):
            cells.append('—' if match.get(field) is None else f'{match[field]:.1f}')
        base_brier = match.get('base_brier')
        brier = match.get('brier')
        brier_delta = match.get('brier_delta')
        cells.append('—' if base_brier is None else f'{base_brier:.4f}')
        cells.append('—' if brier is None else f'{brier:.4f}')
        delta_text = '—' if brier_delta is None else f'{brier_delta:+.4f}'
        delta_cls = ''
        if brier_delta is not None:
            if brier_delta > BRIER_TOLERANCE:
                delta_cls = ' class="delta-bad"'
            elif brier_delta < -BRIER_TOLERANCE:
                delta_cls = ' class="delta-good"'
        row_verdict = verdict(match, phase)
        badge_cls = VERDICT_CLASS.get(row_verdict, 'verdict-inconclusive')
        row_html = ''.join(f'<td>{html.escape(str(c))}</td>' for c in cells)
        row_html += f'<td{delta_cls}>{html.escape(delta_text)}</td>'
        row_html += f'<td class="verdict-cell"><span class="badge {badge_cls}">{html.escape(row_verdict)}</span></td>'
        rows.append(f'<tr>{row_html}</tr>')
    banner = '<p class="banner"><strong>Smoke test only. These samples cannot rank bots.</strong></p>' if smoke else ''
    models_block = live_models_section(models_dir)
    return """<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Deal research</title><style>
body{background:#f4f5ef;color:#18312c;font:16px system-ui,-apple-system,sans-serif;margin:5vw}
h1{letter-spacing:-.04em;margin-bottom:.4rem}h2{font-size:1.05rem;letter-spacing:-.01em;margin:1.5rem 0 .65rem;color:#18483b}
p{max-width:74ch;line-height:1.55}.banner{color:#8f241c}
section{overflow:auto}section.models{overflow:visible;margin:1.25rem 0 1.5rem}
.model-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(195px,1fr));gap:10px}
.model-card{background:white;border:1px solid #dce2dd;border-left:3px solid #18483b;border-radius:4px;padding:10px 12px}
.model-name{font-weight:600;font-size:.92rem;margin-bottom:4px}
.model-meta{display:flex;justify-content:space-between;align-items:baseline;gap:8px;font-size:.82rem;color:#4a5a55;font-variant-numeric:tabular-nums}
.model-sha{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;background:#f4f5ef;padding:1px 5px;border-radius:3px;color:#18312c}
.model-missing{color:#8f241c;font-weight:600}
table{border-collapse:collapse;font-variant-numeric:tabular-nums;background:white;white-space:nowrap;border:1px solid #dce2dd}
td,th{padding:12px 14px;border-bottom:1px solid #dce2dd;text-align:right}th{background:#18483b;color:white;font-weight:600}
td:first-child{text-align:left;font-weight:600}th:last-child,td.verdict-cell{text-align:left}
.delta-bad{color:#8f241c;font-weight:600}.delta-good{color:#14533b;font-weight:600}
.badge{display:inline-block;padding:3px 9px;border-radius:999px;font-size:.82rem;font-weight:600;line-height:1.3}
.verdict-pass{background:#dff3e8;color:#14533b}
.verdict-promising{background:#f7edd4;color:#6e470c}
.verdict-regressed{background:#fae2df;color:#8f241c}
.verdict-lost{background:#f3e4e4;color:#733232}
.verdict-inconclusive{background:#eceee7;color:#4a5a55}</style>
<h1>Deal research</h1>""" + banner + """<p>Each width trains a separate PPO policy on the same episode budget.
Scores average each validation winner’s win rate on fresh deals against the same opponent pool.</p>
<p>The search columns test a separate change using the supplied live network.
Each deal rotates the challenger through every seat. The edge is in percentage points.
Every fifth pass repeats the strongest calibrated search setting on fresh deals. SE measures
sampling error across deals. Times are local milliseconds per decision. Brier measures win-probability
error (lower is better; &Delta; Brier &gt; +0.002 rejects for calibration regression even if raw edge is positive).
Passing requires edge &minus; 2.2414 &times; SE &gt; 0 on a repeat pass of at least 128 deals without calibration regression.
No setting is promoted automatically.</p>""" + models_block + """<section><table><thead><tr><th>Format<th>Seed<th>Episodes per width<th>128<th>256<th>384<th>Search<th>Phase<th>Deals<th>Edge<th>SE<th>Base ms<th>Search ms<th>Base Brier<th>Search Brier<th>&Delta; Brier<th>Verdict
</tr></thead><tbody>""" + ''.join(rows) + '</tbody></table></section></html>'


def render_only(root, models=None, smoke=False):
    records = load_records(root, hydrate=True)
    write_atomic(root / 'index.html', page(records, smoke=smoke, models_dir=models))
    return records


def run(root, binary, models, smoke):
    records = load_records(root, hydrate=True)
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
        write_atomic(manifest, json.dumps(identity))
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
        match = paired(list(csv.DictReader(f)), spec)
    result = dict(**identity, actors=actors, weights=weights, paired=match,
                  verdict=verdict(match, spec['phase']), finished=time.time())
    for file, content in [(work / 'result.json', json.dumps(result, indent=2)),
                          (root / 'index.html', page(records + [result], smoke, models_dir=models))]:
        write_atomic(file, content)
    print(work, result['paired'], result['verdict'], flush=True)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--models', type=Path, default=None)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--binary', type=Path, default=Path('target/release/md-arena'))
    parser.add_argument('--smoke', action='store_true')
    parser.add_argument('--render-only', action='store_true')
    args = parser.parse_args(argv)
    if not args.render_only and args.models is None:
        parser.error('--models is required unless --render-only is set')
    root = args.out / ('smoke' if args.smoke else 'experiments')
    root.mkdir(parents=True, exist_ok=True)
    if args.render_only:
        records = render_only(root, models=args.models, smoke=args.smoke)
        print(f"Rendered {len(records)} experiment(s) to {root / 'index.html'}", flush=True)
        return
    with (root / '.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        run(root, args.binary, args.models, args.smoke)


if __name__ == '__main__':
    main()
