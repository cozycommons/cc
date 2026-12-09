"""Explicit offline synthetic 2025 league experiment; no live consumers.

Run with ``python -m courtside.season_replay --out /private/new-directory``.
No account, store constructor, runtime parameter loader or network is used.
The format file is a separately retained, sanitized read of league settings.
"""
import argparse
import copy
import hashlib
import json
import math
import random
import statistics
import subprocess
from datetime import date, timedelta
from pathlib import Path
from unittest.mock import patch

from espn.lineup import _match_scheduled, _starting_instances
from . import season, season_backtest as history, season_v2 as shadow
from .season_coverage import outside_git

LABEL = 'synthetic 2025 league'
SEED = 20251103
TRAIN_PRIOR_DAYS = 28
ARMS = ('v1', 'v2', 'v2_without_replacement')
SPEC = {
    'label': LABEL, 'version': 2, 'seed': SEED, 'draft_orders': 5,
    'draft': '2024 total scored points descending; ID tie break; snake; healthy capacity excludes IR',
    'universe': '2024 scored players with retained 2024 eligibility; no 2025 outcome membership filter',
    'prior': 'finished 2024 played-game actual mean; no ESPN preseason projections',
    'training': 'first 28 days of 2024 as frozen prior; later 2024 games as disjoint form history',
    'E1': 'all-to-date only, horizon-specific training selection; one shared mean table per horizon/cutoff',
    'E2': 'expanding earlier completed 2024 one-week outcomes select residual means',
    'strength': '2024 ROS residual variance minus mean E2 game variance/n; floor zero; assumption',
    'availability': '2024 bracketed D1 estimate for current and future weeks; transfer is an assumption, not medical evidence',
    'statuses': 'all ACTIVE at every cutoff; the live shadow OUT rule is implemented but untested',
    'eligibility': 'retained 2024 eligibility: synthetic static rule, not historical evidence',
    'teams': 'last observed played team strictly before decision, initially last 2024 team',
    'truth': 'fixed drafted rosters; daily pre-day ROS E1 priorities and legal matching; absent starter zero only with complete box',
    'replacement': 'v2 rank8–12 term as designed; outcomes contain no transactions; upward-bias mismatch explicit',
    'replacement_pool': 'undrafted players with at least 20 scored 2024 games; minimum frozen before evaluation',
    'arms': list(ARMS), 'v1': 'projection-mode season-v1 weekly noise and season-shared team strength, shared E1 means',
    'calendar': 'season.py matchup_calendar; opener partial week unscored; Monday cutoffs; no merged All-Star weeks',
    'horizons': '1w, complete 4w, ROS remaining regular-season wins; full playoff bracket forecast retained',
    'metrics': ['win_brier', 'expected_wins_mae', 'team_week_points_mae', 'ros_80_coverage'],
    'bootstrap': '2000 paired moving four-cutoff-week blocks; identical indices across all five orders; descriptive ROS dependence',
    'interval': '90% percentile of v2 minus v1; negative error differences favor v2',
    'missing': 'unknown selected points, incomplete boxes or ambiguous player-days void team-week and paired matchup for every arm; horizon wins require all weeks',
    'no_prior': 'not drafted or in replacement pool; no rookie imputation',
    'promotion_credit': False,
}


def labeled(**values):
    return {'label': LABEL, **values}


def round_robin(count, weeks):
    if count < 2 or count % 2:
        raise ValueError('An even team count is required')
    ring = list(range(count))
    rounds = []
    for _ in range(count - 1):
        rounds.append(list(zip(ring[:count//2], reversed(ring[count//2:]))))
        ring = [ring[0], ring[-1], *ring[1:-1]]
    return {w: rounds[(w-1) % len(rounds)] for w in range(1, weeks+1)}


def snake_draft(ranked, count, size, order):
    if sorted(order) != list(range(count)) or len(ranked) < count*size:
        raise ValueError('Incomplete draft order or player pool')
    rosters = [[] for _ in order]
    for pick, pid in enumerate(ranked[:count*size]):
        turn, seat = divmod(pick, count)
        rosters[order[seat if turn % 2 == 0 else count-1-seat]].append(pid)
    return rosters


def before_feature(games, prior, cutoff, *, floor=0):
    before = [r for r in games if floor < r['period'] < cutoff]
    return {'prior': prior, 'n': len(before),
            'trailing': statistics.mean(r['points'] for r in before) if before else None}


def fit_2024(data):
    """Refit without a 2023 source or any 2025 training outcomes.

    Early 2024 prior and later form samples are disjoint. Their smaller prior
    sample is an explicit transfer limitation when applied to full-2024 priors.
    """
    groups = history.indexed(data['rows'])
    early = {pid: statistics.mean(r['points'] for r in rows if r['period'] <= TRAIN_PRIOR_DAYS)
             for pid, rows in groups.items() if any(r['period'] <= TRAIN_PRIOR_DAYS for r in rows)}
    candidates = {}
    for horizon, length in history.HORIZONS.items():
        rows = []
        for cutoff in history.cutoffs(data):
            if cutoff <= TRAIN_PRIOR_DAYS:
                continue
            end = cutoff+length if length else math.inf
            for pid in early:
                games = groups[pid]
                outcomes = [r for r in games if cutoff <= r['period'] < end]
                if not outcomes:
                    continue
                feature = before_feature(games, early[pid], cutoff, floor=TRAIN_PRIOR_DAYS)
                prior_games = [r for r in games if r['period'] < cutoff]
                if not prior_games or any(r['team'] != prior_games[-1]['team'] for r in outcomes):
                    continue
                rows.append({'player': pid, 'cutoff': cutoff, 'end': end,
                             'feature': feature, 'actual': statistics.mean(r['points'] for r in outcomes),
                             'games': len(outcomes), 'outcomes': outcomes})
        candidates[horizon] = rows
    form = {h: history.choose({None: rows}) for h, rows in candidates.items()}
    if not all(form.values()):
        raise ValueError('Insufficient 2024 E1 training')
    residuals = []
    for cutoff in history.cutoffs(data):
        selected = history.choose({None: [r for r in candidates['1w'] if r['end'] <= cutoff]})
        if selected is None:
            continue
        for row in candidates['1w']:
            if row['cutoff'] == cutoff:
                mean = history.estimate(row['feature'], selected['k'])
                residuals.extend({**r, 'cutoff': cutoff, 'mean': mean, 'residual': r['points']-mean}
                                 for r in row['outcomes'])
    noise = history.fit_noise(residuals)
    if noise is None:
        raise ValueError('Insufficient 2024 E2 training')
    errors, shares = [], []
    for row in candidates['ROS']:
        mean = history.estimate(row['feature'], form['ROS']['k'])
        errors.append(mean-row['actual'])
        shares.append((noise['sd_scale']*max(1., abs(mean))**noise['sd_power'])**2/row['games'])
    strength_variance = max(0., statistics.variance(errors)-statistics.mean(shares))
    absence = history.absence_diagnostic(data, resamples=20)
    if absence['status'] != 'pass':
        raise ValueError('Insufficient 2024 availability diagnostic')
    rho = noise.get('within_player_week_correlation')
    rho = 0. if rho is None else rho
    if not 0 <= rho <= 1:
        raise ValueError('2024 E2 correlation outside supported covariance law')
    return labeled(form=form, noise=noise, correlation=rho,
                   absence=absence['per_game_rate']['estimate'], strength_sd=math.sqrt(strength_variance),
                   strength_label='2024 MoM assumption; not identified latent strength',
                   strength_basis='Disjoint early prior / later form history; overlapping training ROS errors; E2 variance/n approximation',
                   training_season=2024, heldout_opened=False, sources=[data['source']],
                   residual_count=len(residuals), availability_label=history.ABSENCE_LABEL)


class World:
    def __init__(self, prior, target, counts, parameters):
        self.prior_data, self.target = prior, target
        self.prior = history.prior_means(prior)
        self.groups = history.indexed(target['rows'])
        self.prior_groups = history.indexed(prior['rows'])
        self.counts, self.parameters = counts, parameters
        self.slots = _starting_instances(counts)
        self.boxes = {(team, period): complete for team, games in target['team_games'].items()
                      for period, _, complete in games}
        self.actual = {(r['player'], r['period']): r for r in target['rows']}
        self.unknown = {(r['player'], r['period']) for r in target.get('coverage', {}).get('completeness_only_rows', [])}
        self.unknown.update(tuple(r) for r in target['ambiguous'])
        self.ranked = sorted((pid for pid in self.prior if prior['slots'].get(str(pid))),
                             key=lambda pid: (-sum(r['points'] for r in self.prior_groups[pid]), pid))

    def player(self, pid, cutoff, horizon):
        games = self.groups.get(pid, [])
        feature = before_feature(games, self.prior[pid]['mean'], cutoff)
        before = [r for r in games if r['period'] < cutoff]
        team = before[-1]['team'] if before else self.prior_groups[pid][-1]['team']
        return {'id': pid, 'prior': feature['prior'], 'actual_to_date': feature['trailing'],
                'games_played': feature['n'] or None, 'mean': history.estimate(feature, self.parameters['form'][horizon]['k']),
                'pro_team': team, 'eligible': self.prior_data['slots'][str(pid)], 'slot': 12,
                'injury': 'ACTIVE', 'form': 'on' if feature['n'] else 'off: prior only', 'name': str(pid)}

    def selected(self, players, period):
        scheduled = [p for p in players if (p['pro_team'], period) in self.boxes]
        scheduled.sort(key=lambda p: (-p['mean'], p['id']))
        assignments = _match_scheduled([{'player_id': p['id'], 'eligible_slots': p['eligible']}
                                        for p in scheduled], self.slots)
        return [p for p in scheduled if p['id'] in assignments]

    def truth(self, rosters, calendar):
        result, audit = [], []
        for week in calendar:
            totals = [0.]*len(rosters)
            valid = [True]*len(rosters)
            for period in range(self.period(week['start']), self.period(week['end'])+1):
                for side, roster in enumerate(rosters):
                    players = [self.player(pid, period, 'ROS') for pid in roster]
                    for p in self.selected(players, period):
                        key = p['id'], period
                        row = self.actual.get(key)
                        if key in self.unknown or (not row and not self.boxes.get((p['pro_team'], period))):
                            valid[side] = False
                            audit.append({'week': week['week'], 'team': side, 'player': p['id'], 'period': period})
                        else:
                            totals[side] += row['points'] if row else 0.
            result.append([v if ok else None for v, ok in zip(totals, valid)])
        return result, audit

    def period(self, day):
        return (date.fromisoformat(day)-date.fromisoformat(self.target['opener'])).days+1

    def inputs(self, rosters, cutoff, horizon, schedule):
        teams = [{'id': side+1, 'name': f'Synthetic team {side+1}',
                  'record': {'wins': 0, 'losses': 0, 'ties': 0, 'pointsFor': 0.},
                  'players': [self.player(pid, cutoff, horizon) for pid in roster]}
                 for side, roster in enumerate(rosters)]
        drafted = {pid for roster in rosters for pid in roster}
        pool = []
        for pid in self.ranked:
            if pid not in drafted and self.prior[pid]['n'] >= 20:
                p = self.player(pid, cutoff, horizon)
                pool.append({'id': pid, 'status': 'FREEAGENT', 'injury': 'ACTIVE',
                             'projection': p['mean'], 'eligible': p['eligible']})
        shared = [{k: p[k] for k in ('id', 'prior', 'actual_to_date', 'games_played', 'mean')}
                  for t in teams for p in t['players']]
        # Both score structures consume the exact mean table; form is disabled
        # inside the shadow after freezing the shared E1 means as its priors.
        for team in teams:
            for p in team['players']:
                p['prior'] = p['mean']
        return {'rosters': teams, 'slot_counts': self.counts, 'schedule': schedule,
                'used_matchup': {str(t['id']): 0 for t in teams},
                'pool': {'pool': pool, 'captured_at': f'pre-period-{cutoff}',
                         'sha256': history.digest(pool), 'coverage': 'synthetic complete undrafted prior universe'}}, shared


def v1_scores(world, inputs, calendar, current, trials, seed):
    """The v1 projection-mode noise law with identical frozen player means."""
    rng = random.Random(seed)
    team_count = len(inputs['rosters'])
    strengths = [[max(.2, rng.gauss(1., season.STRENGTH_SD)) for _ in range(trials)]
                 for _ in range(team_count)]
    draws = [[[0.]*trials for _ in range(team_count)] for _ in calendar]
    for w, window in enumerate(calendar, 1):
        if w < current:
            continue
        for side, team in enumerate(inputs['rosters']):
            mean = sum(sum(p['mean'] for p in world.selected(team['players'], period))
                       for period in range(world.period(window['start']), world.period(window['end'])+1))
            draws[w-1][side] = [rng.gauss(mean*s, abs(mean)*season.WEEKLY_NOISE) for s in strengths[side]]
    return draws


def v2_scores(inputs, parameters, calendar, current, *, trials, seed, horizon, stop_week):
    """Scope the research-only availability law to this isolated calculation.

    The live helper otherwise uses a post-2025 ACTIVE probability for the first
    forecast week. Every other availability input is the live shadow's shared
    rule and its central later OUT value. Restore the process-local object even on
    failure; no source, live process or runtime parameter file changes. Historical
    statuses are unavailable, so only the predeclared all-ACTIVE scenario is supported.
    """
    if any(p['injury'] != 'ACTIVE' for t in inputs['rosters'] for p in t['players']):
        raise ValueError('Only all-ACTIVE synthetic status inputs are supported')
    current_play = {**shadow.assumptions.SEASON_V2_CURRENT_PLAY, 'ACTIVE': 1-parameters['absence']}
    with patch.object(shadow.assumptions, 'SEASON_V2_CURRENT_PLAY', current_play):
        return shadow.simulate_scores(inputs, parameters, calendar, current, calendar[current-1]['start'],
                                      trials=trials, seed=seed, absence=parameters['absence'],
                                      out_later=current_play['OUT_later'], form=False, horizon=horizon,
                                      stop_week=stop_week)


def mean(values):
    return statistics.mean(values) if values else None


def score_horizon(draws, actual, pairs, start, stop, *, coverage=False):
    trials = len(draws[0][0])
    n = len(actual[0])
    errors, briers = [], []
    win_samples = [[0.]*trials for _ in range(n)]
    true_wins = [0.]*n
    valid_wins = [True]*n
    for week in range(start, stop+1):
        for side in range(n):
            if actual[week-1][side] is not None:
                errors.append(abs(mean(draws[week-1][side])-actual[week-1][side]))
        for a, b in pairs[week]:
            x, y = actual[week-1][a], actual[week-1][b]
            if x is None or y is None:
                valid_wins[a] = valid_wins[b] = False
                continue
            outcome = .5 if x == y else float(x > y)
            samples = [.5 if u == v else float(u > v) for u, v in zip(draws[week-1][a], draws[week-1][b])]
            briers.append((mean(samples)-outcome)**2)
            true_wins[a] += outcome
            true_wins[b] += 1-outcome
            win_samples[a] = [u+v for u, v in zip(win_samples[a], samples)]
            win_samples[b] = [u+1-v for u, v in zip(win_samples[b], samples)]
    wins_mae, covered = [], []
    for side in range(n):
        if not valid_wins[side]:
            continue
        wins_mae.append(abs(mean(win_samples[side])-true_wins[side]))
        if coverage:
            ordered = sorted(win_samples[side])
            covered.append(float(ordered[int(.1*trials)] <= true_wins[side] <= ordered[min(trials-1, int(.9*trials))]))
    return {'win_brier': [sum(briers), len(briers)], 'expected_wins_mae': [sum(wins_mae), len(wins_mae)],
            'team_week_points_mae': [sum(errors), len(errors)], 'ros_80_coverage': [sum(covered), len(covered)]}


def aggregate(rows, indices=None):
    selected = rows if indices is None else [rows[i] for i in indices]
    values = {}
    for metric in SPEC['metrics']:
        numerator = sum(r[metric][0] for r in selected)
        denominator = sum(r[metric][1] for r in selected)
        values[metric] = numerator/denominator if denominator else None
    return values


def paired_report(rows_by_arm, resamples=2000, seed=SEED):
    """Resample cutoff blocks, never treat orders or repeated teams as independent."""
    arms = list(rows_by_arm)
    lengths = {len(rows) for rows in rows_by_arm.values()}
    if len(lengths) != 1 or not next(iter(lengths)):
        raise ValueError('Paired nonempty cutoff rows required')
    n = next(iter(lengths))
    estimates = {arm: aggregate(rows) for arm, rows in rows_by_arm.items()}
    rng = random.Random(seed)
    deltas = {arm: {m: [] for m in SPEC['metrics']} for arm in arms if arm != 'v1'}
    block = min(4, n)
    for _ in range(resamples):
        indices = []
        while len(indices) < n:
            first = rng.randrange(n-block+1)
            indices.extend(range(first, first+block))
        indices = indices[:n]
        scores = {arm: aggregate(rows, indices) for arm, rows in rows_by_arm.items()}
        for arm in deltas:
            for metric in SPEC['metrics']:
                if scores[arm][metric] is not None:
                    deltas[arm][metric].append(scores[arm][metric]-scores['v1'][metric])
    differences = {}
    for arm, metrics in deltas.items():
        differences[arm] = {}
        for metric, samples in metrics.items():
            differences[arm][metric] = {
                'estimate': estimates[arm][metric]-estimates['v1'][metric] if samples else None,
                'week_block_90': [history.quantile(sorted(samples), q) for q in (.05, .95)] if samples else None}
    return labeled(scores=estimates, differences_vs_v1=differences, cutoff_count=n,
                   counts={m: sum(r[m][1] for r in rows_by_arm['v1']) for m in SPEC['metrics']},
                   bootstrap='paired moving 4-week blocks, shared across draft orders; ROS descriptive')


def permute(draws, order):
    inverse = [order.index(i) for i in range(len(order))]
    return [[week[i] for i in inverse] for week in draws]


def run(root, output, format_path, *, trials=2000, resamples=2000):
    root, output, format_path = Path(root), Path(output), Path(format_path)
    outside_git(output)
    output.mkdir(mode=0o700)
    fmt = json.loads(format_path.read_bytes())
    counts = {int(k): v for k, v in fmt['slot_counts'].items()}
    rules, count = fmt['rules'], fmt['team_count']
    size = len(_starting_instances(counts))+counts.get(12, 0)
    orders = [list(range(count))]
    rng = random.Random(SEED)
    while len(orders) < 5:
        order = rng.sample(range(count), count)
        if order not in orders:
            orders.append(order)
    spec = labeled(**{k: v for k, v in SPEC.items() if k != 'label'}, trials=trials,
                   resamples=resamples, format=fmt, orders=orders)
    history.private_write(output/'spec.json', spec)
    history.private_write(output/'reservation.json', labeled(spec_sha256=history.digest(spec), at=history.stamp(),
                                                           purpose='Freeze before any performance evaluation; prior inventory inspected coverage only'))
    inputs = root/'research/season-v2-inputs'
    prior = history.load_season(inputs/'espn-2024-player-response.json', 2024, fmt['scoring'], calendar_dir=inputs)
    if not history.usable(prior):
        raise ValueError('2024 coverage gate failed under requested scoring')
    parameters = fit_2024(prior)
    history.private_write(output/'parameters-2024.json', parameters)
    target = history.load_season(inputs/'espn-2025-player-response.json', 2025, fmt['scoring'], calendar_dir=inputs,
                                 coverage_summaries=root/'research/season-v2-coverage-patch-2026-11-02')
    if not history.usable(target) or target['coverage']['supplemental_scoring']['status'] != 'pass':
        raise ValueError('2025 coverage/scoring overlay gate failed')
    world = World(prior, target, counts, parameters)
    rosters = snake_draft(world.ranked, count, size, orders[0])
    windows = season.matchup_calendar(date.fromisoformat(target['opener']), rules['regular'], rules['length'], rules['playoffs'])
    calendar = [{'week': w, 'start': a.isoformat(), 'end': b.isoformat()} for w, (a, b) in enumerate(windows, 1)]
    schedule = {'days': {(date.fromisoformat(calendar[0]['start'])+timedelta(days=i)).isoformat(): []
                         for i in range((date.fromisoformat(calendar[-1]['end'])-date.fromisoformat(calendar[0]['start'])).days+1)}}
    for team, games in target['team_games'].items():
        for period, _, _ in games:
            day = (date.fromisoformat(target['opener'])+timedelta(days=period-1)).isoformat()
            if day in schedule['days']:
                schedule['days'][day].append(team)
    pairs = round_robin(count, rules['regular'])
    actual, unknown = world.truth(rosters, calendar)
    history.private_write(output/'league.json', labeled(format=fmt, draft_orders=orders, base_rosters=rosters,
                                                       calendar=calendar, pairings=pairs, actual_points=actual, unknown=unknown))
    if any(v is None for week in actual[:rules['regular']] for v in week):
        raise ValueError('Unknown regular-season truth prevents complete observed playoff seeding; stop before forecasts')
    dependencies = [Path(__file__), Path(history.__file__), Path(shadow.__file__), Path(season.__file__),
                    Path(shadow.assumptions.__file__), Path(__file__).parents[1]/'espn/lineup.py',
                    Path(__file__).with_name('season_coverage.py')]
    commit = subprocess.run(['git', 'rev-parse', 'HEAD'], capture_output=True, text=True, check=True).stdout.strip()
    history.private_write(output/'provenance.json', labeled(sources=[prior['source'], target['source']],
                                                           tests={'2024': prior['tests'], '2025': target['tests']},
                                                           git_commit=commit,
                                                           module_sha256={str(p): hashlib.sha256(p.read_bytes()).hexdigest() for p in dependencies},
                                                           format_sha256=hashlib.sha256(format_path.read_bytes()).hexdigest(),
                                                           no_heldout_read=True, no_2025_fitted_values_read=True))
    all_rows = {h: {i: {arm: [] for arm in ARMS} for i in range(5)} for h in history.HORIZONS}
    for current in range(2, rules['regular']+1):
        cutoff = world.period(calendar[current-1]['start'])
        if cutoff not in history.cutoffs(target):
            raise ValueError('Non-Monday cutoff')
        for h, length in (('1w', 1), ('4w', 4), ('ROS', rules['regular']-current+1)):
            stop = current+length-1
            if stop > rules['regular']:
                continue
            frozen, shared = world.inputs(rosters, cutoff, h, schedule)
            seed = SEED+current*100
            v1 = v1_scores(world, frozen, calendar, current, trials, seed)
            # Separate arms share the same RNG seed and every frozen input.
            # Conditional draws can consume streams differently; CRN are partial.
            draws = {'v1': v1}
            for arm in ARMS[1:]:
                arm_inputs = copy.deepcopy(frozen)
                if arm == 'v2_without_replacement':
                    arm_inputs['pool'] = None
                draws[arm], _ = v2_scores(arm_inputs, parameters, calendar, current, trials=trials,
                                         seed=seed, horizon=h, stop_week=stop if h != 'ROS' else None)
            summaries = []
            for i, order in enumerate(orders):
                outcomes = [[week[order.index(side)] for side in range(count)] for week in actual]
                for arm in ARMS:
                    values = permute(draws[arm], order)
                    all_rows[h][i][arm].append(score_horizon(values, outcomes, pairs, current, stop, coverage=h == 'ROS'))
                    if h == 'ROS':
                        teams = copy.deepcopy(frozen['rosters'])
                        teams = [teams[order.index(side)] for side in range(count)]
                        for side, t in enumerate(teams):
                            t['id'] = side+1
                            t['record'] = observed_record(outcomes, pairs, side, current)
                        summary = shadow.summarize(teams, values, {w: p for w, p in pairs.items() if w >= current},
                                                   rules, current, [0.]*count, trials=trials)
                        summaries.append({'draft_order': i+1, 'arm': arm, 'summary': summary})
            history.private_write(output/f'cutoff-{current:02d}-{h}.json', labeled(
                cutoff=calendar[current-1]['start'], shared_means=shared, shared_means_sha256=history.digest(shared),
                full_season_summaries=summaries,
                metrics={str(i+1): {arm: all_rows[h][i][arm][-1] for arm in ARMS} for i in range(5)}))
        print(f'{LABEL}: cutoff {current}/{rules["regular"]} complete', flush=True)
    reports = {}
    for h in history.HORIZONS:
        separate = {str(i+1): paired_report(all_rows[h][i], resamples, seed=SEED) for i in range(5)}
        pooled = {arm: [] for arm in ARMS}
        for arm in ARMS:
            for k in range(len(all_rows[h][0][arm])):
                pooled[arm].append({m: [sum(all_rows[h][i][arm][k][m][j] for i in range(5)) for j in (0, 1)]
                                    for m in SPEC['metrics']})
        reports[h] = labeled(each_draft_order=separate, pooled=paired_report(pooled, resamples, seed=SEED))
    result = labeled(status='complete', spec_sha256=history.digest(spec), horizons=reports,
                     verdict_rule='Win Brier primary: entire interval below zero = better, above zero = worse; otherwise tie/inconclusive. Other metrics retained, disagreements explicit.',
                     caveats=[
                         'Synthetic structural diagnostic; prior 2025 research informed design; no prospective promotion credit.',
                         'Five greedy orders relabel one roster set against a circle schedule, not five independent leagues.',
                         'Actuals-only prior; early-2024-to-full-2024 prior transfer; retained eligibility is a synthetic static rule.',
                         'All ACTIVE; OUT return .5 is untested; last-known NBA team is frozen per forecast, updated daily for truth.',
                         'Truth has fixed rosters and no transactions; v2 replacement projects points without a truth counterpart; replacement-off arm retained.',
                         'Daily managers lack injury news and may start absentees for zero; total-points drafting favors durability.',
                         'Moving four-week intervals are descriptive with shared players, repeated teams and overlapping horizons, particularly ROS.',
                         'Wins ranges have inclusive discrete endpoints and may over-cover; positive coverage differences do not automatically favor v2.',
                         'Current rules; prior-season rules unverified. Calendar exactly season.py: no All-Star merged weeks.',
                         'Shared E1 table isolates structures; v1 uses native projection-mode team strength/noise; v2 uses refitted E2/MoM.',
                         f'{trials} Monte Carlo trials; worst-case binomial SE {100*.5/math.sqrt(trials):.2f} percentage points; partial common random numbers.',
                     ])
    history.private_write(output/'results.json', result)
    return result


def observed_record(actual, pairs, side, current):
    record = {'wins': 0, 'losses': 0, 'ties': 0, 'pointsFor': 0.}
    for week in range(1, current):
        if actual[week-1][side] is None:
            raise ValueError('Unknown completed score prevents playoff seeding')
        record['pointsFor'] += actual[week-1][side]
        for a, b in pairs[week]:
            if side not in (a, b):
                continue
            other = b if side == a else a
            if actual[week-1][other] is None:
                raise ValueError('Unknown opponent prevents playoff seeding')
            x, y = actual[week-1][side], actual[week-1][other]
            record['ties' if x == y else 'wins' if x > y else 'losses'] += 1
    return record


def main():
    parser = argparse.ArgumentParser(description=LABEL)
    parser.add_argument('--root', type=Path, default=Path.home()/'.local/share/courtside')
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--format', type=Path, required=True)
    parser.add_argument('--trials', type=int, default=2000)
    args = parser.parse_args()
    if args.trials < 100:
        parser.error('At least 100 trials required')
    run(args.root, args.out, args.format, trials=args.trials)
    print(f'{LABEL}: complete; {args.out}', flush=True)


if __name__ == '__main__':
    main()
