"""/sousvide: cook times for a steak in a water bath, classic against two shortcuts.

A plan costs up to about a second of CPU (model.py runs a few hundred
heat-conduction solves, each along up to three axes), so inputs are rounded to
steps a cook can actually measure and plans are cached per process.
"""
import threading
from contextlib import contextmanager
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Query, Response
from pydantic import BaseModel, Field

from . import calibrate, model

router = APIRouter()

# Fits are public, uncached and CPU-bound: a worst-case /tune within its caps ran
# 44 s. One at a time per process, so a burst cannot take every API worker.
_fits = threading.BoundedSemaphore(1)
_forecasts = threading.BoundedSemaphore(4)
_plans = threading.BoundedSemaphore(4)


@contextmanager
def _slot(pool: threading.BoundedSemaphore, message: str):
    if not pool.acquire(blocking=False):
        raise HTTPException(503, message, headers={'Retry-After': '5'})
    try:
        yield
    except calibrate.FitError as exc:
        raise HTTPException(422, str(exc)) from exc
    finally:
        pool.release()


def fit_slot():
    return _slot(_fits, 'Busy fitting another cook; try again shortly.')


def forecast_slot():
    return _slot(_forecasts, 'Busy forecasting; try again shortly.')


def plan_slot():
    return _slot(_plans, 'Busy planning; try again shortly.')


Shape = Literal['slab', 'cylinder', 'puck']
Bone = Literal['none', 'edge', 'middle']


def measured(thickness_mm: float, shape: str, start_c: float, width_mm: float | None, length_mm: float | None,
             weight_g: float | None, bone: str, bone_mm: float, alpha: float | None, h_bath: float | None) -> model.Steak:
    """The steak the cook measured, with unmeasured sides filled from the weight."""
    defaults = model.Physics()
    physics = replace(defaults, diffusivity=alpha * 1e-7 if alpha else defaults.diffusivity,
                      h_bath=h_bath or defaults.h_bath)
    steak = model.sized(model.Steak(thickness_mm, shape, start_c, width_mm, length_mm, physics,
                                    bone if shape == 'slab' else 'none', bone_mm), weight_g)
    if steak.bone == 'middle' and steak.width_mm and steak.bone_mm >= steak.width_mm:
        raise HTTPException(422, 'The bone is as wide as the steak.')
    return steak


def rounded(value: float | None, step: float) -> float | None:
    return None if value is None else round(value / step) * step


@lru_cache(maxsize=256)
def cached_plan(thickness_mm: float, shape: str, start_c: float, target_c: float, boost_c: float, sear_s: float,
                width_mm: float | None, length_mm: float | None, weight_g: float | None, bone: str, bone_mm: float,
                alpha: float | None, h_bath: float | None, model_version: model.ModelVersion = 'v1') -> dict:
    steak = measured(thickness_mm, shape, start_c, width_mm, length_mm, weight_g, bone, bone_mm, alpha, h_bath)
    sides = [width_mm, length_mm] if shape == 'slab' else [width_mm] if shape == 'puck' else [length_mm]
    with plan_slot():
        out = model.plan(steak, target_c, boost_c, model.Finish(sear_s), model_version)
    out['steak'] = {
        'width_mm': steak.width_mm and round(steak.width_mm), 'length_mm': steak.length_mm and round(steak.length_mm),
        'heated_width_mm': steak.heated_width_mm and round(steak.heated_width_mm), 'bone': steak.bone,
        # Where the sides came from: the cook's calipers, the scale, or nowhere (an infinite slab).
        'sized_by': 'measured' if all(sides) else 'weight' if weight_g else 'measured' if any(sides) else 'thickness',
    }
    return out


@router.get('/plan')
def plan(
    thickness_mm: float = Query(51, ge=5, le=100),
    shape: Shape = 'slab',
    start_c: float = Query(5, ge=0, le=30),
    target_c: float = Query(54.5, ge=45, le=75),
    boost_c: float = Query(3, ge=0, le=10),
    sear_s: float = Query(45, ge=0, le=180),
    width_mm: float | None = Query(None, ge=20, le=400),
    length_mm: float | None = Query(None, ge=20, le=600),
    weight_g: float | None = Query(None, ge=50, le=5000),
    bone: Bone = 'none',
    bone_mm: float = Query(model.BONE_MM, ge=5, le=60),
    alpha: float | None = Query(None, ge=0.6, le=2.5, description='Diffusivity in 1e-7 m^2/s, from /sousvide/calibrate.'),
    h_bath: float | None = Query(None, ge=20, le=2000),
    model_version: model.ModelVersion = 'v1',
):
    return cached_plan(round(thickness_mm), shape, round(start_c * 2) / 2, round(target_c * 2) / 2,
                       round(boost_c * 2) / 2, round(sear_s / 15) * 15, rounded(width_mm, 5), rounded(length_mm, 5),
                       rounded(weight_g, 10), bone, round(bone_mm), rounded(alpha, 0.01), rounded(h_bath, 5), model_version)


Minute = Annotated[float, Field(ge=0, le=1440)]
Core = Annotated[float, Field(ge=-5, le=100)]


class ForecastInput(BaseModel):
    """Compact snapshot of the chosen plan. Only include the heating phase through pull."""
    curve: list[tuple[Minute, Core]] = Field(min_length=2, max_length=1442)
    readings: list[tuple[Minute, Core]] = Field(max_length=1440)
    minutes: float = Field(gt=0, le=1440)
    peak_c: Core
    carryover_c: float = Field(ge=0, le=100)
    thickness_mm: float = Field(ge=5, le=100)
    shape: Shape = 'slab'
    alpha: float = Field(1.2, ge=0.6, le=2.5)
    model_version: model.ModelVersion = 'v1'


class BathForecast(ForecastInput):
    switch_minutes: Minute | None = None


@router.post('/forecast')
def forecast(log: BathForecast):
    with forecast_slot():
        return calibrate.forecast(**log.model_dump())


class ProbeLog(BaseModel):
    """One cook: the steak as measured, the bath it sat in, and what the probe read."""
    thickness_mm: float = Field(ge=5, le=100)
    shape: Shape = 'slab'
    start_c: float = Field(ge=0, le=30)
    width_mm: float | None = Field(None, ge=20, le=400)
    length_mm: float | None = Field(None, ge=20, le=600)
    weight_g: float | None = Field(None, ge=50, le=5000)
    bone: Bone = 'none'
    bone_mm: float = Field(model.BONE_MM, ge=5, le=60)
    bath_c: float = Field(ge=40, le=90)
    # (minutes since the steak went in, core C). Ten hours bounds the fit's CPU.
    readings: list[tuple[float, float]] = Field(min_length=3, max_length=600)
    fit_h: bool = False


@router.post('/calibrate')
def calibrate_from_log(log: ProbeLog):
    """Fit alpha (and h when the log identifies it) to a probe log. Pass the result to /plan as alpha and h_bath."""
    if any(not 0 <= minute <= 600 or not -5 <= core <= 100 for minute, core in log.readings):
        raise HTTPException(422, 'Readings must be within 0 to 600 minutes and -5 to 100 C.')
    if max(core for _, core in log.readings) - min(core for _, core in log.readings) < 5:
        raise HTTPException(422, 'The core has to rise at least 5 C across the log to fit anything.')
    steak = measured(log.thickness_mm, log.shape, log.start_c, log.width_mm, log.length_mm, log.weight_g,
                     log.bone, log.bone_mm, None, None)
    with fit_slot():
        out = calibrate.fit(steak, log.bath_c, log.readings, log.fit_h)
    return {**out, 'alpha': round(out['alpha'] * 1e7, 3)}  # in 1e-7 m^2/s, the unit /plan takes


def ics_text(text: str) -> str:
    """Text as an iCalendar value: backslash, comma, semicolon and newline escaped (RFC 5545 3.3.11)."""
    return text.replace('\\', '\\\\').replace(',', '\\,').replace(';', '\\;').replace('\n', '\\n')


def ics_time(t: datetime) -> str:
    return t.strftime('%Y%m%dT%H%M%SZ')


@router.get('/alarm.ics')
def alarm(
    start: int = Query(ge=1_700_000_000, le=4_000_000_000, description='When the bag went in, unix seconds'),
    at: list[float] = Query(min_length=1, max_length=4, description='Minutes after start, one per alarm'),
    what: list[str] = Query(min_length=1, max_length=4),
    early: int = Query(10, ge=0, le=60, description='Minutes of warning before each time, 0 for none'),
):
    """A calendar file with an event for each moment a cook must act, ringing `early` min before and at it.

    The phone's own calendar rings, so the cook needs no open page and the page needs
    no timer. Served rather than built in the page because iOS Safari adds events
    from a text/calendar response but not from a downloaded data URL.
    """
    if len(at) != len(what) or any(not 0 <= m <= 24 * 60 for m in at) or any(len(w) > 120 for w in what):
        raise HTTPException(422, 'Give one label of up to 120 characters for each time, within a day of the start.')
    begin = datetime.fromtimestamp(start, timezone.utc)
    warning = [(f'-PT{early}M', f'{early} min: ')] if early else []
    lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Cozy Commons//Sous vide//EN', 'METHOD:PUBLISH']
    for i, (minutes, label) in enumerate(zip(at, what)):
        text = ics_text(label)
        lines += ['BEGIN:VEVENT', f'UID:sousvide-{start}-{i}@cozycommons', f'DTSTAMP:{ics_time(begin)}',
                  f'DTSTART:{ics_time(begin + timedelta(minutes=minutes))}', 'DURATION:PT10M', f'SUMMARY:{text}',
                  'DESCRIPTION:Estimated. Verify with a thermometer.']
        for trigger, prefix in (*warning, ('PT0M', '')):
            lines += ['BEGIN:VALARM', 'ACTION:DISPLAY', f'TRIGGER:{trigger}', f'DESCRIPTION:{prefix}{text}', 'END:VALARM']
        lines.append('END:VEVENT')
    lines.append('END:VCALENDAR')
    return Response('\r\n'.join(lines) + '\r\n', media_type='text/calendar; charset=utf-8',
                    headers={'Content-Disposition': 'inline; filename="cook.ics"'})


class FinishedCook(BaseModel):
    """One saved cook: the steak as measured, its bath, and what the center read (as little as once)."""
    thickness_mm: float = Field(ge=5, le=100)
    shape: Shape = 'slab'
    start_c: float = Field(ge=0, le=30)
    width_mm: float | None = Field(None, ge=20, le=400)
    length_mm: float | None = Field(None, ge=20, le=600)
    weight_g: float | None = Field(None, ge=50, le=5000)
    bone: Bone = 'none'
    bone_mm: float = Field(model.BONE_MM, ge=5, le=60)
    bath_c: float = Field(ge=40, le=90)
    # (minute the bath dropped, bath C after) for hot then cool.
    drop: tuple[float, float] | None = None
    readings: list[tuple[float, float]] = Field(min_length=1, max_length=600)


class CookHistory(BaseModel):
    # Twenty recent cooks bound the fit's CPU to a few seconds.
    cooks: list[FinishedCook] = Field(min_length=1, max_length=20)


@router.post('/tune')
def tune(history: CookHistory):
    """Fit alpha to every saved cook at once. Pass the result to /plan as alpha."""
    logs = []
    for cook in history.cooks:
        if any(not 0 <= minute <= 600 or not -5 <= core <= 100 for minute, core in cook.readings):
            raise HTTPException(422, 'Readings must be within 0 to 600 minutes and -5 to 100 C.')
        if cook.drop and not (0 <= cook.drop[0] <= 600 and 40 <= cook.drop[1] <= 90):
            raise HTTPException(422, 'The bath drop must be within 600 minutes and 40 to 90 C.')
        steak = measured(cook.thickness_mm, cook.shape, cook.start_c, cook.width_mm, cook.length_mm, cook.weight_g,
                         cook.bone, cook.bone_mm, None, None)
        readings = calibrate.downsample_readings(cook.readings, cook.drop)
        logs.append(calibrate.CookLog(steak, cook.bath_c, readings, cook.drop))
    with fit_slot():
        out = calibrate.fit_cooks(logs)
    return {**out, 'alpha': round(out['alpha'] * 1e7, 3)}  # in 1e-7 m^2/s, the unit /plan takes
