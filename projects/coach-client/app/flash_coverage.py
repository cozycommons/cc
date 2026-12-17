"""Replay a flash against fixed, observed holds without treating empty space as a miss."""

import math
from collections import defaultdict

import flash_pov
import flash_sim
import intel
from personal_flashes import near, sight_error, smoke_events, warning_ms


def assess(mesh, pose, flight, smokes):
    pop = flight["pop"]
    eye = [*pose[1:3], pose[3] + 76]
    distance = math.dist(eye, pop[1:]) / 100
    angle = sight_error(mesh, pose, pop[1:], smokes, pop[0])
    if distance > flash_sim.MAX_BLIND_DIST_M:
        reason = "Beyond range"
    elif not mesh.has_los(tuple(x / 100 for x in eye), tuple(x / 100 for x in pop[1:])):
        reason = "Behind cover"
    elif intel._smoke_between(smokes, pop[0], eye, pop[1:]):
        reason = "Through smoke"
    elif angle is None or angle > 55:
        reason = "Outside view"
    else:
        reason = None
    warning = None
    if flight.get("path"):
        start = flight["t"]
        fixed = [
            [start + i / 100, *pose[1:]]
            for i in range(1 + math.ceil((pop[0] - start) * 100))
        ]
        warning = warning_ms(mesh, fixed, flight, smokes)
    return dict(
        reason=reason, warning=warning, angle=angle, distance=round(distance, 1)
    )


def coverage(world, flash, mesh, reports, trial=None):
    me = flash["puuid"]
    own = world["tracks"].get(me, [])
    pop = flash["pop"]
    smokes = smoke_events(world)
    holds = []

    def add(row, label, source, **extra):
        if not row or any(
            math.dist(row[1:4], h["pose"][1:4]) < 175
            and abs((row[4] - h["pose"][4] + 180) % 360 - 180) < 40
            for h in holds
        ):
            return
        pose = [pop[0], *row[1:6], 0, 0]
        holds.append(dict(pose=pose, label=label, source=source, **extra))

    # Keep the opponent's actual facing at first contact, not an aim toward the pop.
    fights = sorted(
        (
            f
            for f in world.get("intel", {}).get("fights", [])
            if f["me"] == me and f.get("enemy") and f["t"] >= pop[0]
        ),
        key=lambda f: f["t"],
    )
    for fight in fights[:2]:
        enemy = fight["enemy"]
        sight = fight.get("enemy_saw") or {}
        at = sight.get("enemy_t")
        contact = (
            at is not None
            and not sight.get("smoked")
            and max(pop[0], fight["t"] - 5) <= at <= fight["t"]
        )
        if not contact:
            at = fight["t"] - 0.04
        track = world["tracks"].get(enemy, [])
        name = world["players"][enemy]["agent"]
        actual = near(track, pop[0], 0.06)
        clues = [
            c for c in fight.get("clues", []) if flash["t"] - 5 <= c["t"] <= flash["t"]
        ]
        add(
            near(track, at, 0.15),
            name + " · " + ("first contact" if contact else "duel"),
            f"Round {world['round'] + 1} at {at:.2f} s",
            gap=round(at - pop[0], 2),
            actual=assess(mesh, actual, flash, smokes)["reason"]
            if actual
            else "Position unknown",
            clue=clues[-1]["label"] if clues else None,
            hit=any(
                h["puuid"] == enemy and h["seconds"] > 0 for h in flash.get("hits", [])
            ),
        )
    # Sample real sightlines toward the player's approach, including elevated holds.
    route = [r[1:4] for r in own if flash["t"] - 0.2 <= r[0] <= pop[0] + 3][::8]
    groups = defaultdict(list)
    for report in reports:
        if report.get("map") != world["map"]:
            continue
        for s in report.get("sights", []):
            if report["match_id"] == world["match_id"] and s["round"] == world["round"]:
                continue
            if not s.get("view") or not s.get("foe") or s.get("deg", 180) > 45:
                continue
            pos = s["at"]
            if math.dist(pos, pop[1:]) > 3500 or math.dist(pos, pop[1:]) < 125:
                continue
            delta = min((math.dist(s["foe"], p) for p in route), default=math.inf)
            if delta > 1250:
                continue
            key = tuple(round(v / 250) for v in pos)
            groups[key].append((delta, report["match_id"], s))

    def frequency(rows):
        return len({(mid, s["round"]) for _, mid, s in rows})

    ranked = sorted(
        groups.values(), key=lambda rows: (-frequency(rows), min(x[0] for x in rows))
    )

    def sample(rows):
        _, mid, s = min(rows, key=lambda x: x[0])
        count = frequency(rows)
        source = (
            "This game" if mid == world["match_id"] else "Another game"
        ) + f" · round {s['round'] + 1}"
        elevated = route and s["at"][2] > route[0][2] + 150
        label = (
            "Elevated" if elevated else "Repeated hold" if count > 1 else "Other angle"
        )
        add([0, *s["at"], *s["view"]], label, source, rounds=count)

    if route:
        high = next(
            (
                rows
                for rows in ranked
                if min(rows, key=lambda x: x[0])[2]["at"][2] > route[0][2] + 150
            ),
            None,
        )
        if high:
            sample(high)
    # Include a position behind cover even if nobody was hit.
    for pid, p in world["players"].items():
        if p["team"] == world["players"][me]["team"]:
            continue
        row = near(world["tracks"].get(pid, []), pop[0], 0.15)
        if not row or math.dist(row[1:4], pop[1:]) > 2500:
            continue
        tucked = flash_pov.tucked_view(world, mesh, pid, me, pop[0])
        if tucked:
            before = len(holds)
            add(tucked["pose"], "Tucked", p["agent"] + "’s route · facing you")
            if len(holds) > before:
                break
    for rows in ranked:
        if len(holds) >= 8:
            break
        sample(rows)
    if len(holds) < 4:
        for pid, p in world["players"].items():
            if p["team"] == world["players"][me]["team"]:
                continue
            row = near(world["tracks"].get(pid, []), pop[0], 0.15)
            if (
                row
                and math.dist(row[1:4], pop[1:]) <= 3500
                and not any(
                    k["victim"] == pid and k["t"] <= pop[0] for k in world["kills"]
                )
            ):
                add(row, p["agent"] + " · at pop", "Recorded position and facing")
    for h in holds:
        h["recorded"] = assess(mesh, h["pose"], flash, smokes)
        if trial:
            h["trial"] = assess(mesh, h["pose"], trial, smokes)
    shots = [
        s[0]
        for s in world.get("shots", [])
        if s[1] == me and pop[0] <= s[0] <= pop[0] + 3
    ]
    return dict(holds=holds, shot=round(min(shots) - pop[0], 2) if shots else None)
