"""Chart for the public spread-calibration PR: calibration slope by days left, matchup v2 against v2.2, dev and
holdout, read from the matchup-moments-v22 results file.

Run: uv run --no-project --with "matplotlib>=3.9,<4" python scripts/pr_charts/spread.py OUTDIR
"""
import re
import sys
from pathlib import Path

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt

RESULTS = Path(__file__).resolve().parents[2] / 'research/matchup_moments/results-v22-2026-11-14.md'
OUT = Path(sys.argv[1])
OUT.mkdir(parents=True, exist_ok=True)
THEMES = {
    'light': dict(surface='#ffffff', text='#191919', muted='#666666', grid='#e6e6e6', s1='#257de0', s2='#f47230'),
    'dark': dict(surface='#0d1117', text='#efefef', muted='#9c9c9c', grid='#2a2f36', s1='#338ced', s2='#e76624'),
}
ROW = re.compile(r'^\| (\d)d \| ([\d.]+) → ([\d.]+) \|[^|]*\|[^|]*\| ([\d.]+) → ([\d.]+) \|', re.M)


def rows():
    return [(int(d), float(a), float(b), float(c), float(e)) for d, a, b, c, e in ROW.findall(RESULTS.read_text())]


def draw(theme, t):
    data = rows()
    plt.rcParams.update({'font.family': 'DejaVu Sans', 'font.size': 11})
    fig, axes = plt.subplots(1, 2, figsize=(10, 4.4), dpi=200, sharey=True)
    fig.patch.set_facecolor(t['surface'])
    for ax, (title, i, j) in zip(axes, (('dev 2019-20 to 2024-25', 1, 2), ('holdout 2025-26 (reused, look 2)', 3, 4))):
        ax.set_facecolor(t['surface'])
        for side in ('top', 'right'):
            ax.spines[side].set_visible(False)
        for side in ('left', 'bottom'):
            ax.spines[side].set_color(t['grid'])
        ax.tick_params(colors=t['muted'], length=0)
        days = [r[0] for r in data]
        ax.axhline(1, color=t['muted'], linewidth=1, linestyle=(0, (3, 3)))
        ax.plot(days, [r[i] for r in data], '-o', color=t['s1'], linewidth=2, markersize=6,
                markeredgecolor=t['surface'], markeredgewidth=1.5)
        ax.plot(days, [r[j] for r in data], '-o', color=t['s2'], linewidth=2, markersize=6,
                markeredgecolor=t['surface'], markeredgewidth=1.5)
        seven = next(r for r in data if r[0] == 7)
        ax.annotate(f'{seven[i]:.2f}', (7, seven[i]), xytext=(8, -4), textcoords='offset points', color=t['text'],
                    fontsize=9.5)
        ax.annotate(f'{seven[j]:.2f}', (7, seven[j]), xytext=(8, 2), textcoords='offset points', color=t['text'],
                    fontsize=9.5)
        ax.set_xlim(7.6, 0.6)
        ax.set_xticks(range(7, 0, -1), [f'{d}d' for d in range(7, 0, -1)])
        ax.set_title(title, color=t['text'], fontsize=11, loc='left')
        ax.yaxis.grid(True, color=t['grid'], linewidth=0.8)
        ax.set_axisbelow(True)
    axes[0].set_ylabel('calibration slope (1 = calibrated)', color=t['muted'])
    handles = [plt.Line2D([0], [0], color=t['s1'], marker='o', linewidth=2),
               plt.Line2D([0], [0], color=t['s2'], marker='o', linewidth=2),
               plt.Line2D([0], [0], color=t['muted'], linewidth=1, linestyle=(0, (3, 3)))]
    legend = fig.legend(handles, ['v2 (spread x1.00)', 'v2.2 (spread x0.80, availability, streaming)', 'calibrated'],
                        loc='lower center', ncol=3, frameon=False, fontsize=9.5, bbox_to_anchor=(0.5, 0.0))
    for text in legend.get_texts():
        text.set_color(t['text'])
    fig.text(0.02, 0.965, 'Matchup win probability: calibration slope by days left', color=t['text'], fontsize=14,
             fontweight='bold', va='top')
    fig.text(0.02, 0.9, 'Below 1 means overconfident. Same replayed matchups and inputs for both versions.',
             color=t['muted'], fontsize=10.5, va='top')
    fig.subplots_adjust(left=0.08, right=0.98, top=0.77, bottom=0.2, wspace=0.08)
    fig.savefig(OUT / f'spread-slope-{theme}.png', facecolor=t['surface'])
    plt.close(fig)


for name, colors in THEMES.items():
    draw(name, colors)
print(sorted(p.name for p in OUT.glob('spread-*.png')))
