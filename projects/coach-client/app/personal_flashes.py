"""Personal flash practice. Compare alternatives from a recorded release, never invented positions."""

from __future__ import annotations

import bisect
import math
from statistics import median
from typing import Callable, Any

import flash_sim
import intel
from coach import attackers_by_round

Json = dict[str, Any]


def near(rows: list, t: float, tolerance: float = 150) -> list | None:
    i = bisect.bisect_left(rows, [t])
    row = min(rows[max(0, i - 1) : i + 1], key=lambda r: abs(r[0] - t), default=None)
    return row if row and abs(row[0] - t) <= tolerance else None


def releases(doc: Json, match: Json, me: str, location: Callable) -> list[Json]:
    team = doc["players"][me]["team"]
    sides = attackers_by_round(match)
    result = []
    for flash in doc["flashes"]:
        n = flash["round"]
        if (
            flash["puuid"] != me
            or flash.get("kind")
            not in ("kayo_flash_drive_overhand", "kayo_flash_drive_underhand")
            or not flash.get("pop")
        ):
            continue
        row = near(doc["tracks"].get(me, []), flash["t"])
        if not row or n not in sides:
            continue
        hits = [
            h["puuid"]
            for h in flash["hits"]
            if h["seconds"] > 0 and h["puuid"] in doc["players"]
        ]
        result.append(
            dict(
                round=n,
                time=round((flash["t"] - doc["rounds"][n]["buy_end"]) / 1000, 2),
                side="attack" if team == sides[n] else "defense",
                kind=flash["kind"].split("_")[-1],
                zone=location(row[1:]),
                target=location(flash["pop"][1:]),
                hits=[
                    {
                        "who": "You"
                        if h["puuid"] == me
                        else doc["players"][h["puuid"]]["agent"],
                        "friendly": doc["players"][h["puuid"]]["team"] == team,
                        "seconds": round(h["seconds"], 2),
                    }
                    for h in flash["hits"]
                    if h["puuid"] in doc["players"] and h["seconds"] > 0
                ],
                enemies=sum(doc["players"][p]["team"] != team for p in hits),
                allies=sum(doc["players"][p]["team"] == team for p in hits),
                position=row[1:4],
                speed=round(row[6] / 100, 1) if len(row) > 6 else None,
            )
        )
    for item in result:
        item["visits"] = len(
            {
                other["round"]
                for other in result
                if item["side"] == other["side"]
                and math.dist(item["position"], other["position"]) <= 600
            }
        )
    return result


def other_positions(
    doc: Json, match: Json, me: str, n: int, seconds: float, target: list
) -> list:
    """One pose per living opponent, sampled at the same round clock on the same side."""
    sides = attackers_by_round(match)
    poses = []
    team = doc["players"][me]["team"]
    for i, rnd in enumerate(doc["rounds"]):
        if i == n or sides.get(i) != sides[n]:
            continue
        t = rnd["buy_end"] + seconds * 1000
        if i + 1 < len(doc["rounds"]) and t >= doc["rounds"][i + 1]["start"]:
            continue
        dead = {
            k["victim"]["puuid"]
            for k in match["kills"]
            if k["round"] == i
            and k.get("time_in_round_in_ms") is not None
            and k["time_in_round_in_ms"] <= seconds * 1000
        }
        for pid, player in doc["players"].items():
            if player["team"] == team or pid in dead:
                continue
            row = near(doc["tracks"].get(pid, []), t)
            if row and math.dist(row[1:4], target) <= 1800:
                poses.append((i, row))
    return poses


def covered(mesh, pop: list, poses: list) -> set[int]:
    point = tuple(v / 100 for v in pop[1:])
    rounds = set()
    for n, row in poses:
        origin = (row[1] / 100, row[2] / 100, (row[3] + 76) / 100)
        facing = flash_sim.direction(row[4], row[5])
        distance = math.dist(origin, point)
        if distance > flash_sim.MAX_BLIND_DIST_M:
            continue
        if (
            sum(a * (b - c) for a, b, c in zip(facing, point, origin))
            >= flash_sim.FRONT_CONE_COS * distance
        ):
            if mesh.has_los(origin, point):
                rounds.add(n)
    return rounds


def reference(doc, kind, player, round_number):
    """Hold out the selected round. This is an example duration, not engine physics."""
    samples = []
    for f in doc["flashes"]:
        if (
            f.get("kind") != "kayo_flash_drive_" + kind
            or f["puuid"] != player
            or f["round"] == round_number
        ):
            continue
        team = doc["players"][player]["team"]
        samples.extend(
            h["seconds"]
            for h in f["hits"]
            if h["seconds"] > 0
            and doc["players"].get(h["puuid"], {}).get("team") not in (None, team)
        )
    return {
        "seconds": round(median(samples), 2) if samples else None,
        "n": len(samples),
    }


def compare(
    doc: Json,
    match: Json,
    world: Json,
    me: str,
    index: int,
    preferred: str,
    mesh,
    simulate: Callable,
    location: Callable,
) -> Json:
    flash = world["flashes"][index]
    team = world["players"][me]["team"]
    n = world["round"]
    origin = near(world["tracks"][me], flash["t"], 0.15)
    if not origin:
        return {"choices": []}
    target = flash["pop"][1:]
    # Freeze the comparison set at the recorded pop. Different fuses still
    # use the actual revised pop time for this round's team and opponents.
    poses = other_positions(doc, match, me, n, flash["pop"][0], target)
    baseline = covered(mesh, flash["pop"], poses)
    result = {
        "samples": len({i for i, _ in poses}),
        "baseline": len(baseline),
        "choices": [],
    }
    original = simulate(
        world, dict(index=index, kind=flash["kind"].split("_")[-1], yaw=0, pitch=0)
    )
    result["drift"] = round(math.dist(original["pop"][1:], target) / 100, 1)
    result["modelHits"] = [
        "You" if p == me else world["players"][p]["agent"] for p in original["exposed"]
    ]
    smokes = smoke_events(world)
    targets = {
        pid: warning_ms(mesh, world["tracks"].get(pid, []), flash, smokes)
        for h in flash.get("hits", [])
        if h["seconds"] > 0
        and (pid := h["puuid"]) in world["players"]
        and world["players"][pid]["team"] != team
    }
    first_shot = min(
        (
            s[0]
            for s in world.get("shots", [])
            if s[1] == me and flash["pop"][0] <= s[0] <= flash["pop"][0] + 2
        ),
        default=None,
    )
    durations = {
        k: reference(doc, k, me, n)["seconds"] for k in ("overhand", "underhand")
    }
    tested = {}

    def check(kind: str, yaw: int, pitch: int) -> Json | None:
        key = kind, yaw, pitch
        if key in tested:
            return tested[key]
        settings = dict(index=index, kind=kind, yaw=yaw, pitch=pitch)
        trial = simulate(world, settings)
        exposed = trial["exposed"]
        unsafe = me in trial["missing"] or any(
            world["players"][p]["team"] == team for p in exposed
        )
        if unsafe or math.dist(target, trial["pop"][1:]) > 1400:
            tested[key] = None
            return None
        hits = covered(mesh, trial["pop"], poses)
        # Use the same moving view and smoke check as the paired POV.
        warnings = {}
        gains = {}
        for pid, prior in targets.items():
            if pid not in exposed:
                continue
            track = world["tracks"].get(pid, [])
            row = near(track, trial["pop"][0], 0.06)
            angle = (
                sight_error(mesh, row, trial["pop"][1:], smokes, trial["pop"][0])
                if row
                else None
            )
            if angle is None or angle > 55:
                exposed = [p for p in exposed if p != pid]
                continue
            name = world["players"][pid]["agent"]
            warning = warning_ms(mesh, track, trial, smokes)
            warnings[name] = warning
            if prior is not None and warning is not None:
                gains[name] = prior - warning
        # A longer fuse gives more time after release. A bounce before
        # first sight is another possible cue, even behind cover.
        pop = trial["pop"][0]
        sound = pop > flash["pop"][0] + 0.025 or any(
            (pop - b[0]) * 1000 > w
            for b in trial.get("bounces", [])
            for w in warnings.values()
            if w is not None
        )
        window = first_shot is None or (
            durations[kind] is not None and pop <= first_shot < pop + durations[kind]
        )
        preserved = (
            bool(targets)
            and len(gains) == len(targets)
            and min(gains.values()) >= 0
            and not trial["missing"]
            and baseline <= hits
            and not sound
            and window
        )
        tested[key] = dict(
            gain=max(gains.values(), default=0),
            observer=max(gains, key=gains.get, default=None),
            preserved=preserved,
            soundRisk=sound,
            shotWindow=window,
            coverageLost=not baseline <= hits,
            path=trial["path"],
            bounces=trial.get("bounces", []),
            **settings,
            rounds=sorted(i + 1 for i in hits),
            enemies=[world["players"][p]["agent"] for p in exposed],
            missing=len(trial["missing"]),
            pop=trial["pop"],
            gap=trial["pop"][0] - flash["t"],
        )
        return tested[key]

    def rank(c: Json) -> tuple:
        return (
            c["preserved"] and c["gain"] >= 50,
            c["preserved"],
            c["gain"] if c["preserved"] else 0,
            len(c["rounds"]),
            c.get("stable", 0),
            len(c["enemies"]),
            -c["missing"],
            -abs(c["yaw"]) - abs(c["pitch"]),
        )

    for kind in (preferred, "underhand" if preferred == "overhand" else "overhand"):
        candidates = []
        for yaw in (0, -12, 12, -24, 24, -36, 36):
            for pitch in (0, -10, 10, 20, -20):
                if not yaw and not pitch and flash["kind"].endswith(kind):
                    continue
                c = check(kind, yaw, pitch)
                if c and (c["rounds"] or c["enemies"]):
                    candidates.append(c)

        candidates.sort(key=rank, reverse=True)
        for c in candidates[:4]:
            stable = 0
            for dx, dy in ((2, 0), (-2, 0), (0, 2), (0, -2)):
                test = check(kind, c["yaw"] + dx, c["pitch"] + dy)
                if test and (
                    set(c["rounds"]) <= set(test["rounds"])
                    and set(c["enemies"]) <= set(test["enemies"])
                    and (not c["preserved"] or test["preserved"])
                ):
                    stable += 1
            c["stable"] = stable
            c["better"] = c["preserved"] and c["gain"] >= 50 and stable >= 3
        if candidates:
            chosen = max(
                candidates[:4],
                key=lambda c: (c["better"], rank(c)),
            )
            chosen["target"] = location(chosen["pop"][1:])
            chosen["aim"] = [
                round((origin[4] + chosen["yaw"]) % 360, 1),
                round(max(-89, min(89, origin[5] + chosen["pitch"])), 1),
            ]
            result["choices"].append(chosen)
    result["choices"].sort(
        key=lambda c: (c["better"], c["gain"] if c["better"] else 0), reverse=True
    )
    return result


def follow_up(world: Json, flash: Json, me: str) -> Json | None:
    team = world["players"][me]["team"]
    windows = {}
    for hit in flash["hits"]:
        pid = hit["puuid"]
        if pid in world["players"] and world["players"][pid]["team"] != team:
            start = hit["t"] if hit.get("t") is not None else flash["pop"][0]
            windows[pid] = (start, start + hit["seconds"])
    first = None
    for shot in sorted(world["shots"], key=lambda s: s[0]):
        if world["players"].get(shot[1], {}).get("team") != team:
            continue
        shooter = "You" if shot[1] == me else world["players"][shot[1]]["agent"]
        delay = round(shot[0] - flash["pop"][0], 2)
        if (
            first is None
            and 0 <= delay <= 2
            and math.dist(shot[2:5], flash["pop"][1:]) <= 1800
        ):
            first = dict(who=shooter, delay=delay, target=None)
        for damage in shot[12] if len(shot) > 12 else []:
            victim = damage["victim"]
            if victim in windows and windows[victim][0] <= shot[0] < windows[victim][1]:
                return dict(
                    who=shooter, target=world["players"][victim]["agent"], delay=delay
                )
    return first


def sight_error(mesh, row: list, target: list, smokes: Json, t: float) -> float | None:
    """Angular separation in the standard unzoomed view, with static cover and known smoke."""
    eye = [*row[1:3], row[3] + 76]
    dx, dy, dz = (a - b for a, b in zip(target, eye))
    yaw, pitch = map(math.radians, row[4:6])
    forward = dx * math.cos(yaw) + dy * math.sin(yaw)
    lateral = dy * math.cos(yaw) - dx * math.sin(yaw)
    depth = forward * math.cos(pitch) + dz * math.sin(pitch)
    vertical = dz * math.cos(pitch) - forward * math.sin(pitch)
    limit = depth * math.tan(math.radians(51.5))
    if depth <= 0 or abs(lateral) > limit or abs(vertical) > limit * 9 / 16:
        return None
    if intel._smoke_between(smokes, t, eye, target):
        return None
    if not mesh.has_los(tuple(x / 100 for x in eye), tuple(x / 100 for x in target)):
        return None
    return round(math.degrees(math.atan2(math.hypot(lateral, vertical), depth)), 1)


def first_cue(mesh, track: list, flight: Json, smokes: Json) -> float | None:
    """Earliest visual cue, even when cover or a turn hides the later flight."""
    pop = flight["pop"]
    path = [p for p in flight["path"] if p[0] < pop[0]] + [pop]
    if len(path) < 2 or path[0][0] - flight.get("t", path[0][0]) > 0.06:
        return None
    start = path[0][0]
    for i in range(math.ceil((pop[0] - start) * 100) + 1):
        t = min(pop[0], round(start + i / 100, 6))
        row = near(track, t, 0.06)
        j = bisect.bisect_left(path, [t])
        if not row or (j and j < len(path) and path[j][0] - path[j - 1][0] > 0.2):
            return None
        if (
            sight_error(mesh, row, flash_sim._interp_path(path, t), smokes, t)
            is not None
        ):
            return t
    return None


def warning_ms(mesh, track: list, flight: Json, smokes: Json) -> int | None:
    cue = first_cue(mesh, track, flight, smokes)
    return None if cue is None else round((flight["pop"][0] - cue) * 1000)


def smoke_events(world: Json) -> Json:
    return {
        "utility": [
            dict(u, x=u["at"][0], y=u["at"][1])
            for u in world.get("utility", [])
            if u["kind"] == "smoke"
        ]
    }


def coaching(world: Json, flash: Json, me: str, mesh, choices: list) -> Json:
    """Separate the actual blind from opportunities implied by the recorded positions."""
    players = world["players"]
    pop = flash["pop"][0]
    smokes = smoke_events(world)
    deaths = {k["victim"]: k["t"] for k in world["kills"]}
    hits = {
        h["puuid"]: h
        for h in flash["hits"]
        if h["puuid"] in players and players[h["puuid"]]["team"] != players[me]["team"]
    }
    my_shots = sorted(
        s[0] for s in world["shots"] if s[1] == me and pop <= s[0] <= pop + 2
    )
    blinds = {}
    for f in world["flashes"]:
        for hit in f.get("hits", []):
            at = hit.get("t")
            if at is None and f.get("pop"):
                at = f["pop"][0]
            if at is not None:
                blinds.setdefault(hit["puuid"], []).append((at, at + hit["seconds"]))

    def blinded(player, t):
        return any(a <= t < b for a, b in blinds.get(player, []))

    rows = []
    for pid, h in hits.items():
        start = h["t"] if h.get("t") is not None else pop
        end = start + h["seconds"]
        enemy = world["tracks"].get(pid, [])
        name = players[pid]["agent"]
        info = dict(
            agent=name,
            end=round(end - pop, 2),
            warning=warning_ms(mesh, enemy, flash, smokes),
            view=None,
            shot=None,
            ally=None,
        )
        rows.append(info)
        for c in choices:
            c.setdefault("warning", {})[name] = warning_ms(mesh, enemy, c, smokes)
        stop = min(end, deaths.get(pid, end), deaths.get(me, end))

        def angle(row, t):
            opponent = near(enemy, t, 0.06)
            if not row or not opponent:
                return None
            return sight_error(mesh, row, [*opponent[1:3], opponent[3] + 76], smokes, t)

        own = world["tracks"].get(me, [])
        last = None
        for row in own:
            t = row[0]
            if t < start:
                continue
            if t >= stop or (last is not None and t - last > 0.12):
                break
            offset = None if blinded(me, t) else angle(row, t)
            if offset is None:
                if last is not None:
                    break
                continue
            if last is None:
                info["view"] = dict(at=t, remaining=round(end - t, 2), error=offset)
            last = t
        if last is not None:
            info["span"] = round(last - info["view"]["at"], 2)
        for ally, player in players.items():
            if player["team"] != players[me]["team"] or ally == me:
                continue
            until = min(end, deaths.get(pid, end), deaths.get(ally, end))
            for row in world["tracks"].get(ally, []):
                t = row[0]
                if (
                    start <= t < until
                    and not blinded(ally, t)
                    and angle(row, t) is not None
                ):
                    if not info["ally"] or t < info["ally"]["at"]:
                        info["ally"] = dict(
                            agent=player["agent"], at=t, remaining=round(end - t, 2)
                        )
                    break
        if my_shots and start <= my_shots[0] < stop and not blinded(me, my_shots[0]):
            t = my_shots[0]
            offset = angle(near(own, t, 0.06), t)
            if offset is not None:
                info["shot"] = dict(at=t, remaining=round(end - t, 2), error=offset)
    for c in choices:
        c["lost"] = [x["agent"] for x in rows if x["agent"] not in c["enemies"]]
        c["earlier"] = [
            x["agent"]
            for x in rows
            if x["warning"] is not None
            and c["warning"][x["agent"]] is not None
            and c["warning"][x["agent"]] > x["warning"] + 25
        ]
        c["late"] = bool(my_shots and my_shots[0] < c["pop"][0])
    return dict(targets=rows, shot=my_shots[0] if my_shots else None)
