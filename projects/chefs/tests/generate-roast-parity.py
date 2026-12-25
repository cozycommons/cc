"""Capture deterministic planner outputs from the legacy implementation."""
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
    ('unreachable', 'roast', 'cylinder', 200, 0, 63, 80, 4, None),
]
plans = []
for name, method, shape, thickness, start, target, oven, h, weight in cases:
    geometry = dict(shape=shape, thickness_mm=thickness, start_c=start)
    query = dict(geometry, method=method, target_c=target, oven_c=oven, h=h)
    if weight is not None:
        query['weight_g'] = weight
    steak = sized(Steak(**geometry), weight)
    expected = roast.plan(steak, method, roast.Oven(oven, h), target)
    expected['steak'] = dict(width_mm=steak.width_mm and round(steak.width_mm),
                             length_mm=steak.length_mm and round(steak.length_mm), h=h)
    plans.append(dict(name=name, query=urlencode(query), expected=expected))

geometry = dict(shape='slab', thickness_mm=51, start_c=4)
minutes = [0, 10, 18, 31, 43, 56]
steak = sized(Steak(**geometry, physics=Physics(diffusivity=1.3e-7)), 590)
readings = list(zip(minutes, [round(c, 2) for c in roast.core_curve(steak, roast.Oven(121, 24), minutes)]))
payload = dict(alpha=1.3, cooks=[dict(geometry, weight_g=590, oven_c=121, readings=readings)])
expected = roast.fit_oven([roast.OvenLog(steak, 121, readings)], 35)
print(json.dumps(dict(plans=plans, tune=dict(payload=payload, expected=expected)), separators=(',', ':')))
