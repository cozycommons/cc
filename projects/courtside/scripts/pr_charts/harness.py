"""Chart for the public backtest-harness PR: the one-sided z a result must clear as the ledger's candidate count grows.

Run: uv run --no-project --with "matplotlib>=3.9,<4" --with "scipy>=1.16,<2" python scripts/pr_charts/harness.py OUTDIR
"""
import json
import sys
from pathlib import Path

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
from scipy.stats import norm

LEDGER = Path(__file__).resolve().parents[2] / 'research/backtest/ledger.jsonl'
OUT = Path(sys.argv[1])
OUT.mkdir(parents=True, exist_ok=True)
THEMES = {
    'light': dict(surface='#ffffff', text='#191919', muted='#666666', grid='#e6e6e6', series='#257de0'),
    'dark': dict(surface='#0d1117', text='#efefef', muted='#9c9c9c', grid='#2a2f36', series='#338ced'),
}
# label, horizontal alignment of the annotation at that pass
LABELS = {'box-form-2026-11-12-v1': ('box-form v1: 12 candidates, invalidated and rerun', 'center'),
          'box-form-2026-11-12-v2': ('box-form v2: 36 candidates', 'right')}


def bar(total):
    return float(norm.isf(.05 / max(total, 1)))


def points():
    total, out, passes = 0, [(0, bar(1), None)], 0
    for line in LEDGER.read_text().splitlines():
        entry = json.loads(line)
        if entry.get('event') not in ('scored', 'invalidated'):
            continue
        passes += 1
        total += int(entry.get('candidates', 0))
        out.append((total, bar(total), entry['experiment']))
    return out, passes


def draw(theme, t):
    pts, passes = points()
    plt.rcParams.update({'font.family': 'DejaVu Sans', 'font.size': 11})
    fig, ax = plt.subplots(figsize=(10, 4.4), dpi=200)
    fig.patch.set_facecolor(t['surface'])
    ax.set_facecolor(t['surface'])
    for side in ('top', 'right'):
        ax.spines[side].set_visible(False)
    for side in ('left', 'bottom'):
        ax.spines[side].set_color(t['grid'])
    ax.tick_params(colors=t['muted'], length=0)
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    ax.step(xs, ys, where='post', color=t['series'], linewidth=2)
    ax.plot(xs[1:], ys[1:], 'o', color=t['series'], markersize=5, markeredgecolor=t['surface'], markeredgewidth=1.5)
    ax.axhline(bar(1), color=t['muted'], linewidth=1, linestyle=(0, (3, 3)))
    ax.text(xs[-1], bar(1) + 0.05, 'one test: z 1.64', ha='right', va='bottom', color=t['muted'], fontsize=9.5)
    seen = set()
    for x, y, name in pts[1:]:
        found = next((v for k, v in LABELS.items() if name and name.startswith(k)), None)
        if found and found[0] not in seen:
            seen.add(found[0])
            ax.annotate(found[0], (x, y), xytext=(-6 if found[1] == 'right' else 0, 12), textcoords='offset points',
                        ha=found[1], color=t['text'], fontsize=9.5)
    ax.text(xs[-1], ys[-1] - 0.12, f'z {ys[-1]:.2f}', ha='right', va='top', color=t['text'], fontsize=10.5,
            fontweight='bold')
    ax.set_xlim(-2, xs[-1] + 2)
    ax.set_ylim(1.4, 3.6)
    ax.set_xlabel('candidates ever scored', color=t['muted'])
    ax.set_ylabel('one-sided z to clear', color=t['muted'])
    ax.yaxis.grid(True, color=t['grid'], linewidth=0.8)
    ax.set_axisbelow(True)
    fig.text(0.02, 0.96, 'Bonferroni threshold by number of candidates scored', color=t['text'], fontsize=14, fontweight='bold',
             va='top')
    fig.text(0.02, 0.885, f'{xs[-1]} candidates across {passes} ledgered passes. Bonferroni over every candidate ever '
             'scored, 5% family-wise.', color=t['muted'], fontsize=10.5, va='top')
    fig.subplots_adjust(left=0.08, right=0.97, top=0.78, bottom=0.13)
    fig.savefig(OUT / f'harness-bar-{theme}.png', facecolor=t['surface'])
    plt.close(fig)


for name, colors in THEMES.items():
    draw(name, colors)
print(sorted(p.name for p in OUT.glob('harness-*.png')))
