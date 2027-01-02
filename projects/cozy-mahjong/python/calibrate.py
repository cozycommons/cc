"""Fits how the planner's values relate to chips, from deep playouts. The results go into `trust` in src/rollout.rs.

python calibrate.py probe.mjds WORLDS

scale: multiply the current one by this. doubt: how far the planner is off, beyond playout noise. noise: spread of a
gain over single worlds.
"""

import sys

import numpy as np

from data import ACTIONS, ROW

rows = np.fromfile(sys.argv[1], dtype=ROW)
worlds = float(sys.argv[2])
rows = rows[~np.isnan(rows["gain"][:, 0])]
for casual in (0, 1):
    r = rows[rows["casual"] == casual]
    for name, kind in (("discards", r["legal"] < 34), ("claims", (r["legal"] >= 104) & (r["legal"] < ACTIONS)), ("own kongs", (r["legal"] >= 34) & (r["legal"] < 102))):
        use = kind & (r["planned"] < 0) & np.isfinite(r["planned"])
        gain, error, planned = (r[k][use].astype(np.float64) for k in ("gain", "error", "planned"))
        weight = 1 / (error**2 + 1)
        scale = (weight * gain * planned).sum() / (weight * planned**2).sum()
        left = gain - scale * planned
        doubt2 = (weight * (left**2 - error**2)).sum() / weight.sum()
        print(f"{'casual' if casual else 'classic'} {name}: n {use.sum()}, scale {scale:.2f}, doubt {np.sign(doubt2) * abs(doubt2) ** 0.5:.2f}, "
              f"noise {np.sqrt((error**2).mean() * worlds):.1f}, mean gain {np.average(gain, weights=weight):.2f}, mean planned {np.average(planned, weights=weight):.2f}")
