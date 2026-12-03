"""Charts for the public box-form PR: minutes kept after a jump, per played game vs per team game, by era; and each
ranking rule's free-agent edge per pick with its interval.

Run: uv run --no-project --with "matplotlib>=3.9,<4" python scripts/pr_charts/box_form.py OUTDIR
"""
import json
import re
import sys
from pathlib import Path

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt

ROOT = Path(__file__).resolve().parents[2] / 'research/backtest'
OUT = Path(sys.argv[1])
OUT.mkdir(parents=True, exist_ok=True)
THEMES = {
    'light': dict(surface='#ffffff', text='#191919', muted='#666666', grid='#e6e6e6', s1='#257de0', s2='#f47230'),
    'dark': dict(surface='#0d1117', text='#efefef', muted='#9c9c9c', grid='#2a2f36', s1='#338ced', s2='#e76624'),
}
ERAS = [('1999-2004', '2001-02 to\n2003-04'), ('2005-2012', '2004-05 to\n2011-12'), ('2013-2019', '2012-13 to\n2018-19'),
        ('2020-2026', '2019-20 to\n2025-26')]


def minutes_rows():
    rows = json.loads((ROOT / 'results-v2-2026-11-12.json').read_text())['rows']
    pick = {(r['era'], r['horizon']): r for r in rows
            if r['experiment'] == 'C' and r['tier'] == 'all' and r['horizon'] in ('min_pg7', 'min_team7')}
    return [(label, pick[(era, 'min_pg7')], pick[(era, 'min_team7')]) for era, label in ERAS]


def d_rows():
    text = (ROOT / 'summary-v2-2026-11-12.md').read_text()
    found = re.findall(r'^\| (\w+) \| top3 \| ([+-][\d.]+) \[([+-][\d.]+), ([+-][\d.]+)\]', text, re.M)
    return [(rule, float(m), float(lo), float(hi)) for rule, m, lo, hi in found]


def frame(t, w, h):
    plt.rcParams.update({'font.family': 'DejaVu Sans', 'font.size': 11})
    fig, ax = plt.subplots(figsize=(w, h), dpi=200)
    fig.patch.set_facecolor(t['surface'])
    ax.set_facecolor(t['surface'])
    for side in ('top', 'right'):
        ax.spines[side].set_visible(False)
    for side in ('left', 'bottom'):
        ax.spines[side].set_color(t['grid'])
    ax.tick_params(colors=t['muted'], length=0)
    return fig, ax


def minutes(theme, t):
    fig, ax = frame(t, 10, 4.6)
    rows = minutes_rows()
    for i, (label, played, team) in enumerate(rows):
        for dx, row, color in ((-0.17, played, t['s1']), (0.17, team, t['s2'])):
            lo, hi = row['ci']
            ax.bar(i + dx, row['mean'], width=0.3, color=color, linewidth=0)
            ax.plot([i + dx, i + dx], [lo, hi], color=t['text'], linewidth=1.2)
            ax.text(i + dx, hi + 0.12, f"{row['mean']:.2f}", ha='center', va='bottom', color=t['text'], fontsize=9.5)
    ax.axhline(3, color=t['muted'], linewidth=1, linestyle=(0, (3, 3)))
    ax.set_xticks(range(len(rows)), [r[0] for r in rows])
    ax.set_ylim(0, 6.6)
    ax.set_ylabel('extra minutes the next week', color=t['muted'])
    ax.yaxis.grid(True, color=t['grid'], linewidth=0.8)
    ax.set_axisbelow(True)
    handles = [plt.Rectangle((0, 0), 1, 1, color=t['s1']), plt.Rectangle((0, 0), 1, 1, color=t['s2']),
               plt.Line2D([0], [0], color=t['muted'], linewidth=1, linestyle=(0, (3, 3)))]
    legend = ax.legend(handles, ['per played game', 'per team game (missed games count as 0)', 'claim bar: 3 min'],
                       loc='upper right', frameon=False, fontsize=9.5, ncol=3, bbox_to_anchor=(1, 1.02))
    for text in legend.get_texts():
        text.set_color(t['text'])
    fig.text(0.02, 0.96, 'Minutes retained after a 6+ minute jump, by scoring basis', color=t['text'], fontsize=14,
             fontweight='bold', va='top')
    fig.text(0.02, 0.89, 'Mean extra minutes over the next week with 95% intervals (28-day blocks). '
             f"n = {sum(r[2]['n'] for r in rows):,} jumps per team game.", color=t['muted'], fontsize=10.5, va='top')
    fig.subplots_adjust(left=0.08, right=0.98, top=0.80, bottom=0.14)
    fig.savefig(OUT / f'box-form-minutes-{theme}.png', facecolor=t['surface'])
    plt.close(fig)


def picks(theme, t):
    rows = sorted(d_rows(), key=lambda r: r[1])
    fig, ax = frame(t, 10, 5.2)
    for i, (rule, mean, lo, hi) in enumerate(rows):
        ax.plot([lo, hi], [i, i], color=t['s1'], linewidth=2, solid_capstyle='round')
        ax.plot(mean, i, 'o', color=t['s1'], markersize=7, markeredgecolor=t['surface'], markeredgewidth=1.5)
        ax.text(hi + 0.08, i, f'{mean:+.2f}', va='center', color=t['muted'], fontsize=9.5)
    ax.axvline(0, color=t['muted'], linewidth=1)
    ax.axvline(0.5, color=t['muted'], linewidth=1, linestyle=(0, (3, 3)))
    ax.text(0.53, len(rows) - 0.4, 'bar: +0.5', color=t['muted'], fontsize=9.5, va='bottom')
    ax.set_yticks(range(len(rows)), [r[0] for r in rows])
    ax.set_xlim(-0.6, 3.6)
    ax.set_ylim(-0.7, len(rows) - 0.1)
    ax.set_xlabel('fantasy points per team game per pick, rule minus shrunk season baseline', color=t['muted'])
    ax.xaxis.grid(True, color=t['grid'], linewidth=0.8)
    ax.set_axisbelow(True)
    fig.text(0.02, 0.965, 'Free-agent picks: top-3 edge of each ranking rule', color=t['text'], fontsize=14,
             fontweight='bold', va='top')
    fig.text(0.02, 0.905, 'Weekly replay 2001-02 to 2025-26, 479 weeks, proxy pool of ranks 151-300; 95% intervals '
             '(28-day blocks).', color=t['muted'], fontsize=10.5, va='top')
    fig.subplots_adjust(left=0.13, right=0.97, top=0.83, bottom=0.11)
    fig.savefig(OUT / f'box-form-picks-{theme}.png', facecolor=t['surface'])
    plt.close(fig)


for name, colors in THEMES.items():
    minutes(name, colors)
    picks(name, colors)
print(sorted(p.name for p in OUT.glob('box-form-*.png')))
