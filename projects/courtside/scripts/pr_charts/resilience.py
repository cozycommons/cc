"""Chart for the public app PR: outcomes of the lineup resilience harness (tests/test_resilience_scenarios.py) before
and after the resilience change, from the counts in docs/resilience.md, and the harness as it stands now (TODAY is
the collected test count when this chart was drawn).

Run: uv run --no-project --with "matplotlib>=3.9,<4" python scripts/pr_charts/resilience.py OUTDIR
"""
import sys
from pathlib import Path

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt

OUT = Path(sys.argv[1])
OUT.mkdir(parents=True, exist_ok=True)
TODAY = 69
# label, passing, failing on behaviour, failing only on the harness clock
ROWS = [('before the change', 44, 11, 3), ('after the change', 58, 0, 0), ('harness today', TODAY, 0, 0)]
THEMES = {
    'light': dict(surface='#ffffff', text='#191919', muted='#666666', grid='#e6e6e6',
                  ok='#257de0', bad='#f47230', clock='#9c9c9c'),
    'dark': dict(surface='#0d1117', text='#efefef', muted='#9c9c9c', grid='#2a2f36',
                 ok='#338ced', bad='#e76624', clock='#6b6b6b'),
}


def draw(theme, t):
    plt.rcParams.update({'font.family': 'DejaVu Sans', 'font.size': 11})
    fig, ax = plt.subplots(figsize=(10, 3.9), dpi=200)
    fig.patch.set_facecolor(t['surface'])
    ax.set_facecolor(t['surface'])
    for side in ('top', 'right', 'left'):
        ax.spines[side].set_visible(False)
    ax.spines['bottom'].set_color(t['grid'])
    ax.tick_params(colors=t['muted'], length=0)
    ys = list(range(len(ROWS)))[::-1]
    for y, (label, ok, bad, clock) in zip(ys, ROWS):
        left = 0
        for n, color in ((ok, t['ok']), (bad, t['bad']), (clock, t['clock'])):
            if n:
                ax.barh(y, n, left=left, height=0.58, color=color, edgecolor=t['surface'], linewidth=1.5)
                ax.text(left + n / 2, y, str(n), ha='center', va='center', color='#ffffff', fontsize=10,
                        fontweight='bold')
                left += n
        ax.text(left + 0.8, y, f'{ok} of {ok + bad + clock} pass', va='center', color=t['muted'], fontsize=9.5)
    ax.set_yticks(ys, [r[0] for r in ROWS])
    for label in ax.get_yticklabels():
        label.set_color(t['text'])
    ax.set_xlim(0, TODAY + 12)
    ax.set_xlabel('scenarios', color=t['muted'])
    ax.xaxis.grid(True, color=t['grid'], linewidth=0.8)
    ax.set_axisbelow(True)
    handles = [plt.Rectangle((0, 0), 1, 1, color=t[k]) for k in ('ok', 'bad', 'clock')]
    legend = fig.legend(handles, ['pass', 'start lost, late or crashed',
                                  'failed only on the harness clock'],
                        loc='lower center', ncol=3, frameon=False, fontsize=9.5, bbox_to_anchor=(0.5, 0.0))
    for text in legend.get_texts():
        text.set_color(t['text'])
    fig.text(0.02, 0.965, 'Lineup resilience harness: scenarios passing before and after the change', color=t['text'],
             fontsize=14, fontweight='bold', va='top')
    fig.text(0.02, 0.88, 'Each scenario replays a day on the real job calendar against a fake ESPN: injury news, adds '
             'and ESPN errors\nat fixed minutes before a tip, every scheduled run executed; a pass is a filled start at tip or a page naming the fix.', color=t['muted'],
             fontsize=10.5, va='top')
    fig.subplots_adjust(left=0.18, right=0.98, top=0.72, bottom=0.27)
    fig.savefig(OUT / f'resilience-{theme}.png', facecolor=t['surface'])
    plt.close(fig)


for name, colors in THEMES.items():
    draw(name, colors)
print(sorted(p.name for p in OUT.glob('resilience-*.png')))
