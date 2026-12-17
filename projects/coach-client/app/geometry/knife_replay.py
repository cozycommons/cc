"""Measure one held-out ZERO/point throw against an offline vrfkit export."""

from __future__ import annotations

import argparse
from dataclasses import asdict, dataclass
import json
import math
from pathlib import Path
from statistics import median

import duckdb
import numpy as np

from knife_sim import AIM_OFFSETS, Collision, Physics, Vec, direction, pitch_factors


@dataclass(frozen=True)
class Throw:
    time_ms: int
    capsule: Vec
    pitch: float
    yaw: float
    spawn: Vec
    velocity: Vec
    time_s: float
    impact: Vec
    gravity: float | None


def read_throws(folder: Path) -> list[Throw]:
    db = duckdb.connect()
    for table in ("actors", "fields", "movement"):
        db.read_parquet(str(folder / (table + ".parquet"))).create_view(table)
    # Require the pulse and the blade stop to share frame and instigator.
    rows = db.sql("""
        select b.time_ms, b.actor_net_guid, s.time_ms, bi.value_i64,
               b.spawn_x, b.spawn_y, b.spawn_z, b.spawn_vx, b.spawn_vy, b.spawn_vz,
               p.spawn_x, p.spawn_y, p.spawn_z
        from actors b
        join fields s on s.actor_net_guid=b.actor_net_guid and s.field_name='MulticastStopProjectile'
        join fields bi on bi.actor_net_guid=b.actor_net_guid and bi.field_name='Instigator'
        join actors p on p.time_ms=s.time_ms and p.event='open' and p.class_path like '%SuppressionPulse.%'
        join fields pi on pi.actor_net_guid=p.actor_net_guid and pi.field_name='Instigator' and pi.value_i64=bi.value_i64
        where b.event='open' and b.class_path like '%SuppressionBlade.%'
          and p.spawn_x is not null and p.spawn_y is not null and p.spawn_z is not null
        qualify count(*) over (partition by b.actor_net_guid) = 1
        order by b.time_ms
    """).fetchall()
    throws = []
    for start, guid, stop, player, *vecs in rows:
        frame = db.execute("""
            select pos_x,pos_y,pos_z,pitch,yaw from movement
            where character_net_guid=? and time_ms between ? and ?
              and pos_x is not null and pos_y is not null and pos_z is not null
              and pitch is not null and yaw is not null
            order by time_ms desc, packet_id desc limit 1
        """, [player, max(0, start - 16), start]).fetchone()
        if frame is None or any(v is None for v in vecs):
            continue
        spawn, velocity, impact = np.array(vecs).reshape(3, 3) / 100
        pitch, yaw = frame[3:]
        pitch = (pitch + 180) % 360 - 180
        samples = db.execute("""
            select distinct time_ms,
                try_cast(json_extract(value_str, '$.linear_velocity.z') as double)
            from fields where actor_net_guid=? and field_name='ReplicatedMovement'
                and time_ms >= ? and time_ms < ? and value_str is not null
            order by time_ms
        """, [guid, start, stop]).fetchall()
        samples = [(t, v) for t, v in samples if v is not None]
        gravity = None
        if len(samples) >= 3 and samples[-1][0] - samples[0][0] >= 150:
            t, vz = np.array(samples).T
            gravity = -float(np.polyfit((t - start) / 1000, vz / 100, 1)[0])
        throws.append(Throw(start, np.array(frame[:3]) / 100, pitch, yaw, spawn, velocity,
                            (stop - start) / 1000, impact, gravity))
    db.close()
    return throws


def calibrate(throws: list[Throw]) -> Physics:
    fits = []
    for throw in throws:
        speed, gravity = pitch_factors(throw.pitch)
        v = throw.velocity
        delta = throw.spawn - throw.capsule
        forward = direction(throw.pitch + 1, throw.yaw)
        offset = (delta[:2] @ forward[:2]) / (forward[:2] @ forward[:2])
        fits.append((
            float(np.linalg.norm(v)) / speed,
            throw.gravity / gravity if throw.gravity is not None and 4 < throw.gravity < 9 else None,
            math.degrees(math.atan2(v[2], math.hypot(*v[:2]))) - throw.pitch,
            float(offset), float(delta[2] - offset * forward[2]),
        ))
    if len(fits) < 3 or sum(f[1] is not None for f in fits) < 3:
        raise ValueError("need at least three usable calibration flights for speed, gravity and origin")
    return Physics(*(median(x for x in values if x is not None) for values in zip(*fits, strict=True)))


def validate(physics: Physics, collision: Collision, throw: Throw) -> dict:
    eye = throw.capsule + np.array([0, 0, physics.eye_height])
    impacts = [
        collision.impact(*physics.launch(eye, throw.pitch + dp, throw.yaw + dy))
        for dp, dy in AIM_OFFSETS
    ]
    nominal = impacts[0]
    origin, velocity, gravity = physics.launch(eye, throw.pitch, throw.yaw)
    replay_launch_impact = collision.impact(throw.spawn, throw.velocity, gravity)
    return {
        "throw_ms": throw.time_ms, "observed_flight_s": throw.time_s, "eye_m": eye.tolist(),
        "view_pitch_deg": throw.pitch, "view_yaw_deg": throw.yaw,
        "observed_impact_m": throw.impact.tolist(),
        "simulated_impact_m": nominal.tolist() if nominal is not None else None,
        "aim_offsets": [
            {
                "pitch_delta_deg": dp, "yaw_delta_deg": dy,
                "error_vs_real_m": float(np.linalg.norm(hit - throw.impact)) if hit is not None else None,
                "movement_vs_nominal_m": float(np.linalg.norm(hit - nominal))
                if hit is not None and nominal is not None else None,
            }
            for (dp, dy), hit in zip(AIM_OFFSETS, impacts, strict=True)
        ],
        "launch_position_error_m": float(np.linalg.norm(origin - throw.spawn)),
        "launch_velocity_error_m_s": float(np.linalg.norm(velocity - throw.velocity)),
        "replay_launch_diagnostic_error_m": float(np.linalg.norm(replay_launch_impact - throw.impact))
        if replay_launch_impact is not None else None,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("export", type=Path, help="vrfkit export directory")
    parser.add_argument("collision", type=Path, help="Lotus.collision.tri.gz")
    parser.add_argument("--throw-ms", type=int, action="append", required=True, help="Hold out a throw by blade spawn time")
    args = parser.parse_args()
    throws = read_throws(args.export)
    held_out = [throw for throw in throws if throw.time_ms in args.throw_ms]
    if {t.time_ms for t in held_out} != set(args.throw_ms):
        parser.error("unknown or unpaired throw; valid throw times: " + ", ".join(str(t.time_ms) for t in throws))
    calibration = [throw for throw in throws if throw.time_ms not in args.throw_ms]
    physics = calibrate(calibration)
    collision = Collision.load(args.collision)
    print(json.dumps({
        "physics": asdict(physics), "calibration_throws": len(calibration),
        "collision_triangles": len(collision.triangles),
        "validation": [validate(physics, collision, throw) for throw in held_out],
    }, indent=2))


if __name__ == "__main__":
    main()
