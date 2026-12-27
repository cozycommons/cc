import math
import random
from collections import defaultdict
from statistics import mean

# `v1` is the refitted v1 with its original forecast, `v1_deployed` the same artifact served by
# today's code: a gap between them is a serving regression in production.
MODELS = ('persistence', 'v1', 'v1_deployed', 'v2', 'calibrated')


def slope(points):
    intercept, beta = 0.0, 0.0
    for _ in range(25):
        a = b = c = u = v = 0.0
        for x, y in points:
            p = 1 / (1 + math.exp(max(-35, min(35, -intercept - beta * x))))
            w = p * (1 - p)
            a += w
            b += w * x
            c += w * x * x
            u += y - p
            v += (y - p) * x
        det = a * c - b * b
        if det < 1e-10:
            return None
        di, db = (u * c - v * b) / det, (v * a - u * b) / det
        intercept += di
        beta += db
        if abs(di) + abs(db) < 1e-6:
            return beta
    return None


def availability_scores(rows):
    if not rows:
        return {}
    bins = defaultdict(list)
    ties = defaultdict(list)
    logits = []
    loss = brier = 0.0
    for p, y in rows:
        brier += (p - y) ** 2
        bins[min(9, int(p * 10))].append(p - y)
        ties[p].append(1 - y)
        p = max(1e-6, min(1 - 1e-6, p))
        logits.append((math.log(p / (1 - p)), y))
        loss -= math.log(p if y else 1 - p)
    failures = seen = area = 0
    for _, events in sorted(ties.items()):
        seen += len(events)
        failures += sum(events)
        area += sum(events) * failures / seen
    n = len(rows)
    return {'n': n, 'brier': brier / n, 'log_loss': loss / n,
            'ece': sum(abs(sum(x)) for x in bins.values()) / n,
            'slope': slope(logits), 'failure_pr_auc': area / failures if failures else None}


def censor_survival(labels):
    events = defaultdict(int)
    censored = defaultdict(int)
    for label in labels:
        if label.wait is None:
            censored[label.observed_min] += 1
        else:
            events[label.wait] += 1
    remaining, probability = len(labels), 1.0
    survival = {}
    for t in sorted(set(events) | set(censored) | set(range(61))):
        survival[t] = probability
        remaining -= events[t]
        if remaining:
            probability *= 1 - censored[t] / remaining
        remaining -= censored[t]
    return survival


def wait_scores(rows, survival):
    values = defaultdict(list)
    for label, prediction in rows:
        observed = label.wait if label.wait is not None else 60
        weight = 1 / max(1e-8, survival[observed])
        if label.wait is not None or label.observed_min >= 60:
            values['mae'].append((abs(prediction['restricted'] - observed), weight))
            for q in (50, 90):
                residual = observed - (prediction[f'p{q}'] or 60)
                values[f'pinball_{q}'].append((residual * (q / 100 - int(residual < 0)), weight))
        for t in range(1, 61):
            event = label.passage(t)
            if event is None:
                continue
            w = weight if event else 1 / max(1e-8, survival[t])
            p = prediction['cdf'][t]
            values['ibs'].append(((p - event) ** 2, w))
            if t in (5, 10, 15):
                values[f'predicted_{t}'].append((p, w))
                values[f'observed_{t}'].append((event, w))
    return values


def summarize(scores):
    return {key: sum(v * w for v, w in rows) / sum(w for _, w in rows)
            for key, rows in scores.items() if rows}


def paired(daily, samples=400):
    days = sorted(daily)
    rng = random.Random(18)
    blocks = [rng.choices(days, k=len(days)) for _ in range(samples)]
    result = {}
    for metric in ('brier', 'log_loss', 'mae', 'ibs', 'pinball_50', 'pinball_90',
                   'excess_min', 'failed_arrival', 'false_go'):
        sums = {(day, model): (sum(v * w for v, w in scores[model][metric]),
                               sum(w for _, w in scores[model][metric]))
                for day, scores in daily.items() for model in MODELS}
        def estimate(group, name):
            num = sum(sums[d, name][0] for d in group)
            den = sum(sums[d, name][1] for d in group)
            return num / den if den else None

        for i, left in enumerate(MODELS):
            for right in MODELS[:i]:
                def difference(group):
                    a, b = estimate(group, left), estimate(group, right)
                    return a - b if a is not None and b is not None else None

                delta = difference(days)
                if delta is None:
                    continue
                draws = sorted(d for group in blocks if (d := difference(group)) is not None)
                n = len(draws)
                result.setdefault(f'{left}-{right}', {})[metric] = {
                    'delta': delta, 'ci95': [draws[int(n * 0.025)], draws[int(n * 0.975)]] if n else None}
    return result


class Scorecard:
    def __init__(self):
        self.available = defaultdict(list)
        self.waits = []
        self.daily = defaultdict(lambda: {m: defaultdict(list) for m in MODELS})
        self.slices = defaultdict(lambda: {m: [] for m in MODELS})

    def record(self, day, tags, need, horizon, actual, probabilities):
        for name, p in probabilities.items():
            self.available[name, need, horizon].append((p, actual))
            error = (p - actual) ** 2
            self.daily[day][name]['brier'].append((error, 1))
            likelihood = p if actual else 1 - p
            self.daily[day][name]['log_loss'].append((-math.log(max(1e-6, min(1 - 1e-6, likelihood))), 1))
            for tag in tags:
                self.slices[tag][name].append(error)

    def recommend(self, day, candidates):
        if len(candidates) < 2 or any(c[1] is None for c in candidates):
            return
        optimum = min(c[1] for c in candidates)
        for name in MODELS:
            costs, actual, failed, go = min(candidates, key=lambda c: c[0][name])
            scores = self.daily[day][name]
            scores['excess_min'].append((actual - optimum, 1))
            scores['failed_arrival'].append((failed, 1))
            if go[name]:
                scores['false_go'].append((failed, 1))

    def report(self):
        survival = censor_survival([label for _, label, _ in self.waits])
        for day, label, predictions in self.waits:
            for name, pred in predictions.items():
                for key, values in wait_scores([(label, pred)], survival).items():
                    self.daily[day][name][key].extend(values)
        results = {}
        for name in MODELS:
            pooled = defaultdict(list)
            for scores in self.daily.values():
                for key, values in scores[name].items():
                    pooled[key].extend(values)
            by_need = {f'{need}/{h}': availability_scores(rows)
                       for (m, need, h), rows in self.available.items() if m == name}
            combined = [row for (m, _, _), rows in self.available.items() if m == name for row in rows]
            results[name] = {'overall': {**availability_scores(combined), **summarize(pooled),
                                         'recommendations': len(pooled['excess_min']), 'go': len(pooled['false_go'])},
                             'availability': by_need}
        return {'models': results, 'paired': paired(self.daily), 'days': len(self.daily), 'waits': len(self.waits),
                'slices': {k: {name: {'brier': mean(rows), 'n': len(rows)} for name, rows in group.items()}
                           for k, group in self.slices.items()}}
