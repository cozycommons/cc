"""One fixed opponent/rest/blowout-context test, using existing read-only research tools."""
from __future__ import annotations

import argparse
from collections import defaultdict, deque
from datetime import date
import json
import signal
from pathlib import Path
import sys
import time

import numpy as np

from research.backtest import asof
from research.backtest.harness import clustered
from research.backtest.run import require_committed
from research.momentum.run import read

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT/'backend'))
from courtside import research_looks

PROTOCOL = Path(__file__).with_name('protocol.json')
VERSION = 'schedule-context-v1'


def mean(values):
    return sum(values)/len(values) if values else 0.


def build(rows: list[dict]) -> tuple[list[dict], list[dict]]:
    """Freeze a whole date before ingesting any of its outcomes."""
    by_day = defaultdict(lambda: defaultdict(lambda: defaultdict(dict)))
    for r in rows:
        by_day[r['d']][r['season'], r['game_id']][r['team']][r['pid']] = r
    teams, players = defaultdict(lambda: deque(maxlen=10)), defaultdict(lambda: deque(maxlen=10))
    roster, seen_weeks = {}, set()
    members = defaultdict(set)
    counts = [[0, 0] for _ in range(3)]
    total, blown = 0, 0
    panel, games = [], []
    for day, events in sorted(by_day.items()):
        updates = []
        for (season, event), sides in sorted(events.items()):
            if len(sides) != 2:
                continue
            a, b = sorted(sides)
            margins = {t: next((r['margin'] for r in rs.values() if r['margin'] is not None), None)
                       for t, rs in sides.items()}
            if any(m is None for m in margins.values()) or abs(margins[a]+margins[b]) > .01:
                continue
            global_p = (blown+4)/(total+20)
            valid = all(len(teams[season, t]) >= 5 for t in sides)
            gap = mean([r['margin'] for r in teams[season, a]]) - mean([r['margin'] for r in teams[season, b]])
            bucket = 0 if abs(gap) < 5 else 1 if abs(gap) < 10 else 2
            n, hit = counts[bucket]
            probability = (hit+20*global_p)/(n+20)
            outcome = int(abs(margins[a]) >= 20)
            if valid:
                games.append(dict(season=season, d=day, event=event, probability=probability,
                                  baseline=global_p, actual=outcome))
            for team, opponent in ((a, b), (b, a)):
                history = list(teams[season, team])
                other = list(teams[season, opponent])
                iso = date.fromordinal(day).isocalendar()
                week = season, team, iso.year, iso.week
                anchor = valid and week not in seen_weeks
                if anchor:
                    seen_weeks.add(week)
                for pid in sorted(members[season, team]):
                    current, last_played = roster[season, pid]
                    prior = list(players[season, team, pid])
                    if anchor and day-last_played <= 14 and sum(g['played'] for g in prior) >= 5:
                        minutes, points = mean([g['minutes'] for g in prior]), mean([g['fpts'] for g in prior])
                        recent, older = prior[-5:], prior[:-5]
                        start = mean([float(g['starter']) for g in prior])
                        play = mean([float(g['played']) for g in prior])
                        rate = sum(g['fpts'] for g in prior)/max(1, sum(g['minutes'] for g in prior))
                        close = [g['minutes'] for g in prior if abs(g['margin']) < 20]
                        big = [g['minutes'] for g in prior if abs(g['margin']) >= 20]
                        response = (mean(big)-mean(close))*len(big)/(len(big)+5)*len(close)/(len(close)+5) if close and big else 0.
                        base = [minutes/36, points/40,
                                (mean([g['minutes'] for g in recent])-mean([g['minutes'] for g in older]))/10 if older else 0.,
                                (mean([g['fpts'] for g in recent])-mean([g['fpts'] for g in older]))/10 if older else 0.,
                                play, start, rate/2]
                        own_rest, opp_rest = day-history[-1]['d'], day-other[-1]['d']
                        own_margin, opp_margin = mean([g['margin'] for g in history]), mean([g['margin'] for g in other])
                        context = [own_margin/10, opp_margin/10, (own_margin-opp_margin)/10,
                                   min(7, own_rest)/7, min(7, opp_rest)/7, float(own_rest == 1), float(opp_rest == 1),
                                   probability, probability*start, probability*minutes/36, probability*response/10]
                        actual = sides[team].get(pid)
                        panel.append(dict(pid=pid, d=day, season=season, event=event, team=team,
                            base=base, context=context, baseline_minutes=minutes, baseline_fpts=points,
                            starter=start >= .8, probability=probability, blowout=bool(outcome), final_margin=margins[team],
                            minutes=actual['minutes'] if actual and actual['played'] else 0.,
                            fpts=actual['fpts'] if actual and actual['played'] else 0.))
                updates.append((season, team, sides[team], margins[team]))
            # One game, one probability outcome; delay all updates until the entire date is frozen.
            updates.append(('risk', bucket, outcome))
        for update in updates:
            if update[0] == 'risk':
                _, bucket, outcome = update
                counts[bucket][0] += 1
                counts[bucket][1] += outcome
                total += 1
                blown += outcome
                continue
            season, team, actuals, margin = update
            teams[season, team].append(dict(d=day, margin=margin))
            eligible = set(members[season, team])
            for pid in eligible | set(actuals):
                actual = actuals.get(pid)
                played = bool(actual and actual['played'])
                players[season, team, pid].append(dict(played=played, margin=margin,
                    minutes=actual['minutes'] if played else 0., fpts=actual['fpts'] if played else 0.,
                    starter=bool(actual and actual['starter'])))
                if played:
                    previous = roster.get((season, pid))
                    if previous and previous[0] != team:
                        members[season, previous[0]].discard(pid)
                    members[season, team].add(pid)
                    roster[season, pid] = team, day
    return panel, games


def fit_predict(train, test, target, context):
    def design(rows):
        return np.asarray([r['base']+(r['context'] if context else []) for r in rows], dtype=float)
    x, z = design(train), design(test)
    center, scale = x.mean(axis=0), x.std(axis=0)
    scale[scale < 1e-8] = 1.
    x = np.column_stack([np.ones(len(x)), (x-center)/scale])
    z = np.column_stack([np.ones(len(z)), (z-center)/scale])
    y = np.asarray([r[target]-r['baseline_'+target] for r in train])
    penalty = np.eye(x.shape[1])*100
    penalty[0, 0] = 0
    weights = np.linalg.solve(x.T@x+penalty, x.T@y)
    return np.clip(np.asarray([r['baseline_'+target] for r in test])+z@weights, 0, 48 if target == 'minutes' else np.inf)


def walk(panel):
    scored = []
    for season in range(2016, 2027):
        train = [r for r in panel if r['season'] < season]
        test = [r for r in panel if r['season'] == season]
        if len(train) < 100 or not test:
            continue
        predictions = {(target, context): fit_predict(train, test, target, context)
                       for target in ('minutes', 'fpts') for context in (False, True)}
        for i, r in enumerate(test):
            scored.append({**{k:v for k,v in r.items() if k not in ('base', 'context')},
                **{f'{target}_{"context" if context else "control"}': float(values[i])
                   for (target, context), values in predictions.items()}})
    return scored


def summarize(rows):
    result = {'rows': len(rows)}
    for target in ('minutes', 'fpts'):
        baseline = [abs(r[target+'_control']-r[target]) for r in rows]
        candidate = [abs(r[target+'_context']-r[target]) for r in rows]
        result[target] = dict(control_mae=mean(baseline), context_mae=mean(candidate),
            delta=clustered(np.asarray(candidate)-baseline, [r['pid'] for r in rows], [r['d'] for r in rows])) if rows else None
    return result


def score(panel, games):
    rows = walk(panel)
    gate = [r for r in rows if 2020 <= r['season'] <= 2025]
    holdout = [r for r in rows if r['season'] == 2026]
    summary = summarize(gate)
    exposed = summarize(holdout)
    risk = [r for r in games if 2020 <= r['season'] <= 2025]
    brier = clustered([(r['probability']-r['actual'])**2-(r['baseline']-r['actual'])**2 for r in risk],
                      None, [r['d'] for r in risk])
    checks = {t: bool(summary[t] and summary[t]['delta']['ci'][1] is not None
                     and summary[t]['delta']['ci'][1] < 0 and summary[t]['delta']['mean'] <= -bar
                     and exposed[t] and exposed[t]['delta']['mean'] < 0)
              for t, bar in (('fpts', .25), ('minutes', .15))}
    checks['risk'] = brier['ci'][1] is not None and brier['ci'][1] < 0
    return dict(gate=summary, exposed_2026=exposed, risk_brier_delta=brier, checks=checks,
        passed=all(checks.values()), promotion='none: reused historical proxy; no live consumer',
        descriptive_minutes={f'{role}: {state}': dict(rows=len(group), minutes=mean([r['minutes'] for r in group]),
            fpts=mean([r['fpts'] for r in group]))
            for role, starter in [('starter', True), ('bench or mixed', False)]
            for state, condition in [('close', lambda r:not r['blowout']),
                ('blowout win', lambda r:r['final_margin'] >= 20), ('blowout loss', lambda r:r['final_margin'] <= -20)]
            for group in [[r for r in gate if r['starter'] == starter and condition(r)]]},
        seasons={str(s): summarize([r for r in rows if r['season'] == s]) for s in range(2016, 2027)},
        slices={name:summarize([r for r in gate if predicate(r)]) for name,predicate in
                [('high risk', lambda r:r['probability'] >= .25), ('starter', lambda r:r['starter']),
                 ('bench or mixed', lambda r:not r['starter'])]}), rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--reuse', action='store_true', required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--private-rows', type=Path, required=True)
    args = parser.parse_args()
    if args.output.exists() or args.private_rows.exists():
        parser.error('one pass: outputs already exist')
    if args.private_rows.resolve().is_relative_to(ROOT):
        parser.error('row output must stay outside the repository')
    sha = require_committed([PROTOCOL, Path(__file__)])
    if any(entry['study'] == VERSION for entry in research_looks.entries()):
        parser.error('this candidate has spent its scoring pass; a new variant needs a new protocol')
    looks = [research_looks.record(VERSION, split, reused=True, note='Fixed opponent/rest/blowout candidate; one scoring pass')
             for split in ('box-history:2013-2025', 'box-form:2026')]
    signal.alarm(20*60)
    started = time.monotonic()
    files = asof.source_files(asof.DEFAULT_ROOT, 2013, 2026)
    panel, games = build(read(files))
    report, rows = score(panel, games)
    report.update(version=VERSION, protocol=json.loads(PROTOCOL.read_text()), code_sha=sha, looks=looks,
                  elapsed_seconds=round(time.monotonic()-started, 2), source_files=[p.name for p in files])
    args.private_rows.parent.mkdir(parents=True, exist_ok=True)
    args.private_rows.write_text(json.dumps(rows))
    args.private_rows.chmod(0o600)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2)+'\n')
    print(json.dumps({k:report[k] for k in ('gate','exposed_2026','risk_brier_delta','checks','passed','elapsed_seconds')}, indent=2))


if __name__ == '__main__':
    main()
