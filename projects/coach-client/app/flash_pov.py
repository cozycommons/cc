"""What-if playback. Reuse one round and change only the selected flash and observer."""

import math

import flash_sim
from personal_flashes import (
    first_cue,
    near,
    reference,
    sight_error,
    smoke_events,
    warning_ms,
)


def reaction_path(mesh, track, flight, smokes, reaction):
    """An explicit visual cue and one illustrative response. Never infer player intent."""
    pop = flight["pop"][0]
    cue = first_cue(mesh, track, flight, smokes)
    if reaction == "recorded" or cue is None:
        return [], cue
    start = cue + (0 if reaction == "hold" else 0.2)
    if start >= pop:
        return [], cue
    anchor = near(track, start, 0.06)
    if not anchor:
        return [], cue
    yaw = math.radians(anchor[4])
    poses = []
    for i in range(1 + math.ceil((pop + 0.8 - start) * 60)):
        t = min(start + i / 60, pop + 0.8)
        r = near(track, t, 0.06)
        if not r:
            break
        x, y, z, a, b = r[1:6]
        fade = min(1, max(0, (pop + 0.8 - t) / 0.4))
        if reaction == "hold":
            a += ((anchor[4] - a + 180) % 360 - 180) * fade
            b += (anchor[5] - b) * fade
        elif reaction == "turn":
            a += 125 * min(1, (t - start) / 0.18) * fade
        else:
            dist = min(1, (t - start) * 4) * fade
            delta = (-math.cos(yaw) * dist, -math.sin(yaw) * dist, 0)
            # Bound the camera displacement against cover at eye and body height.
            for height in (0, 76):
                hit = (
                    mesh.raycast((x / 100, y / 100, (z + height) / 100), delta)
                    if dist
                    else None
                )
                if hit:
                    dist = max(0, dist * hit[0] - 0.15)
                    delta = (-math.cos(yaw) * dist, -math.sin(yaw) * dist, 0)
            x += delta[0] * 100
            y += delta[1] * 100
        poses.append([t, x, y, z, a, b])
    return poses, cue


def compare(world, doc, flash, flight, pid, kind, reaction, mesh):
    track = world["tracks"].get(pid, [])
    smokes = smoke_events(world)
    pop = flight["pop"]
    poses, cue = reaction_path(mesh, track, flight, smokes, reaction)
    adjusted = track
    if poses:
        adjusted = (
            [r for r in track if r[0] < poses[0][0]]
            + poses
            + [r for r in track if r[0] > poses[-1][0]]
        )
    # Distances locate possible sound cues. No per-listener audio is recorded.
    sounds = []
    for event, point in [
        ("Release", flight["path"][0]),
        *[("Bounce", p) for p in flight.get("bounces", [])],
    ]:
        listener = near(adjusted, point[0], 0.06)
        if listener:
            ear = (*listener[1:3], listener[3] + 76)
            sounds.append(
                dict(
                    event=event,
                    at=point[0],
                    distance=round(math.dist(ear, point[1:]) / 100, 1),
                )
            )
    result = dict(
        sounds=sounds,
        camera=poses,
        cue=cue,
        recordedWarning=warning_ms(mesh, track, flash, smokes),
        warning=None if cue is None else round((pop[0] - cue) * 1000),
        blind=None,
        reference=reference(doc, kind, flash["puuid"], world["round"]),
    )
    row = near(adjusted, pop[0], 0.06)
    if not row or any(k["victim"] == pid and k["t"] <= pop[0] for k in world["kills"]):
        return result
    origin = (row[1] / 100, row[2] / 100, (row[3] + 76) / 100)
    point = tuple(x / 100 for x in pop[1:])
    angle = sight_error(mesh, row, pop[1:], smokes, pop[0])
    result["angle"] = angle
    result["blind"] = (
        angle is not None
        and angle <= 55
        and math.dist(origin, point) <= flash_sim.MAX_BLIND_DIST_M
    )
    return result


def tucked_view(world, mesh, observer, player, at, flash=None):
    """Hold a nearby sampled position behind cover while the real player moves."""
    tracks = world["tracks"]
    enemy = tracks.get(observer, [])
    own = tracks.get(player, [])
    anchor = near(enemy, at, 0.15)
    target = near(own, at, 0.15)
    if not anchor or not target:
        return None

    def eye(row):
        return (row[1] / 100, row[2] / 100, (row[3] + 76) / 100)

    def alive(pid, t):
        return not any(k["victim"] == pid and k["t"] < t for k in world["kills"])

    if not alive(observer, at) or not alive(player, at):
        return None
    # Use a real standing location rather than translating the camera into a wall.
    candidates = sorted(
        (math.dist(row[1:4], anchor[1:4]), row)
        for row in enemy
        if abs(row[0] - at) <= 5
        and abs(row[3] - anchor[3]) < 60
        and alive(observer, row[0])
    )
    for distance, row in candidates:
        if not 40 <= distance <= 500 or mesh.has_los(eye(row), eye(target)):
            continue
        dx, dy, dz = (b - a for a, b in zip(eye(row), eye(target)))
        yaw = math.degrees(math.atan2(dy, dx))
        pitch = math.degrees(math.atan2(dz, math.hypot(dx, dy)))
        pose = [at, *row[1:4], yaw, pitch, 0, 0]
        break
    else:
        return None
    smokes = smoke_events(world)
    views = []
    for r in own:
        if abs(r[0] - at) > 3 or not alive(player, r[0]):
            continue
        point = [r[1], r[2], r[3] + 76]
        views.append([r[0], sight_error(mesh, pose, point, smokes, r[0]) is not None])
    info = dict(pose=pose, distance=round(distance / 100, 1), views=views)
    if flash:
        pop = flash["pop"]
        angle = sight_error(mesh, pose, pop[1:], smokes, pop[0])
        info["direct"] = (
            angle is not None
            and angle <= 55
            and math.dist(eye(pose), [v / 100 for v in pop[1:]])
            <= flash_sim.MAX_BLIND_DIST_M
        )
        if flash.get("path"):
            start = flash["t"]
            fixed = [
                [start + i / 100, *pose[1:]]
                for i in range(1 + math.ceil((pop[0] - start) * 100))
            ]
            info["warning"] = warning_ms(mesh, fixed, flash, smokes)
    return info
