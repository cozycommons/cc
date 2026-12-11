"""Read-only prospective season comparison and censored OUT-spell inventory.

No historical fit/evaluation is rerun. Only saved first-day, zero-bank captures
with complete retained pregame tipoff coverage can enter matched scoring.
"""
import json
import hashlib
import math
import random
from collections import defaultdict
from datetime import datetime

from . import forecast_model as assumptions


SHADOW_ARMS = tuple(assumptions.SEASON_V3_ARMS)
MODELS = ('v1', 'v2', 'espn_only', 'record_only', 'v2_scaled', *SHADOW_ARMS)


def _v1_predictions(row):
    """Replay v1's exact frozen RNG stream, including playoff draw consumption."""
    k = row['k']['balanced']
    k = math.inf if k == 'infinity' else k
    sd = row['constants']['strength_sd']
    params = [(1., sd) if math.isinf(k) else ((k+sum(r))/(k+len(r)), sd*math.sqrt(k/(k+len(r)))) for r in row['ratios']]
    expected = [list(week) for week in row['expected']]
    current = row['matchup_id']
    if row.get('remaining') is not None:
        expected[current-1] = list(row['remaining'])
    pairs = {int(w): v for w, v in row['pairings'].items()}
    weeks = sorted(pairs)
    trials, count = row['trials'], len(row['teams'])
    sums = [[0.]*count for _ in expected]
    probabilities = {}
    rng = random.Random(row['seed'])
    for _ in range(trials):
        strengths = [max(.2, rng.gauss(mean, sd)) for mean, sd in params]
        for week in weeks:
            scores = [rng.gauss(value*strengths[i], abs(value)*row['constants']['weekly_noise'])
                      for i, value in enumerate(expected[week-1])]
            for i, score in enumerate(scores):
                sums[week-1][i] += score/trials
            for a, b in pairs[week]:
                y = .5 if scores[a] == scores[b] else float(scores[a] > scores[b])
                key = f'{week}:{row["teams"][a]["id"]}:{row["teams"][b]["id"]}'
                probabilities[key] = probabilities.get(key, 0)+y/trials
        # season-v1 draws all teams even after they leave the playoff bracket.
        for week in range(row['rules']['regular'], len(expected)):
            for i, value in enumerate(expected[week]):
                rng.gauss(value*strengths[i], abs(value)*row['constants']['weekly_noise'])
    return {'weekly_means': sums, 'win_probabilities': probabilities}


def _metrics(rows):
    if not rows:
        return {'team_week_mae': None, 'win_brier': None, 'expected_wins_mae': None, 'wins_range_80_coverage': None}
    n = len(rows)
    return {'team_week_mae': sum(r['points_error'] for r in rows)/n,
            'win_brier': sum(r['brier'] for r in rows)/n,
            'expected_wins_mae': sum(r['wins_error'] for r in rows)/n,
            'wins_range_80_coverage': sum(r['covered'] for r in rows if r['covered'] is not None)/sum(r['covered'] is not None for r in rows)
                if any(r['covered'] is not None for r in rows) else None}


# The demotion tripwire scores the promoted season-v2.1 arm against season-v1.
TRIPWIRE_ARM = 'v2_scaled'


def _conditions(horizons, *, single_version, arm, reference):
    """The #71 conditions for `arm` against `reference`, and whether they apply."""
    sufficient = single_version and all(
        horizons[h]['n_finished_matchups'] >= assumptions.SEASON_V2_MIN_MATCHUPS
        for h in assumptions.SEASON_V2_HORIZONS)
    improvements = {
        h: {metric: None for metric in ('win_brier', 'expected_wins_mae')}
        for h in ('4w', 'ROS')}
    one_week = coverage_ok = None
    if sufficient:
        for horizon, metrics in improvements.items():
            models = horizons[horizon]['models']
            for metric in metrics:
                a, b = models[arm][metric], models[reference][metric]
                metrics[metric] = a is not None and b is not None and a < b
        models = horizons['1w']['models']
        a, b = models[arm]['win_brier'], models[reference]['win_brier']
        one_week = a is not None and b is not None and a <= b + assumptions.SEASON_V2_1W_BRIER_TOLERANCE
        coverage = horizons['ROS']['models'][arm]['wins_range_80_coverage']
        coverage_ok = (coverage is not None and
                       assumptions.SEASON_V2_ROS_COVERAGE_MIN <= coverage <= assumptions.SEASON_V2_ROS_COVERAGE_MAX)
    conditions = {
        'sample_size': {'pass': sufficient, 'single_parameter_version': single_version,
                        'minimum_per_horizon': assumptions.SEASON_V2_MIN_MATCHUPS},
        'long_horizon_improvement': {'pass': all(all(m.values()) for m in improvements.values()) if sufficient else None,
                                     'comparisons': improvements},
        'one_week_brier': {'pass': one_week, 'tolerance': assumptions.SEASON_V2_1W_BRIER_TOLERANCE},
        'ros_coverage': {'pass': coverage_ok, 'minimum': assumptions.SEASON_V2_ROS_COVERAGE_MIN,
                         'maximum': assumptions.SEASON_V2_ROS_COVERAGE_MAX}}
    # A parameter version captured without an arm (or its reference) has nothing to score.
    applicable = not sufficient or all(horizons['ROS']['models'][m]['win_brier'] is not None for m in (arm, reference))
    failed = sufficient and applicable and not all(c['pass'] for c in conditions.values())
    result = ('not_applicable' if not applicable else 'fail' if failed else 'pass') if sufficient else 'insufficient'
    return conditions, result, failed


def _promotion_gate(horizons, *, single_version):
    """season-v2.1 vs season-v1 on saved pregame freezes. A fail asks the owner to
    review `courtside season --forecast season-v1`; nothing reverts automatically."""
    conditions, result, failed = _conditions(horizons, single_version=single_version, arm=TRIPWIRE_ARM, reference='v1')
    return {'gate': f'{assumptions.SEASON_V21_VERSION} vs season-v1 demotion tripwire',
            'gate_result': result, 'conditions': conditions, 'owner_review_required': failed}


def _shadow_gates(horizons, *, single_version):
    """Each season v3 shadow arm under the same conditions against season-v1 and season-v2.1.

    Descriptive only: a pass promotes nothing and a fail requires no review.
    """
    gates = {}
    for arm in SHADOW_ARMS:
        gates[arm] = {'label': assumptions.SEASON_V3_ARMS[arm]['label']}
        for name, reference in (('vs_season_v1', 'v1'), ('vs_season_v21', TRIPWIRE_ARM)):
            conditions, result, _ = _conditions(horizons, single_version=single_version, arm=arm, reference=reference)
            gates[arm][name] = {'gate_result': result, 'conditions': conditions}
    return gates


def report(db, *, captures=None, pooled=False):
    """pooled=True scores every version together: descriptive only, never gate credit."""
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    empty = {'target_matchups': assumptions.SEASON_V2_MIN_MATCHUPS,
             'promotion': f'{assumptions.SEASON_V21_VERSION} promoted by {assumptions.SEASON_V21_PROMOTION}',
             'preseason_gate': 'unverified_stop', 'historical_conjunct': 'waived by owner 2026-11-02',
             'owner_approval_required': False, 'owner_approval': assumptions.SEASON_V21_PROMOTION,
             'rollback': 'courtside season --forecast season-v1', 'horizons': {}}
    if captures is None:
        captures = list(db.execute('SELECT account_id,season,captured_at,payload FROM season_replays ORDER BY captured_at')) if 'season_replays' in tables else []
    versions = defaultdict(list)
    for capture in captures:
        row = json.loads(capture[3])
        shadow = row.get('season_v2')
        if shadow:
            version = hashlib.sha256(json.dumps({'sources': shadow['parameters']['sources'], 'champion': shadow['champion'],
                'version': shadow['version'], 'implementation': shadow.get('implementation_sha256'), 'availability': shadow.get('availability_version')}, sort_keys=True).encode()).hexdigest()
            versions[version].append(capture)
    if len(versions) > 1 and not pooled:
        empty['versions'] = {version: report(db, captures=rows) for version, rows in versions.items()}
        empty['horizons'] = {h: {'n_finished_matchups': 0, 'models': {m: _metrics([]) for m in MODELS}} for h in assumptions.SEASON_V2_HORIZONS}
        empty.update(_promotion_gate(empty['horizons'], single_version=False))
        empty['shadow_gates'] = _shadow_gates(empty['horizons'], single_version=False)
        empty['owner_review_required'] = any(v['owner_review_required'] for v in empty['versions'].values())
        empty['basis'] = 'Mixed frozen parameter versions are scored separately; no aggregate gate credit. Review the per-version gate results. No automated promotion or reversion. Gate failure triggers owner review.'
        # Code churn starts a new version; the pooled view keeps the running record visible.
        empty['pooled'] = {'basis': 'Every saved version pooled: descriptive only, no gate credit.',
                           'versions': len(versions), 'horizons': report(db, captures=captures, pooled=True)['horizons']}
        empty['out_spells'] = out_spells(captures)
        return empty
    empty['parameter_version'] = None if pooled else next(iter(versions), None)
    outcomes = {(a, s, w, frozenset((h, v))): (h, v, json.loads(scores), stamp)
                for a, s, w, h, v, scores, stamp in db.execute('SELECT * FROM simulation_outcomes')} if 'simulation_outcomes' in tables else {}
    v1_cache = {}
    for horizon in assumptions.SEASON_V2_HORIZONS:
        scores = {model: [] for model in MODELS}
        seen, finished = set(), set()
        for aid, year, stamp, raw in captures:
            row = json.loads(raw)
            shadow = row.get('season_v2')
            if not shadow or row.get('backfilled'):
                continue
            current = row['matchup_id']
            window = next((w for w in row['calendar'] if w['week'] == current), None)
            tipoff = row.get('season_v2_inputs', {}).get('first_tipoff')
            if (not window or row['scoring_date'] != window['start'] or any(row.get('fixed') or [])
                    or not tipoff or datetime.fromisoformat(stamp) >= datetime.fromisoformat(tipoff)):
                continue
            key = aid, year, current
            if key in seen:
                continue
            seen.add(key)  # Never select a later capture on the basis of its outcomes.
            end = row['rules']['regular']
            length = assumptions.SEASON_V2_WEEKS[horizon]
            if length is not None:
                end = min(end, current+length-1)
            target_pairs = [(int(w), a, b) for w, pairs in row['pairings'].items() if current <= int(w) <= end for a, b in pairs]
            joined = []
            for week, a, b in target_pairs:
                ids = row['teams'][a]['id'], row['teams'][b]['id']
                observed = outcomes.get((aid, year, week, frozenset(ids)))
                if observed is None or datetime.fromisoformat(observed[3]) <= datetime.fromisoformat(stamp):
                    break
                actual = observed[2] if observed[0] == ids[0] else observed[2][::-1]
                joined.append((week, a, b, ids, actual))
            if len(joined) != len(target_pairs) or not joined:
                continue
            frozen = shadow['horizon_forecasts'][horizon]
            if key not in v1_cache:
                v1_cache[key] = _v1_predictions(row)
            predictions = {'v1': v1_cache[key], 'v2': frozen['v2'], 'espn_only': frozen['espn_only'],
                           **{arm: frozen.get(arm) for arm in ('v2_scaled', *SHADOW_ARMS)}}
            # One team-horizon expected-wins error, not a season-final forecast
            # scored against a shorter horizon. Outcomes share the same cohort.
            accum = {model: defaultdict(lambda: [0., 0., 0., 0., 0]) for model in scores}
            for week, a, b, ids, actual in joined:
                finished.add((aid, year, week, frozenset(ids)))
                y = .5 if actual[0] == actual[1] else float(actual[0] > actual[1])
                for model in scores:
                    if model in ('v2_scaled', *SHADOW_ARMS) and predictions[model] is None:
                        continue  # Captured before the arm existed, or without its private inputs.
                    if model == 'record_only':
                        rates = []
                        for i in (a, b):
                            r = row['teams'][i]['record']
                            gp = sum(r.get(k, 0) for k in ('wins', 'losses', 'ties'))
                            rates.append((r['wins']+.5*r.get('ties', 0))/gp if gp else .5)
                        p = rates[0]*(1-rates[1]) / (rates[0]*(1-rates[1])+rates[1]*(1-rates[0])) if rates[0]*(1-rates[1])+rates[1]*(1-rates[0]) else .5
                        means = [None, None]  # A record-only baseline has no point forecast.
                    else:
                        forecast = predictions[model]
                        p = forecast['win_probabilities'][f'{week}:{ids[0]}:{ids[1]}']
                        means = [forecast['weekly_means'][week-1][i] for i in (a, b)]
                    for side, i in enumerate((a, b)):
                        r = accum[model][i]
                        probability, outcome = (p, y) if side == 0 else (1-p, 1-y)
                        r[0] += abs(means[side]-actual[side]) if means[side] is not None else 0
                        r[1] += (probability-outcome)**2
                        r[2] += probability
                        r[3] += outcome
                        r[4] += 1
            for model, teams in accum.items():
                for i, values in teams.items():
                    point_error, brier, expected, actual, n = values
                    covered = None
                    if model in ('v2', 'v2_scaled', *SHADOW_ARMS) and horizon == 'ROS':
                        ranges = shadow['teams'] if model == 'v2' else shadow[model]['teams']
                        t = next(t for t in ranges if t['id'] == row['teams'][i]['id'])
                        record = row['teams'][i]['record']
                        final = actual+record['wins']+.5*record.get('ties', 0)
                        covered = t['wins_range_80'][0] <= final <= t['wins_range_80'][1]
                    scores[model].append({'points_error': point_error/n, 'brier': brier/n,
                                          'wins_error': abs(expected-actual), 'covered': covered})
        n = len(finished)
        models = {model: _metrics(rows if n >= assumptions.SEASON_V2_MIN_MATCHUPS else []) for model, rows in scores.items()}
        models['record_only']['team_week_mae'] = None
        empty['horizons'][horizon] = {'n_finished_matchups': n, 'models': models}
    empty.update(_promotion_gate(empty['horizons'], single_version=bool(versions) and not pooled))
    empty['shadow_gates'] = _shadow_gates(empty['horizons'], single_version=bool(versions) and not pooled)
    empty['basis'] = 'Matched first-day, zero-bank pregame freezes; same completed horizon; 60 unique finished pairings required per horizon. Record-only has no points forecast. No automated promotion or reversion. Gate failure triggers owner review.'
    empty['out_spells'] = out_spells(captures)
    return empty


def out_spells(captures):
    """Snapshot-observed spells; last observed OUT is right-censored, never returned."""
    histories = defaultdict(dict)
    stamps = defaultdict(set)
    for aid, year, stamp, raw in captures:
        stamps[aid, year].add(stamp)
        row = json.loads(raw)
        for team in row.get('teams', []):
            for p in team.get('players', []):
                histories[aid, year, p['id']][stamp] = p.get('injury')
    for (aid, year, _), history in histories.items():
        # Leaving the observed roster censors a spell; later reappearance is
        # never used to manufacture a completed return across that gap.
        for stamp in stamps[aid, year]:
            history.setdefault(stamp, None)
    spells = []
    for history in histories.values():
        start = last = None
        for stamp, status in sorted(history.items()):
            day = datetime.fromisoformat(stamp).date()
            if status in {'OUT', 'INJURY_RESERVE'}:
                start = start or day
                last = day
            elif status in {'ACTIVE', 'DAY_TO_DAY'} and start is not None:
                spells.append(((day-start).days, True))
                start = last = None
            elif status not in {'ACTIVE', 'DAY_TO_DAY'} and start is not None:
                spells.append(((last-start).days, False))
                start = last = None
        if start is not None:
            spells.append(((last-start).days, False))
    completed = sum(event for _, event in spells)
    survival, curve, risk = 1., [], len(spells)
    for day in sorted({duration for duration, _ in spells}):
        events = sum(duration == day and event for duration, event in spells)
        censored = sum(duration == day and not event for duration, event in spells)
        if events:
            survival *= 1-events/risk
        curve.append({'days': day, 'at_risk': risk, 'returns': events, 'censored': censored, 'survival': survival})
        risk -= events+censored
    sufficient = completed >= assumptions.SEASON_V2_MIN_COMPLETED_SPELLS
    return {'completed_spells': completed, 'censored_spells': len(spells)-completed,
            'status': 'pass' if sufficient else 'insufficient', 'kaplan_meier': curve if sufficient else None,
            'basis': 'Snapshot-observed OUT/IR spells, interval-timed returns and right censoring; not medical injury duration. No return parameter consumer.'}
