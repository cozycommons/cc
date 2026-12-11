"""Pure research scoring; stdlib only, no I/O or live forecast imports.

Public signatures (all containers are ordinary lists/dicts)::

    brier_score(probabilities, outcomes) -> float
    reliability_curve(probabilities, outcomes, *, bins=10) -> list[dict]
    murphy_decomposition(probabilities, outcomes, *, bins=10) -> dict
    log_loss(probabilities, outcomes, *, trials) -> float
    randomized_pit(samples, actual, *, u) -> float
    central_interval_coverage(samples, actual, *, level=0.8) -> dict
    scale_margins(weekly_margin_draws, scale) -> list[list[float]]
    win_probability(margin_draws, *, scale=1.0) -> float
    win_count_samples(weekly_margin_draws, *, scale=1.0) -> list[float]
    league_fold(league_key, *, folds=5) -> int
    cross_fit_scale(rows, *, folds=5, bounds=(0.25, 4.0), grid_size=151) -> dict
    paired_difference_interval(rows, candidate_losses, reference_losses, *,
                               resamples=2000, block_weeks=4, seed=0) -> dict

Matchup input contract is unchanged: each row has league_key, origin, horizon,
week, a, b, margin_draws (trial-aligned list), actual_margin (float or None).
league_key is a nonempty string; origin is an ISO date; week/a/b are strings or
integers. Each physical pairing occurs once per league/origin/horizon/week,
never twice with reversed sides. horizon is '1w', '2w', etc., or 'ROS'. For ROS,
the number of distinct supplied weeks in that league/origin sets the band: one
week is '1w', otherwise '2w+'. Supply the complete scheduled horizon, including
rows with unknown actuals. Unknown actuals are excluded, never scored as zero.
Trials must align within each league/origin/horizon; different groups may use
different counts. Weekly lists for win_count_samples must all be for the SAME
team (reverse margins when it is side b), with the SAME trial index throughout.
Team ROS samples/actuals are nonnegative multiples of 0.5, including ties.

Scores weight each observed matchup row equally, just as season_replay does;
each horizon is reported separately. The 2w+ fit pools its rows (so overlapping
origins and longer horizons receive their explicit row weight). Brier uses
half-win targets y in {0, .5, 1}; log loss is fractional Bernoulli cross entropy,
NOT a three-class tie score. Log probabilities alone are clipped to
epsilon=1/(2*(T+1)), the Jeffreys half-count endpoint for T Monte Carlo trials.
This avoids infinite loss at empirical 0/1 without silently changing Brier.
`trials` is a positive integer or one positive integer per observation.

Reliability uses ten fixed equal-width bins by default, [j/B,(j+1)/B), with 1
in the last bin. Fixed boundaries avoid outcome-dependent bin choices; counts
and empty bins are retained. Murphy's exact finite-sample identity is
BS = reliability - resolution + uncertainty + within_bin, where uncertainty
is Var(y), NOT ybar*(1-ybar) when ties occur, and within_bin is the weighted
sum of Var(p|bin)-2*Cov(p,y|bin). All variances use population denominators.
The within-bin term can be negative; binning need not preserve raw Brier.

Randomized PIT is F(actual-) + u*P(actual), with caller-supplied u in [0,1).
Draw independent uniforms per observational unit, freeze them, and REUSE them
across paired arms; never draw separately per trial. Coverage integrates this
randomization: the fraction of that PIT atom in [(1-level)/2,(1+level)/2].
Thus it randomizes inclusion at discrete boundaries honestly without adding
Monte Carlo noise. Inclusive empirical-quantile coverage is also returned but
is descriptive only. These are empirical-distribution diagnostics, not an
assertion of exact finite-T coverage of the unknown generating distribution.

Cross fitting hashes whole leagues (SHA-256, domain 'season-calibration-v1:')
into fixed folds. Each band's scale is chosen on all OTHER folds by Brier on a
bounded fixed grid plus identity s=1 when in bounds. A finite-draw objective is
stepwise and need not be unimodal: grid search is deliberate, not a claimed
continuous optimum. Equal objectives choose the scale closest to 1, then the
smaller scale. Empty held-out bands are omitted; a held-out band with no training
data raises ValueError. Per-fold scales, input-aligned OOF predictions/losses,
and row-weighted scores by horizon and band are returned. No final all-TUNE fit
is performed here. Hash folds hold out leagues, NOT shared NBA outcomes/seasons.

Paired intervals take input-aligned scalar loss lists (None means unknown),
require matching missingness, and accept ONE horizon per call. They resample
whole leagues and moving blocks of four actual calendar origin weeks, sharing
each calendar draw across ALL leagues and both arms. Missing calendar weeks
remain empty slots, never get compressed into adjacent observations. Return
separate league_90, calendar_week_90 and joint_90 percentile intervals on
candidate-reference; joint_90 is the predeclared comparison interval. Empty
replicates are skipped and counted. Scales/predictions are fixed in this helper:
it does not refit the cross-fitting procedure inside bootstrap replicates.

Why not import season_replay.paired_report? On research/season-replay-2025 that
helper only resamples ordered cutoff rows, assumes v1 and a fixed metric schema,
and imports live forecast modules transitively. It has no league-cluster helper.
Here we retain its paired moving-block/ratio-of-sums and interpolated-percentile
semantics in an independent implementation, adding league clusters and calendar
gaps. These descriptive intervals cannot identify uncertainty across NBA seasons
or correct selection among many candidates. No live surface consumes this file.
"""

from bisect import bisect_left, bisect_right
from collections import Counter, defaultdict
from datetime import date, timedelta
import hashlib
import math
import random


def _finite(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ValueError('Expected a finite number')
    return float(value)


def _positive_int(value, name):
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise ValueError(f'{name} must be a positive integer')
    return value


def _mean(values):
    return math.fsum(values) / len(values)


def _pairs(probabilities, outcomes):
    if not probabilities or len(probabilities) != len(outcomes):
        raise ValueError('Nonempty equally sized probabilities and outcomes required')
    p, y = list(map(_finite, probabilities)), list(map(_finite, outcomes))
    if any(not 0 <= x <= 1 for x in p) or any(x not in (0, .5, 1) for x in y):
        raise ValueError('Probabilities must be in [0,1]; outcomes must be 0, .5 or 1')
    return p, y


def brier_score(probabilities, outcomes):
    p, y = _pairs(probabilities, outcomes)
    return _mean([(a-b)**2 for a, b in zip(p, y)])


def _binned(probabilities, outcomes, bins):
    p, y = _pairs(probabilities, outcomes)
    _positive_int(bins, 'bins')
    groups = [[] for _ in range(bins)]
    for a, b in zip(p, y):
        groups[min(bins-1, int(a*bins))].append((a, b))
    return p, y, groups


def reliability_curve(probabilities, outcomes, *, bins=10):
    _, _, groups = _binned(probabilities, outcomes, bins)
    return [{'lower': j/bins, 'upper': (j+1)/bins, 'count': len(group),
             'mean_probability': _mean([p for p, _ in group]) if group else None,
             'outcome_rate': _mean([y for _, y in group]) if group else None}
            for j, group in enumerate(groups)]


def murphy_decomposition(probabilities, outcomes, *, bins=10):
    p, y, groups = _binned(probabilities, outcomes, bins)
    ybar = _mean(y)
    reliability, resolution, within = [], [], []
    for group in groups:
        if not group:
            continue
        pb, yb = _mean([a for a, _ in group]), _mean([b for _, b in group])
        weight = len(group)/len(p)
        reliability.append(weight*(pb-yb)**2)
        resolution.append(weight*(yb-ybar)**2)
        within.append(weight*_mean([(a-pb)**2-2*(a-pb)*(b-yb) for a, b in group]))
    return {'brier': brier_score(p, y), 'reliability': math.fsum(reliability),
            'resolution': math.fsum(resolution),
            'uncertainty': _mean([(b-ybar)**2 for b in y]),
            'within_bin': math.fsum(within), 'count': len(p)}


def log_loss(probabilities, outcomes, *, trials):
    p, y = _pairs(probabilities, outcomes)
    counts = trials if isinstance(trials, list) else [trials]*len(p)
    if len(counts) != len(p):
        raise ValueError('One trial count per probability required')
    losses = []
    for a, b, n in zip(p, y, counts):
        epsilon = 1/(2*(_positive_int(n, 'trials')+1))
        q = min(1-epsilon, max(epsilon, a))
        losses.append(-b*math.log(q)-(1-b)*math.log1p(-q))
    return _mean(losses)


def _win_atom(samples, actual):
    if not samples:
        raise ValueError('Nonempty win samples required')
    values, actual = list(map(_finite, samples)), _finite(actual)
    if any(v < 0 or not (2*v).is_integer() for v in [*values, actual]):
        raise ValueError('Win totals must be nonnegative multiples of 0.5')
    values.sort()
    left, right = bisect_left(values, actual), bisect_right(values, actual)
    return values, left/len(values), (right-left)/len(values)


def randomized_pit(samples, actual, *, u):
    _, left, mass = _win_atom(samples, actual)
    u = _finite(u)
    if not 0 <= u < 1:
        raise ValueError('u must be in [0,1)')
    return left+u*mass


def central_interval_coverage(samples, actual, *, level=0.8):
    values, left, mass = _win_atom(samples, actual)
    level = _finite(level)
    if not 0 < level < 1:
        raise ValueError('level must be between zero and one')
    lo, hi = (1-level)/2, (1+level)/2
    coverage = (max(0., min(left+mass, hi)-max(left, lo))/mass
                if mass else float(lo <= left <= hi))
    lower = values[max(0, math.ceil(lo*len(values))-1)]
    upper = values[min(len(values)-1, math.ceil(hi*len(values))-1)]
    return {'level': level, 'coverage': min(1., coverage),
            'inclusive_coverage': float(lower <= actual <= upper),
            'lower': lower, 'upper': upper}


def scale_margins(weekly_margin_draws, scale):
    scale = _finite(scale)
    if scale < 0 or not weekly_margin_draws or not weekly_margin_draws[0]:
        raise ValueError('Nonnegative scale and nonempty weekly trial lists required')
    n = len(weekly_margin_draws[0])
    result = []
    for draws in weekly_margin_draws:
        if len(draws) != n:
            raise ValueError('Weekly trials must align; unequal lengths cannot be zipped')
        draws = list(map(_finite, draws))
        mu = _mean(draws)
        # Preserve exact native ties at identity, avoiding cancellation roundoff.
        result.append(draws[:] if scale == 1 else
                      [_finite(mu+scale*(m-mu)) for m in draws])
    return result


def _win(margin):
    return .5 if margin == 0 else float(margin > 0)


def win_probability(margin_draws, *, scale=1.0):
    return _mean([_win(m) for m in scale_margins([margin_draws], scale)[0]])


def win_count_samples(weekly_margin_draws, *, scale=1.0):
    weeks = scale_margins(weekly_margin_draws, scale)
    return [math.fsum(_win(week[t]) for week in weeks) for t in range(len(weeks[0]))]


def league_fold(league_key, *, folds=5):
    _positive_int(folds, 'folds')
    if folds < 2 or not isinstance(league_key, str) or not league_key:
        raise ValueError('At least two folds and a nonempty string league_key required')
    digest = hashlib.sha256(('season-calibration-v1:'+league_key).encode()).digest()
    return int.from_bytes(digest, 'big') % folds


def _row_groups(rows):
    if not rows:
        raise ValueError('Nonempty matchup rows required')
    groups, seen = defaultdict(list), set()
    for i, row in enumerate(rows):
        league_fold(row['league_key'])
        if not isinstance(row['origin'], str) or date.fromisoformat(row['origin']).isoformat() != row['origin']:
            raise ValueError('origin must be an ISO date')
        h = row['horizon']
        if not isinstance(h, str) or not (h == 'ROS' or
                (h.endswith('w') and h[:-1].isdigit() and int(h[:-1]) >= 1)):
            raise ValueError('horizon must be a positive week count (e.g. 4w) or ROS')
        for key in ('week', 'a', 'b'):
            if isinstance(row[key], bool) or not isinstance(row[key], (str, int)):
                raise ValueError('week and team IDs must be strings or integers')
        if row['a'] == row['b']:
            raise ValueError('A team cannot play itself')
        group = (row['league_key'], row['origin'], h)
        key = (*group, row['week'], frozenset((row['a'], row['b'])))
        if key in seen:
            raise ValueError('Duplicate matchup (including reversed sides)')
        seen.add(key)
        groups[group].append(i)
    return groups


def _score(predictions):
    if not predictions:
        return {'count': 0, 'brier': None, 'log_loss': None}
    return {'count': len(predictions),
            'brier': _mean([r['brier'] for r in predictions]),
            'log_loss': _mean([r['log_loss'] for r in predictions])}


def _grid_probabilities(draws, scales):
    """Count signs in sorted draws without materializing T draws per scale."""
    mu, ordered = _mean(draws), sorted(draws)
    result = []
    for scale in scales:
        if scale == 0:
            result.append(_win(mu))
            continue
        # Search the actual floating-point affine expression, not an algebraic
        # threshold that can round differently at zero (a half-win atom).
        key = None if scale == 1 else lambda m: mu+scale*(m-mu)
        left = bisect_left(ordered, 0., key=key)
        right = bisect_right(ordered, 0., key=key)
        result.append((len(draws)-right+.5*(right-left))/len(draws))
    return result


def cross_fit_scale(rows, *, folds=5, bounds=(0.25, 4.0), grid_size=151):
    groups = _row_groups(rows)
    _positive_int(grid_size, 'grid_size')
    if grid_size < 2 or len(bounds) != 2:
        raise ValueError('At least two grid points and two bounds required')
    lo, hi = map(_finite, bounds)
    if not 0 <= lo < hi:
        raise ValueError('Scale bounds must satisfy 0 <= lower < upper')
    scales = sorted(set([lo+(hi-lo)*j/(grid_size-1) for j in range(grid_size)] +
                        ([1.] if lo <= 1 <= hi else [])))
    fold_ids = [league_fold(r['league_key'], folds=folds) for r in rows]
    bands, outcomes, probabilities = {}, {}, {}
    for group, indices in groups.items():
        weeks = len({rows[i]['week'] for i in indices}) if group[2] == 'ROS' else int(group[2][:-1])
        band = '1w' if weeks == 1 else '2w+'
        if len({len(rows[i]['margin_draws']) for i in indices}) != 1:
            raise ValueError('Trials must align within league/origin/horizon')
        for i in indices:
            bands[i] = band
            # Validate even unknown rows; a missing outcome is not a missing forecast.
            draws = scale_margins([rows[i]['margin_draws']], 1)[0]
            actual = rows[i]['actual_margin']
            if actual is None:
                continue
            outcomes[i] = _win(_finite(actual))
            # Endpoint validation rules out overflow over the entire grid.
            scale_margins([draws], hi)
            probabilities[i] = _grid_probabilities(draws, scales)
    if not outcomes:
        raise ValueError('No observed outcomes to cross fit')
    predictions, fits = [None]*len(rows), []
    for fold in range(folds):
        for band in ('1w', '2w+'):
            held = [i for i in outcomes if fold_ids[i] == fold and bands[i] == band]
            if not held:
                continue
            train = [i for i in outcomes if fold_ids[i] != fold and bands[i] == band]
            if not train:
                raise ValueError('Held-out band has no other-fold training observations')
            objectives = [_mean([(probabilities[i][j]-outcomes[i])**2 for i in train])
                          for j in range(len(scales))]
            best = min(range(len(scales)), key=lambda j: (objectives[j], abs(scales[j]-1), scales[j]))
            for i in held:
                p, y = probabilities[i][best], outcomes[i]
                predictions[i] = {'fold': fold, 'band': band, 'scale': scales[best],
                                  'probability': p, 'outcome': y, 'brier': (p-y)**2,
                                  'log_loss': log_loss([p], [y], trials=len(rows[i]['margin_draws']))}
            fits.append({'fold': fold, 'band': band, 'scale': scales[best],
                         'train_count': len(train), 'heldout_count': len(held),
                         'train_brier': objectives[best],
                         'heldout_scores': _score([predictions[i] for i in held])})
    return {'folds': fits, 'predictions': predictions, 'candidate_scales': scales,
            'scores_by_horizon': {h: _score([p for r, p in zip(rows, predictions)
                                           if p is not None and r['horizon'] == h])
                                  for h in sorted({r['horizon'] for r in rows})},
            'scores_by_band': {b: _score([p for p in predictions if p is not None and p['band'] == b])
                               for b in ('1w', '2w+')},
            'observed_count': len(outcomes), 'unknown_count': len(rows)-len(outcomes)}


def _quantile(values, q):
    values = sorted(values)
    at = (len(values)-1)*q
    lower, upper = math.floor(at), math.ceil(at)
    return values[lower]+(values[upper]-values[lower])*(at-lower)


def paired_difference_interval(rows, candidate_losses, reference_losses, *,
                               resamples=2000, block_weeks=4, seed=0):
    _row_groups(rows)
    _positive_int(resamples, 'resamples')
    _positive_int(block_weeks, 'block_weeks')
    if len({r['horizon'] for r in rows}) != 1:
        raise ValueError('Compare one horizon at a time')
    if len(rows) != len(candidate_losses) or len(rows) != len(reference_losses):
        raise ValueError('Loss lists must align exactly to matchup rows')
    cells = defaultdict(list)
    origins = [date.fromisoformat(r['origin']) for r in rows]
    start, end = min(origins), max(origins)
    if any((origin-start).days % 7 for origin in origins):
        raise ValueError('Origins must share a weekly calendar grid')
    weeks = [(start+timedelta(days=7*i)).isoformat() for i in range((end-start).days//7+1)]
    for r, a, b in zip(rows, candidate_losses, reference_losses):
        if (a is None) != (b is None):
            raise ValueError('Paired loss missingness must match')
        if a is not None:
            cells[r['league_key'], r['origin']].append(_finite(a)-_finite(b))
    if not cells:
        raise ValueError('No observed paired losses')
    totals = {key: (math.fsum(values), len(values)) for key, values in cells.items()}
    leagues = sorted({r['league_key'] for r in rows})
    rng, block = random.Random(seed), min(block_weeks, len(weeks))
    samples = {'league_90': [], 'calendar_week_90': [], 'joint_90': []}

    def estimate(league_counts, week_counts):
        numerator, denominator = [], 0
        for (league, origin), (total, count) in totals.items():
            weight = league_counts.get(league, 0)*week_counts.get(origin, 0)
            numerator.append(weight*total)
            denominator += weight*count
        return math.fsum(numerator)/denominator if denominator else None

    all_leagues, all_weeks = Counter(leagues), Counter(weeks)
    for _ in range(resamples):
        lc = Counter(rng.choice(leagues) for _ in leagues)
        selected = []
        while len(selected) < len(weeks):
            first = rng.randrange(len(weeks)-block+1)
            selected.extend(weeks[first:first+block])
        wc = Counter(selected[:len(weeks)])
        for key, lcounts, wcounts in (('league_90', lc, all_weeks),
                                      ('calendar_week_90', all_leagues, wc),
                                      ('joint_90', lc, wc)):
            value = estimate(lcounts, wcounts)
            if value is not None:
                samples[key].append(value)
    return {'estimate': estimate(all_leagues, all_weeks),
            **{key: [_quantile(values, .05), _quantile(values, .95)] if values else None
               for key, values in samples.items()},
            'resamples': resamples, 'effective_block_weeks': block,
            'valid_resamples': {key: len(values) for key, values in samples.items()},
            'skipped_empty': {key: resamples-len(values) for key, values in samples.items()},
            'count': sum(count for _, count in totals.values()),
            'league_count': len(leagues), 'calendar_week_count': len(weeks)}
