"""What makes this hour unlike an average one: weather and holidays.

The model's rates are averages over a year. A year of hourly Citi Bike trips
against Central Park's observed weather (bikes.model) shows how far conditions
move them: heavy rain cuts trips to about 0.26x, rain to about 0.43x, snow below
freezing to about 0.17x, a dry hour below freezing to about 0.8x, and days after
a snowstorm stay low. `multiplier` applies
the fitted factor for an hour; holidays use the weekend profile.

Live weather comes from Open-Meteo's forecast (no key, CC BY 4.0), cached for 30
minutes. If it is unavailable, rates are unadjusted and answers say so.
"""
from http.client import HTTPException
import json
import logging
import threading
import time
import urllib.request

from .features import condition, holiday, hour_key, multiplier, sky, snow_history, weather_factors
from .features import day_type as day_type

logger = logging.getLogger(__name__)

# Central Park, the reference station for the city's weather.
FORECAST_URL = ('https://api.open-meteo.com/v1/forecast?latitude=40.7812&longitude=-73.9665'
                '&hourly=temperature_2m,precipitation,snowfall&past_days=3&forecast_days=3'
                '&timezone=America%2FNew_York')
TTL_S = 1800.0
MAX_STALE_S = 6 * 3600.0
FAIL_COOLDOWN_S = 300.0
TIMEOUT_S = 4
MAX_BYTES = 1_000_000


def hour_factor(model, when):
    """Weather multiplier for `when` from the live conditions in `model` (see with_conditions)."""
    return model.get('live_factors', {}).get(hour_key(when), 1.0)


class Forecast:
    def __init__(self, hours):
        self.hours = hours  # 'YYYY-MM-DDTHH' -> (temp_c, precip_mm, snow_cm), New York time
        self._snow = dict(snow_history(hours))
        self._factors = {}  # computed once per weather table: the forecast is shared for 30 minutes

    @classmethod
    def parse(cls, body):
        hourly = body['hourly']
        return cls({t[:13]: (temp, precip or 0.0, snow or 0.0) for t, temp, precip, snow in
                    zip(hourly['time'], hourly['temperature_2m'], hourly['precipitation'], hourly['snowfall'])
                    if None not in (temp, precip, snow)})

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
_cache = {'at': None, 'forecast': None, 'failed_at': None, 'refreshing': False}


def _fetch():
    with urllib.request.urlopen(FORECAST_URL, timeout=TIMEOUT_S) as response:
        body = response.read(MAX_BYTES + 1)
    if len(body) > MAX_BYTES:
        raise ValueError('forecast too large')
    return Forecast.parse(json.loads(body))


def forecast():
    """The cached Open-Meteo forecast, refreshed past TTL_S; None when unavailable."""
    now = time.monotonic()
    with _lock:
        at, cached, failed = _cache['at'], _cache['forecast'], _cache['failed_at']
        fresh = at is not None and now - at < TTL_S
        cooling = failed is not None and now - failed < FAIL_COOLDOWN_S
    if fresh or cooling:
        return cached if at is not None and now - at < MAX_STALE_S else None
    try:
        result = _fetch()
    except (OSError, HTTPException, ValueError, KeyError, TypeError) as error:
        logger.warning('Weather forecast unavailable: %s', type(error).__name__)
        with _lock:
            _cache['failed_at'] = now
        return cached if at is not None and now - at < MAX_STALE_S else None
    with _lock:
        if _cache['at'] is None or now >= _cache['at']:
            _cache.update(at=now, forecast=result, failed_at=None)
        else:
            result = _cache['forecast']
    return result


def cached_forecast():
    """The forecast in hand, without waiting for Open-Meteo: None when there is none yet.
    A missing or old one is refreshed in the background, one request at a time."""
    now = time.monotonic()
    with _lock:
        at, cached, failed = _cache['at'], _cache['forecast'], _cache['failed_at']
        fresh = at is not None and now - at < TTL_S
        cooling = failed is not None and now - failed < FAIL_COOLDOWN_S
        refresh = not (fresh or cooling or _cache['refreshing'])
        if refresh:
            _cache['refreshing'] = True
    if refresh:
        try:
            threading.Thread(target=_refresh, name='bikes-weather', daemon=True).start()
        except Exception:
            with _lock:
                _cache['refreshing'] = False
    return cached if at is not None and now - at < MAX_STALE_S else None


def _refresh():
    try:
        forecast()
    finally:
        with _lock:
            _cache['refreshing'] = False


def reset_cache():
    """Forget the cached forecast (tests only)."""
    with _lock:
        _cache.update(at=None, forecast=None, failed_at=None, refreshing=False)


def with_conditions(model, now, source=None):
    """The model plus live hourly factors, and a summary of this hour for answers."""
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
