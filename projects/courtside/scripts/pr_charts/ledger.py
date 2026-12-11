"""Chart for the public experiment-ledger PR: every ledger row by area and outcome, classified from the first bold
verdict in the Result column of docs/experiments.md by the rules in OUTCOMES (first match wins).

Run: uv run --no-project --with "matplotlib>=3.9,<4" python scripts/pr_charts/ledger.py OUTDIR
"""
import collections
import re
import sys
from pathlib import Path

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt

DOC = Path(__file__).resolve().parents[2] / 'docs/experiments.md'
OUT = Path(sys.argv[1])
OUT.mkdir(parents=True, exist_ok=True)
# (outcome, verdict prefixes or fragments); checked in order on the lowercased first bold phrase.
OUTCOMES = [
    ('failed', ('fail', 'a fail', 'neither pass', 'none better', 'neither fix', 'rule rejected', 'worse')),
    ('passed', ('pass', '(a) pass', 'buy low pass', 'f1 pass', 'all four pass', 'mae and rotation pass', 'clears the bar',
                'better')),
    ('inconclusive', ('inconclusive', 'unclear')),
    ('pending', ('pending', 'running', 'prospective only')),
    ('stopped', ('stopped', 'invalidated')),
]
ORDER = ['passed', 'failed', 'inconclusive', 'stopped', 'pending', 'other']
THEMES = {
    'light': dict(surface='#ffffff', text='#191919', muted='#666666', grid='#e6e6e6',
                  colors=['#257de0', '#f47230', '#00b894', '#f2a600', '#9c9c9c', '#d9d9d9']),
    'dark': dict(surface='#0d1117', text='#efefef', muted='#9c9c9c', grid='#2a2f36',
                 colors=['#338ced', '#e76624', '#00a888', '#d28e05', '#6b6b6b', '#3a3f47']),
}


def classify(result):
    match = re.search(r'\*\*([^*]+?)\*\*', result)
    if not match:
        return 'other'
    phrase = match.group(1).lower()
    for outcome, keys in OUTCOMES:
        if any(phrase.startswith(k) or (k in ('worse', 'better') and k in phrase) for k in keys):
            return outcome
    return 'other'


def rows():
    out, column, section = [], None, ''
    for line in DOC.read_text().splitlines():
        if line.startswith('## '):
            section, column = line[3:], None
        elif line.startswith('| ID |'):
            cols = [c.strip() for c in line.strip('|').split('|')]
            column = cols.index('Result') if 'Result' in cols else None
        elif column is not None and line.startswith('| ') and not line.startswith('| ---'):
            cells = [c.strip() for c in line.strip('|').split('|')]
            if len(cells) > column:
                out.append((section, classify(cells[column])))
        elif not line.startswith('|'):
            column = None
    return out


def draw(theme, t):
    data = rows()
    counts = collections.defaultdict(collections.Counter)
    for section, outcome in data:
        counts[section][outcome] += 1
    sections = sorted(counts, key=lambda s: sum(counts[s].values()))
    totals = collections.Counter(o for _, o in data)
    plt.rcParams.update({'font.family': 'DejaVu Sans', 'font.size': 11})
    fig, ax = plt.subplots(figsize=(10, 5.2), dpi=200)
    fig.patch.set_facecolor(t['surface'])
    ax.set_facecolor(t['surface'])
    for side in ('top', 'right', 'left'):
        ax.spines[side].set_visible(False)
    ax.spines['bottom'].set_color(t['grid'])
    ax.tick_params(colors=t['muted'], length=0)
    for y, section in enumerate(sections):
        left = 0
        for outcome, color in zip(ORDER, t['colors']):
            n = counts[section][outcome]
            if n:
                ax.barh(y, n, left=left, height=0.62, color=color, edgecolor=t['surface'], linewidth=1.5)
                left += n
        ax.text(left + 0.3, y, str(left), va='center', color=t['muted'], fontsize=9.5)
    ax.set_yticks(range(len(sections)), sections)
    for label in ax.get_yticklabels():
        label.set_color(t['text'])
    ax.set_xlabel('ledger rows', color=t['muted'])
    ax.xaxis.grid(True, color=t['grid'], linewidth=0.8)
    ax.set_axisbelow(True)
    handles = [plt.Rectangle((0, 0), 1, 1, color=c) for c in t['colors']]
    legend = ax.legend(handles, [f'{o} ({totals[o]})' for o in ORDER], loc='lower right', frameon=False, fontsize=9.5)
    for text in legend.get_texts():
        text.set_color(t['text'])
    fig.text(0.02, 0.965, f'Experiment ledger: {len(data)} rows by area and outcome', color=t['text'], fontsize=14,
             fontweight='bold', va='top')
    fig.text(0.02, 0.91, 'Outcome is the first bold verdict in each row of docs/experiments.md, grouped by the rules in '
             'scripts/pr_charts/ledger.py.', color=t['muted'], fontsize=10.5, va='top')
    fig.subplots_adjust(left=0.27, right=0.97, top=0.84, bottom=0.1)
    fig.savefig(OUT / f'ledger-{theme}.png', facecolor=t['surface'])
    plt.close(fig)


for name, colors in THEMES.items():
    draw(name, colors)
print(sorted(p.name for p in OUT.glob('ledger-*.png')))
