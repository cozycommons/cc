from datetime import date, datetime, timedelta
from functools import cache
from zoneinfo import ZoneInfo

NEW_YORK = ZoneInfo('America/New_York')
FEATURE_VERSION = 2

# Snow on the ground keeps riders away for days after the storm.
SNOW_AFTER_CM = 2.0


def sky(precip_mm, snow_cm):
    if snow_cm > 0.1:
        return 'snow'
    if precip_mm >= 2.5:
        return 'heavy rain'
    if precip_mm >= 0.5:
        return 'rain'
    return 'drizzle' if precip_mm > 0 else 'dry'


def heat(temp_c):
    if temp_c < 0:
        return 'below 0C'
    if temp_c < 10:
        return '0-10C'
    if temp_c < 25:
        return '10-25C'
    return '25-30C' if temp_c < 30 else '30C+'


def _nth_weekday(year, month, weekday, n):
    first = date(year, month, 1)
    return first + timedelta(days=(weekday - first.weekday()) % 7 + 7 * (n - 1))


def _last_weekday(year, month, weekday):
    last = date(year + month // 12, month % 12 + 1, 1) - timedelta(days=1)
    return last - timedelta(days=(last.weekday() - weekday) % 7)


def _observed(day):
    # A Saturday holiday is observed Friday, a Sunday one Monday.
    return day - timedelta(days=1) if day.weekday() == 5 else day + timedelta(days=1) if day.weekday() == 6 else day


@cache
def holidays(year):
    fixed = {'New Year’s Day': date(year, 1, 1), 'Juneteenth': date(year, 6, 19), 'Independence Day': date(year, 7, 4),
             'Veterans Day': date(year, 11, 11), 'Christmas Day': date(year, 12, 25)}
    days = {_observed(d): name for name, d in fixed.items()}
    if year < 2021:
        days.pop(_observed(fixed['Juneteenth']))
    if date(year, 12, 31).weekday() == 4:
        days[date(year, 12, 31)] = 'New Year’s Day'
    days.update({
        _nth_weekday(year, 1, 0, 3): 'Martin Luther King Jr. Day', _nth_weekday(year, 2, 0, 3): 'Presidents’ Day',
        _last_weekday(year, 5, 0): 'Memorial Day', _nth_weekday(year, 9, 0, 1): 'Labor Day',
        _nth_weekday(year, 10, 0, 2): 'Columbus Day', _nth_weekday(year, 11, 3, 4): 'Thanksgiving',
    })
    return days


def holiday(day):
    """The US federal holiday on this date, or None."""
    return holidays(day.year).get(day)


def day_type(when):
    """0 for a weekday, 1 for a weekend day or holiday (they ride like weekends)."""
    return 1 if when.weekday() >= 5 or holiday(when.date()) else 0


def hour_key(when):
    return when.strftime('%Y-%m-%dT%H')


def weather_factors(model):
    """The fitted weather table to use: the profiles' own, else the one for the averages, else None."""
    return model.get('profile_weather') or model.get('weather') or None


def on_snow(table, precip_mm, snow_cm, snow_72h_cm):
    """Whether the after-snow factor applies: a recent storm on the ground, and at most drizzle falling."""
    return bool(table.get('after_snow') and snow_72h_cm >= SNOW_AFTER_CM and sky(precip_mm, snow_cm) in ('dry', 'drizzle'))


def condition(model, temp_c, precip_mm, snow_cm, snow_72h_cm):
    """What an hour's weather is called, by the factor `multiplier` gives it."""
    if on_snow(weather_factors(model) or {}, precip_mm, snow_cm, snow_72h_cm):
        return 'after_snow'
    kind = sky(precip_mm, snow_cm)
    if temp_c < 0 and kind in ('dry', 'snow'):
        return 'freezing' if kind == 'dry' else 'freezing_snow'
    return 'clear' if kind == 'dry' else kind.replace(' ', '_')


def multiplier(model, temp_c, precip_mm, snow_cm, snow_72h_cm):
    """The fitted trip multiplier for an hour's weather, 1.0 without a fitted table."""
    table = weather_factors(model)
    if not table or None in (temp_c, precip_mm, snow_cm):
        return 1.0
    if model.get('schema_version', 1) >= 2:
        return smooth_weather(table, temp_c, precip_mm, snow_cm, snow_72h_cm)
    if on_snow(table, precip_mm, snow_cm, snow_72h_cm):
        return table['after_snow']
    s, h = sky(precip_mm, snow_cm), heat(temp_c)
    return table['by_sky_heat'].get(f'{s}|{h}', table['by_sky'].get(s, 1.0))



def calendar_group(day):
    if day.weekday() >= 5 or holiday(day):
        return 2
    return int(day.weekday() == 4)


def recency(days, half_life=90):
    return 2 ** (-days / half_life)


def advance(when, minutes):
    if when.tzinfo is None:
        return when + timedelta(minutes=minutes)
    return datetime.fromtimestamp(when.timestamp() + minutes * 60, when.tzinfo)


def interpolate(slots, when):
    # Differentiate a monotone cubic through cumulative trips at hour boundaries.
    # The integral over each hour is its fitted count, even next to a zero hour.
    def point(hour):
        return slots[24 * calendar_group(hour.date()) + hour.hour]

    mean = point(when)
    if not mean:
        return 0.0
    previous, following = point(advance(when, -60)), point(advance(when, 60))
    left = 2 * previous * mean / (previous + mean)
    right = 2 * following * mean / (following + mean)
    t = (when.minute * 60 + when.second + when.microsecond / 1e6) / 3600
    return left * (1 - t) ** 2 + right * t * t + 2 * t * (1 - t) * (3 * mean - left - right)


def snow_history(hours):
    from collections import deque

    recent = deque()
    total = 0.0
    for key in sorted(hours):
        stamp = datetime.fromisoformat(key).replace(tzinfo=NEW_YORK).timestamp()
        while recent and recent[0][0] < stamp - 72 * 3600:
            total -= recent.popleft()[1]
        yield key, round(total, 6)
        depth = hours[key][2] or 0
        recent.append((stamp, depth))
        total += depth


def blend(x, knots, lookup):
    if x <= knots[0]:
        return lookup(knots[0])
    for left, right in zip(knots, knots[1:]):
        if x <= right:
            weight = (x - left) / (right - left)
            return lookup(left) * (1 - weight) + lookup(right) * weight
    return lookup(knots[-1])


def smooth_weather(table, temp, rain, snow, past):
    def factor(kind):
        fallback = table['by_sky'].get(kind, 1.0)
        return blend(temp, (-5, 5, 17, 27, 33),
                     lambda t: table['by_sky_heat'].get(f'{kind}|{heat(t)}', fallback))

    wet = blend(rain, (0, 0.2, 1, 4), lambda mm: factor(sky(mm, 0)))
    if table.get('after_snow') is not None:
        weight = min(1, past / SNOW_AFTER_CM) * max(0, 1 - rain / 0.5)
        wet += weight * (table['after_snow'] - wet)
    return wet + min(1, snow / 0.2) * (factor('snow') - wet)
