"""Chart for the public limbo PR: points per absence, limbo-v1 minus each comparison policy, on the 2023-24 to
2025-26 test spells, with the post-hoc timed-pivot subset beside them. Values from docs/limbo.md, step 3.

Run: uv run --no-project --with "matplotlib>=3.9,<4" python scripts/pr_charts/limbo.py OUTDIR
"""
import sys
from pathlib import Path

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt

OUT = Path(sys.argv[1])
OUT.mkdir(parents=True, exist_ok=True)
THEMES = {
    'light': dict(surface='#ffffff', text='#191919', muted='#666666', grid='#e6e6e6', s1='#257de0', s2='#f47230'),
    'dark': dict(surface='#0d1117', text='#efefef', muted='#9c9c9c', grid='#2a2f36', s1='#338ced', s2='#e76624'),
}
# label, mean gap, interval or None, preregistered
ROWS = [('vs always hold\n(111 absences)', 90.2, (53.3, 134.3), True),
        ('vs drop after 14 days\n(111 absences)', 55.0, (28.6, 85.9), True),
        ('vs drop after 14 days, only the\n14 absences it timed (post hoc)', 2.7, None, False)]


def draw(theme, t):
    plt.rcParams.update({'font.family': 'DejaVu Sans', 'font.size': 11})
    fig, ax = plt.subplots(figsize=(10, 3.8), dpi=200)
    fig.patch.set_facecolor(t['surface'])
    ax.set_facecolor(t['surface'])
    for side in ('top', 'right', 'left'):
        ax.spines[side].set_visible(False)
    ax.spines['bottom'].set_color(t['grid'])
    ax.tick_params(colors=t['muted'], length=0)
    for i, (label, mean, ci, prereg) in enumerate(ROWS):
        y = len(ROWS) - 1 - i
        color = t['s1'] if prereg else t['s2']
        if ci:
            ax.plot(ci, [y, y], color=color, linewidth=2.5, solid_capstyle='round')
        ax.plot(mean, y, 'o', color=color, markersize=9, markeredgecolor=t['surface'], markeredgewidth=1.5)
        text = f'{mean:+.1f}' + (f'  [{ci[0]:+.1f}, {ci[1]:+.1f}]' if ci else '  (no interval)')
        ax.text((ci[1] if ci else mean) + 4, y, text, va='center', color=t['text'], fontsize=9.5)
    ax.axvline(0, color=t['muted'], linewidth=1)
    ax.set_yticks(range(len(ROWS)), [r[0] for r in reversed(ROWS)])
    ax.set_xlim(-20, 190)
    ax.set_ylim(-0.6, len(ROWS) - 0.4)
    ax.set_xlabel('fantasy points per absence, limbo-v1 minus the comparison', color=t['muted'])
    ax.xaxis.grid(True, color=t['grid'], linewidth=0.8)
    ax.set_axisbelow(True)
    fig.text(0.02, 0.96, 'Stopping rule for absent players: points per absence against simple policies', color=t['text'],
             fontsize=14, fontweight='bold', va='top')
    fig.text(0.02, 0.88, 'Fit 2019-20 to 2022-23, scored once on 2023-24 to 2025-26 official-report absences; 95% '
             'player-cluster intervals.', color=t['muted'], fontsize=10.5, va='top')
    fig.subplots_adjust(left=0.27, right=0.98, top=0.76, bottom=0.17)
    fig.savefig(OUT / f'limbo-{theme}.png', facecolor=t['surface'])
    plt.close(fig)


for name, colors in THEMES.items():
    draw(name, colors)
print(sorted(p.name for p in OUT.glob('limbo-*.png')))
