import math
from datetime import timedelta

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


def is_v1(model):
    return model.get('schema_version', 1) < 2


# V1's clock: at most one trip each way per tick, and rates read at the first tick of an hour.
STEP_S = 10
# Clock cells a v2 model's rates are constant within.
CELL_MIN = 5
# A v2 station less likely than this to refill within the hour has no usable wait estimate.
RARE_REFILL = 0.1
# Share of the hourly rate a live signal adds or removes. No recorder history has been
# fitted yet, so an artifact must carry its own `trend_weights` to turn the signal on.
TREND_WEIGHTS = {'delta_5m': 0.0, 'delta_15m': 0.0, 'pressure': 0.0}


def live_trend(model, dock):
    if dock is None:
        return 0.0
    weights = {**TREND_WEIGHTS, **(model.get('trend_weights') or {})}
    return max(-0.4, min(0.4, sum(weight * (getattr(dock, key) or 0) for key, weight in weights.items())))


def flows(model, station, start, minutes, dock=None, offset=0):
    """V2's (span, arrivals, departures) per minute. `offset` is how old the live signal is at `start`.

    Rates are constant within fixed clock cells, so splitting a window at any
    horizon gives the same rates as asking for the whole window at once.
    """
    elapsed = 0.0
    trend = live_trend(model, dock)
    while elapsed < minutes - 1e-9:
        when = advance(start, elapsed)
        into = when.minute % CELL_MIN + when.second / 60 + when.microsecond / 60e6
        span = min(minutes - elapsed, CELL_MIN - into)
        middle = advance(when, CELL_MIN / 2 - into)
        bias = trend * math.exp(-max(0, offset + elapsed + CELL_MIN / 2 - into) / 10) if trend else 0.0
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


def distributions(model, short_name, count, capacity, start, horizons, share=1.0, dock=None):
    """V1's chain: probabilities of 0..capacity available after each of `horizons` minutes, tick by tick."""
    p = [0.0] * (capacity + 1)
    p[min(max(count, 0), capacity)] = 1.0
    result = {}
    hour = None
    done = 0
    for minutes in sorted(horizons):
        steps = round(minutes * 60 / STEP_S)
        for step in range(done, steps):
            when = start + timedelta(seconds=step * STEP_S)
            if when.hour != hour:
                hour = when.hour
                up, down = (min(rate(model, rates, short_name, when) * share * STEP_S / 3600, 0.5) if open_ else 0.0
                            for rates, open_ in (('arrivals', not dock or dock.returning),
                                                 ('stations', not dock or dock.renting)))
            p = move(p, up, down)
        done = steps
        result[minutes] = p
    return result


def poisson(mean, n):
    """P(a Poisson count is n), in log space: exp(-mean) underflows to zero past a mean of about 745."""
    return math.exp(n * math.log(mean) - mean - math.lgamma(n + 1)) if mean else float(not n)


def reach(mean):
    """A Poisson count exceeds this with probability below 1e-5."""
    term = poisson(mean, 0)
    left = 1 - term
    n = 0
    # Past the mean the terms only shrink, so this ends even if rounding keeps `left` up.
    while left > 1e-5 and (n < mean or term > 1e-12):
        n += 1
        term = poisson(mean, n)
        left -= term
    return n


def lattice(capacity, share, bikes, ebikes, up, down):
    """Feasible (total, lowest, highest e-bike count) rows after `up` arrivals and `down` departures expected."""
    gain, loss, electric = reach(up), reach(down), reach(up * share)
    low = max(0, ebikes - loss)
    return [(total, low, min(total, ebikes + electric))
            for total in range(max(0, bikes - loss), min(capacity, bikes + gain) + 1) if low <= total]


def coupled(capacity, share, bikes, ebikes, up, down):
    index = {}
    missing = []
    for total, low, high in lattice(capacity, share, bikes, ebikes, up, down):
        for electric in range(low, high + 1):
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


# State updates one e-bike forecast may spend on the exact chain, about 0.3 us each.
MAX_WORK = 40000


def poisson_mix(p, mean, step):
    """`p` after a Poisson(`mean`) number of `step`s."""
    weight = poisson(mean, 0)
    result = [x * weight for x in p]
    n = 0
    while n < mean or weight > 1e-10:
        n += 1
        weight = poisson(mean, n)
        p = step(p)
        result = [x + weight * y for x, y in zip(result, p)]
    mass = sum(result)
    return [x / mass for x in result]


def none_left(mean, spread):
    """P(no e-bikes) for a count with this mean and variance: binomial, Poisson or negative binomial."""
    if mean <= 1e-9:
        return 1.0
    ratio = spread / mean
    if ratio <= 1e-9:
        return max(0.0, 1 - mean)
    if abs(ratio - 1) < 1e-3:
        return math.exp(-mean)
    return math.exp(min(0.0, math.log(ratio) * mean / (1 - ratio)))


def electric_odds(electric, total, share):
    """The chance that the next bike taken is one of the e-bikes."""
    weight = electric * share + (total - electric) * (1 - share)
    return electric * share / weight if weight else float(electric > 0)


# E-bike counts a large station follows one by one; it keeps two moments of the counts from here up.
NEAR = 4
# Moves between updates of the totals worth following at a large station.
BLOCK = 8
# Segments only merge when their arrival share matches identically so order is preserved.
SAME_MIX = 0.0


def crowd_weights(crowd, totals, share, loss):
    """What a departure does to the crowd (NEAR e-bikes or more) at each total, as weights on its moments.

    Departures lean toward e-bikes along a line through one standard deviation either side of the mean.
    """
    rows = []
    for total, mass, first, second in zip(totals, *(row[1:-1] for row in crowd)):
        room = total - NEAR
        if room < 0 or mass < 1e-8:
            rows.append((0.0,) * 6)
            continue
        mean = min(room, max(0.0, first / mass))
        spread = max(0.0, second / mass - mean * mean)
        half = max(0.5, math.sqrt(spread))
        low, high = max(0.0, mean - half), min(room, mean + half)
        base = electric_odds(NEAR + low, total, share)
        slope = (electric_odds(NEAR + high, total, share) - base) / (high - low) if room else 0.0
        base -= slope * low
        leaves = none_left(mean, spread) * electric_odds(NEAR, total, share)
        drop = loss * (base - leaves)
        rows.append((loss * leaves, loss * (1 - leaves), drop, loss * (1 - slope),
                     loss * (slope - 2 * base), loss * (1 - 2 * slope)))
    return [[*row, 0.0] for row in zip(*rows)]


def crowded_move(state, rates, totals, share, gain):
    """`state` after one arrival (with probability `gain`) or departure.

    A state has a row per e-bike count below NEAR, then the mass, sum and sum of squares of the
    e-bikes past NEAR. Each row goes by total bikes, with a zero at both ends.
    """
    classic, electric = gain * (1 - share), gain * share
    *near, mass, first, second = state
    leaves, stay, drop, hold, turn, square = crowd_weights(state[NEAR:], totals, share, 1 - gain)
    new = [[a * classic + b * electric + c * (1 - gain - x) + d * y for a, b, c, d, x, y in zip(
                row, below, row[2:], above[2:], own[1:], rate[1:])]
           for row, below, above, own, rate in zip(
               near, ([0.0] * len(mass), *near), (*near[1:], mass), rates, (*rates[1:], leaves))]
    new.append([a * gain + b * electric + c * x for a, b, c, x in zip(mass, near[-1], mass[2:], stay[1:])])
    new.append([a * electric + b * gain - c * x + d * y for a, b, c, d, x, y in zip(
        mass, first, mass[2:], first[2:], drop[1:], hold[1:])])
    new.append([(a + 2 * b) * electric + c * gain + d * x + e * y + f * z for a, b, c, d, e, f, x, y, z in zip(
        mass, first, second, mass[2:], first[2:], second[2:], drop[1:], turn[1:], square[1:])])
    for row, old in zip(new, state):
        # Nobody takes a bike from an empty station or returns one to a full one.
        row[0] += old[1] * (1 - gain)
        row[-1] += old[-2] * gain
    return [[0.0, *row, 0.0] for row in new]


def crowded_legs(intervals):
    """Neighboring segments with a like mix of arrivals and departures, merged:
    [first mix, moves, arrivals, {horizon: moves by then}]."""
    legs = [[None, 0.0, 0.0, {}]]
    for minutes, segments in intervals.items():
        for span, up, down in segments:
            if not up + down:
                continue
            mix = up / (up + down)
            if legs[-1][0] is None:
                legs[-1][0] = mix
            elif abs(mix - legs[-1][0]) > SAME_MIX:
                legs.append([mix, 0.0, 0.0, {}])
            legs[-1][1] += span * (up + down)
            legs[-1][2] += span * up
        legs[-1][3][minutes] = legs[-1][1]
    return legs


def crowded_absence(capacity, share, bikes, ebikes, intervals):
    """P(no e-bikes) at each horizon for a station too large and busy for the exact chain.

    Small counts are followed one by one, since they decide when the last e-bike goes; larger ones by
    their mean and variance at each total. Within 0.002 of the exact chain over 1,000 random stations.
    """
    low = high = bikes
    extra = ebikes - NEAR
    state = [[0.0, float(ebikes == count), 0.0] for count in range(NEAR)]
    state += [[0.0, float(extra >= 0) * extra ** power, 0.0] for power in range(3)]
    result = dict.fromkeys(intervals, 0.0)
    drift = before = 0.0
    legs = crowded_legs(intervals)
    for leg in legs:
        _, moves, arrivals, horizons = leg
        gain = arrivals / moves if moves else 0.0
        mixed = [[0.0] * len(row) for row in state]
        last = reach(moves)
        # One pass over the number of moves answers every horizon, each with its own Poisson weights.
        for n in range(last + 1):
            for minutes, mean in horizons.items():
                result[minutes] += poisson(mean, n) * sum(state[0])
            weight = poisson(moves, n)
            if weight > 1e-7 and leg is not legs[-1]:
                mixed = [[x + weight * y for x, y in zip(row, new)] for row, new in zip(mixed, state)]
            if n == last:
                break
            if n % BLOCK == 0:
                # Totals further out hold under 1e-3 of the odds.
                far = 3.5 * math.sqrt(before + n + BLOCK) + 2
                center = bikes + drift + (n + BLOCK) * (2 * gain - 1)
                bottom = max(0, min(low, math.floor(min(bikes, center) - far)))
                top = min(capacity, max(high, math.ceil(max(bikes, center) + far)))
                state, mixed = ([[0.0] * (low - bottom) + row + [0.0] * (top - high) for row in rows]
                                for rows in (state, mixed))
                low, high = bottom, top
                totals = range(low, high + 1)
                rates = [[*((1 - gain) * electric_odds(count, total, share) if total >= count else 0.0
                            for total in totals), 0.0] for count in range(NEAR)]
            state = crowded_move(state, rates, totals, share, gain)
        state = mixed
        before += moves
        drift += moves * (2 * gain - 1)
    return result


def propagate(p, span, up, down, share, rows):
    # Uniformization: condition on the Poisson number of attempted moves, including blocked moves.
    intensity = up + down
    if not intensity:
        return p
    gain, loss = up / intensity, down / intensity
    if not rows:
        return poisson_mix(p, span * intensity, lambda q: move(q, gain, loss))
    classic, electric = gain * (1 - share), gain * share
    kernel = [(i, a, b, c, d, x * loss, y * loss, gain * full + loss * empty)
              for i, a, b, c, d, x, y, full, empty in rows]
    return poisson_mix(p, span * intensity, lambda q: [
        q[i] * stay + q[a] * classic + q[b] * electric + q[c] * x + q[d] * y
        for i, a, b, c, d, x, y, stay in kernel] + [0.0])


def segments_to(model, dock, start, horizons):
    """Flow segments between consecutive horizons, from the station's report time."""
    age = min(15, (dock.report_age_s(start) or 0) / 60)
    intervals = {}
    elapsed = -age
    for minutes in horizons:
        intervals[minutes] = list(flows(model, dock.short_name, advance(start, elapsed), minutes - elapsed,
                                        dock, elapsed + age))
        elapsed = minutes
    return intervals


def absence(model, dock, need, start, horizons):
    """P(none left) at each horizon."""
    capacity = dock.bikes + dock.docks
    share = ebike_share(model, dock.short_name)
    gone = -1 if need == 'dock' else 0
    if is_v1(model):
        # Counts from now, and e-bikes run their own chain on their share of every trip.
        count, thin = (dock.ebikes, share) if need == 'ebike' else (dock.bikes, 1.0)
        chain = distributions(model, dock.short_name, count, capacity, start, horizons, thin, dock)
        return {minutes: p[gone] for minutes, p in chain.items()}
    intervals = segments_to(model, dock, start, horizons)
    if need == 'ebike':
        return electric_absence(capacity, share, dock.bikes, min(dock.bikes, dock.ebikes), intervals)
    p = [0.0] * (capacity + 1)
    p[dock.bikes] = 1.0
    result = {}
    for minutes, segments in intervals.items():
        for span, up, down in segments:
            p = propagate(p, span, up, down, 1.0, None)
        result[minutes] = p[gone]
    return result


def electric_absence(capacity, share, bikes, ebikes, intervals):
    up = down = elapsed = 0.0
    exact = {}
    for minutes, segments in intervals.items():
        for span, a, d in segments:
            elapsed += span
            up += span * a
            down += span * d
        cells = elapsed / CELL_MIN + 1
        moves = up + down + 6 * math.sqrt((up + down) * cells) + 6 * cells
        states = sum(high - low + 1 for _, low, high in lattice(capacity, share, bikes, ebikes, up, down))
        # Judged per horizon, so asking for more horizons never changes an answer.
        if states * moves > MAX_WORK:
            break
        exact[minutes] = up, down
    result = {}
    if exact:
        rows, p, none = coupled(capacity, share, bikes, ebikes, *list(exact.values())[-1])
        for minutes in exact:
            for span, a, d in intervals[minutes]:
                p = propagate(p, span, a, d, share, rows)
            result[minutes] = sum(p[i] for i in none)
    if len(exact) < len(intervals):
        for minutes, missing in crowded_absence(capacity, share, bikes, ebikes, intervals).items():
            result.setdefault(minutes, missing)
    return result


def availability(model, dock, need, start, horizons):
    capacity = dock.bikes + dock.docks
    count = {'bike': dock.bikes, 'dock': dock.docks, 'ebike': dock.ebikes}[need]
    serving = dock.returning if need == 'dock' else dock.renting
    horizons = sorted(set(horizons))
    if not serving or dock.stale(start):
        return dict.fromkeys(horizons)
    result = {}
    for minutes in horizons:
        if minutes > HORIZON_MIN:
            result[minutes] = None
        elif capacity <= 0 or minutes <= 0:
            result[minutes] = float(count > 0 and capacity > 0)
    ahead = [minutes for minutes in horizons if minutes not in result]
    if ahead:
        missing = absence(model, dock, need, start, ahead)
        for minutes, p in missing.items():
            raw = min(1.0, max(0.0, 1 - p))
            result[minutes] = calibrate(model.get('calibration'), need, minutes, count, raw)
    return result


def chance(model, dock, need, start, minutes):
    return availability(model, dock, need, start, [minutes])[minutes]


def constant_refill(hazard):
    """V1's wait: the rate at `start`, held for as long as it takes."""
    def within(q):
        wait = -math.log1p(-q) / hazard if hazard else math.inf
        return wait if wait <= HORIZON_MIN else None

    return {'expected': 1 / hazard if hazard else None,
            'restricted': -math.expm1(-hazard * HORIZON_MIN) / hazard if hazard else float(HORIZON_MIN),
            'cdf': [-math.expm1(-hazard * t) for t in range(HORIZON_MIN + 1)], 'p50': within(0.5), 'p90': within(0.9)}


def refill(model, station, need, start, dock=None, offset=0):
    """The wait from `start` for the next bike, e-bike or open dock."""
    share = ebike_share(model, station) if need == 'ebike' else 1.0
    if is_v1(model):
        serving = not dock or (dock.renting if need == 'dock' else dock.returning)
        hourly = rate(model, 'stations' if need == 'dock' else 'arrivals', station, start) * share
        return constant_refill(hourly / 60 if serving else 0.0)
    capacity = dock.bikes + dock.docks if dock else 0
    unfilled = None
    # A full station cannot take an e-bike until something leaves. With enough open docks an
    # e-bike arrives first.
    blocked = dock and (1 - share) ** dock.docks > 1e-4
    if need == 'ebike' and capacity and share and blocked:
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
    if 1 - survival < RARE_REFILL:
        return {'expected': None, 'restricted': area, 'cdf': curve, **quantiles}
    # Beyond the hour, hold the last rate, or the hour's average when that is higher: rates about to
    # drop to zero would otherwise stretch one good minute into days.
    tail = max(tail, -math.log(survival) / HORIZON_MIN)
    return {'expected': area + survival / tail, 'restricted': area, 'cdf': curve, **quantiles}
