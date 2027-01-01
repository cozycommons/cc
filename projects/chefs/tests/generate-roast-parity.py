"""Capture deterministic planner outputs from both Python model versions."""
import json
import sys
from pathlib import Path
from urllib.parse import urlencode

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'commons/backend'))
from chefs import roast
from sousvide.model import Physics, Steak, sized

cases = [
    ('default', 'reverse_sear', 'slab', 51, 4, 54.5, 121, 35, 590),
    ('fan roast', 'roast', 'cylinder', 127, 12, 57.5, 163, 50, 2720),
    ('turning cylinder', 'reverse_sear', 'cylinder', 38, 5, 54.5, 121, 35, 300),
    ('unreachable', 'roast', 'cylinder', 200, 0, 63, 80, 4, None),
]
plans = []
forecasts = []
for name, method, shape, thickness, start, target, oven, h, weight in cases:
    geometry = dict(shape=shape, thickness_mm=thickness, start_c=start)
    query = dict(geometry, method=method, target_c=target, oven_c=oven, h=h)
    if weight is not None:
        query['weight_g'] = weight
    steak = sized(Steak(**geometry), weight)
    for version in ('v1', 'v2'):
        expected = roast.plan(steak, method, roast.Oven(oven, h), target, model_version=version)
        expected['steak'] = dict(width_mm=steak.width_mm and round(steak.width_mm),
                                 length_mm=steak.length_mm and round(steak.length_mm), h=h)
        plans.append(dict(name=f'{version} {name}', query=urlencode(dict(query, model_version=version)), expected=expected))

        curve = [(pt['min'], pt['core']) for pt in expected['trace'] if pt['phase'] == 'oven']
        for kind, rate, count in [('early', 1, 2), ('fast', 1.2, 90), ('slow', 0.85, 70)]:
            if not expected['reached'] and kind != 'early':
                continue
            prefix = [(round(t / rate, 2), core) for t, core in curve[:count]]
            if kind == 'slow':
                prefix[4] = (prefix[4][0], 48)
            request = dict(curve=curve, readings=prefix, shape=shape, thickness_mm=thickness, model_version=version,
                           **{k: expected[k] for k in ('minutes', 'peak_c', 'carryover_c', 'reached')})
            forecasts.append(dict(name=f'{version} {name} {kind}', payload=request, expected=roast.forecast(**request)))

for kind, slope in [('stalled', 0), ('cooling', -1)]:
    request = dict(curve=[(i, 5 + 0.8 * i) for i in range(61)], minutes=60, thickness_mm=51,
                   readings=[(i, 5 + 0.8 * min(i, 25) + slope * max(0, i - 25)) for i in range(36)],
                   peak_c=54.5, carryover_c=3)
    result = roast.forecast(**request)
    assert result['fallback'] and result['fit_quality']['status'] == 'off_track'
    forecasts.append(dict(name=kind, payload=request, expected=result))

geometry = dict(shape='slab', thickness_mm=51, start_c=4)
minutes = [0, 10, 18, 31, 43, 56]
steak = sized(Steak(**geometry, physics=Physics(diffusivity=1.3e-7)), 590)
readings = list(zip(minutes, [round(c, 2) for c in roast.core_curve(steak, roast.Oven(121, 24), minutes)]))
payload = dict(alpha=1.3, cooks=[dict(geometry, weight_g=590, oven_c=121, readings=readings)])
expected = roast.fit_oven([roast.OvenLog(steak, 121, readings)], 35)
print(json.dumps(dict(plans=plans, forecasts=forecasts, tune=dict(payload=payload, expected=expected)), separators=(',', ':')))
