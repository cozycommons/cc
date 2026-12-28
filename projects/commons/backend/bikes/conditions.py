"""What makes this hour unlike an average one: weather and holidays.

The model's rates are averages over a year. A year of hourly Citi Bike trips
against Central Park's observed weather (bikes.model) shows how far conditions
move them: heavy rain cuts trips to about 0.26x, rain to about 0.43x, snow below
freezing to about 0.17x, a dry hour below freezing to about 0.8x, and days after
a snowstorm stay low. `multiplier` applies
the fitted factor for an hour; holidays use the weekend profile.

Live weather comes from Open-Meteo's forecast (no key, CC BY 4.0), cached for 30
minutes. If it is unavailable, rates are unadjusted and answers say so. The same
response carries what a rider wants to know (feels-like, wind, when rain starts or
stops); `riding_weather` words it, and none of it touches the rates.

Open-Meteo stamps rain, snow, their chance and a wet weather code with the time they
end: the 7 PM row is 6 to 7 PM. Temperature, wind and daylight are at the hour itself.
"""
from datetime import datetime, timedelta, timezone
from http.client import HTTPException
import json
import logging
import math
import threading
import time
import urllib.request

from .features import NEW_YORK, condition, holiday, hour_key, multiplier, sky, snow_history, weather_factors
from .features import day_type as day_type

logger = logging.getLogger(__name__)

# Central Park, the reference station for the city's weather.
FORECAST_URL = ('https://api.open-meteo.com/v1/forecast?latitude=40.7812&longitude=-73.9665'
                '&hourly=temperature_2m,precipitation,snowfall,apparent_temperature,precipitation_probability,'
                'wind_speed_10m,weather_code,is_day'
                '&current=temperature_2m,apparent_temperature,precipitation,snowfall,wind_speed_10m,weather_code,is_day'
                '&minutely_15=precipitation,snowfall&forecast_minutely_15=12'
                '&daily=temperature_2m_max,temperature_2m_min&past_days=3&forecast_days=3'
                '&timezone=America%2FNew_York')
TTL_S = 1800.0
MAX_STALE_S = 6 * 3600.0
FAIL_COOLDOWN_S = 300.0
TIMEOUT_S = 4
MAX_BYTES = 1_000_000


def hour_factor(model, when):
    """Weather multiplier for `when` from the live conditions in `model` (see with_conditions)."""
    return model.get('live_factors', {}).get(hour_key(when), 1.0)


def _number(value):
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) else None


def _rows(block, *names):
    """{time: {name: number}} for an Open-Meteo block; anything it lacks, or that is no number, is None."""
    block = block if isinstance(block, dict) else {}
    times = block.get('time') if isinstance(block.get('time'), list) else []
    columns = {name: block[name] if isinstance(block.get(name), list) else [] for name in names}
    return {t: {name: _number(column[i]) if i < len(column) else None for name, column in columns.items()}
            for i, t in enumerate(times) if isinstance(t, str)}


def _instant(text, zone):
    """The UTC time of an Open-Meteo stamp, or None when it is not one."""
    try:
        return datetime.fromisoformat(text).replace(tzinfo=zone).astimezone(timezone.utc)
    except (TypeError, ValueError, OverflowError):
        return None


def _zone(seconds):
    """Open-Meteo writes a whole answer in one UTC offset, even across a clock change."""
    seconds = _number(seconds)
    return NEW_YORK if seconds is None or abs(seconds) >= 86400 else timezone(timedelta(seconds=seconds))


class Forecast:
    def __init__(self, hours, details=None, current=None, quarters=None, days=None, zone=NEW_YORK):
        self.hours = hours  # 'YYYY-MM-DDTHH' -> (temp_c, precip_mm, snow_cm), New York time
        # For riders only, and all optional: the rates never read these.
        self.details = details or {}  # same keys -> apparent_temperature, precipitation_probability, ...
        self.current = current or {}  # the latest reading, with the UTC time it was taken as 'time'
        self.quarters = quarters or {}  # UTC time -> precipitation and snowfall of the 15 minutes before it
        self.days = days or {}  # 'YYYY-MM-DD' -> temperature_2m_max and _min
        self.zone = zone  # what the keys above are written in
        self.fetched_at = None
        self._snow = dict(snow_history(hours))
        self._factors = {}  # computed once per weather table: the forecast is shared for 30 minutes

    @classmethod
    def parse(cls, body):
        hourly = body['hourly']
        zone = _zone(body.get('utc_offset_seconds'))
        now = body.get('current')
        taken = _instant(now.get('time'), zone) if isinstance(now, dict) else None
        quarters = {_instant(t, zone): row for t, row in _rows(body.get('minutely_15'), 'precipitation', 'snowfall').items()}
        return cls({t[:13]: (temp, precip or 0.0, snow or 0.0) for t, temp, precip, snow in
                    zip(hourly['time'], hourly['temperature_2m'], hourly['precipitation'], hourly['snowfall'])
                    if None not in (temp, precip, snow)},
                   details={t[:13]: row for t, row in _rows(hourly, 'apparent_temperature', 'precipitation_probability',
                                                            'wind_speed_10m', 'weather_code', 'is_day').items()},
                   current={'time': taken, **{name: _number(value) for name, value in now.items() if name != 'time'}} if taken else None,
                   quarters={end: row for end, row in quarters.items() if end is not None},
                   days=_rows(body.get('daily'), 'temperature_2m_max', 'temperature_2m_min'), zone=zone)

    def key(self, when):
        return hour_key(when.astimezone(self.zone))

    def snow_72h(self, when):
        return self._snow.get(hour_key(when), 0.0)

    def factors(self, model):
        key = id(weather_factors(model)), model.get('schema_version')
        if key not in self._factors:
            out = {}
            for hour, (temp, precip, snow) in self.hours.items():
                out[hour] = round(multiplier(model, temp, precip, snow, self._snow[hour]), 3)
            self._factors = {key: out}
        return self._factors[key]


_lock = threading.Lock()
# `flight` is set while a forecast is being fetched: an Event for whoever wants to wait for it.
_cache = {'at': None, 'forecast': None, 'failed_at': None, 'flight': None}


def _fetch():
    with urllib.request.urlopen(FORECAST_URL, timeout=TIMEOUT_S) as response:
        body = response.read(MAX_BYTES + 1)
    if len(body) > MAX_BYTES:
        raise ValueError('forecast too large')
    return Forecast.parse(json.loads(body))


def _claim():
    """(the forecast in hand, the fetch under way, whether it is the caller's to do)"""
    now = time.monotonic()
    with _lock:
        at, failed, flight = _cache['at'], _cache['failed_at'], _cache['flight']
        held = _cache['forecast'] if at is not None and now - at < MAX_STALE_S else None
        fresh = at is not None and now - at < TTL_S
        cooling = failed is not None and now - failed < FAIL_COOLDOWN_S
        if fresh or cooling:
            return held, None, False
        if flight is not None:
            return held, flight, False
        _cache['flight'] = flight = threading.Event()
        return held, flight, True


def _refresh(flight):
    started, result = time.monotonic(), None
    try:
        result = _fetch()
        result.fetched_at = datetime.now(NEW_YORK).isoformat(timespec='seconds')
    except (OSError, HTTPException, ValueError, KeyError, TypeError, AttributeError) as error:
        logger.warning('Weather forecast unavailable: %s', type(error).__name__)
    finally:
        with _lock:
            if _cache['flight'] is flight:
                _cache.update({'failed_at': started} if result is None else {'at': started, 'forecast': result, 'failed_at': None},
                              flight=None)
        flight.set()


def forecast():
    """The cached Open-Meteo forecast, refreshed past TTL_S; None when unavailable.
    A fetch already under way is waited for, not repeated."""
    held, flight, mine = _claim()
    if flight is None:
        return held
    if mine:
        _refresh(flight)
    else:
        flight.wait(2 * TIMEOUT_S)
    with _lock:
        at = _cache['at']
        return _cache['forecast'] if at is not None and time.monotonic() - at < MAX_STALE_S else None


def cached_forecast():
    """The forecast in hand, without waiting for Open-Meteo: None when there is none yet.
    A missing or old one is refreshed in the background, one request at a time."""
    held, flight, mine = _claim()
    if mine:
        try:
            threading.Thread(target=_refresh, args=(flight,), name='bikes-weather', daemon=True).start()
        except Exception:
            with _lock:
                if _cache['flight'] is flight:
                    _cache['flight'] = None
            flight.set()
    return held


def reset_cache():
    """Forget the cached forecast (tests only)."""
    with _lock:
        _cache.update(at=None, forecast=None, failed_at=None, flight=None)


LOCATION = 'Central Park, NYC'
LOOKAHEAD_H, STRIP_H = 12, 6
HOUR, QUARTER = timedelta(hours=1), timedelta(minutes=15)
WET_MM, WET_CM = 0.2, 0.1  # an hour's rain or snow that counts as falling
WET_QUARTER = 0.05  # mm or cm in 15 minutes: the same steady rain
LIKELY, MAYBE = 40, 30  # percent: rain worth announcing, and rain that rules out "dry"
READING_AGE = timedelta(minutes=20)  # past this, the 15-minute forecast knows better than the last reading

# WMO weather codes, as riders would say them.
SUMMARIES = {0: 'Clear', 1: 'Mostly clear', 2: 'Partly cloudy', 3: 'Cloudy', 45: 'Fog', 48: 'Fog',
             **dict.fromkeys((51, 53, 55, 56, 57), 'Drizzle'), **dict.fromkeys((61, 63, 66, 80, 81), 'Rain'),
             **dict.fromkeys((65, 67, 82), 'Heavy rain'), **dict.fromkeys((71, 73, 75, 77, 85, 86), 'Snow'),
             **dict.fromkeys((95, 96, 99), 'Storm')}
SNOW_CODES = {71, 73, 75, 77, 85, 86}


def _whole(value, scale=1.0, offset=0.0):
    return None if value is None else round(value * scale + offset)


def _fahrenheit(celsius):
    return _whole(celsius, 9 / 5, 32)


def _mph(kmh):
    return _whole(kmh, 0.621371)


def _daylight(flag):
    return None if flag is None else bool(flag)


def _wet_code(code):
    return code is not None and code >= 51


def _summary(code, precip, snow):
    if code in SUMMARIES and (_wet_code(code) or not (precip >= WET_MM or snow >= WET_CM)):
        return SUMMARIES[code]
    return sky(precip, snow).capitalize()


def _clock(when):
    when = when.astimezone(NEW_YORK)
    minutes = f':{when.minute:02}' if when.minute else ''
    return f"{when.hour % 12 or 12}{minutes} {'AM' if when.hour < 12 else 'PM'}"


def _kind(snow, code=None):
    return 'snow' if snow > 0 or code in SNOW_CODES else 'rain'


def _utc(now):
    return (now if now.tzinfo else now.replace(tzinfo=NEW_YORK)).astimezone(timezone.utc)


def _slot(current, start):
    """The hour from `start`: temperature, wind and light as it begins, rain and snow from the row stamped with its end."""
    key, after = current.key(start), current.key(start + HOUR)
    if key not in current.hours:
        return None
    end = after if after in current.hours else key
    temp, (_, precip, snow) = current.hours[key][0], current.hours[end]
    first, last = current.details.get(key, {}), current.details.get(end, {})
    code, ending = first.get('weather_code'), last.get('weather_code')
    return {'start': start, 'temp': temp, 'precip': precip, 'snow': snow, 'prob': last.get('precipitation_probability'),
            'code': ending if code is None or _wet_code(code) or _wet_code(ending) else code,
            **{name: first.get(name) for name in ('apparent_temperature', 'wind_speed_10m', 'is_day')}}


def _upcoming(current, now, hours):
    # The whole hours after this one, up to the first gap.
    top = now.replace(minute=0, second=0, microsecond=0)
    for ahead in range(1, hours + 1):
        slot = _slot(current, top + ahead * HOUR)
        if slot is None:
            return
        yield slot


def _quarters(current, now):
    # (start, end, precip, snow) for the 15 minutes under way and the rest of the next 2 hours.
    return [(end - QUARTER, end, row['precipitation'], row['snowfall'] or 0.0) for end, row in sorted(current.quarters.items())
            if end > now and end - QUARTER < now + 2 * HOUR and row['precipitation'] is not None]


def _reading(current, now):
    # The latest reading, if it was taken this hour or just before it.
    taken = current.current.get('time')
    near = taken is not None and (current.key(taken) == current.key(now) or timedelta(0) <= now - taken <= READING_AGE)
    return current.current if near else {}


def _measurable(slot):
    return slot['precip'] >= WET_MM or slot['snow'] >= WET_CM


def _likely(prob):
    return prob is None or prob >= LIKELY


def _right_now(current, now, reading):
    """(code, precip, snow, wet) as `now` is: the summary and `next_precip` both read it, so they agree."""
    slot, quarters = _slot(current, now.replace(minute=0, second=0, microsecond=0)), _quarters(current, now)
    under_way = quarters[0] if quarters and quarters[0][0] <= now else None
    dry_code = next((code for code in (reading.get('weather_code'), slot['code']) if code is not None and not _wet_code(code)), None)
    if reading and (under_way is None or now - reading['time'] <= READING_AGE):
        code, precip, snow = reading.get('weather_code'), reading.get('precipitation') or 0.0, reading.get('snowfall') or 0.0
        if precip >= WET_QUARTER or snow >= WET_QUARTER or _wet_code(code):
            return code, 4 * precip, 4 * snow, True
    if under_way:
        _, _, precip, snow = under_way
        if (precip >= WET_QUARTER or snow >= WET_QUARTER) and _likely(slot['prob']):
            return slot['code'] if _wet_code(slot['code']) else None, 4 * precip, 4 * snow, True
    elif not reading and (_measurable(slot) or _wet_code(slot['code'])) and _likely(slot['prob']):
        return slot['code'], slot['precip'], slot['snow'], True
    if dry_code is None and (_wet_code(reading.get('weather_code')) or _wet_code(slot['code'])):
        dry_code = 3
    return dry_code, 0.0, 0.0, False


def _fully_covered(quarter_starts, start, end):
    if not quarter_starts or start >= end:
        return False
    step = start
    while step < end:
        if step not in quarter_starts:
            return False
        step += QUARTER
    return True


def next_precip(current, now, ahead=False):
    """When rain or snow starts, might, or lets up in the next 12 hours; None without enough forecast to say.
    `ahead` is a later departure, which has no latest reading and is told by the clock."""
    now = _utc(now)
    hour = _slot(current, now.replace(minute=0, second=0, microsecond=0))
    if hour is None:
        return None
    slots, quarters = list(_upcoming(current, now, LOOKAHEAD_H)), _quarters(current, now)
    code, _, snow, wet = _right_now(current, now, {} if ahead else _reading(current, now))
    if wet:
        return _clearing(_kind(snow, code), slots, quarters, ahead)

    found = []  # (start, kind, chance, whether there is enough to measure, words, clock time)
    for start, _, precip, snow in quarters:
        start, slot = max(start, now), _slot(current, start.replace(minute=0)) or hour
        if (precip < WET_QUARTER and snow < WET_QUARTER) or any(f[0] >= slot['start'] for f in found):
            continue
        in_min = max(5, 5 * round((start - now).total_seconds() / 300))
        soon = in_min <= 60 and not ahead
        found.append((start, _kind(snow), slot['prob'], True, f'in ~{in_min} min' if soon else f'around {_clock(start)}', _clock(start)))
    quarter_starts = {start for start, _, _, _ in quarters}
    floor15 = now.replace(minute=now.minute // 15 * 15, second=0, microsecond=0)
    for slot in (hour, *slots):
        end = slot['start'] + HOUR
        falling = slot['precip'] > 0 or slot['snow'] > 0 or _wet_code(slot['code'])
        slot_covered = _fully_covered(quarter_starts, max(slot['start'], floor15), end)
        if slot is hour and slot_covered and falling and floor15 > slot['start']:
            continue  # this hour's rain has fallen already, or is in the quarters
        hourly_wet = _measurable(slot)
        measurable = hourly_wet and not slot_covered
        if not hourly_wet and (slot['prob'] or 0) < MAYBE and not _wet_code(slot['code']):
            continue
        start = max(slot['start'], now)
        cold = slot['temp'] <= 0 and not falling
        words, at = (f'before {_clock(end)}', _clock(end)) if start == now else (f'around {_clock(start)}', _clock(start))
        found.append((start, 'snow' if cold else _kind(slot['snow'], slot['code']), slot['prob'], measurable, words, at))

    for start, kind, prob, measurable, words, at in found:
        if measurable and _likely(prob):
            return {'state': 'soon', 'kind': kind, 'in_min': round((start - now).total_seconds() / 60), 'at': at,
                    'prob': _whole(prob), 'text': f'{kind.capitalize()} {words}'}
    if found:
        # The first likely hour, else the first fair chance, else the first slight one.
        start, kind, prob, _, words, at = min(found, key=lambda f: (-((f[2] or 0) >= MAYBE) - ((f[2] or 0) >= LIKELY), f[0]))
        words = words if words.startswith('before') else f'around {at}'
        text = (f'{prob:.0f}% chance of {kind} {words}' if prob is not None and prob >= MAYBE
                else f'Slight chance of {kind} {words}' + (f' ({prob:.0f}%)' if prob is not None else ''))
        return {'state': 'possible', 'kind': kind, 'at': at, 'prob': _whole(prob), 'text': text}
    return {'state': 'dry', 'text': f'Dry next {LOOKAHEAD_H}h'} if len(slots) == LOOKAHEAD_H else None


def _clearing(kind, slots, quarters, ahead):
    until = None
    wet = [i for i, (_, _, precip, snow) in enumerate(quarters) if precip >= WET_QUARTER or snow >= WET_QUARTER]
    last_wet = quarters[wet[-1]][1] if wet else None
    ending = not wet and len(quarters) >= 4  # falling now, and forecast dry from here
    if wet and len(quarters) - 1 - wet[-1] >= 4:  # dry for an hour after: a pause between showers is not clearing
        until = last_wet
    elif not ending:
        for slot in slots:
            if not _measurable(slot) and (last_wet is None or slot['start'] + HOUR > last_wet):
                until = slot['start'] if last_wet is None else max(slot['start'], last_wet)
                break
    words = ('ending soon' if ending else f'until ~{_clock(until)}' if until
             else f'for {LOOKAHEAD_H}+ hrs' if len(slots) == LOOKAHEAD_H else 'likely' if ahead else 'now')
    return {'state': 'active', 'kind': kind, 'until_hour': until.astimezone(NEW_YORK).hour if until else None,
            'until': _clock(until) if until else None, 'text': f'{kind.capitalize()} {words}'}


def riding_weather(current, now, ahead=False):
    """What a rider wants to know about `now` (New York time) and the hours after it. Display only.
    `ahead` marks a later departure: the forecast for then, not the latest reading."""
    now = _utc(now)
    slot = _slot(current, now.replace(minute=0, second=0, microsecond=0))
    if slot is None:
        return {}
    latest = {} if ahead else _reading(current, now)
    local = now.astimezone(NEW_YORK)

    def reading(name, fallback=None):
        found = latest.get(name)
        return found if found is not None else slot.get(name, fallback)

    code, precip, snow, _ = _right_now(current, now, latest)
    today = current.days.get(local.date().isoformat(), {})
    return {
        'temp_f': _fahrenheit(reading('temperature_2m', slot['temp'])),
        'feels_like_f': _fahrenheit(reading('apparent_temperature')),
        'wind_mph': _mph(reading('wind_speed_10m')),
        'summary': _summary(code, precip, snow), 'weather_code': code, 'is_day': _daylight(reading('is_day')),
        'precip_prob': _whole(slot['prob']),
        'high_f': _fahrenheit(today.get('temperature_2m_max')), 'low_f': _fahrenheit(today.get('temperature_2m_min')),
        'next_precip': next_precip(current, now, ahead),
        'next_hours': [{
            'time': (when := s['start'].astimezone(NEW_YORK)).isoformat(timespec='minutes'),
            'hour': when.hour, 'label': _clock(when), 'temp_f': _fahrenheit(s['temp']),
            'precip_prob': _whole(s['prob']), 'precip_mm': s['precip'], 'snow_cm': s['snow'],
            'sky': sky(s['precip'], s['snow']), 'summary': _summary(s['code'], s['precip'], s['snow']),
            'wind_mph': _mph(s['wind_speed_10m']), 'is_day': _daylight(s['is_day']),
        } for s in _upcoming(current, now, STRIP_H)],
        'location': LOCATION, 'fetched_at': current.fetched_at,
        **({'at': _departure(local)} if ahead else {}),
    }


def _departure(when):
    day = '' if when.date() == datetime.now(NEW_YORK).date() else f' {when:%a}'
    return f'At {_clock(when)}{day}'


def _display(current, now, ahead):
    # The rates must not go down with the words about them.
    try:
        return riding_weather(current, now, ahead)
    except (ArithmeticError, AttributeError, KeyError, TypeError, ValueError) as error:
        logger.warning('Riding weather unreadable: %s', type(error).__name__)
        return {}


def with_conditions(model, now, source=None, ahead=False):
    """The model plus live hourly factors, and a summary of this hour for answers.
    `ahead` says `now` is a later departure, not the present."""
    day = holiday(now.date())
    current = (source or forecast)()
    summary = {'holiday': day, 'weather': None, 'factor': 1.0}
    if current is None:
        return {**model, 'live_factors': {}}, summary
    factors = current.factors(model)
    hour = current.hours.get(hour_key(now))
    if hour:
        temp, precip, snow = hour
        factor = factors[hour_key(now)]
        summary.update(factor=factor, weather={
            'sky': sky(precip, snow), 'temp_c': round(temp), 'precip_mm': precip, 'snow_cm': snow,
            'snow_72h_cm': round(current.snow_72h(now), 1),
            'condition': condition(model, temp, precip, snow, current.snow_72h(now)),
            **_display(current, now, ahead),
        })
    return {**model, 'live_factors': factors}, summary


CONDITION_WORDS = {'clear': '', 'freezing_snow': 'snow', 'after_snow': 'snow on the ground'}


def describe(summary):
    """One sentence on why this hour differs from average, or '' when it does not."""
    parts = []
    weather = summary.get('weather')
    if weather:
        label = CONDITION_WORDS.get(weather['condition'], weather['condition'].replace('_', ' '))
        if label:
            parts.append(f"{label[0].upper()}{label[1:]}, {weather['temp_c']}°C")
    if summary.get('holiday'):
        parts.append(summary['holiday'])
    factor = summary.get('factor', 1.0)
    if not parts and 0.9 <= factor <= 1.1:
        return ''
    effect = ('' if 0.9 <= factor <= 1.1 else
              f": about {round((1 - factor) * 100)}% fewer trips than usual, so refills are slower" if factor < 1
              else f": about {round((factor - 1) * 100)}% more trips than usual")
    return ' · '.join(parts) + effect + '.' if parts else ''
