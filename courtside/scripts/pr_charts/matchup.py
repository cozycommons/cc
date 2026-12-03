"""Chart for the public matchup Monte Carlo PR: Brier difference against the normal baseline by days left, dev and
holdout, read from the matchup-moments-v1 results file.

Run: uv run --no-project --with "matplotlib>=3.9,<4" python scripts/pr_charts/matchup.py OUTDIR
"""
import re
import sys
from pathlib import Path

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt

RESULTS = Path(__file__).resolve().parents[2] / 'research/matchup_moments/results-2026-11-14.md'
OUT = Path(sys.argv[1])
OUT.mkdir(parents=True, exist_ok=True)
THEMES = {
    'light': dict(surface='#ffffff', text='#191919', muted='#666666', grid='#e6e6e6', s1='#257de0', s2='#f47230'),
    'dark': dict(surface='#0d1117', text='#efefef', muted='#9c9c9c', grid='#2a2f36', s1='#338ced', s2='#e76624'),
}
ROW = re.compile(r'^\| (\d)d \| ([\d,]+) \| [\d.]+ \| [\d.]+ \| ([+−-][\d.]+) \[([+−-][\d.]+), ([+−-][\d.]+)\]', re.M)


def num(text):
    return float(text.replace('−', '-'))


def section(name):
    text = RESULTS.read_text()
    start = text.index(f'## {name}')
    end = text.index('\n## ', start + 3)
    return [(int(d), int(n.replace(',', '')), num(m), num(lo), num(hi)) for d, n, m, lo, hi in ROW.findall(text[start:end])]


def draw(theme, t):
    dev, holdout = section('Dev 2020–2025'), section('Holdout 2026')
    plt.rcParams.update({'font.family': 'DejaVu Sans', 'font.size': 11})
    fig, ax = plt.subplots(figsize=(10, 4.6), dpi=200)
    fig.patch.set_facecolor(t['surface'])
    ax.set_facecolor(t['surface'])
    for side in ('top', 'right'):
        ax.spines[side].set_visible(False)
    for side in ('left', 'bottom'):
        ax.spines[side].set_color(t['grid'])
    ax.tick_params(colors=t['muted'], length=0)
    for rows, dx, color in ((dev, -0.12, t['s1']), (holdout, 0.12, t['s2'])):
        for days, _, mean, lo, hi in rows:
            ax.plot([days + dx] * 2, [lo, hi], color=color, linewidth=2, solid_capstyle='round')
            ax.plot(days + dx, mean, 'o', color=color, markersize=7, markeredgecolor=t['surface'], markeredgewidth=1.5)
    ax.axhline(0, color=t['muted'], linewidth=1)
    ax.set_xlim(7.6, 0.4)
    ax.set_xticks(range(7, 0, -1), [f'{d}d' for d in range(7, 0, -1)])
    ax.set_xlabel('days left in the matchup week', color=t['muted'])
    ax.set_ylabel('Brier, Monte Carlo minus normal', color=t['muted'])
    ax.yaxis.grid(True, color=t['grid'], linewidth=0.8)
    ax.set_axisbelow(True)
    handles = [plt.Line2D([0], [0], color=t['s1'], marker='o', linewidth=2),
               plt.Line2D([0], [0], color=t['s2'], marker='o', linewidth=2)]
    legend = ax.legend(handles, [f'dev 2019-20 to 2024-25 ({sum(r[1] for r in dev):,} forecasts)',
                                 f'holdout 2025-26 ({sum(r[1] for r in holdout):,} forecasts)'],
                       loc='lower right', frameon=False, fontsize=9.5)
    for text in legend.get_texts():
        text.set_color(t['text'])
    fig.text(0.02, 0.96, 'Matchup win probability: Brier difference against a normal baseline', color=t['text'],
             fontsize=14, fontweight='bold', va='top')
    fig.text(0.02, 0.89, 'Below zero favors the Monte Carlo. 95% intervals resample season-weeks; 5,364 dev and 911 '
             'holdout matchups replayed day by day.', color=t['muted'], fontsize=10.5, va='top')
    fig.subplots_adjust(left=0.1, right=0.98, top=0.8, bottom=0.13)
    fig.savefig(OUT / f'matchup-brier-{theme}.png', facecolor=t['surface'])
    plt.close(fig)


for name, colors in THEMES.items():
    draw(name, colors)
print(sorted(p.name for p in OUT.glob('matchup-*.png')))
