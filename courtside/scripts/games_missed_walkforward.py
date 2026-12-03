"""games-missed-walkforward-v1: one offline scoring pass of unchanged v2.1 over 2000-2022.

Method, bar and sensitivities are frozen in research/games-missed-walkforward/protocol.json.
Reads the wide history and the on-disk SportsDataverse boxes only; no network, no app database,
no model or runtime change. Refuses an existing output so the pass cannot be silently repeated.
"""
from collections import defaultdict
from datetime import date, timedelta
import argparse
import csv
import json
import math
from pathlib import Path
import random
import subprocess
import sys
import tempfile

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'backend'))
from courtside import games_missed as gm
from courtside.forecast_model import ACTIVE_LONG_PLAY

SEED = 20261112
TARGETS = range(2000, 2023)
TRAIN_SEASONS = 5
ERAS = {'E1': (2000, 2005), 'E2': (2006, 2012), 'E3': (2013, 2016), 'E4': (2017, 2022)}
ERA_WEIGHTS = {'E4': 4, 'E3': 3, 'E2': 2, 'E1': 1}
SENSITIVITIES = {'s1 E4 without 2020-2021': [2017, 2018, 2019, 2022],
                 's2 E2 without 2012': list(range(2006, 2012)),
                 's3 E4 without 2022': list(range(2017, 2022))}
POOL, TIERS, ROSTERS = 120, 8, 200
WINDOW_DAYS = 14
MIN_OBSERVED = 6
FPTS = ('points + rebounds + 2*assists + 4*steals + 4*blocks - 2*turnovers + 2*field_goals_made'
        ' - field_goals_attempted + free_throws_made - free_throws_attempted + three_point_field_goals_made')


def era(season):
    return next((name for name, (a, b) in ERAS.items() if a <= season <= b), None)


def brier(p, row):
    """Per-game Brier over the season's opportunities: (p - y)^2 + y(1 - y)."""
    y = row['played']/row['games']
    return (p-y)**2 + y*(1-y)


def window_status(days, played, start, windows, *, min_games=gm.MOSTLY_OUT, out=gm.MOSTLY_OUT):
    """Per 14-day window: None when fewer than min_games opportunities, else (mostly out, team).

    ``days`` maps each tenure date (ISO) to its team. Team is the window's most frequent one.
    """
    counts = [defaultdict(int) for _ in range(windows)]
    missed = [0]*windows
    for day, team in days.items():
        w = (date.fromisoformat(day)-start).days//WINDOW_DAYS
        if 0 <= w < windows:
            counts[w][team] += 1
            missed[w] += day not in played
    return [None if sum(c.values()) < min_games else
            (missed[w] >= out, max(sorted(c), key=c.get)) for w, c in enumerate(counts)]


def cluster_interval(values, *, draws=2000, seed=SEED):
    """Mean and percentile 95% interval, resampling whole clusters (first item of each pair)."""
    sums, counts = defaultdict(float), defaultdict(int)
    for key, v in values:
        sums[key] += v
        counts[key] += 1
    if not sums:
        return dict(n=0, clusters=0, mean=None, interval=None)
    keys = sorted(sums)
    s = np.array([sums[k] for k in keys])
    n = np.array([counts[k] for k in keys], dtype=float)
    c = np.random.default_rng(seed).multinomial(len(keys), [1/len(keys)]*len(keys), size=draws)
    boot = np.sort((c @ s)/(c @ n))
    return dict(n=int(n.sum()), clusters=len(keys), mean=float(s.sum()/n.sum()),
                interval=[float(boot[int(.025*draws)]), float(boot[int(.975*draws)-1])])


def duck_rows(sql):
    """Run DuckDB's CLI into a scratch CSV and yield tuples (the venv has no duckdb module)."""
    with tempfile.TemporaryDirectory() as tmp:
        out = Path(tmp)/'rows.csv'
        subprocess.run(['duckdb', '-no-agent', '-c', f"COPY ({sql}) TO '{out}' (HEADER false)"],
                       check=True, capture_output=True, text=True)
        with out.open() as f:
            yield from csv.reader(f)


def tenure(source):
    """Day-level tenure per (season, pid), mirroring scripts/games_missed_history.stitch.

    Kept separate so the frozen wide history is not rebuilt; main() asserts the played and
    games counts match it row for row.
    """
    path = str(source).replace("'", "''")
    players, teams = defaultdict(dict), defaultdict(set)
    for s, day, t, pid, mins in duck_rows(
            f"SELECT DISTINCT season,game_date,team_id,athlete_id,coalesce(minutes,0) FROM read_parquet('{path}/player_box_*@*.parquet',union_by_name=true) "
            "WHERE season_type=2 AND team_id BETWEEN 1 AND 30 AND athlete_id IS NOT NULL AND season<=2022"):
        s, t, pid = int(s), int(t), int(pid)
        teams[s, t].add(day)
        players[s, pid][t, day] = float(mins)
    result, previous = {}, set()
    for (s, pid), games in sorted(players.items()):
        ts = sorted({t for t, _ in games}, key=lambda t: min(d for team, d in games if team == t))
        spans = [(t, min(d for team, d in games if team == t), max(d for team, d in games if team == t)) for t in ts]
        if any(left[2] >= right[1] for left, right in zip(spans, spans[1:])):
            continue
        established = (s-1, pid) in previous
        bounds = [date.fromisoformat(a[2])+(date.fromisoformat(b[1])-date.fromisoformat(a[2]))//2
                  for a, b in zip(spans, spans[1:])]
        days = {}
        for i, (team, first, _) in enumerate(spans):
            for day in teams[s, team]:
                dt = date.fromisoformat(day)
                if (i and dt <= bounds[i-1]) or (i < len(bounds) and dt > bounds[i]):
                    continue
                if not established and i == 0 and day < first:
                    continue
                days[day] = team
        if days:
            played = {day for (_, day), m in games.items() if m > 0}
            result[s, pid] = (days, played)
            previous.add((s, pid))
    starts = defaultdict(lambda: '9999')
    ends = defaultdict(str)
    for (s, _), ds in teams.items():
        starts[s] = min(starts[s], min(ds))
        ends[s] = max(ends[s], max(ds))
    return result, {s: (date.fromisoformat(starts[s]), date.fromisoformat(ends[s])) for s in starts}


def fantasy_per_game(source):
    path = str(source).replace("'", "''")
    sql = (f"SELECT season, athlete_id, sum({FPTS}), count(*) FROM (SELECT DISTINCT game_id, season, athlete_id, "
           f"points, rebounds, assists, steals, blocks, turnovers, field_goals_made, field_goals_attempted, "
           f"free_throws_made, free_throws_attempted, three_point_field_goals_made FROM read_parquet('{path}/player_box_*@*.parquet',union_by_name=true) "
           f"WHERE season_type=2 AND team_id BETWEEN 1 AND 30 AND athlete_id IS NOT NULL AND season<=2021 AND coalesce(minutes,0)>0) GROUP BY 1,2")
    return {(int(s), int(pid)): (float(total)/int(n), int(n)) for s, pid, total, n in duck_rows(sql)}


def score(rows):
    """Q1 predictions: unchanged v2.1 per target on a trailing five-season train window."""
    scored, factors = [], {}
    for target in TARGETS:
        train = [r for r in rows if target-TRAIN_SEASONS <= r['season'] < target]
        pool = [r for r in train if gm.rotation(r)]
        league = sum(r['played'] for r in pool)/sum(r['games'] for r in pool)
        factors[target] = gm.clustering(train)
        for r in rows:
            if r['season'] != target:
                continue
            est = gm.estimate(train, r['pid'], target)
            if est is None:
                continue
            scored.append(dict(pid=r['pid'], name=r['name'], season=target, games=r['games'],
                               played=r['played'], y=r['played']/r['games'], model=est['share'],
                               league_mean=league, horizon_v1=ACTIVE_LONG_PLAY))
    return scored, factors


def skill(sample):
    out = dict(player_seasons=len(sample), players=len({r['pid'] for r in sample}))
    for metric, loss in (('mae', lambda p, r: abs(p-r['y'])), ('brier', brier)):
        out[metric] = {k: cluster_interval([(r['pid'], loss(r[k], r)) for r in sample])
                       for k in ('model', 'league_mean', 'horizon_v1')}
        out[metric+'_gap'] = {k: cluster_interval([(r['pid'], loss(r['model'], r)-loss(r[k], r)) for r in sample])
                              for k in ('league_mean', 'horizon_v1')}
    return out


def weighted_summary(scored, *, draws=2000):
    """Era-weighted (4:3:2:1, recent first) paired MAE gap; resamples players across all eras."""
    pids = sorted({r['pid'] for r in scored})
    index = {p: i for i, p in enumerate(pids)}
    c = np.random.default_rng(SEED).multinomial(len(pids), [1/len(pids)]*len(pids), size=draws)
    out = {}
    for base in ('league_mean', 'horizon_v1'):
        total, boot = 0., np.zeros(draws)
        for name, weight in ERA_WEIGHTS.items():
            s, n = np.zeros(len(pids)), np.zeros(len(pids))
            for r in scored:
                if era(r['season']) == name:
                    s[index[r['pid']]] += abs(r['model']-r['y'])-abs(r[base]-r['y'])
                    n[index[r['pid']]] += 1
            share = weight/sum(ERA_WEIGHTS.values())
            total += share*s.sum()/n.sum()
            boot += share*(c @ s)/(c @ n)
        boot.sort()
        out[base] = dict(mean=float(total), interval=[float(boot[int(.025*draws)]), float(boot[int(.975*draws)-1])])
    return out


def tails(scored):
    groups = defaultdict(list)
    by_season = defaultdict(list)
    for r in scored:
        by_season[r['season']].append(r)
    for season, sample in by_season.items():
        sample = sorted(sample, key=lambda r: (r['model'], r['pid']))
        dec, quint = math.ceil(len(sample)*.1), math.ceil(len(sample)*.2)
        for name, part in (('worst decile', sample[:dec]), ('worst quintile', sample[:quint]), ('rest', sample[quint:])):
            for r in part:
                groups[era(season), name].append(r)
                groups['all', name].append(r)
    return {f'{e}:{name}': dict(n=len(sample),
                                predicted=cluster_interval([(r['pid'], r['model']) for r in sample]),
                                realized=cluster_interval([(r['pid'], r['y']) for r in sample]),
                                bias=cluster_interval([(r['pid'], r['model']-r['y']) for r in sample]))
            for (e, name), sample in sorted(groups.items())}


def pileup(rows, scored, factors, days, bounds, fpg):
    """Q3: drafted cores, observed 2+ mostly out per 14-day window vs app and independence."""
    wide = {(r['season'], r['pid']): r for r in rows}
    shares = {(r['season'], r['pid']): r['model'] for r in scored}
    rng = random.Random(SEED)
    blocks, seasons, mismatch = [], {}, 0
    for target in TARGETS:
        start, end = bounds[target]
        windows = (end-start).days//WINDOW_DAYS+1
        ranked = sorted((pid for (s, pid), (_, n) in fpg.items() if s == target-1 and n >= 20),
                        key=lambda pid: (-fpg[target-1, pid][0], pid))
        pool, missing = [], 0
        for pid in ranked:
            if len(pool) == POOL:
                break
            if (target, pid) not in wide or (target, pid) not in days:
                missing += 1
                continue
            d, played = days[target, pid]
            if len(d) != wide[target, pid]['games'] or len(played & set(d)) != wide[target, pid]['played']:
                mismatch += 1
                missing += 1
                continue
            pool.append(pid)
        status = {pid: window_status(days[target, pid][0], days[target, pid][1], start, windows) for pid in pool}
        rate = {}
        for pid in pool:
            seen = [s for s in status[pid] if s is not None]
            rate[pid] = sum(s[0] for s in seen)/len(seen) if seen else None
        app = {pid: (gm.window_out(shares[target, pid], factors[target])
                     if (target, pid) in shares and factors[target] is not None else None) for pid in pool}
        tiers = [pool[i*len(pool)//TIERS:(i+1)*len(pool)//TIERS] for i in range(TIERS)]
        rosters = [[rng.choice(t) for t in tiers] for _ in range(ROSTERS)]
        dropped = 0
        for w in range(windows):
            obs = app_p = ind_p = n = 0.
            out_sum = app_sum = 0.
            unknown = present = 0
            for roster in rosters:
                seen = [pid for pid in roster if status[pid][w] is not None]
                if len(seen) < MIN_OBSERVED:
                    dropped += 1
                    continue
                outs = sum(status[pid][w][0] for pid in seen)
                known = [app[pid] for pid in seen if app[pid] is not None]
                obs += outs >= 2
                app_p += gm.at_least_two(known)
                ind_p += gm.at_least_two([rate[pid] for pid in seen])
                out_sum += outs
                app_sum += sum(known)
                unknown += len(seen)-len(known)
                present += len(seen)
                n += 1
            if n:
                blocks.append(dict(season=target, window=w, fifth=min(4, 5*w//windows), n=n, observed=obs,
                                   app=app_p, independent=ind_p, outs=out_sum, app_outs=app_sum,
                                   unknown=unknown, present=present))
        seasons[target] = dict(pool=len(pool), skipped_pool_candidates=missing, windows=windows,
                               dropped_roster_windows=dropped, factor=factors[target],
                               status=status, rate=rate, app=app)
    return blocks, seasons, mismatch


def block_rates(blocks, *, draws=2000):
    if not blocks:
        return None
    keys = ('observed', 'app', 'independent', 'outs', 'app_outs')
    m = np.array([[b[k] for k in keys] for b in blocks])
    n = np.array([b['n'] for b in blocks])
    c = np.random.default_rng(SEED).multinomial(len(blocks), [1/len(blocks)]*len(blocks), size=draws)
    point = m.sum(0)/n.sum()
    boot = (c @ m)/(c @ n)[:, None]
    diff = np.sort(boot[:, [0, 0]] - boot[:, [1, 2]], axis=0)
    lo, hi = int(.025*draws), int(.975*draws)-1
    srt = np.sort(boot, axis=0)
    out = {k: dict(rate=float(point[i]), interval=[float(srt[lo, i]), float(srt[hi, i])]) for i, k in enumerate(keys)}
    out['observed_minus_app'] = dict(mean=float(point[0]-point[1]), interval=[float(diff[lo, 0]), float(diff[hi, 0])])
    out['observed_minus_independent'] = dict(mean=float(point[0]-point[2]), interval=[float(diff[lo, 1]), float(diff[hi, 1])])
    out['roster_windows'] = int(n.sum())
    out['blocks'] = len(blocks)
    out['unknown_share_of_present'] = sum(b['unknown'] for b in blocks)/sum(b['present'] for b in blocks)
    return out


def lift(seasons, years, *, draws=1000):
    """Co-out lift: pairs both mostly out over the product of own-season rates; self-pairs excluded."""
    rng = np.random.default_rng(SEED)
    num = {k: np.zeros(draws+1) for k in ('same', 'different')}
    den = {k: np.zeros(draws+1) for k in ('same', 'different')}
    pairs = {'same': 0, 'different': 0}
    for year in years:
        s = seasons[year]
        pool = [pid for pid in s['rate'] if s['rate'][pid] is not None]
        if len(pool) < 2:
            continue
        c = np.vstack([np.ones(len(pool)), rng.multinomial(len(pool), [1/len(pool)]*len(pool), size=draws)])
        r = np.array([s['rate'][pid] for pid in pool])
        for w in range(s['windows']):
            obs = [i for i, pid in enumerate(pool) if s['status'][pid][w] is not None]
            if len(obs) < 2:
                continue
            idx = np.array(obs)
            x = np.array([float(s['status'][pool[i]][w][0]) for i in obs])
            team = [s['status'][pool[i]][w][1] for i in obs]
            cw, rw = c[:, idx], r[idx]
            def pair_sum(v, cols):
                return ((cw[:, cols] @ v[cols])**2 - (cw[:, cols]**2) @ (v[cols]**2))/2
            all_x, all_r = pair_sum(x, slice(None)), pair_sum(rw, slice(None))
            same_x, same_r = np.zeros(draws+1), np.zeros(draws+1)
            for t in set(team):
                cols = np.array([i for i, tt in enumerate(team) if tt == t])
                if len(cols) > 1:
                    same_x += pair_sum(x, cols)
                    same_r += pair_sum(rw, cols)
                    pairs['same'] += len(cols)*(len(cols)-1)//2
            pairs['different'] += len(obs)*(len(obs)-1)//2
            num['same'] += same_x
            den['same'] += same_r
            num['different'] += all_x-same_x
            den['different'] += all_r-same_r
    pairs['different'] -= pairs['same']
    out = {}
    for k in ('same', 'different'):
        with np.errstate(divide='ignore', invalid='ignore'):
            vals = num[k]/den[k]
        boot = np.sort(vals[1:][np.isfinite(vals[1:])])
        out[k] = dict(pair_windows=pairs[k], lift=float(vals[0]) if np.isfinite(vals[0]) else None,
                      interval=[float(boot[int(.025*len(boot))]), float(boot[int(.975*len(boot))-1])] if len(boot) else None)
    return out


def fifths(seasons, years):
    out = []
    for f in range(5):
        hits = seen = 0
        for year in years:
            s = seasons[year]
            for pid in s['status']:
                for w, st in enumerate(s['status'][pid]):
                    if st is not None and min(4, 5*w//s['windows']) == f:
                        seen += 1
                        hits += st[0]
        out.append(dict(fifth=f+1, player_windows=seen, mostly_out_rate=hits/seen if seen else None))
    return out


def main(source, wide_path, output):
    if output.exists():
        raise SystemExit('One pass: output already exists')
    rows = [r for r in json.loads(wide_path.read_text()) if r['season'] <= 2022]
    days, bounds = tenure(source)
    fpg = fantasy_per_game(source)
    wide_keys = {(r['season'], r['pid']): r for r in rows}
    consistency = dict(wide_rows=len(rows), rebuilt=len(days),
                       mismatched=sum(1 for k, r in wide_keys.items() if k not in days or
                                      (len(days[k][0]), len(days[k][1] & set(days[k][0]))) != (r['games'], r['played'])))
    scored, factors = score(rows)
    eras = {name: [r for r in scored if era(r['season']) == name] for name in ERAS}
    q1 = {name: skill(sample) for name, sample in eras.items()}
    q1['all'] = skill(scored)
    sens = {name: skill([r for r in scored if r['season'] in years]) for name, years in SENSITIVITIES.items()}
    per_season = {}
    for y in TARGETS:
        sample = [r for r in scored if r['season'] == y]
        per_season[y] = dict(n=len(sample), league_mean=sample[0]['league_mean'], clustering=factors[y],
                             mae={k: sum(abs(r[k]-r['y']) for r in sample)/len(sample)
                                  for k in ('model', 'league_mean', 'horizon_v1')})
    e4 = q1['E4']['mae_gap']
    others = [q1[e]['mae_gap'][b]['interval'][0] <= 0 for e in ('E1', 'E2', 'E3') for b in ('league_mean', 'horizon_v1')]
    bar = dict(e4_beats_both=all(e4[b]['interval'][1] < 0 for b in ('league_mean', 'horizon_v1')),
               no_other_era_worse=all(others))
    bar['evidence_for_promotion'] = bar['e4_beats_both'] and bar['no_other_era_worse']
    blocks, seasons, mismatch = pileup(rows, scored, factors, days, bounds, fpg)
    q3 = {name: block_rates([b for b in blocks if era(b['season']) == name]) for name in ERAS}
    q3['all'] = block_rates(blocks)
    q3.update({name: block_rates([b for b in blocks if b['season'] in years]) for name, years in SENSITIVITIES.items()})
    by_fifth = {name: block_rates([b for b in blocks if b['fifth'] == f]) for f, name in
                enumerate(('fifth 1', 'fifth 2', 'fifth 3', 'fifth 4', 'fifth 5'))}
    correlation = {name: lift(seasons, range(a, b+1)) for name, (a, b) in ERAS.items()}
    correlation['all'] = lift(seasons, TARGETS)
    correlation['s1 E4 without 2020-2021'] = lift(seasons, SENSITIVITIES['s1 E4 without 2020-2021'])
    calendar = {name: fifths(seasons, range(a, b+1)) for name, (a, b) in ERAS.items()}
    marginal = {name: dict(
        observed_rate=sum(sum(st[0] for st in s['status'][pid] if st) for y in range(a, b+1) for s in [seasons[y]] for pid in s['status']) /
        sum(sum(1 for st in s['status'][pid] if st) for y in range(a, b+1) for s in [seasons[y]] for pid in s['status']),
        app_mean_p=float(np.mean([p for y in range(a, b+1) for p in seasons[y]['app'].values() if p is not None])),
        app_unknown=sum(p is None for y in range(a, b+1) for p in seasons[y]['app'].values()),
        pool_players=sum(len(seasons[y]['app']) for y in range(a, b+1))) for name, (a, b) in ERAS.items()}
    result = dict(
        protocol='research/games-missed-walkforward/protocol.json', version=gm.VERSION,
        consistency=dict(consistency, pileup_pool_mismatches=mismatch),
        q1=q1, q1_sensitivities=sens, q1_per_season=per_season, era_weighted_mae_gap=weighted_summary(scored),
        bar=bar, q2=tails(scored),
        q3=dict(rates=q3, by_season_fifth=by_fifth, correlation=correlation, calendar_out_rate=calendar,
                marginals=marginal,
                seasons={y: {k: v for k, v in s.items() if k not in ('status', 'rate', 'app')} for y, s in seasons.items()}))
    with output.open('x') as f:
        json.dump(result, f, indent=1)
        f.write('\n')
    print(json.dumps(dict(bar=bar, consistency=result['consistency']), indent=1))


if __name__ == '__main__':
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--source', type=Path, default=Path.home()/'.local/share/courtside/nba-stats/dataverse')
    p.add_argument('--wide', type=Path, default=Path(__file__).resolve().parents[1]/'research/games-missed/wide-history.json')
    p.add_argument('--output', type=Path, required=True)
    a = p.parse_args()
    main(a.source, a.wide, a.output)
