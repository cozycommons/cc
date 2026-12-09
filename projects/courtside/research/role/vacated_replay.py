"""Registered single-pass historical replay for vacated-v1."""
import argparse
from bisect import bisect_left
from collections import Counter, defaultdict
from datetime import date
import json
from pathlib import Path
import random
from statistics import mean

from courtside import vacated
from research.backtest.run import require_committed
from research.role import returns
from research.role.run import Seasons, research_looks

PROTOCOL = Path(__file__).with_name('protocol-vacated.json')
ARMS = (*returns.ARMS, 'vacated')
SPLITS = ('box-history:2013-2025', 'box-form:2026')
WINDOW = 21


def finish(boxes, season, team, mate, day):
    key = season, mate
    at = bisect_left(boxes.game_days[key], day)
    if at < len(boxes.games[key]):
        first = boxes.games[key][at]
        if first['team'] == team and first['d'] <= day + 28:
            return first['d']
    return None


def score_episodes(boxes, seasons):
    counts = Counter()
    rows, state_drops, spots = [], defaultdict(list), []
    for season in seasons:
        team_boxes = defaultdict(lambda: defaultdict(dict))
        for (year, pid), played in boxes.games.items():
            if year == season:
                for g in played:
                    team_boxes[g['team']][g['d']][pid] = vacated.Box(str(pid), g['minutes'])

        for pid, day, team, mates, same in returns.episodes(boxes, season):
            counts['eligible'] += 1
            lines = boxes.before(season, pid, day)
            own = [(date.fromordinal(g['d']), g['minutes']) for g in lines if g['team'] == team]
            # Use the latest team as of the anchor when removing trades.
            positions = {}
            for mate in boxes.members[season, team]:
                history = boxes.before(season, mate, day)
                if history and history[-1]['team'] == team:
                    positions[mate] = frozenset(vacated.GROUP[p] for p in history[-1]['pos'])
            games = [vacated.Game(date.fromordinal(d), {p: r for p, r in rs.items() if p in positions})
                     for d, rs in team_boxes[team].items() if d < day]
            games.sort(key=lambda g: g.day)
            result = vacated.attribute(pid, own, games, positions, {}, {}, date.fromordinal(day))
            counts[result.state] += 1
            played = boxes.games[season, pid]
            if result.state == 'spot':
                later = [g for g in played if day <= g['d'] <= day + WINDOW][:2]
                if len(later) == 2 and all(g['team'] == team for g in later):
                    spots.append(min(g['minutes'] for g in later) <= result.baseline + 2)

            dates = {m: finish(boxes, season, team, m, day) for m in mates}
            if not all(dates.values()):
                counts['return_missing'] += 1
                continue
            targets = sorted(set(dates.values()))
            early = targets[0]
            windows = [[g for g in played if back <= g['d'] <= back + WINDOW][:5] for back in targets]
            before = [[g['minutes'] for g in played if back - WINDOW <= g['d'] < back][-3:] for back in targets]
            if any(len(w) != 5 for w in windows) or any(len(w) != 3 for w in before):
                counts['thin_windows'] += 1
                continue
            if any(g['team'] != team for g in played if early - WINDOW <= g['d'] <= windows[-1][-1]['d']):
                counts['changed_team'] += 1
                continue
            if result.baseline is None or result.recent_minutes is None:
                counts['unknown_minutes'] += 1
                continue
            source_dates = {}
            for s in result.sources:
                if s.basis == 'played':
                    source_dates[s.id] = vacated.End(s.return_date, 'played')
                elif back := finish(boxes, season, team, s.id, day):
                    source_dates[s.id] = vacated.End(date.fromordinal(back), 'played')
            end = vacated.majority_end(result.sources, source_dates).date
            cutoff = end.toordinal() if end else float('inf')
            if result.state == 'rotation':
                cutoff = float('inf')
            elif result.state == 'spot':
                cutoff = next((d for d in boxes.team_days[season, team] if d >= day), float('inf'))
            legacy = (early, max(dates[m] for m in same), min(dates[m] for m in same))
            post = result.baseline + (result.recent_minutes - result.baseline) * result.rotation_share
            actual = [mean(g['minutes'] for g in w) for w in windows]
            errors = [
                mean(abs(y - mean(result.baseline if g['d'] >= cut else result.recent_minutes for g in w))
                     for y, w in zip(actual, windows))
                for cut in legacy
            ]
            errors.append(mean(abs(y - mean(post if g['d'] >= cutoff else result.recent_minutes for g in w))
                               for y, w in zip(actual, windows)))
            rows.append((team, errors))
            named = early if result.state == 'rotation' else cutoff
            if result.state in ('rotation', 'borrowed') and named in targets:
                i = targets.index(named)
                state_drops[result.state].append(mean(before[i]) - actual[i])
    return counts, rows, state_drops, spots


def summarize(boxes, seasons):
    counts, rows, drops, spots = score_episodes(boxes, seasons)
    by_team = defaultdict(list)
    for team, errors in rows:
        by_team[team].append(errors[-1] - errors[0])
    clusters = [(sum(e), len(e)) for e in by_team.values()]
    rng = random.Random(1123)
    draws = []
    for _ in range(1999):
        sample = rng.choices(clusters, k=len(clusters))
        if sample:
            draws.append(sum(s for s, _ in sample) / sum(n for _, n in sample))
    draws.sort()
    ci = [draws[49], draws[1949]] if draws else None
    mae = {arm: mean(e[i] for _, e in rows) for i, arm in enumerate(ARMS)} if rows else {}
    return {'counts': dict(counts), 'scored': len(rows), 'teams': len(clusters), 'mae': mae,
            'vacated_gap': mae['vacated'] - mae['current'] if mae else None, '95_ci': ci,
            'primary_pass': bool(ci and ci[1] < 0),
            'rotation': {s: {'n': len(r), 'drop': mean(r)} for s, r in drops.items()},
            'rotation_pass': bool(drops['borrowed'] and drops['rotation'] and
                                  mean(drops['borrowed']) > mean(drops['rotation'])),
            'spot': {'n': len(spots), 'reverted': sum(spots), 'pass': bool(spots and mean(spots) > .5)}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=returns.asof.DEFAULT_ROOT)
    parser.add_argument('--reuse', action='store_true', required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    protocol = json.loads(PROTOCOL.read_text())
    if args.output.exists() or any(e['study'] == protocol['id'] for e in research_looks.entries()):
        raise SystemExit('The registered historical pass has already been opened.')
    commit = require_committed([PROTOCOL, Path(__file__), Path(vacated.__file__)])
    sha = returns.asof.sha256(PROTOCOL)
    files = returns.asof.source_files(args.root, returns.FIRST, returns.LAST)
    looks = [research_looks.record(protocol['id'], s, reused=True, note=f'protocol {sha[:12]}') for s in SPLITS]
    boxes = Seasons(returns.read(files))
    result = {'protocol_sha256': sha, 'commit': commit, 'looks': looks,
              'sources': {f.name: returns.asof.sha256(f) for f in files},
              'dev': summarize(boxes, range(returns.FIRST, returns.LAST)),
              'holdout': summarize(boxes, (returns.LAST,))}
    with args.output.open('x') as output:
        json.dump(result, output, indent=2, allow_nan=False)
        output.write('\n')


if __name__ == '__main__':
    main()
