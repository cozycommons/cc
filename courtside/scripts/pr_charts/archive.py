"""Charts for the public backtest-data PR: pinned season coverage, and upstream drift by season (light and dark PNGs).

Run: uv run --no-project --with "matplotlib>=3.9,<4" python scripts/pr_charts/archive.py OUTDIR
"""
import sys
from pathlib import Path

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
from matplotlib.patches import FancyBboxPatch

OUT = Path(sys.argv[1])
OUT.mkdir(parents=True, exist_ok=True)
THEMES = {
    'light': dict(surface='#ffffff', text='#191919', muted='#666666', grid='#e6e6e6', series='#257de0', track='#e9edf2',
                  band='#eef4fc'),
    'dark': dict(surface='#0d1117', text='#efefef', muted='#9c9c9c', grid='#2a2f36', series='#338ced', track='#262c34',
                 band='#14202f'),
}
FAMILIES = [  # label, first season end year, last, files, size
    ('ESPN player box scores', 1994, 2027, 35, '20 MB'),
    ('ESPN schedules', 1994, 2027, 37, '10 MB'),
    ('NBA league dashboards', 1996, 2027, 869, '306 MB'),
    ('NBA play-by-play', 1997, 2027, 31, '484 MB'),
    ('NBA schedules', 1997, 2027, 32, '1 MB'),
    ('ESPN play-by-play', 2002, 2027, 27, '440 MB'),
    ('ESPN/NBA id crosswalks', 2002, 2027, 82, '2 MB'),
    ('Official injury reports', 2019, 2027, 9, '5 MB'),
]
DRIFT = [  # label, rewritten, pinned
    ('2025-26 (finished)', 2, 45),
    ('2026-27 (in progress)', 44, 45),
    ('Season-less indexes', 5, 10),
]


def season(y):
    return f'{y - 1}-{str(y)[2:]}'


def base(t, w, h):
    plt.rcParams.update({'font.family': 'DejaVu Sans', 'font.size': 11})
    fig, ax = plt.subplots(figsize=(w, h), dpi=200)
    fig.patch.set_facecolor(t['surface'])
    ax.set_facecolor(t['surface'])
    for side in ('top', 'right', 'left'):
        ax.spines[side].set_visible(False)
    ax.spines['bottom'].set_color(t['grid'])
    ax.tick_params(colors=t['muted'], length=0)
    return fig, ax


def bar(ax, x0, x1, y, h, color):
    ax.add_patch(FancyBboxPatch((x0, y - h / 2), x1 - x0, h, boxstyle='round,pad=0,rounding_size=0.18',
                                mutation_aspect=1 / 2.2, linewidth=0, facecolor=color))


def coverage(name, t):
    fig, ax = base(t, 10, 4.6)
    lo, hi = 1993.5, 2027.5
    ax.axvspan(2019.5, hi, color=t['band'], zorder=0)
    ax.text(2023.5, len(FAMILIES) - 0.35, 'default fetch\n2019-20 on', ha='center', va='bottom', color=t['muted'],
            fontsize=9.5)
    for i, (label, first, last, files, size) in enumerate(FAMILIES):
        y = len(FAMILIES) - 1 - i
        bar(ax, first - 0.45, last + 0.45, y, 0.46, t['series'])
        ax.text(lo - 0.4, y, label, ha='right', va='center', color=t['text'], fontsize=10.5)
        ax.text(hi + 0.4, y, f'{season(first)} on · {files} files · {size}', ha='left', va='center',
                color=t['muted'], fontsize=9.5)
    ax.set_xlim(lo, hi)
    ax.set_ylim(-0.7, len(FAMILIES) + 0.4)
    ax.set_yticks([])
    ticks = [1994, 2002, 2010, 2018, 2026]
    ax.set_xticks(ticks, [season(y) for y in ticks])
    ax.xaxis.grid(True, color=t['grid'], linewidth=0.8, zorder=0)
    ax.set_axisbelow(True)
    fig.text(0.02, 0.96, 'What the archive pins, by NBA season', color=t['text'], fontsize=14, fontweight='bold',
             va='top')
    fig.text(0.02, 0.895, '2,164 public SportsDataverse files, 1.6 GB, each pinned by SHA-256. Core families shown.',
             color=t['muted'], fontsize=10.5, va='top')
    fig.subplots_adjust(left=0.22, right=0.76, top=0.80, bottom=0.10)
    fig.savefig(OUT / f'{name}-{THEME}.png', facecolor=t['surface'])
    plt.close(fig)


def drift(name, t):
    fig, ax = base(t, 10, 3.0)
    for i, (label, changed, pinned) in enumerate(DRIFT):
        y = len(DRIFT) - 1 - i
        share = changed / pinned
        ax.barh(y, 1, height=0.42, color=t['track'], linewidth=0)
        ax.barh(y, share, height=0.42, color=t['series'], linewidth=0)
        ax.text(-0.02, y, label, ha='right', va='center', color=t['text'], fontsize=10.5)
        ax.text(1.02, y, f'{changed} of {pinned} files ({share:.0%})', ha='left', va='center', color=t['muted'],
                fontsize=10)
    ax.set_xlim(0, 1)
    ax.set_ylim(-0.6, len(DRIFT) - 0.4)
    ax.set_yticks([])
    ax.set_xticks([])
    ax.spines['bottom'].set_visible(False)
    fig.text(0.02, 0.95, 'Files rewritten upstream after they were pinned', color=t['text'], fontsize=14,
             fontweight='bold', va='top')
    fig.text(0.02, 0.84, 'A fresh fetch of 2025-26 and 2026-27. Even the finished season changed; its clean tables '
             'still matched row-for-row.', color=t['muted'], fontsize=10.5, va='top')
    fig.subplots_adjust(left=0.22, right=0.80, top=0.70, bottom=0.06)
    fig.savefig(OUT / f'{name}-{THEME}.png', facecolor=t['surface'])
    plt.close(fig)


for THEME, colors in THEMES.items():
    coverage('archive-coverage', colors)
    drift('archive-drift', colors)
print(sorted(p.name for p in OUT.glob('*.png')))
