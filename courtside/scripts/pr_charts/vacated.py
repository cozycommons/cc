"""Chart for the public player-reads PR: minutes error after a role jump, the earlier rule against vacated-v1, on the
dev box history and the 2025-26 split. Values from the vacated-v1 row of docs/experiments.md.

Run: uv run --no-project --with "matplotlib>=3.9,<4" python scripts/pr_charts/vacated.py OUTDIR
"""
import sys
from pathlib import Path

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt

OUT = Path(sys.argv[1])
OUT.mkdir(parents=True, exist_ok=True)
# split label, earlier rule MAE, vacated-v1 MAE, reported gap and its interval (from unrounded MAEs)
ROWS = [('2012-13 to 2024-25\n(dev)', 4.66, 4.39, -0.28, (-0.47, -0.09)),
        ('2025-26\n(reused split)', 4.47, 3.76, -0.71, (-1.33, -0.16))]
THEMES = {
    'light': dict(surface='#ffffff', text='#191919', muted='#666666', grid='#e6e6e6', s1='#257de0', s2='#f47230'),
    'dark': dict(surface='#0d1117', text='#efefef', muted='#9c9c9c', grid='#2a2f36', s1='#338ced', s2='#e76624'),
}


def draw(theme, t):
    plt.rcParams.update({'font.family': 'DejaVu Sans', 'font.size': 11})
    fig, ax = plt.subplots(figsize=(10, 4.4), dpi=200)
    fig.patch.set_facecolor(t['surface'])
    ax.set_facecolor(t['surface'])
    for side in ('top', 'right'):
        ax.spines[side].set_visible(False)
    for side in ('left', 'bottom'):
        ax.spines[side].set_color(t['grid'])
    ax.tick_params(colors=t['muted'], length=0)
    for i, (label, before, after, gap, (lo, hi)) in enumerate(ROWS):
        for dx, value, color in ((-0.17, before, t['s1']), (0.17, after, t['s2'])):
            ax.bar(i + dx, value, width=0.3, color=color, linewidth=0)
            ax.text(i + dx, value + 0.06, f'{value:.2f}', ha='center', va='bottom', color=t['text'], fontsize=9.5)
        ax.text(i, max(before, after) + 0.45, f'gap {gap:+.2f} [{lo:+.2f}, {hi:+.2f}]', ha='center',
                color=t['muted'], fontsize=9.5)
    ax.set_xticks(range(len(ROWS)), [r[0] for r in ROWS])
    ax.set_ylim(0, 5.8)
    ax.set_ylabel('minutes MAE, next five games', color=t['muted'])
    ax.yaxis.grid(True, color=t['grid'], linewidth=0.8)
    ax.set_axisbelow(True)
    handles = [plt.Rectangle((0, 0), 1, 1, color=t['s1']), plt.Rectangle((0, 0), 1, 1, color=t['s2'])]
    legend = fig.legend(handles, ['earlier rule', 'vacated-v1 (weights who returns, by position and co-absence)'],
                        loc='lower center', ncol=2, frameon=False, fontsize=9.5, bbox_to_anchor=(0.5, 0.0))
    for text in legend.get_texts():
        text.set_color(t['text'])
    fig.text(0.02, 0.965, 'Minutes after a role jump: error of the borrowed-minutes read', color=t['text'], fontsize=14,
             fontweight='bold', va='top')
    fig.text(0.02, 0.9, 'Mean absolute error in minutes over the next five games; 95% team-clustered intervals on the '
             'gap.', color=t['muted'], fontsize=10.5, va='top')
    fig.subplots_adjust(left=0.08, right=0.98, top=0.8, bottom=0.22)
    fig.savefig(OUT / f'vacated-{theme}.png', facecolor=t['surface'])
    plt.close(fig)


for name, colors in THEMES.items():
    draw(name, colors)
print(sorted(p.name for p in OUT.glob('vacated-*.png')))
