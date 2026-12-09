"""pundit-inputs-decay-v1: how fast a take's minutes edge fades with age.

Pre-registered in research/pundit_inputs/protocol-decay.json; reuses pundit-inputs-v1's calls, cells and
controls from run.py unchanged.

  .venv/bin/python -m research.pundit_inputs.decay --dry
  .venv/bin/python -m research.pundit_inputs.decay --output research/pundit_inputs/results-decay-history-2026-11-22.json
"""
from __future__ import annotations

import argparse
from datetime import timedelta
import json
from pathlib import Path

from research.pundit_inputs import run  # sets the backend path
from courtside import research_looks  # noqa: E402

PROTOCOL = Path(__file__).with_name('protocol-decay.json')
STUDY = 'pundit-inputs-decay-v1'
BINS = ((0, 2), (2, 4), (4, 7), (7, 14))


def label(b):
    return f'{b[0]}-{b[1]}d'


def bin_outcome(games, at, b, rebase=False):
    """Change from L5 to the bin's played minutes; None when pre-ineligible or no played game in the bin.

    rebase: L5 and the cell come from lines known at the bin's start, not at publication."""
    lo, hi = at + timedelta(days=b[0]), at + timedelta(days=b[1])
    pre = run.pre_state(games, lo if rebase else at)
    if pre is None:
        return None
    inside = run.played([g for g in games if lo < g['tip'] <= hi])
    if not inside:
        return None
    return {'l5': pre['l5'], 'jump': pre['jump'], 'cell': run.cell(pre['l5'], pre['jump']),
            'minutes': sum(g['minutes'] for g in inside)/len(inside) - pre['l5']}


def grade(rows, lines, b, rebase=False):
    cache, out = {}, []
    for row in rows:
        own = bin_outcome(lines.get(row['pid'], []), row['at'], b, rebase)
        if own is None:
            continue
        if row['at'] not in cache:
            cache[row['at']] = {pid: o for pid, games in lines.items()
                                if (o := bin_outcome(games, row['at'], b, rebase))}
        controls = [c for pid, c in cache[row['at']].items() if pid != row['pid']]
        base, _ = run.expected(controls, own['cell'], 'minutes')
        if base is not None:
            out.append({**row, 'minutes': row['direction']*(own['minutes'] - base)})
    return out


def settled(rows, cutoff, days):
    return [r for r in rows if r['at'] + timedelta(days=days + 1) <= cutoff]


def curve(rows, lines, cutoff, fixed=False, rebase=False):
    longest = BINS[-1][1]
    result = {}
    for b in BINS:
        chosen = settled(rows, cutoff, longest if fixed else b[1])
        result[label(b)] = run.bootstrap(grade(chosen, lines, b, rebase), 'minutes')
    return result


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument('--db', type=Path)
    parser.add_argument('--dry', action='store_true')
    parser.add_argument('--output', type=Path)
    parser.add_argument('--rebase', action='store_true', help='amendment: baseline at each bin start')
    args = parser.parse_args(argv)
    db = args.db or Path.home()/'.local/share/courtside/courtside.sqlite3'
    rows, _, lines, cutoff = run.load(db)
    _, start, end = run.SPLITS['history']
    rows = [r for r in rows if start <= r['at'] < end]
    up = [r for r in rows if r['direction'] > 0]
    if args.dry:
        print(json.dumps({label(b): len(settled(up, cutoff, b[1])) for b in BINS}))
        return
    run.CODE.append(PROTOCOL)
    run.CODE.append(Path(__file__))
    head = run.require_committed()
    if args.rebase:
        stamp = research_looks.record(STUDY + ' rebased', 'pundit-inputs:2027-history', reused=True,
                                      note='Bins re-baselined at their start: does a stale take add to fresh box lines?')
        result = {'id': STUDY + ' rebased', 'commit': head, 'look': stamp, 'cutoff': cutoff.isoformat(),
                  'up_calls': curve(up, lines, cutoff, rebase=True),
                  'up_calls_fixed_set': curve(up, lines, cutoff, fixed=True, rebase=True),
                  'down_calls': curve([r for r in rows if r['direction'] < 0], lines, cutoff, rebase=True),
                  'by_group_up': {g: curve([r for r in up if g in r['groups']], lines, cutoff, rebase=True)
                                  for g in run.GROUPS}}
    else:
        stamp = research_looks.record(STUDY, 'pundit-inputs:2027-history', reused=True,
                                      note='Age bins on pundit-inputs-v1 calls after its 7-day look')
        result = {'id': STUDY, 'commit': head, 'look': stamp, 'cutoff': cutoff.isoformat(),
                  'up_calls': curve(up, lines, cutoff),
                  'up_calls_fixed_set': curve(up, lines, cutoff, fixed=True),
                  'down_calls': curve([r for r in rows if r['direction'] < 0], lines, cutoff),
                  'by_group_up': {g: curve([r for r in up if g in r['groups']], lines, cutoff) for g in run.GROUPS}}
    text = json.dumps(result, indent=2)
    if args.output:
        args.output.write_text(text + '\n')
    print(text)


if __name__ == '__main__':
    main()
