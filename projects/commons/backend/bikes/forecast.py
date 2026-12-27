import math

from .calibration import calibrate
from .conditions import hour_factor
from .features import advance, calendar_group, day_type, interpolate

HORIZON_MIN = 60


def profile(model, station):
    return model.get('profiles', {}).get(station) or model.get('priors', {}).get('system', {})


def ebike_share(model, station):
    return profile(model, station).get('ebike_share', model.get('ebike_share', 0.0))


def rate(model, rates, short_name, when, hourly_mean=False):
    slots = profile(model, short_name).get(rates)
    if slots:
        hourly = slots[24 * calendar_group(when.date()) + when.hour] if hourly_mean else interpolate(slots, when)
    else:
        slots = model[rates].get(short_name)
        if not slots:
            return 0.0
        hourly = slots[24 * day_type(when) + when.hour] / 100
    return hourly * model['month_factor'][when.month - 1] * hour_factor(model, when)


def flows(model, station, start, minutes, dock=None, offset=0):
    elapsed = 0.0
    trend = 0.0
    if dock:
        trend = max(-0.4, min(0.4, 0.09 * (dock.delta_5m or 0) + 0.025 * (dock.delta_15m or 0)
                              + 0.1 * dock.pressure))
    step = 5 if trend or model.get('profiles') else 60
    while elapsed < minutes - 1e-9:
        when = advance(start, elapsed)
        span = min(minutes - elapsed, 60 - when.minute - when.second / 60 - when.microsecond / 60e6, step)
        middle = advance(when, span / 2)
        bias = trend * math.exp(-(offset + elapsed) / 10)
        up = rate(model, 'arrivals', station, middle) * (1 + bias) / 60
        down = rate(model, 'stations', station, middle) * (1 - bias) / 60
        yield span, up if not dock or dock.returning else 0.0, down if not dock or dock.renting else 0.0
        elapsed += span


def ticks(span, up, down):
    n = max(1, math.ceil(span * (up + down) / 0.2))
    dt = span / n
    return n, dt, up * dt, down * dt


def move(p, up, down, half_survival=1.0):
    if len(p) == 1:
        return p.copy()
    # A full station blocks the first-return hazard for its half of a boundary crossing.
    survival = half_survival * half_survival
    stay, gain, loss = (1 - up - down) * survival, up * survival, down * survival
    q = [mass * stay + left * gain + right * loss for mass, left, right in zip(p, [0.0] + p, p[1:] + [0.0])]
    q[0] = p[0] * (1 - up) * survival + p[1] * loss
    q[-2] += p[-1] * down * (half_survival - survival)
    q[-1] = p[-1] * (1 - down) + p[-2] * up * half_survival
    return q


def distribution(model, short_name, count, capacity, start, minutes, share=1.0, dock=None):
    p = [0.0] * (capacity + 1)
    p[min(max(count, 0), capacity)] = 1.0
    for span, up, down in flows(model, short_name, start, minutes, dock):
        n, _, gain, loss = ticks(span, up * share, down * share)
        for _ in range(n):
            p = move(p, gain, loss)
    return p


def coupled(capacity, share, bikes, ebikes, mean):
    # Bernstein bound for the attempted move count. Omit less than exp(-25) of its upper tail.
    radius = math.ceil(mean + math.sqrt(50 * mean) + 50 / 3)
    index = {}
    missing = []
    for total in range(max(0, bikes - radius), min(capacity, bikes + radius) + 1):
        for electric in range(max(0, ebikes - radius), min(total, ebikes + radius) + 1):
            if not electric:
                missing.append(len(index))
            index[total, electric] = len(index)
    rows = []
    for (total, electric), i in index.items():
        classic = total - electric
        e = electric * share
        c = classic * (1 - share)
        take_classic = (c + 1 - share) / (e + c + 1 - share) if share != 1 else float(not electric)
        take_electric = (e + share) / (e + c + share) if share else float(not classic)
        rows.append((i, index.get((total - 1, electric), -1), index.get((total - 1, electric - 1), -1),
                     index.get((total + 1, electric), -1), index.get((total + 1, electric + 1), -1),
                     take_classic, take_electric, total == capacity, not total))
    p = [0.0] * (len(rows) + 1)  # Missing neighbors read the final zero.
    p[index[bikes, ebikes]] = 1.0
    return rows, p, missing


def propagate(p, span, up, down, share, rows, legacy=False):
    # Uniformization: condition on the Poisson number of attempted moves, including blocked moves.
    intensity = up + down
    if not intensity:
        return p
    gain, loss = up / intensity, down / intensity
    if rows:
        classic, electric = gain * (1 - share), gain * share
        kernel = [(i, a, b, c, d, x * loss, y * loss, gain * full + loss * empty)
                  for i, a, b, c, d, x, y, full, empty in rows]
    chunks = max(1, math.ceil(span * intensity / 100))
    mean = span * intensity / chunks
    for _ in range(chunks):
        # A binomial mixture reproduces the old discrete ticks for unversioned artifacts.
        steps = math.ceil(mean / 0.2) if legacy else None
        weight = (1 - mean / steps) ** steps if steps else math.exp(-mean)
        result = [x * weight for x in p]
        n = 0
        while n < mean or weight > 1e-10:
            n += 1
            weight *= mean / n
            if steps:
                weight *= (steps - n + 1) / (steps - mean)
            if rows:
                p = [p[i] * stay + p[a] * classic + p[b] * electric + p[c] * x + p[d] * y
                     for i, a, b, c, d, x, y, stay in kernel] + [0.0]
            else:
                p = move(p, gain, loss)
            result = [x + weight * y for x, y in zip(result, p)]
        mass = sum(result)
        p = [x / mass for x in result]
    return p


def availability(model, dock, need, start, horizons):
    capacity = dock.bikes + dock.docks
    station = dock.short_name
    share = ebike_share(model, station)
    count = {'bike': dock.bikes, 'dock': dock.docks, 'ebike': dock.ebikes}[need]
    serving = dock.returning if need == 'dock' else dock.renting
    horizons = sorted(set(horizons))
    if not serving or dock.stale(start):
        return dict.fromkeys(horizons)
    result = {}
    intervals = {}
    elapsed = -min(15, (dock.report_age_s(start) or 0) / 60)
    for minutes in horizons:
        if minutes > HORIZON_MIN:
            result[minutes] = None
        elif capacity <= 0 or minutes <= 0:
            result[minutes] = float(count > 0 and capacity > 0)
        else:
            intervals[minutes] = list(flows(model, station, advance(start, elapsed), minutes - elapsed,
                                            dock, max(0, elapsed)))
            elapsed = minutes
    if not intervals:
        return result
    if need == 'ebike':
        mean = sum(span * (up + down) for segments in intervals.values() for span, up, down in segments)
        rows, p, absent = coupled(capacity, share, dock.bikes, min(dock.bikes, dock.ebikes), mean)
    else:
        rows = None
        p = [0.0] * (capacity + 1)
        p[dock.bikes] = 1.0
        absent = [-1 if need == 'dock' else 0]
    for minutes, segments in intervals.items():
        for span, up, down in segments:
            p = propagate(p, span, up, down, share, rows, model.get('schema_version', 1) == 1)
        missing = sum(p[i] for i in absent)
        raw = min(1.0, max(0.0, 1 - missing))
        result[minutes] = calibrate(model.get('calibration'), need, minutes, count, raw)
    return result


def chance(model, dock, need, start, minutes):
    return availability(model, dock, need, start, [minutes])[minutes]


def refill(model, station, need, start, dock=None, offset=0):
    share = ebike_share(model, station) if need == 'ebike' else 1.0
    capacity = dock.bikes + dock.docks if dock else 0
    unfilled = None
    if need == 'ebike' and capacity and share:
        unfilled = [0.0] * (capacity + 1)
        unfilled[dock.bikes] = 1.0
    survival = 1.0
    area = elapsed = 0.0
    curve = [0.0]
    quantiles = {'p50': None, 'p90': None}
    tail = 0.0
    for span, up, down in flows(model, station, start, HORIZON_MIN, dock, offset):
        hazard = down if need == 'dock' else up * share
        n, dt, gain, loss = ticks(span, up * (1 - share), down) if unfilled else (1, span, 0, 0)
        half = math.exp(-hazard * dt / 2) if unfilled else 1.0
        for _ in range(n):
            if unfilled:
                unfilled = move(unfilled, gain, loss, half)
                after = min(survival, max(1e-100, sum(unfilled)))
                hazard = math.log(survival / after) / dt if up else 0.0
            tail = hazard
            area += survival * (-math.expm1(-hazard * dt) / hazard if hazard else dt)
            while len(curve) <= elapsed + dt + 1e-8 and len(curve) <= HORIZON_MIN:
                curve.append(1 - survival * math.exp(-hazard * (len(curve) - elapsed)))
            for key, target in (('p50', 0.5), ('p90', 0.1)):
                if quantiles[key] is None and hazard and survival * math.exp(-hazard * dt) <= target:
                    quantiles[key] = elapsed + math.log(survival / target) / hazard
            survival *= math.exp(-hazard * dt)
            elapsed += dt
            if survival < 1e-12:
                curve.extend([1.0] * (HORIZON_MIN + 1 - len(curve)))
                return {'expected': area, 'restricted': area, 'cdf': curve, **quantiles}
    if not tail and survival < 1:
        tail = -math.log(max(survival, 1e-100)) / HORIZON_MIN
    return {'expected': area + survival / tail if tail else None, 'restricted': area, 'cdf': curve, **quantiles}
