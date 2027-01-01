import math

HORIZONS = (5, 10, 15, 30, 60)
EPSILON = 1e-6


def logit(p):
    p = min(1 - EPSILON, max(EPSILON, p))
    return math.log(p / (1 - p))


def sigmoid(z):
    return 1 / (1 + math.exp(-max(-35, min(35, z))))


def fit(rows, min_support=80, validation=None):
    points = [(need, logit(p), int(y)) for need, _, _, p, y in rows if p is not None and y is not None]
    positives = sum(y for _, _, y in points)
    if len(points) < min_support or min(positives, len(points) - positives) < 20:
        return {}
    # Count the correlated horizons of a snapshot as one observation for the ridge penalty.
    penalty = 16 * len(HORIZONS)
    a, b = 1.0, 0.0
    for _ in range(20):
        aa = bb = penalty
        ab = 0.0
        da, db = penalty * (1 - a), -penalty * b
        for _, x, y in points:
            p = sigmoid(a * x + b)
            w = p * (1 - p)
            aa += w * x * x
            ab += w * x
            bb += w
            da += (y - p) * x
            db += y - p
        det = aa * bb - ab * ab
        step_a, step_b = (bb * da - ab * db) / det, (aa * db - ab * da) / det
        a, b = max(0.05, a + step_a), b + step_b
        if abs(step_a) + abs(step_b) < 1e-7:
            break
    curve = {'a': a, 'b': b, 'n': len(points), 'needs': sorted({need for need, _, _ in points})}
    table = {'pooled': curve}
    if validation is not None:
        from .metrics import availability_scores

        raw, fitted = [], []
        for need, h, count, p, y in validation:
            if p is not None and y is not None:
                raw.append((p, y))
                fitted.append((calibrate(table, need, h, count, p), y))
        if len(raw) < min_support:
            return {}
        before, after = availability_scores(raw), availability_scores(fitted)
        if any(after[key] > before[key] for key in ('brier', 'log_loss', 'ece')):
            return {}
    return table


def calibrate(table, need, minutes, count, probability):
    curve = (table or {}).get('pooled')
    if not curve or probability is None or minutes <= 0 or need not in curve['needs']:
        return probability
    p = sigmoid(curve['a'] * logit(probability) + curve['b'])
    return max(EPSILON, min(1 - EPSILON, p))
