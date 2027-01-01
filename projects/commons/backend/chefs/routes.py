"""/chefs: Cozy Chefs, the kitchen planners beyond the sous vide bath.

/chefs/roast plans a steak or roast in the oven (chefs.roast). A plan runs a
few dozen heat solves, a fraction of a second, so inputs are rounded to steps a
cook can measure and plans are cached per process, as /sousvide/plan does.

/chefs/cooks keeps a signed-in cook's logged cooks (chefs.store), so every
device tunes the same oven. Planning and tuning need no account.
"""
import json
from dataclasses import replace
from datetime import datetime
from functools import lru_cache
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator

from commons_account.routes import current_user
from sousvide import model
from sousvide.routes import Core, ForecastInput, fit_slot, forecast_slot, plan_slot

from . import roast
from .store import CookConflict, Store

router = APIRouter()

Shape = Literal['slab', 'cylinder']


def meat(shape: str, thickness_mm: float, start_c: float, width_mm: float | None, length_mm: float | None,
         weight_g: float | None, alpha: float | None) -> model.Steak:
    physics = model.Physics()
    if alpha:
        physics = replace(physics, diffusivity=alpha * 1e-7)
    return model.sized(model.Steak(thickness_mm, shape, start_c, width_mm, length_mm, physics), weight_g)


def oven_h(fan: bool, h: float | None) -> float:
    return h or roast.H_OVEN['fan' if fan else 'still']


def rounded(value: float | None, step: float) -> float | None:
    return None if value is None else round(value / step) * step


@lru_cache(maxsize=256)
def cached_plan(method: str, shape: str, thickness_mm: float, start_c: float, target_c: float, oven_c: float,
                h: float, width_mm: float | None, length_mm: float | None, weight_g: float | None,
                alpha: float | None, model_version: model.ModelVersion = 'v1') -> dict:
    steak = meat(shape, thickness_mm, start_c, width_mm, length_mm, weight_g, alpha)
    with plan_slot():
        out = roast.plan(steak, method, roast.Oven(oven_c, h), target_c, model_version)
    out['steak'] = {'width_mm': steak.width_mm and round(steak.width_mm),
                    'length_mm': steak.length_mm and round(steak.length_mm), 'h': h}
    return out


@router.get('/roast/plan')
def roast_plan(
    method: roast.Method = 'reverse_sear',
    shape: Shape = 'slab',
    thickness_mm: float = Query(38, ge=10, le=200, description="A steak's thickness, or a roast's diameter"),
    start_c: float = Query(4, ge=0, le=30),
    target_c: float = Query(54.5, ge=45, le=roast.MAX_TARGET_C, description='The core after the rest'),
    oven_c: float = Query(121, ge=80, le=260),
    fan: bool = False,
    h: float | None = Query(None, ge=roast.H_RANGE[0], le=roast.H_RANGE[1],
                            description='This oven, from /chefs/roast/tune; overrides fan'),
    width_mm: float | None = Query(None, ge=20, le=400),
    length_mm: float | None = Query(None, ge=20, le=600),
    weight_g: float | None = Query(None, ge=100, le=10000),
    alpha: float | None = Query(None, ge=0.6, le=2.5, description='Diffusivity in 1e-7 m^2/s, from /sousvide/tune'),
    model_version: model.ModelVersion = 'v1',
):
    return cached_plan(method, shape, round(thickness_mm), round(start_c * 2) / 2, round(target_c * 2) / 2,
                       round(oven_c), round(oven_h(fan, h), 1), rounded(width_mm, 5), rounded(length_mm, 5),
                       rounded(weight_g, 10), rounded(alpha, 0.01), model_version)


OvenMinute = Annotated[float, Field(ge=0, le=720)]


class OvenForecast(ForecastInput):
    shape: Shape = 'slab'
    thickness_mm: float = Field(ge=10, le=200)
    minutes: float = Field(gt=0, le=720)
    curve: list[tuple[OvenMinute, Core]] = Field(min_length=2, max_length=722)
    readings: list[tuple[OvenMinute, Core]] = Field(max_length=720)
    reached: bool = True


@router.post('/roast/forecast')
def roast_forecast(log: OvenForecast):
    with forecast_slot():
        return roast.forecast(**log.model_dump())


class OvenCook(BaseModel):
    """One roast with the probe in from the start: the meat as measured, the oven, the readings."""
    shape: Shape = 'slab'
    thickness_mm: float = Field(ge=10, le=200)
    start_c: float = Field(ge=0, le=30)
    width_mm: float | None = Field(None, ge=20, le=400)
    length_mm: float | None = Field(None, ge=20, le=600)
    weight_g: float | None = Field(None, ge=100, le=10000)
    oven_c: float = Field(ge=80, le=260)
    # (minutes in the oven, core C), oven time only: the sear and rest are not the oven's.
    # One a minute for up to 12 hours; the fit's cost is the oven solve, not the reading count.
    readings: list[tuple[float, float]] = Field(min_length=3, max_length=720)


class OvenHistory(BaseModel):
    # One oven, one fan setting. Ten cooks bound the fit to seconds.
    cooks: list[OvenCook] = Field(min_length=1, max_length=10)
    fan: bool = False
    alpha: float | None = Field(None, ge=0.6, le=2.5)


@router.post('/roast/tune')
def roast_tune(history: OvenHistory):
    """Fit this oven's coefficient to its logged cooks. Pass the result to /chefs/roast/plan as h."""
    logs = []
    for cook in history.cooks:
        if any(not 0 <= minute <= 12 * 60 or not -5 <= core <= 100 for minute, core in cook.readings):
            raise HTTPException(422, 'Readings must be within 0 to 720 minutes and -5 to 100 C.')
        cores = [core for _, core in cook.readings]
        if max(cores) - min(cores) < 5:
            raise HTTPException(422, 'The core has to rise at least 5 C in each cook to fit anything.')
        steak = meat(cook.shape, cook.thickness_mm, cook.start_c, cook.width_mm, cook.length_mm, cook.weight_g,
                     history.alpha)
        logs.append(roast.OvenLog(steak, cook.oven_c, cook.readings))
    # Public and CPU-bound like the sous vide fits: share their one slot.
    with fit_slot():
        return roast.fit_oven(logs, oven_h(history.fan, None))


# What a cook's fit belongs to, e.g. oven:still or oven:fan.
Equipment = Annotated[str, StringConstraints(pattern=r'^[a-z][a-z0-9_:-]{0,63}$')]


class SavedCook(BaseModel):
    """A finished cook as the page logged it. `setup` is the page's own form, kept as given."""
    model_config = ConfigDict(extra='forbid')
    id: UUID
    technique: Literal['roast']
    equipment: Equipment
    started_at: datetime
    setup: dict
    # (minute, core C), at most one a minute for a day. The bounds also refuse NaN.
    readings: list[tuple[Annotated[float, Field(ge=0, le=1440)], Annotated[float, Field(ge=-20, le=300)]]] = \
        Field(max_length=1440)

    @field_validator('setup')
    @classmethod
    def small(cls, setup: dict) -> dict:
        if len(json.dumps(setup)) > 4000:  # the table allows 4096 bytes
            raise ValueError('setup is too large')
        return setup


def store(request: Request) -> Store:
    return Store(request.app.state.mcp_supabase)


@router.get('/cooks')
def list_cooks(equipment: Equipment, user=Depends(current_user), cooks=Depends(store)):
    """The latest cooks on one piece of equipment, newest first."""
    return cooks.latest(user.id, equipment)


@router.put('/cooks/{cook_id}', status_code=204)
def save_cook(cook_id: UUID, cook: SavedCook, user=Depends(current_user), cooks=Depends(store)):
    if cook.id != cook_id:
        raise HTTPException(422, 'The cook id in the path and the body differ.')
    try:
        cooks.save(user.id, cook.model_dump(mode='json'))
    except CookConflict as error:
        raise HTTPException(409, str(error)) from None
    return Response(status_code=204)


@router.delete('/cooks', status_code=204)
def forget_cooks(equipment: Equipment, user=Depends(current_user), cooks=Depends(store)):
    """Forgets every cook on one piece of equipment, which forgets its tuning."""
    cooks.forget(user.id, equipment)
    return Response(status_code=204)
