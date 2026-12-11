"""Chart for the public league-sim and autopilot PR: points per season against the old autopilot settings, by
development season, for each candidate policy, read from the autopilot-knobs-v2 results file.

Run: uv run --no-project --with "matplotlib>=3.9,<4" python scripts/pr_charts/autopilot.py OUTDIR
"""
import re
import sys
from pathlib import Path

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt

RESULTS = Path(__file__).resolve().parents[2] / 'research/league_sim/results-autopilot-knobs-v2.md'
OUT = Path(sys.argv[1])
OUT.mkdir(parents=True, exist_ok=True)
SEASONS = ['2019-20', '2020-21', '2021-22', '2022-23', '2023-24', '2024-25']
LIVE = 'auto3_gain5_cap2'
LABELS = {'auto3_gain5': '3 spots, +5 gain', 'auto4_gain5': '4 spots, +5 gain',
          'auto3_gain5_cap2': '3 spots, +5 gain, 2 swaps/day (live)', 'auto4_gain5_cap2': '4 spots, +5 gain, 2 swaps/day'}
ROW = re.compile(r'^\| (auto\w+) \| ([+-]\d+) ± (\d+) \| ([^|]+) \|[^|]*\|[^|]*\| ([\d.]+)% \|', re.M)
THEMES = {
    'light': dict(surface='#ffffff', text='#191919', muted='#666666', grid='#e6e6e6',
                  colors=['#257de0', '#f47230', '#00b894', '#f2a600']),
    'dark': dict(surface='#0d1117', text='#efefef', muted='#9c9c9c', grid='#2a2f36',
                 colors=['#338ced', '#e76624', '#00a888', '#d28e05']),
}


def rows():
    text = RESULTS.read_text()
    base = re.search(r'^\| auto2 \|[^|]*\|[^|]*\|[^|]*\|[^|]*\| ([\d.]+)% \|', text, re.M)
    out = []
    for name, mean, half, seasons, playoffs in ROW.findall(text):
        if name == 'auto2':
            continue
        out.append((name, int(mean), int(half), [int(x) for x in seasons.split()], float(playoffs)))
    return out, float(base[1])


def draw(theme, t):
    data, base_playoffs = rows()
    plt.rcParams.update({'font.family': 'DejaVu Sans', 'font.size': 11})
    fig, ax = plt.subplots(figsize=(10, 5.4), dpi=200)
    fig.patch.set_facecolor(t['surface'])
    ax.set_facecolor(t['surface'])
    for side in ('top', 'right'):
        ax.spines[side].set_visible(False)
    for side in ('left', 'bottom'):
        ax.spines[side].set_color(t['grid'])
    ax.tick_params(colors=t['muted'], length=0)
    width = 0.8 / len(data)
    for k, ((name, mean, half, seasons, playoffs), color) in enumerate(zip(data, t['colors'])):
        xs = [i - 0.4 + width * (k + 0.5) for i in range(len(SEASONS))]
        ax.bar(xs, seasons, width=width * 0.92, color=color, linewidth=0,
               label=f'{LABELS[name]}: {mean:+d} ± {half}, playoffs {playoffs:.1f}%')
    ax.axhline(0, color=t['muted'], linewidth=1)
    ax.set_xticks(range(len(SEASONS)), SEASONS)
    ax.set_ylabel('points per season vs old settings', color=t['muted'])
    ax.set_ylim(0, 950)
    ax.yaxis.grid(True, color=t['grid'], linewidth=0.8)
    ax.set_axisbelow(True)
    legend = fig.legend(loc='lower center', frameon=False, fontsize=9, ncol=2, bbox_to_anchor=(0.5, 0.0))
    for text in legend.get_texts():
        text.set_color(t['text'])
    fig.text(0.02, 0.965, 'Autopilot settings in a simulated league: points per season by development season',
             color=t['text'], fontsize=14, fontweight='bold', va='top')
    fig.text(0.02, 0.9, '3,500 league runs on replayed 2019-20 to 2024-25 box scores, common random numbers.\nOld '
             f'settings: 2 rotating spots, +15 gain, 1 swap a day (playoffs {base_playoffs:.1f}%). Mean ± 95% t interval.',
             color=t['muted'], fontsize=10.5, va='top')
    fig.subplots_adjust(left=0.08, right=0.98, top=0.76, bottom=0.22)
    fig.savefig(OUT / f'autopilot-{theme}.png', facecolor=t['surface'])
    plt.close(fig)


for name, colors in THEMES.items():
    draw(name, colors)
print(sorted(p.name for p in OUT.glob('autopilot-*.png')))
