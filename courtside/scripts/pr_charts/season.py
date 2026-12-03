"""Chart for the public season Monte Carlo PR: Brier difference of the promoted season forecast against season-v1 and
native season-v2 by horizon, with joint 90% intervals, from the sealed TEST look's results in the private research
store (path below). Aggregates only; the leagues stay private.

Run: uv run --no-project --with "matplotlib>=3.9,<4" python scripts/pr_charts/season.py OUTDIR
"""
import json
import sys
from pathlib import Path

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt

RESULTS = (Path.home() / '.local/share/courtside/research/sleeper-nba-2025'
           / 'test-look-20261104T002814368879Z/results.json')
OUT = Path(sys.argv[1])
OUT.mkdir(parents=True, exist_ok=True)
HORIZONS = [('1w', '1 week'), ('4w', '4 weeks'), ('ROS', 'rest of season')]
ARMS = [('v2_no_replacement_crossfit_minus_v1', 'minus season-v1'), ('v2_no_replacement_crossfit_minus_v2', 'minus season-v2')]
THEMES = {
    'light': dict(surface='#ffffff', text='#191919', muted='#666666', grid='#e6e6e6', s1='#257de0', s2='#f47230'),
    'dark': dict(surface='#0d1117', text='#efefef', muted='#9c9c9c', grid='#2a2f36', s1='#338ced', s2='#e76624'),
}


def draw(theme, t):
    data = json.loads(RESULTS.read_text())['phase1']
    plt.rcParams.update({'font.family': 'DejaVu Sans', 'font.size': 11})
    fig, ax = plt.subplots(figsize=(10, 4.4), dpi=200)
    fig.patch.set_facecolor(t['surface'])
    ax.set_facecolor(t['surface'])
    for side in ('top', 'right'):
        ax.spines[side].set_visible(False)
    for side in ('left', 'bottom'):
        ax.spines[side].set_color(t['grid'])
    ax.tick_params(colors=t['muted'], length=0)
    for i, (key, _) in enumerate(HORIZONS):
        for dx, (arm, _), color in zip((-0.12, 0.12), ARMS, (t['s1'], t['s2'])):
            row = data[key]['brier'][arm]
            lo, hi = row['joint_90']
            ax.plot([i + dx] * 2, [lo, hi], color=color, linewidth=2.5, solid_capstyle='round')
            ax.plot(i + dx, row['estimate'], 'o', color=color, markersize=8, markeredgecolor=t['surface'],
                    markeredgewidth=1.5)
            ax.text(i + dx + 0.05, row['estimate'], f"{row['estimate']:+.4f}", va='center', color=t['text'],
                    fontsize=9)
    ax.axhline(0, color=t['muted'], linewidth=1)
    ax.axhline(0.005, color=t['muted'], linewidth=1, linestyle=(0, (3, 3)))
    ax.text(2.45, 0.0053, '1-week non-inferiority margin +0.005', ha='right', va='bottom', color=t['muted'], fontsize=9)
    ax.set_xticks(range(len(HORIZONS)), [label for _, label in HORIZONS])
    ax.set_xlim(-0.5, 2.5)
    ax.set_ylabel('win Brier difference', color=t['muted'])
    ax.yaxis.grid(True, color=t['grid'], linewidth=0.8)
    ax.set_axisbelow(True)
    handles = [plt.Line2D([0], [0], color=c, marker='o', linewidth=2.5) for c in (t['s1'], t['s2'])]
    legend = ax.legend(handles, [label for _, label in ARMS], loc='lower left', frameon=False, fontsize=9.5)
    for text in legend.get_texts():
        text.set_color(t['text'])
    counts = ' / '.join(f"{data[key]['brier'][ARMS[0][0]]['count']:,}" for key, _ in HORIZONS)
    fig.text(0.02, 0.965, 'Season forecast: Brier difference by horizon on a sealed TEST set', color=t['text'],
             fontsize=14, fontweight='bold', va='top')
    fig.text(0.02, 0.9, f'20 held-out 2025-26 leagues rescored in this format; {counts} matchups. Joint 90% intervals.',
             color=t['muted'], fontsize=10.5, va='top')
    fig.subplots_adjust(left=0.1, right=0.98, top=0.8, bottom=0.1)
    fig.savefig(OUT / f'season-{theme}.png', facecolor=t['surface'])
    plt.close(fig)


for name, colors in THEMES.items():
    draw(name, colors)
print(sorted(p.name for p in OUT.glob('season-*.png')))
