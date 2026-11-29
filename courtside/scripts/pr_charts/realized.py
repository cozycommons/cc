"""Chart for the public realized-mean PR: next-game RMSE of ESPN's shrunk projection against the realized-mean
shrink, overall and by ESPN projection tier, from the rostered-realized-v1 results file.

Run: uv run --no-project --with "matplotlib>=3.9,<4" python scripts/pr_charts/realized.py OUTDIR
"""
import json
import sys
from pathlib import Path

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt

RESULTS = Path(__file__).resolve().parents[2] / 'research/autopilot_form/results-rostered-v1.json'
OUT = Path(sys.argv[1])
OUT.mkdir(parents=True, exist_ok=True)
THEMES = {
    'light': dict(surface='#ffffff', text='#191919', muted='#666666', grid='#e6e6e6', s1='#257de0', s2='#f47230'),
    'dark': dict(surface='#0d1117', text='#efefef', muted='#9c9c9c', grid='#2a2f36', s1='#338ced', s2='#e76624'),
}
TIERS = [('0-20', 'under 20'), ('20-30', '20-30'), ('30-40', '30-40'), ('40-999', '40+')]


def groups():
    d = json.loads(RESULTS.read_text())
    main = d['primary_C0_vs_B0']
    out = [('all', main['n'], main['rmse']['B0'], main['rmse']['C0'])]
    for key, label in TIERS:
        row = d['tiers'][key]['C0_vs_B0']
        out.append((label, row['n'], row['rmse']['B0'], row['rmse']['C0']))
    return out, main


def draw(theme, t):
    rows, main = groups()
    plt.rcParams.update({'font.family': 'DejaVu Sans', 'font.size': 11})
    fig, ax = plt.subplots(figsize=(10, 4.6), dpi=200)
    fig.patch.set_facecolor(t['surface'])
    ax.set_facecolor(t['surface'])
    for side in ('top', 'right'):
        ax.spines[side].set_visible(False)
    for side in ('left', 'bottom'):
        ax.spines[side].set_color(t['grid'])
    ax.tick_params(colors=t['muted'], length=0)
    for i, (label, n, before, after) in enumerate(rows):
        for dx, value, color in ((-0.17, before, t['s1']), (0.17, after, t['s2'])):
            ax.bar(i + dx, value, width=0.3, color=color, linewidth=0)
            ax.text(i + dx, value + 0.2, f'{value:.2f}', ha='center', va='bottom', color=t['text'], fontsize=9.5)
    ax.set_xticks(range(len(rows)), [f'{label}\n(n = {n})' for label, n, _, _ in rows])
    ax.set_xlabel('ESPN season projection, fantasy points per game', color=t['muted'])
    ax.set_ylim(0, 18.5)
    ax.set_ylabel('RMSE, next played game', color=t['muted'])
    ax.yaxis.grid(True, color=t['grid'], linewidth=0.8)
    ax.set_axisbelow(True)
    handles = [plt.Rectangle((0, 0), 1, 1, color=t['s1']), plt.Rectangle((0, 0), 1, 1, color=t['s2'])]
    legend = ax.legend(handles, ['ESPN projection x shared shrink', '(played sum + 10 x projection) / (n + 10)'],
                       loc='upper left', frameon=False, fontsize=9.5, ncol=2)
    for text in legend.get_texts():
        text.set_color(t['text'])
    lo, hi = main['ci95']
    fig.text(0.02, 0.96, 'Per-game forecast error: ESPN projection against a realized-mean shrink', color=t['text'],
             fontsize=14, fontweight='bold', va='top')
    fig.text(0.02, 0.89, f"{main['n']} rostered player-games, 171 players, 2026-27. Overall MSE difference "
             f"{main['mse_diff']:+.1f} [{lo:+.1f}, {hi:+.1f}] (player-cluster bootstrap).", color=t['muted'],
             fontsize=10.5, va='top')
    fig.subplots_adjust(left=0.08, right=0.98, top=0.8, bottom=0.19)
    fig.savefig(OUT / f'realized-rmse-{theme}.png', facecolor=t['surface'])
    plt.close(fig)


for name, colors in THEMES.items():
    draw(name, colors)
print(sorted(p.name for p in OUT.glob('realized-*.png')))
