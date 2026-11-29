"""Phase-0/1 season calibration readout over stored private draws.

Adapts ``season_calibration_draws`` records to the ``season_calibration`` row
contract. Probabilities, Brier, log loss, Murphy terms, reliability curves,
randomized PIT, coverage, dispersion cross fitting and paired intervals all
come from ``season_calibration``; this module selects rows, averages its
per-row values and tabulates. Callers write every result privately. Nothing
here reaches a live forecast, a sealed split or a promotion rule.
"""
import hashlib
import random
import statistics
from datetime import date, timedelta

from . import season_calibration as calibration
from .season_calibration_draws import outcome

HORIZONS = ('1w', '4w', 'ROS')
FIXED = {'1w': 1, '4w': 4}
# (replacement pool on, frozen variance scale on); every cell shares v2 means.
ABLATION = {'v2': (True, False), 'v2_scaled': (True, True),
            'v2_no_replacement': (False, False), 'v2_roster_revised_uncertainty': (False, True)}
EFFECTS = [
    ('replacement_off_scale_off', 'v2_no_replacement', 'v2'),
    ('replacement_off_scale_on', 'v2_roster_revised_uncertainty', 'v2_scaled'),
    ('scale_on_replacement_on', 'v2_scaled', 'v2'),
    ('scale_on_replacement_off', 'v2_roster_revised_uncertainty', 'v2_no_replacement'),
    ('scale_interaction', ('v2_roster_revised_uncertainty', 'v2_no_replacement'), ('v2_scaled', 'v2')),
]
REFERENCES = ('v1', 'v2')


def origin_iso(week_one, origin):
    return (date.fromisoformat(week_one)+timedelta(days=7*(origin-1))).isoformat()


def horizon_stop(record, horizon):
    stop = record['regular_weeks'] if horizon == 'ROS' else record['origin']+FIXED[horizon]-1
    return stop if stop <= record['regular_weeks'] else None


def pit_uniform(seed, league_key, origin, team):
    """Preassigned per league/origin/team, reused across arms."""
    digest = hashlib.sha256(f'season-calibration-pit:{seed}:{league_key}:{origin}:{team}'.encode()).digest()
    return int.from_bytes(digest[:8], 'big')/2**64


def matchup_rows(record, *, week_one, arm=None):
    """Contract rows for every horizon; ``arm`` attaches its margin draws."""
    origin = origin_iso(week_one, record['origin'])
    rows = []
    for horizon in HORIZONS:
        stop = horizon_stop(record, horizon)
        if stop is None:
            continue
        for i, m in enumerate(record['matchups']):
            if m['week'] <= stop:
                row = {'league_key': record['league_key'], 'origin': origin, 'horizon': horizon,
                       'week': m['week'], 'a': m['a'], 'b': m['b'], 'actual_margin': m['actual_margin'],
                       'index': i, 'trials': record['trials']}
                if arm is not None:
                    row['margin_draws'] = record['margins'][arm][i]
                rows.append(row)
    return rows


def team_margins(record, arm, team):
    """One team's weekly margins, reversed when it is side b, trial-aligned."""
    weeks = []
    for i, m in enumerate(record['matchups']):
        if team in (m['a'], m['b']):
            values = record['margins'][arm][i]
            weeks.append(values if team == m['a'] else [-x for x in values])
    return weeks


def compact(record, *, week_one, seed):
    """Per-row probabilities, team-week errors and ROS PIT/coverage; drops draws."""
    arms = record['arms']
    probability = {arm: [calibration.win_probability(d) for d in record['margins'][arm]] for arm in arms}
    matchups = matchup_rows(record, week_one=week_one)
    for row in matchups:
        row['probability'] = {arm: probability[arm][row['index']] for arm in arms}
    origin = matchups[0]['origin'] if matchups else origin_iso(week_one, record['origin'])
    team_weeks = []
    for horizon in HORIZONS:
        stop = horizon_stop(record, horizon)
        if stop is None:
            continue
        team_weeks.extend({'league_key': record['league_key'], 'origin': origin, 'horizon': horizon,
                           'week': r['week'], 'a': r['team'], 'b': 'team-week', 'error': r['error']}
                          for r in record['team_weeks'] if r['week'] <= stop)
    teams = []
    for t in record['ros']:
        if not t['valid']:
            continue
        u = pit_uniform(seed, record['league_key'], origin, t['team'])
        row = {'league_key': record['league_key'], 'origin': origin, 'horizon': 'ROS',
               'week': record['regular_weeks'], 'a': t['team'], 'b': 'ros-team', 'pit': {}, 'coverage': {}}
        for arm in arms:
            samples = record['ros_wins'][arm][t['team']]
            row['pit'][arm] = calibration.randomized_pit(samples, t['actual_wins'], u=u)
            interval = calibration.central_interval_coverage(samples, t['actual_wins'], level=.8)
            row['coverage'][arm] = {k: interval[k] for k in ('coverage', 'inclusive_coverage')}
        teams.append(row)
    return {'league_key': record['league_key'], 'origin': record['origin'], 'matchups': matchups,
            'team_weeks': team_weeks, 'teams': teams}


def _rows(compacts, key, horizon):
    return [r for c in compacts for r in c[key] if r['horizon'] == horizon]


def matchup_losses(rows, arm):
    """Input-aligned per-row Brier and log loss; None for unknown outcomes."""
    brier, log = [], []
    for r in rows:
        if r['actual_margin'] is None:
            brier.append(None)
            log.append(None)
            continue
        p, y = r['probability'][arm], outcome(r['actual_margin'])
        brier.append(calibration.brier_score([p], [y]))
        log.append(calibration.log_loss([p], [y], trials=r['trials']))
    return {'brier': brier, 'log_loss': log}


def calibrated_reliability(probabilities, *, seed, replicates=100, bins=10):
    """Mean reliability term if outcomes were drawn from the forecasts themselves.

    A finite-sample reference for the noise level of the reliability term under
    perfect calibration; it ignores row dependence and so understates that level.
    """
    rng = random.Random(seed)
    values = []
    for _ in range(replicates):
        draws = [float(rng.random() < p) for p in probabilities]
        values.append(calibration.murphy_decomposition(probabilities, draws, bins=bins)['reliability'])
    return statistics.fmean(values)


def phase0(compacts, arms, *, seed, bins=10):
    report = {}
    for horizon in HORIZONS:
        matchups = _rows(compacts, 'matchups', horizon)
        observed = [r for r in matchups if r['actual_margin'] is not None]
        outcomes = [outcome(r['actual_margin']) for r in observed]
        team_weeks = [r for r in _rows(compacts, 'team_weeks', horizon)]
        report[horizon] = {'matchups': len(matchups), 'observed': len(observed), 'arms': {}}
        for arm in arms:
            p = [r['probability'][arm] for r in observed]
            errors = [r['error'][arm] for r in team_weeks if r['error'][arm] is not None]
            entry = {'murphy': calibration.murphy_decomposition(p, outcomes, bins=bins),
                     'calibrated_reliability_reference': calibrated_reliability(p, seed=seed, bins=bins),
                     'log_loss': calibration.log_loss(p, outcomes, trials=[r['trials'] for r in observed]),
                     'reliability_curve': calibration.reliability_curve(p, outcomes, bins=bins),
                     'points_bias': statistics.fmean(errors), 'points_mae': statistics.fmean(abs(e) for e in errors),
                     'team_weeks': len(errors)}
            if horizon == 'ROS':
                teams = _rows(compacts, 'teams', 'ROS')
                deciles = [0]*10
                for r in teams:
                    deciles[min(9, int(r['pit'][arm]*10))] += 1
                coverage = statistics.fmean(r['coverage'][arm]['coverage'] for r in teams)
                entry['ros'] = {'teams': len(teams), 'pit_deciles': deciles, 'coverage_80': coverage,
                                'coverage_signed_error': coverage-.8, 'coverage_abs_error': abs(coverage-.8),
                                'inclusive_coverage_80': statistics.fmean(r['coverage'][arm]['inclusive_coverage'] for r in teams)}
            report[horizon]['arms'][arm] = entry
    return report


def _losses(compacts, horizon, arms):
    """Metric -> (contract rows, {arm: input-aligned losses})."""
    matchups = _rows(compacts, 'matchups', horizon)
    by_arm = {arm: matchup_losses(matchups, arm) for arm in arms}
    team_weeks = _rows(compacts, 'team_weeks', horizon)
    result = {'brier': (matchups, {a: by_arm[a]['brier'] for a in arms}),
              'log_loss': (matchups, {a: by_arm[a]['log_loss'] for a in arms}),
              'points_mae': (team_weeks, {a: [None if r['error'][a] is None else abs(r['error'][a]) for r in team_weeks] for a in arms}),
              'points_bias': (team_weeks, {a: [r['error'][a] for r in team_weeks] for a in arms})}
    if horizon == 'ROS':
        teams = _rows(compacts, 'teams', 'ROS')
        result['ros_coverage_80'] = (teams, {a: [r['coverage'][a]['coverage'] for r in teams] for a in arms})
    return result


def _difference(losses, candidate, reference):
    if isinstance(candidate, tuple):
        a, b = (losses[x] for x in candidate)
        c, d = (losses[x] for x in reference)
        return ([None if x is None else x-y for x, y in zip(a, b)],
                [None if x is None else x-y for x, y in zip(c, d)])
    return losses[candidate], losses[reference]


def comparison_list(arms):
    """Every frozen 2x2 effect plus each v2-means arm against both references."""
    tasks = list(EFFECTS)
    for arm in arms:
        for reference in REFERENCES:
            if arm not in REFERENCES or (arm == 'v2' and reference == 'v1'):
                if arm != reference:
                    tasks.append((f'{arm}_minus_{reference}', arm, reference))
    return tasks


def interval_tasks(compacts, arms, *, seed, resamples=2000, block_weeks=4, comparisons=None, metrics=None):
    """Picklable paired-interval jobs; run each with ``run_interval``."""
    tasks = []
    for horizon in HORIZONS:
        for metric, (rows, losses) in _losses(compacts, horizon, arms).items():
            if metrics is not None and metric not in metrics:
                continue
            slim = [{k: r[k] for k in ('league_key', 'origin', 'horizon', 'week', 'a', 'b')} for r in rows]
            for name, candidate, reference in comparisons or comparison_list(arms):
                c, r = _difference(losses, candidate, reference)
                tasks.append({'horizon': horizon, 'metric': metric, 'comparison': name, 'rows': slim,
                              'candidate': c, 'reference': r, 'resamples': resamples,
                              'block_weeks': block_weeks, 'seed': seed})
    return tasks


def run_interval(task):
    value = calibration.paired_difference_interval(task['rows'], task['candidate'], task['reference'],
                                                   resamples=task['resamples'], block_weeks=task['block_weeks'],
                                                   seed=task['seed'])
    return {k: task[k] for k in ('horizon', 'metric', 'comparison')} | {'interval': value}


def phase1(results):
    table = {}
    for r in results:
        table.setdefault(r['horizon'], {}).setdefault(r['metric'], {})[r['comparison']] = r['interval']
    return table


def dispersion_trigger(report, table, *, fraction=.5):
    """Frozen step-3 rule: run the cross-fitted dispersion fit only if, at some
    horizon, the better unscaled v2-means arm's reliability excess over its
    calibrated reference is at least ``fraction`` of the largest absolute 2x2
    Brier effect (replacement or scale) at that horizon."""
    detail, run = {}, False
    for horizon in HORIZONS:
        arms = report[horizon]['arms']
        means = min(('v2', 'v2_no_replacement'), key=lambda a: arms[a]['murphy']['brier'])
        excess = arms[means]['murphy']['reliability']-arms[means]['calibrated_reliability_reference']
        effects = [abs(table[horizon]['brier'][name]['estimate']) for name, _, _ in EFFECTS[:4]]
        threshold = fraction*max(effects)
        detail[horizon] = {'means_arm': means, 'reliability_excess': excess, 'largest_2x2_effect': max(effects),
                           'threshold': threshold, 'meaningful': excess >= threshold}
        run = run or excess >= threshold
    return {'run': run, 'fraction': fraction, 'horizons': detail}


def better(table, horizon, arm):
    """Decision-rule verdict for one arm and horizon: both joint intervals below zero."""
    intervals = [table[horizon]['brier'].get(f'{arm}_minus_{ref}') for ref in REFERENCES if ref != arm]
    intervals = [i['joint_90'] for i in intervals if i]
    if len(intervals) != 2 or any(i is None for i in intervals):
        return 'insufficient'
    if all(i[1] < 0 for i in intervals):
        return 'better'
    if any(i[0] > 0 for i in intervals):
        return 'worse_against_a_reference'
    return 'tie_or_inconclusive'


def contract_key(row):
    return row['league_key'], row['origin'], row['horizon'], row['week'], row['a'], row['b']


def unused_fold_key(league_keys, folds):
    """A sentinel league hashed to a fold no real league occupies."""
    used = {calibration.league_fold(k, folds=folds) for k in league_keys}
    for n in range(100000):
        key = f'sentinel-{n}'
        if calibration.league_fold(key, folds=folds) not in used:
            return key, calibration.league_fold(key, folds=folds)
    raise ValueError('No empty fold available')


def refit_scale(rows, *, bounds=(0.25, 4.0), grid_size=151, folds=97):
    """All-TUNE refit through ``cross_fit_scale`` itself.

    A sentinel league in an otherwise empty fold is the only held-out data for
    that fold, so its per-band scale is chosen on every real row with the
    module's exact grid, bands, Brier objective and tie-break.
    """
    key, fold = unused_fold_key({r['league_key'] for r in rows}, folds)
    trials = len(rows[0]['margin_draws'])
    sentinel = [{'league_key': key, 'origin': rows[0]['origin'], 'horizon': horizon, 'week': 1, 'a': 0, 'b': 1,
                 'margin_draws': [1.]*trials, 'actual_margin': 1.} for horizon in ('1w', '4w')]
    fit = calibration.cross_fit_scale(rows+sentinel, folds=folds, bounds=bounds, grid_size=grid_size)
    scales = {f['band']: f['scale'] for f in fit['folds'] if f['fold'] == fold}
    counts = {f['band']: f['train_count'] for f in fit['folds'] if f['fold'] == fold}
    return {'scales': scales, 'train_counts': counts, 'folds': folds, 'sentinel_fold': fold}


def ros_band(record):
    return '1w' if record['origin'] == record['regular_weeks'] else '2w+'


def crossfit_teams(record, arm, scales, *, week_one, seed):
    """ROS PIT/coverage with the league's held-out fold scale, uniforms as phase 0."""
    origin = origin_iso(week_one, record['origin'])
    scale = scales[calibration.league_fold(record['league_key']), ros_band(record)]
    rows = []
    for t in record['ros']:
        if not t['valid']:
            continue
        samples = calibration.win_count_samples(team_margins(record, arm, t['team']), scale=scale)
        u = pit_uniform(seed, record['league_key'], origin, t['team'])
        interval = calibration.central_interval_coverage(samples, t['actual_wins'], level=.8)
        rows.append({'league_key': record['league_key'], 'origin': origin, 'horizon': 'ROS',
                     'week': record['regular_weeks'], 'a': t['team'], 'b': 'ros-team',
                     'pit': calibration.randomized_pit(samples, t['actual_wins'], u=u),
                     'coverage': interval['coverage'], 'inclusive_coverage': interval['inclusive_coverage']})
    return rows
