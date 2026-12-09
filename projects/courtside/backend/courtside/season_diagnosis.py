"""Private diagnostics of the synthetic 2025 league; never a live consumer."""
import argparse
import copy
import hashlib
import json
import math
import random
import statistics
import sys
from pathlib import Path
from collections import Counter
from contextlib import contextmanager, nullcontext
from unittest.mock import patch

from . import season_replay as replay

history, shadow = replay.history, replay.shadow
LABEL = replay.LABEL
ARMS = ('v1', 'v2', 'no_availability', 'no_replacement', 'no_E2_MoM',
        'v1_uncertainty', 'no_OUT_return', 'v2_scaled')
# 'live' is the season-v2 shadow's current OUT law (shared forecast_model.availability).
# 'legacy_weekly_half' only reproduces draws made before that law replaced it.
OUT_RULES = ('live', 'legacy_weekly_half')
LEGACY_OUT_WEEKLY_RETURN = .5
SPEC = {
    'label': LABEL, 'version': 2,
    'scenarios': ['ACTIVE', 'inferred_OUT'],
    'OUT': 'Trailing three complete scheduled team-game absences strictly before cutoff; played row clears; unknown or incomplete box resets; no medical interpretation',
    'truth': 'Original fixed-roster ACTIVE daily manager for primary; separately pre-day inferred-OUT benching manager',
    'out_rules': 'live: the shadow\'s shared availability rule for every date (undated OUT: zero through the wait window, then the hand-set later value, capped by 1-absence in later weeks); legacy_weekly_half: the pre-shared-rule OUT law (zero all current week, then a persistent weekly .5 return hazard), for reproducing earlier draws only',
    'no_availability': 'Set ordinary per-game play to one, retaining the OUT rule; ACTIVE replacement goes quiet too',
    'no_replacement': 'Pool None; all other inputs and randomness unchanged',
    'no_E2_MoM': 'Exact captured availability-selected conditional mean; remove both E2 residual and player-mean draw',
    'v1_uncertainty': 'Captured availability means plus centered native v1 season-shared team strength and independent weekly noise; no mean multiplication interaction',
    'no_OUT_return': 'Undated OUT plays with certainty once the OUT rule allows (live: after the wait window; legacy: after the current week); exact alias under ACTIVE',
    'calibration': 'ONE variance multiplier; Gaussian quasi-MLE on native ACTIVE 1w margin residual squared / predictive variance, origins 2–9 only',
    'calibration_apply': 'Center each team/week draw and rescale residual by sqrt(multiplier); preserve means and cross-week dependence; same scale in both scenarios and all horizons',
    'training_data': 'No retained 2023 priors; use authorized 2025 split. Earlier 2025 results seen; not untouched held-out data',
    'scale_gate': 'Training 4-week bootstrap lower bound above one AND high-confidence p<.2/>.8 observed accuracy below confidence; counts shown. Candidate evaluated unchanged even if evidence is inconclusive',
    'heldout': 'Origins 10–19 for 1w/ROS; 10–16 for complete 4w. No scaled origin 2–9 performance reported',
    'reliability': 'Fixed probability deciles; one home-side observation per pairing; ties .5; ROS observations overlap',
    'bootstrap': '2000 paired moving 4-origin-week blocks; joint across all five orders; conditional on frozen scale; descriptive short held-out split',
    'attribution': 'Leave-one-off minus full v2, not additive contributions; interactions remain',
    'randomness': 'Native v2 draw stream unchanged by passive trace. no_E2_MoM and v1_uncertainty reuse exact selected means. Other rerun arms share seeds with partial CRN, not guaranteed draw alignment',
    'no_live_changes': True, 'no_heldout_2026_read': True,
}


def infer_out(world, pid, cutoff):
    before = [r for r in world.groups.get(pid, []) if r['period'] < cutoff]
    last = before[-1] if before else world.prior_groups[pid][-1]
    team = last['team']
    played = {r['period'] for r in before}
    trailing = 0
    for period, _, complete in sorted(world.target['team_games'].get(team, [])):
        if period >= cutoff:
            break
        if period in played:
            trailing = 0
        elif not complete or (pid, period) in world.unknown:
            trailing = 0
        else:
            trailing += 1
    return trailing >= 3


def apply_out(world, inputs, cutoff):
    result = copy.deepcopy(inputs)
    out_ids, no_target_rows = [], []
    for team in result['rosters']:
        for p in team['players']:
            if infer_out(world, p['id'], cutoff):
                p['injury'] = 'OUT'
                out_ids.append(p['id'])
                if not any(r['period'] < cutoff for r in world.groups.get(p['id'], [])):
                    no_target_rows.append(p['id'])
    pool_out = []
    for p in result['pool']['pool']:
        if infer_out(world, p['id'], cutoff):
            p['injury'] = 'OUT'
            pool_out.append(p['id'])
    # Future played-team comparison is diagnostic metadata only, never a feature.
    later_change = []
    for pid in out_ids:
        before = [r for r in world.groups.get(pid, []) if r['period'] < cutoff]
        team = before[-1]['team'] if before else world.prior_groups[pid][-1]['team']
        future = [r for r in world.groups.get(pid, []) if r['period'] >= cutoff]
        if future and future[0]['team'] != team:
            later_change.append(pid)
    return result, {'out_player_ids': out_ids, 'pool_out_ids': pool_out,
                    'without_2025_played_history': no_target_rows,
                    'next_observed_team_differs_retrospective_only': later_change}


def native_v1(world, inputs, calendar, current, trials, seed):
    if all(p['injury'] == 'ACTIVE' for t in inputs['rosters'] for p in t['players']):
        return replay.v1_scores(world, inputs, calendar, current, trials, seed)
    rng = random.Random(seed)
    n = len(inputs['rosters'])
    strengths = [[max(.2, rng.gauss(1., replay.season.STRENGTH_SD)) for _ in range(trials)] for _ in range(n)]
    draws = [[[0.]*trials for _ in range(n)] for _ in calendar]
    for week, window in enumerate(calendar, 1):
        if week < current:
            continue
        for side, team in enumerate(inputs['rosters']):
            players = [p for p in team['players'] if week != current or p['injury'] != 'OUT']
            mu = sum(sum(p['mean'] for p in world.selected(players, period))
                     for period in range(world.period(window['start']), world.period(window['end'])+1))
            draws[week-1][side] = [rng.gauss(mu*s, abs(mu)*replay.season.WEEKLY_NOISE) for s in strengths[side]]
    return draws


class TraceRng:
    """Passive hook: capture the exact conditional means, changing no RNG calls."""
    def __init__(self, rng, moments, trials):
        self.rng, self.moments = rng, moments
        self.means = [None]*trials

    def __getattr__(self, name):
        return getattr(self.rng, name)

    def gauss(self, mu, sd):
        frame = sys._getframe(1)
        if frame.f_code is not shadow._week_draws_original_code:
            raise ValueError('Historical simulation trace call site changed')
        self.means[frame.f_locals['trial']] = self.moments[frame.f_locals['packed']][0]
        return self.rng.gauss(mu, sd)


@contextmanager
def legacy_out_rule(calendar, current, absence, weekly_return):
    """Scope the pre-shared-rule season-v2 OUT law to one isolated calculation.

    Current week: ACTIVE/DAY_TO_DAY play at 1-absence, anything else zero. Before
    each later week, every not-yet-returned OUT/IR player returns by a persistent
    weekly hazard drawn from the shadow's own stream, then plays at 1-absence.
    Reproduces the earlier draws bit for bit; restores the live objects on exit.
    """
    end, play = calendar[current-1]['end'], 1-absence
    def availability(status, day, as_of, **_):
        p = play if day > end or status in {'ACTIVE', 'DAY_TO_DAY'} else 0.
        return {'p_play': p, 'availability_source': 'legacy', 'availability_rule': 'legacy_weekly_half'}
    week_draws, states = shadow._week_draws, {}
    def hazard(players, lineups, days, current_week, returned, budget, rng, *rest):
        if current_week:
            return week_draws(players, lineups, days, current_week, [0]*len(returned), budget, rng, *rest)
        _, state = states.setdefault(id(players), (players, [0]*len(returned)))  # Pin players: id stays unique.
        for trial in range(len(state)):
            for i, p in enumerate(players):
                if p['injury'] in {'OUT', 'INJURY_RESERVE'} and not state[trial] & (1 << i) and rng.random() < weekly_return:
                    state[trial] |= 1 << i
        return week_draws(players, lineups, days, current_week, state, budget, rng, *rest)
    with patch.object(shadow.assumptions, 'availability', availability), patch.object(shadow, '_week_draws', hazard):
        yield


def native_v2(inputs, parameters, calendar, current, trials, seed, horizon, stop, *, absence=None, out_later=None,
              out_rule='live', trace=False):
    """out_later: the live rule's later per-game OUT value, or the legacy weekly hazard."""
    if out_rule not in OUT_RULES:
        raise ValueError(f'Unknown OUT rule {out_rule}')
    absence = parameters['absence'] if absence is None else absence
    live = shadow.assumptions.SEASON_V2_CURRENT_PLAY
    if out_later is None:
        out_later = live['OUT_later'] if out_rule == 'live' else LEGACY_OUT_WEEKLY_RETURN
    # Research substitution: the 2024 availability estimate, not the post-2025 hand-set ACTIVE/DTD values.
    current_play = {**live, 'ACTIVE': 1-absence, 'DAY_TO_DAY': 1-absence}
    original, traces = shadow._week_draws, []
    def traced(*args):
        changed = list(args)
        recorder = TraceRng(args[6], args[11], args[7])
        changed[6] = recorder
        value = original(*changed)
        if any(v is None for v in recorder.means):
            raise ValueError('Incomplete conditional-mean trace')
        traces.append(recorder.means)
        return value
    with patch.object(shadow.assumptions, 'SEASON_V2_CURRENT_PLAY', current_play), \
         patch.object(shadow, '_week_draws_original_code', original.__code__, create=True), \
         patch.object(shadow, '_week_draws', traced if trace else original):
        with legacy_out_rule(calendar, current, absence, out_later) if out_rule != 'live' else nullcontext():
            draws, _ = shadow.simulate_scores(inputs, parameters, calendar, current, calendar[current-1]['start'],
                                              trials=trials, seed=seed, absence=absence, out_later=out_later,
                                              form=False, horizon=horizon, stop_week=stop)
    if not trace:
        return draws, None
    means = [[[0.]*trials for _ in inputs['rosters']] for _ in calendar]
    last = stop or len(calendar)
    for side in range(len(inputs['rosters'])):
        for week in range(current, last+1):
            means[week-1][side] = traces[side*(last-current+1)+week-current]
    return draws, means


def native_uncertainty(means, current, seed):
    """Keep exact availability means; add the native v1 uncertainty block."""
    rng = random.Random(seed+81000)
    n, trials = len(means[0]), len(means[0][0])
    strengths = [[max(.2, rng.gauss(1., replay.season.STRENGTH_SD))-1 for _ in range(trials)] for _ in range(n)]
    result = copy.deepcopy(means)
    for week in range(current-1, len(means)):
        for side in range(n):
            mu = statistics.mean(means[week][side])
            result[week][side] = [m+strengths[side][k]*mu+rng.gauss(0., abs(mu)*replay.season.WEEKLY_NOISE)
                                  for k, m in enumerate(means[week][side])]
    return result


def rescale(draws, variance_scale):
    if not math.isfinite(variance_scale) or variance_scale <= 0:
        raise ValueError('Variance multiplier must be positive')
    factor = math.sqrt(variance_scale)
    result = []
    for week in draws:
        changed = []
        for values in week:
            mu = statistics.mean(values)
            changed.append([mu+factor*(x-mu) for x in values])
        result.append(changed)
    return result


def margin_rows(draws, actual, pairs, current, stop, order_index, horizon):
    rows = []
    for week in range(current, stop+1):
        for a, b in pairs[week]:
            if actual[week-1][a] is None or actual[week-1][b] is None:
                continue
            values = [x-y for x, y in zip(draws[week-1][a], draws[week-1][b])]
            mu, variance = statistics.mean(values), statistics.pvariance(values)
            observed = actual[week-1][a]-actual[week-1][b]
            p = statistics.mean(.5 if x == 0 else float(x > 0) for x in values)
            rows.append({'origin': current, 'week': week, 'order': order_index, 'horizon': horizon,
                         'pair': [a, b], 'probability': p, 'outcome': .5 if observed == 0 else float(observed > 0),
                         'mean': mu, 'variance': variance, 'actual_margin': observed})
    return rows


def reliability(rows):
    bins = [[] for _ in range(10)]
    for r in rows:
        bins[min(9, int(r['probability']*10))].append(r)
    output = []
    for i, values in enumerate(bins):
        output.append({'bin': [i/10, (i+1)/10], 'count': len(values),
                       'predicted': statistics.mean(r['probability'] for r in values) if values else None,
                       'observed': statistics.mean(r['outcome'] for r in values) if values else None})
    confidence = [r for r in rows if r['probability'] < .2 or r['probability'] > .8]
    accuracy_gap = statistics.mean(max(r['probability'], 1-r['probability'])-
                                   (r['outcome'] if r['probability'] > .5 else 1-r['outcome'])
                                   for r in confidence) if confidence else None
    return {'bins': output, 'count': len(rows), 'high_confidence_count': len(confidence),
            'high_confidence_accuracy_gap': accuracy_gap,
            'sharpness': statistics.mean(abs(r['probability']-.5) for r in rows),
            'margin_mae': statistics.mean(abs(r['actual_margin']-r['mean']) for r in rows),
            'mean_margin_sd': statistics.mean(math.sqrt(r['variance']) for r in rows),
            'ece': sum(b['count']*abs(b['predicted']-b['observed']) for b in output if b['count'])/len(rows)}


def aligned_reliability(scenarios):
    """Never compare a calibrated later-window curve with full-window natives."""
    result = {}
    for scenario, horizons in scenarios.items():
        result[scenario] = {}
        for horizon, arms in horizons.items():
            full = {a: rows for a, rows in arms.items() if a != 'v2_scaled'}
            heldout = {a: [r for r in rows if r['origin'] >= 10] for a, rows in arms.items()}
            def cohort(rows):
                return Counter((r['origin'], r['week'], r['order'], tuple(r['pair'])) for r in rows)
            for window in (full, heldout):
                if any(cohort(rows) != cohort(window['v1']) for rows in window.values()):
                    raise ValueError('Reliability curves must share an identical scoring cohort')
            result[scenario][horizon] = {
                'full_native': {a: reliability(rows) for a, rows in full.items()},
                'heldout': {a: reliability(rows) for a, rows in heldout.items()}}
    return result


def fit_scale(rows, resamples=2000):
    # Explicit guard prevents a ROS window or later cutoff outcome entering fit.
    if not rows or any(r['horizon'] != '1w' or not 2 <= r['origin'] <= 9 or r['week'] != r['origin'] for r in rows):
        raise ValueError('Scale fit accepts only one-week outcomes at origins 2–9')
    if any(r['variance'] <= 0 for r in rows):
        raise ValueError('Cannot fit a variance scale to zero predicted variance')
    groups = {week: [r for r in rows if r['origin'] == week] for week in range(2, 10)}
    def estimate(values):
        return statistics.mean((r['actual_margin']-r['mean'])**2/r['variance'] for r in values)
    value = estimate(rows)
    rng, samples = random.Random(replay.SEED), []
    for _ in range(resamples):
        starts = [rng.randrange(2, 7), rng.randrange(2, 7)]
        weeks = [w for start in starts for w in range(start, start+4)]
        samples.append(estimate([r for week in weeks for r in groups[week]]))
    bounds = [history.quantile(sorted(samples), q) for q in (.05, .95)]
    diagnostic = reliability(rows)
    return replay.labeled(variance_scale=value, training_scale_90=bounds, fit_count=len(rows),
                          training_origins=list(range(2, 10)), latest_training_outcome_week=9,
                          overconfidence_evidence=bounds[0] > 1 and
                          diagnostic['high_confidence_accuracy_gap'] is not None and diagnostic['high_confidence_accuracy_gap'] > 0,
                          training_reliability=diagnostic,
                          method='ONE Gaussian quasi-MLE weekly margin variance multiplier; no other tuning')


def empty_metrics():
    return {metric: [0., 0] for metric in replay.SPEC['metrics']}


def pool_rows(rows_by_order):
    return {arm: [{m: [sum(rows_by_order[i][arm][k][m][j] for i in range(5)) for j in (0, 1)]
                   for m in replay.SPEC['metrics']} for k in range(len(rows_by_order[0][arm]))]
            for arm in rows_by_order[0]}


def comparisons(rows_by_order, baseline='v1'):
    def report(arms):
        # paired_report's fixed baseline key is remapped without altering values.
        mapped = {'v1': arms[baseline], **{k: v for k, v in arms.items() if k != baseline}}
        if baseline != 'v1':
            mapped.pop(baseline, None)
        value = replay.paired_report(mapped)
        value['baseline'] = baseline
        return value
    return replay.labeled(pooled=report(pool_rows(rows_by_order)),
                          each_order={str(i+1): report(rows_by_order[i]) for i in range(5)})


def run_spec(original_spec, out_rule):
    if out_rule not in OUT_RULES:
        raise ValueError(f'Unknown OUT rule {out_rule}')
    return replay.labeled(**{k: v for k, v in SPEC.items() if k != 'label'}, source_spec=history.digest(original_spec),
                          trials=original_spec['trials'], arms=list(ARMS), out_rule=out_rule)


def run(root, source, output, out_rule='live'):
    root, source, output = Path(root), Path(source), Path(output)
    replay.outside_git(output)
    output.mkdir(mode=0o700)
    original_spec = json.loads((source/'spec.json').read_bytes())
    league = json.loads((source/'league.json').read_bytes())
    parameters = json.loads((source/'parameters-2024.json').read_bytes())
    if parameters.get('training_season') != 2024 or parameters.get('heldout_opened') is not False:
        raise ValueError('Only frozen 2024 parameters are accepted')
    spec = run_spec(original_spec, out_rule)
    history.private_write(output/'spec.json', spec)
    history.private_write(output/'reservation.json', replay.labeled(at=history.stamp(), spec_sha256=history.digest(spec),
                          earlier_results_exposure=True, prior_2023_available=False, real_league_has_no_previous_seasons=True))
    fmt, calendar, rosters, orders = league['format'], league['calendar'], league['base_rosters'], league['draft_orders']
    counts = {int(k): v for k, v in fmt['slot_counts'].items()}
    pairs = {int(k): [tuple(p) for p in v] for k, v in league['pairings'].items()}
    actual = league['actual_points']
    inputs_dir = root/'research/season-v2-inputs'
    prior = history.load_season(inputs_dir/'espn-2024-player-response.json', 2024, fmt['scoring'], calendar_dir=inputs_dir)
    target = history.load_season(inputs_dir/'espn-2025-player-response.json', 2025, fmt['scoring'], calendar_dir=inputs_dir,
                                 coverage_summaries=root/'research/season-v2-coverage-patch-2026-11-02')
    if not history.usable(prior) or not history.usable(target):
        raise ValueError('Historical coverage gate failed')
    if parameters['sources'] != [prior['source']]:
        raise ValueError('Frozen 2024 fit input changed')
    world = replay.World(prior, target, counts, parameters)
    if replay.snake_draft(world.ranked, fmt['team_count'], len(rosters[0]), orders[0]) != rosters:
        raise ValueError('Frozen draft changed')
    base_selected = world.selected
    def managed_selected(players, period):
        return base_selected([p for p in players if not infer_out(world, p['id'], period)], period)
    with patch.object(world, 'selected', managed_selected):
        managed_actual, managed_unknown = world.truth(rosters, calendar)
    history.private_write(output/'truth-sensitivity.json', replay.labeled(actual_points=managed_actual, unknown=managed_unknown))
    schedule = {'days': {}}
    for window in calendar:
        for period in range(world.period(window['start']), world.period(window['end'])+1):
            day = (replay.date.fromisoformat(target['opener'])+replay.timedelta(days=period-1)).isoformat()
            schedule['days'][day] = [team for team in target['team_games'] if (team, period) in world.boxes]
    metrics = {s: {h: {i: {a: [] for a in ARMS} for i in range(5)} for h in history.HORIZONS}
               for s in SPEC['scenarios']}
    managed_metrics = {h: {i: {a: [] for a in ARMS} for i in range(5)} for h in history.HORIZONS}
    reliability_rows = {s: {h: {a: [] for a in ('v1', 'v2', 'v2_scaled')} for h in ('1w', 'ROS')}
                        for s in SPEC['scenarios']}
    training, scale, out_audit = [], None, []
    trials, regular = original_spec['trials'], fmt['rules']['regular']
    native_arms = [a for a in ARMS if a != 'v2_scaled']
    for current in range(2, regular+1):
        per_cutoff = {}
        for h, length in (('1w', 1), ('4w', 4), ('ROS', regular-current+1)):
            stop = current+length-1
            if stop > regular:
                continue
            frozen, shared = world.inputs(rosters, world.period(calendar[current-1]['start']), h, schedule)
            original = json.loads((source/f'cutoff-{current:02d}-{h}.json').read_bytes())
            if history.digest(shared) != original['shared_means_sha256']:
                raise ValueError('Native shared means changed')
            horizon_scores = {}
            for scenario in SPEC['scenarios']:
                audit = None
                if scenario == 'inferred_OUT':
                    frozen_scenario, audit = apply_out(world, frozen, world.period(calendar[current-1]['start']))
                    if h == '1w':
                        out_audit.append({'origin': current, **audit})
                else:
                    frozen_scenario = frozen
                seed = replay.SEED+current*100
                v1 = native_v1(world, frozen_scenario, calendar, current, trials, seed)
                v2, availability_means = native_v2(frozen_scenario, parameters, calendar, current, trials, seed, h,
                                                  stop if h != 'ROS' else None, out_rule=out_rule, trace=True)
                draws = {'v1': v1, 'v2': v2, 'no_E2_MoM': availability_means,
                         'v1_uncertainty': native_uncertainty(availability_means, current, seed)}
                draws['no_availability'], _ = native_v2(frozen_scenario, parameters, calendar, current, trials, seed, h,
                                                        stop if h != 'ROS' else None, absence=0., out_rule=out_rule)
                without_pool = copy.deepcopy(frozen_scenario)
                without_pool['pool'] = None
                draws['no_replacement'], _ = native_v2(without_pool, parameters, calendar, current, trials, seed, h,
                                                       stop if h != 'ROS' else None, out_rule=out_rule)
                if scenario == 'ACTIVE':
                    draws['no_OUT_return'] = draws['v2']
                else:
                    draws['no_OUT_return'], _ = native_v2(frozen_scenario, parameters, calendar, current, trials, seed, h,
                                                          stop if h != 'ROS' else None, out_later=1., out_rule=out_rule)
                if current >= 10:
                    if scale is None:
                        raise ValueError('Scale must be frozen before scoring origin 10')
                    draws['v2_scaled'] = rescale(v2, scale['variance_scale'])
                scenario_rows = {}
                for i, order in enumerate(orders):
                    outcomes = [[week[order.index(side)] for side in range(fmt['team_count'])] for week in actual]
                    managed_outcomes = [[week[order.index(side)] for side in range(fmt['team_count'])] for week in managed_actual]
                    for arm, values in draws.items():
                        permuted = replay.permute(values, order)
                        scored = replay.score_horizon(permuted, outcomes, pairs, current, stop, coverage=h == 'ROS')
                        if scenario == 'ACTIVE' and arm in ('v1', 'v2', 'no_replacement'):
                            old_arm = 'v2_without_replacement' if arm == 'no_replacement' else arm
                            if scored != original['metrics'][str(i+1)][old_arm]:
                                raise ValueError('Native metrics do not reproduce the original replay exactly')
                        if current >= 10 or arm != 'v2_scaled':
                            metrics[scenario][h][i][arm].append(scored)
                        if scenario == 'inferred_OUT':
                            managed_metrics[h][i][arm].append(replay.score_horizon(permuted, managed_outcomes, pairs, current, stop,
                                                                                 coverage=h == 'ROS'))
                        if arm in ('v1', 'v2', 'v2_scaled') and h in ('1w', 'ROS'):
                            rows = margin_rows(permuted, outcomes, pairs, current, stop, i+1, h)
                            reliability_rows[scenario][h][arm].extend(rows)
                            if scenario == 'ACTIVE' and h == '1w' and arm == 'v2' and current <= 9:
                                training.extend(rows)
                    scenario_rows[str(i+1)] = {a: metrics[scenario][h][i][a][-1]
                                               for a in draws}
                horizon_scores[scenario] = scenario_rows
            per_cutoff[h] = horizon_scores
        history.private_write(output/f'cutoff-{current:02d}.json', replay.labeled(origin=current, metrics=per_cutoff))
        if current == 9:
            scale = fit_scale(training)
            history.private_write(output/'variance-scale.json', scale)
        print(f'{LABEL}: diagnosis cutoff {current}/{regular} complete', flush=True)
    results = {}
    for scenario in SPEC['scenarios']:
        results[scenario] = {}
        for h in history.HORIZONS:
            rows = metrics[scenario][h]
            unscaled = {i: {a: rows[i][a] for a in native_arms} for i in range(5)}
            # Remap full-v2 as the comparison baseline for leave-one-off deltas.
            ablations = {i: {'v1': rows[i]['v2'], **{a: rows[i][a] for a in native_arms if a not in ('v1', 'v2')}}
                         for i in range(5)}
            heldout = {i: {a: rows[i][a][8:] if a != 'v2_scaled' else rows[i][a] for a in ARMS} for i in range(5)}
            ablation_report = comparisons(ablations)
            for report in [ablation_report['pooled'], *ablation_report['each_order'].values()]:
                report['differences_vs_full_v2'] = report.pop('differences_vs_v1')
                report['scores']['full_v2'] = report['scores'].pop('v1')
                report['baseline'] = 'full_v2'
            results[scenario][h] = replay.labeled(all_cutoffs_native=comparisons(unscaled),
                                                  ablations_vs_full_v2=ablation_report,
                                                  heldout=comparisons(heldout))
    managed_results = {}
    for h, rows in managed_metrics.items():
        heldout = {i: {a: rows[i][a][8:] if a != 'v2_scaled' else rows[i][a] for a in ARMS} for i in range(5)}
        managed_results[h] = comparisons(heldout)
    reliability_report = aligned_reliability(reliability_rows)
    history.private_write(output/'reliability-rows.json', replay.labeled(scenarios=reliability_rows))
    history.private_write(output/'reliability.json', replay.labeled(scenarios=reliability_report))
    history.private_write(output/'inferred-OUT-audit.json', replay.labeled(cutoffs=out_audit))
    history.private_write(output/'results.json', replay.labeled(scenarios=results, managed_truth_heldout=managed_results,
                          overconfidence_evidence=scale['overconfidence_evidence'], native_reproduction='bit-identical means and metrics',
                          caveats=['2025 already viewed; later-origin split is not untouched validation.',
                                   'Fixed-roster truth has no replacement transactions; OUT primary changes forecasts only.',
                                   'Inferred-OUT truth sensitivity benches proxy absences, not medically known injuries.',
                                   'One 1w-trained variance scale transferred to 4w/ROS; intervals conditional on that frozen fit.',
                                   'Five schedule assignments reuse rosters and outcomes; short moving-block intervals are descriptive.']))
    paths = [Path(__file__), Path(replay.__file__), Path(history.__file__), Path(shadow.__file__),
             Path(shadow.assumptions.__file__), Path(replay.season.__file__)]
    history.private_write(output/'provenance.json', replay.labeled(source=str(source), at=history.stamp(),
                           source_spec_sha256=history.digest(original_spec), spec_sha256=history.digest(spec),
                           parameter_sha256=hashlib.sha256((source/'parameters-2024.json').read_bytes()).hexdigest(),
                           sources=[prior['source'], target['source']], module_sha256={str(p): hashlib.sha256(p.read_bytes()).hexdigest() for p in paths},
                           no_2026_artifact_read=True))


def main():
    parser = argparse.ArgumentParser(description='Private synthetic 2025 league diagnosis')
    parser.add_argument('--root', type=Path, default=Path.home()/'.local/share/courtside')
    parser.add_argument('--source', type=Path, required=True)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--out-rule', choices=OUT_RULES, default='live',
                        help='legacy_weekly_half only reproduces draws made before the shared OUT rule')
    args = parser.parse_args()
    run(args.root, args.source, args.out, args.out_rule)


if __name__ == '__main__':
    main()
