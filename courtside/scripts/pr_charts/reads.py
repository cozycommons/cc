"""Chart for the public ESPN client PR: reads per Pacific day through the shared read gateway, split into ESPN network
GETs, other hosts' own-budget GETs and reads served without a network call, from the gateway's local counters
(aggregate counts only). Full days only: the first and the current day are dropped.

Run: uv run --no-project --with "matplotlib>=3.9,<4" python scripts/pr_charts/reads.py OUTDIR
"""
import collections
import sqlite3
import sys
from pathlib import Path

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt

DB = Path.home() / '.local/share/courtside/espn-reads/reads.sqlite3'
OUT = Path(sys.argv[1])
OUT.mkdir(parents=True, exist_ok=True)
TARGET = 4000
THEMES = {
    'light': dict(surface='#ffffff', text='#191919', muted='#666666', grid='#e6e6e6',
                  espn='#257de0', other='#9c9c9c', cached='#f47230'),
    'dark': dict(surface='#0d1117', text='#efefef', muted='#9c9c9c', grid='#2a2f36',
                 espn='#338ced', other='#6b6b6b', cached='#e76624'),
}


def rows():
    con = sqlite3.connect(f'file:{DB}?mode=ro', uri=True)
    try:
        own = dict(con.execute('select day, sum(count) from host_counters group by day'))
        counts = collections.defaultdict(collections.Counter)
        for day, metric, n in con.execute('select day, metric, sum(count) from counters group by day, metric'):
            counts[day][metric] += n
    finally:
        con.close()
    days = sorted(counts)[1:-1]
    return [(d, counts[d]['network'] - own.get(d, 0), own.get(d, 0), counts[d]['calls'] - counts[d]['network'])
            for d in days]


def draw(theme, t):
    data = rows()
    plt.rcParams.update({'font.family': 'DejaVu Sans', 'font.size': 11})
    fig, ax = plt.subplots(figsize=(10, 5), dpi=200)
    fig.patch.set_facecolor(t['surface'])
    ax.set_facecolor(t['surface'])
    for side in ('top', 'right'):
        ax.spines[side].set_visible(False)
    for side in ('left', 'bottom'):
        ax.spines[side].set_color(t['grid'])
    ax.tick_params(colors=t['muted'], length=0)
    xs = range(len(data))
    espn = [r[1] for r in data]
    other = [r[2] for r in data]
    cached = [r[3] for r in data]
    ax.bar(xs, espn, width=0.78, color=t['espn'], linewidth=0, label='ESPN network GETs (shared budget)')
    ax.bar(xs, other, bottom=espn, width=0.78, color=t['other'], linewidth=0,
           label='other hosts, own budgets')
    ax.bar(xs, cached, bottom=[a + b for a, b in zip(espn, other)], width=0.78, color=t['cached'], linewidth=0,
           label='served from cache or coalesced')
    ax.axhline(TARGET, color=t['text'], linewidth=1, linestyle=(0, (4, 3)))
    ax.text(len(data) - 0.5, TARGET + 250, 'ESPN soft target 4,000 GETs/day', ha='right', color=t['text'], fontsize=9,
            bbox=dict(facecolor=t['surface'], edgecolor='none', pad=2))
    ax.set_xticks([i for i in xs if i % 5 == 0], [data[i][0][5:] for i in xs if i % 5 == 0])
    ax.set_xlim(-0.6, len(data) - 0.4)
    ax.set_ylabel('reads per Pacific day', color=t['muted'])
    ax.yaxis.set_major_formatter(matplotlib.ticker.FuncFormatter(lambda v, _: f'{v:,.0f}'))
    ax.yaxis.grid(True, color=t['grid'], linewidth=0.8)
    ax.set_axisbelow(True)
    legend = ax.legend(loc='upper left', frameon=False, fontsize=9.5)
    for text in legend.get_texts():
        text.set_color(t['text'])
    calls = sum(e + o + c for _, e, o, c in data)
    share = sum(c for *_, c in data) / calls
    over = sum(e > TARGET for e in espn)
    espn_sorted = sorted(espn)
    median = espn_sorted[len(espn_sorted) // 2]
    fig.text(0.02, 0.965, 'Shared ESPN read gateway: reads per day by how they were served', color=t['text'],
             fontsize=14, fontweight='bold', va='top')
    fig.text(0.02, 0.9, f'{len(data)} full days, {calls:,} reads, {share:.0%} without a network GET. ESPN GETs: median '
             f'{median:,} a day, over the soft target on {over} of {len(data)} days.', color=t['muted'], fontsize=10.5,
             va='top')
    fig.subplots_adjust(left=0.09, right=0.98, top=0.8, bottom=0.08)
    fig.savefig(OUT / f'reads-{theme}.png', facecolor=t['surface'])
    plt.close(fig)


for name, colors in THEMES.items():
    draw(name, colors)
print(sorted(p.name for p in OUT.glob('reads-*.png')))
