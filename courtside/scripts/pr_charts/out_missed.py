"""Chart for the public out-missed PR: later-game play rate by straight team games missed against the flat rate it
replaces, and the 7-day calibration slope before and after, read from the matchup-moments-v24 results file.

Run: uv run --no-project --with "matplotlib>=3.9,<4" python scripts/pr_charts/out_missed.py OUTDIR
"""
import re
import sys
from pathlib import Path

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt

RESULTS = Path(__file__).resolve().parents[2] / 'research/matchup_moments/results-v24-2026-11-15.md'
OUT = Path(sys.argv[1])
OUT.mkdir(parents=True, exist_ok=True)
FLAT = .15
THEMES = {
    'light': dict(surface='#ffffff', text='#191919', muted='#666666', grid='#e6e6e6', s1='#257de0', s2='#f47230'),
    'dark': dict(surface='#0d1117', text='#efefef', muted='#9c9c9c', grid='#2a2f36', s1='#338ced', s2='#e76624'),
}


def curve():
    text = RESULTS.read_text()
    labels = re.search(r'^\| Straight games missed \| (.+) \|$', text, re.M)[1].split(' | ')
    rates = [float(x) for x in re.search(r'^\| Later-game play rate \| (.+) \|$', text, re.M)[1].split(' | ')]
    counts = [int(x.replace(',', '')) for x in re.search(r'^\| Player-games \| (.+) \|$', text, re.M)[1].split(' | ')]
    return list(zip(labels, rates, counts))


def slopes():
    row = re.search(r'^\| 7d \| [^|]+\| ([\d.]+) → ([\d.]+) \| [^|]+\| ([\d.]+) → ([\d.]+) \|', RESULTS.read_text(), re.M)
    return [('dev 2019-20 to\n2024-25', float(row[1]), float(row[2])), ('holdout\n2025-26', float(row[3]), float(row[4]))]


def style(ax, t):
    ax.set_facecolor(t['surface'])
    for side in ('top', 'right'):
        ax.spines[side].set_visible(False)
    for side in ('left', 'bottom'):
        ax.spines[side].set_color(t['grid'])
    ax.tick_params(colors=t['muted'], length=0)
    ax.yaxis.grid(True, color=t['grid'], linewidth=0.8)
    ax.set_axisbelow(True)


def draw(theme, t):
    plt.rcParams.update({'font.family': 'DejaVu Sans', 'font.size': 11})
    fig, (left, right) = plt.subplots(1, 2, figsize=(10, 4.6), dpi=200, gridspec_kw={'width_ratios': [1.6, 1]})
    fig.patch.set_facecolor(t['surface'])
    style(left, t)
    rows = curve()
    for i, (label, rate, count) in enumerate(rows):
        left.bar(i, rate, width=0.6, color=t['s1'], linewidth=0)
        left.text(i, rate + 0.01, f'{rate:.3f}', ha='center', va='bottom', color=t['text'], fontsize=9.5)
    left.axhline(FLAT, color=t['s2'], linewidth=2, linestyle=(0, (4, 2)))
    left.text(len(rows) - 0.55, FLAT + 0.012, f'flat rate {FLAT:.2f}', ha='right', va='bottom', color=t['text'],
              fontsize=9.5)
    left.set_xticks(range(len(rows)), [f'{label}\n({count:,})' for label, _, count in rows])
    left.set_xlabel('straight team games missed (player-games)', color=t['muted'])
    left.set_ylabel('share of later games played', color=t['muted'])
    left.set_ylim(0, 0.55)
    left.set_title('Play rate, seasons 2010-11 to 2018-19', color=t['text'], fontsize=11, loc='left')
    style(right, t)
    rows2 = slopes()
    for i, (label, before, after) in enumerate(rows2):
        right.plot([i, i], [before, after], color=t['muted'], linewidth=1.5)
        right.plot(i, before, 'o', color=t['s2'], markersize=9, markeredgecolor=t['surface'], markeredgewidth=1.5)
        right.plot(i, after, 'o', color=t['s1'], markersize=9, markeredgecolor=t['surface'], markeredgewidth=1.5)
        right.text(i + 0.1, before, f'{before:.2f}', va='center', color=t['text'], fontsize=9.5)
        right.text(i + 0.1, after, f'{after:.2f}', va='center', color=t['text'], fontsize=9.5)
    right.axhline(1, color=t['muted'], linewidth=1, linestyle=(0, (3, 3)))
    right.set_xticks(range(2), [r[0] for r in rows2])
    right.set_xlim(-0.5, 1.6)
    right.set_ylim(0.85, 1.05)
    right.set_title('7-day calibration slope (1 = calibrated)', color=t['text'], fontsize=11, loc='left')
    handles = [plt.Line2D([0], [0], color=t['s2'], linewidth=2, linestyle=(0, (4, 2)), marker='o'),
               plt.Line2D([0], [0], color=t['s1'], linewidth=0, marker='s', markersize=9)]
    legend = fig.legend(handles, ['v2.2: flat play rate for every OUT player', 'v2.4: play rate by games already missed'],
                        loc='lower center', ncol=2, frameon=False, fontsize=9.5, bbox_to_anchor=(0.5, 0.0))
    for text in legend.get_texts():
        text.set_color(t['text'])
    fig.text(0.02, 0.965, 'OUT players with no return date: play rate by games already missed', color=t['text'],
             fontsize=14, fontweight='bold', va='top')
    fig.text(0.02, 0.9, 'The curve is fit on seasons never used for scoring; the slopes come from the same replayed '
             'matchups as the previous PRs.', color=t['muted'], fontsize=10.5, va='top')
    fig.subplots_adjust(left=0.08, right=0.98, top=0.78, bottom=0.24, wspace=0.22)
    fig.savefig(OUT / f'out-missed-{theme}.png', facecolor=t['surface'])
    plt.close(fig)


for name, colors in THEMES.items():
    draw(name, colors)
print(sorted(p.name for p in OUT.glob('out-missed-*.png')))
