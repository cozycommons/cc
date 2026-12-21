"""Per-round observer intel and counterfactual timing cues from replay tracks and visibility data."""

from __future__ import annotations

import bisect
from collections.abc import Sequence
import math
from typing import Any

Json = dict[str, Any]

SOUND_RADIUS_M = 32.5  # VALORANT running footstep hearing radius
RUN_SPEED_MPS = 3.5    # shift-walk is ~3.0 m/s; running is ~5.4-6.7 m/s
LOOK_BACK_S = 12.0     # scan window before a fight for intel clues
AWAY_DEG = 30.0        # enemy looking more than 30 deg away from you counts as looking away
TRADE_M = 10.0         # teammate within 10 m counts as trade-ready
FALL_DROP_CM = 450.0   # 4.5 m drop below the round's grounded floor indicates falling off the map


def _fmt_clock(seconds: float) -> str:
    s = max(0, round(seconds))
    return f"{s // 60}:{s % 60:02d}"


def track_window(rows: list[list[float]], start: float, end: float) -> list[list[float]]:
    """Imported tracks are time ordered. Include all samples at both boundaries."""
    return rows[bisect.bisect_left(rows, [start]):bisect.bisect_right(rows, [end, math.inf])]


def _sample_at(rows: list[list[float]], t_ms: float) -> list[float] | None:
    if not rows:
        return None
    i = bisect.bisect_left(rows, [t_ms])
    near = rows[max(0, i - 1): i + 2]
    best = min(near, key=lambda r: abs(r[0] - t_ms), default=None)
    return best if best is not None and abs(best[0] - t_ms) <= 350 else None


def _yaw_error_deg(from_xy: tuple[float, float], yaw_deg: float, to_xy: tuple[float, float]) -> float:
    dx, dy = to_xy[0] - from_xy[0], to_xy[1] - from_xy[1]
    if dx == 0 and dy == 0:
        return 0.0
    bearing = math.degrees(math.atan2(dy, dx))
    diff = (yaw_deg - bearing + 540.0) % 360.0 - 180.0
    return abs(diff)


def _smoke_between(doc: Json, t_ms: float, a: Sequence[float], b: Sequence[float]) -> Json | None:
    """Use the replay smoke sphere in cm, or its footprint for missing heights."""
    for u in doc.get("utility") or []:
        if u.get("kind") != "smoke":
            continue
        if not (u["t"] <= t_ms <= u.get("end", u["t"])):
            continue
        r = float(u.get("radius") or 420)
        center = (u["x"], u["y"])
        if len(a) == len(b) == 3 and u.get("z") is not None:
            center = (*center, u["z"])
        ray = [b[i] - a[i] for i in range(len(center))]
        length_sq = sum(d * d for d in ray)
        dot = sum((c - start) * d for c, start, d in zip(center, a, ray))
        fraction = max(0., min(1., dot / length_sq)) if length_sq else 0.
        closest = [start + fraction * d for start, d in zip(a, ray)]
        if math.dist(center, closest) <= r:
            return u
    return None


def _round_window(doc: Json, n: int) -> tuple[float, float, float]:
    t0 = doc["rounds"][n]["buy_end"]
    lo = t0 - 3000
    hi = doc["rounds"][n + 1]["start"] if n + 1 < len(doc["rounds"]) else t0 + 150_000
    return t0, lo, hi


def _death_ms(match: Json, doc: Json, n: int) -> dict[str, float]:
    t0 = doc["rounds"][n]["buy_end"]
    deaths: dict[str, float] = {}
    for k in match.get("kills") or []:
        if k["round"] == n and k.get("time_in_round_in_ms") is not None:
            v = k["victim"]["puuid"]
            at = t0 + k["time_in_round_in_ms"]
            deaths[v] = min(deaths.get(v, at), at)
    return deaths


def running_steps(doc: Json, match: Json, n: int) -> list[list[Any]]:
    """Running footstep samples [t_s, puuid, x, y, speed_mps] for minimap sound rings."""
    t0, lo, hi = _round_window(doc, n)
    deaths = _death_ms(match, doc, n)
    steps: list[list[Any]] = []
    for puuid, rows in (doc.get("tracks") or {}).items():
        dead_at = deaths.get(puuid, math.inf)
        rrows = track_window(rows, lo, min(hi, dead_at))
        last_emitted = -1e9
        for i in range(1, len(rrows)):
            dt = (rrows[i][0] - rrows[i - 1][0]) / 1000.0
            if dt <= 0.01 or dt > 0.35:
                continue
            spd = math.hypot(rrows[i][1] - rrows[i - 1][1], rrows[i][2] - rrows[i - 1][2]) / 100.0 / dt
            if spd > RUN_SPEED_MPS and (rrows[i][0] - last_emitted) >= 350:
                last_emitted = rrows[i][0]
                steps.append([
                    round((rrows[i][0] - t0) / 1000.0, 2),
                    puuid,
                    round(rrows[i][1]),
                    round(rrows[i][2]),
                    round(spd, 1),
                ])
    steps.sort(key=lambda s: s[0])
    return steps


def detect_falls(doc: Json, match: Json, n: int) -> list[Json]:
    """Detect environmental fall-off-map deaths (e.g. Abyss void falls)."""
    t0, lo, hi = _round_window(doc, n)
    all_z = sorted(r[3] for rows in (doc.get("tracks") or {}).values() for r in track_window(rows, t0, hi))
    if not all_z:
        return []
    floor_z = all_z[len(all_z) // 4]
    threshold_z = floor_z - FALL_DROP_CM
    falls: dict[str, float] = {}

    for k in match.get("kills") or []:
        if k["round"] == n and k.get("time_in_round_in_ms") is not None:
            if k["killer"]["puuid"] == k["victim"]["puuid"]:
                t_s = round(k["time_in_round_in_ms"] / 1000.0, 2)
                p = k["victim"]["puuid"]
                falls[p] = min(falls.get(p, t_s), t_s)

    for puuid, rows in (doc.get("tracks") or {}).items():
        rrows = track_window(rows, t0, hi)
        for i in range(1, len(rrows)):
            dt = (rrows[i][0] - rrows[i - 1][0]) / 1000.0
            if dt <= 0.01 or dt > 0.4:
                continue
            vz = (rrows[i][3] - rrows[i - 1][3]) / 100.0 / dt
            if rrows[i][3] < threshold_z and vz < -5.0:
                t_s = round((rrows[i][0] - t0) / 1000.0, 2)
                falls[puuid] = min(falls.get(puuid, t_s), t_s)
                break

    return [{"puuid": p, "t": t} for p, t in sorted(falls.items(), key=lambda x: x[1])]


def _footstep_bursts_near(enemy_rows: list[list[float]], me_rows: list[list[float]],
                          t0: float, t_start_ms: float, t_end_ms: float) -> list[tuple[float, float, float, float]]:
    """Return contiguous (start_s, end_s, min_m, max_speed) bursts where enemy ran within SOUND_RADIUS_M of me."""
    hits: list[tuple[float, float, float]] = []
    er = track_window(enemy_rows, t_start_ms, t_end_ms)
    for i in range(1, len(er)):
        dt = (er[i][0] - er[i - 1][0]) / 1000.0
        if dt <= 0.01 or dt > 0.35:
            continue
        spd = math.hypot(er[i][1] - er[i - 1][1], er[i][2] - er[i - 1][2]) / 100.0 / dt
        if spd <= RUN_SPEED_MPS:
            continue
        me_at = _sample_at(me_rows, er[i][0])
        if me_at is None:
            continue
        dm = math.hypot(er[i][1] - me_at[1], er[i][2] - me_at[2]) / 100.0
        if dm <= SOUND_RADIUS_M:
            hits.append(((er[i][0] - t0) / 1000.0, dm, spd))
    if not hits:
        return []
    bursts: list[tuple[float, float, float, float]] = []
    b_start = b_end = hits[0][0]
    min_m = hits[0][1]
    max_spd = hits[0][2]
    for t_s, dm, spd in hits[1:]:
        if t_s - b_end <= 1.2:
            b_end = t_s
            min_m = min(min_m, dm)
            max_spd = max(max_spd, spd)
        else:
            bursts.append((round(b_start, 1), round(b_end, 1), round(min_m, 1), round(max_spd, 1)))
            b_start = b_end = t_s
            min_m, max_spd = dm, spd
    bursts.append((round(b_start, 1), round(b_end, 1), round(min_m, 1), round(max_spd, 1)))
    return bursts


def _vulnerable_window(enemy_rows: list[list[float]], me_rows: list[list[float]],
                       t0: float, t_fight_ms: float) -> Json | None:
    """Find the best window in [t_fight - 10s, t_fight - 0.4s] when enemy was sprinting or looking away."""
    lo_ms = t_fight_ms - 10_000
    hi_ms = t_fight_ms - 400
    er = track_window(enemy_rows, lo_ms, hi_ms)
    if len(er) < 2:
        return None
    windows: list[tuple[float, float, str, float]] = []
    cur_reason: str | None = None
    w_start = w_end = 0.0
    peak_val = 0.0
    for i in range(1, len(er)):
        dt = (er[i][0] - er[i - 1][0]) / 1000.0
        if dt <= 0.01 or dt > 0.35:
            continue
        me_at = _sample_at(me_rows, er[i][0])
        if me_at is None:
            continue
        dm = math.hypot(er[i][1] - me_at[1], er[i][2] - me_at[2]) / 100.0
        if dm > 35.0:
            continue
        spd = math.hypot(er[i][1] - er[i - 1][1], er[i][2] - er[i - 1][2]) / 100.0 / dt
        off = _yaw_error_deg((er[i][1], er[i][2]), er[i][4], (me_at[1], me_at[2]))
        reason = None
        val = 0.0
        if spd > RUN_SPEED_MPS:
            reason, val = "sprinting", spd
        elif dm <= 28.0 and off >= AWAY_DEG:
            reason, val = "looking away", off
        t_s = (er[i][0] - t0) / 1000.0
        if reason and reason == cur_reason and t_s - w_end <= 0.6:
            w_end = t_s
            peak_val = max(peak_val, val)
        else:
            if cur_reason and w_end - w_start >= 0.4:
                windows.append((round(w_start, 1), round(w_end, 1), cur_reason, round(peak_val, 1)))
            cur_reason = reason
            w_start = w_end = t_s
            peak_val = val
    if cur_reason and w_end - w_start >= 0.4:
        windows.append((round(w_start, 1), round(w_end, 1), cur_reason, round(peak_val, 1)))
    if not windows:
        return None
    # Prefer the most recent substantial window before contact.
    w_start, w_end, reason, peak = max(windows, key=lambda w: (w[1] - w[0] >= 0.8, w[1]))
    if reason == "sprinting":
        text = (f"From {_fmt_clock(w_start)} to {_fmt_clock(w_end)}, they were sprinting at up to {peak:.1f} m/s. "
                "Swinging or holding that angle then catches them before their gun settles.")
    else:
        text = (f"From {_fmt_clock(w_start)} to {_fmt_clock(w_end)}, they were aimed {round(peak)}° away from you. "
                "Peeking during that window avoids walking into a pre-aimed crosshair.")
    return {"t_start": w_start, "t_end": w_end, "reason": reason, "text": text}


def _teammate_sync(doc: Json, deaths: dict[str, float], me: str, my_team: str,
                   t0: float, t_fight_ms: float) -> Json | None:
    tracks = doc.get("tracks") or {}
    me_at = _sample_at(tracks.get(me, []), t_fight_ms)
    if me_at is None:
        return None
    mates = [p for p, info in (doc.get("players") or {}).items()
             if info.get("team") == my_team and p != me and deaths.get(p, math.inf) > t_fight_ms]
    dists = []
    for p in mates:
        mp = _sample_at(tracks.get(p, []), t_fight_ms)
        if mp is not None:
            dists.append(math.hypot(mp[1] - me_at[1], mp[2] - me_at[2]) / 100.0)
    if not dists:
        return None
    nearest = round(min(dists), 1)
    if nearest <= TRADE_M:
        return {"nearest_m": nearest, "better_t": None,
                "text": f"Your closest teammate was {nearest:.1f} m away, within trade range."}
    # Check if a teammate was within TRADE_M up to 6 s earlier or later.
    better_t: float | None = None
    best_delta = math.inf
    for offset_ms in range(-6000, 6500, 500):
        if offset_ms == 0:
            continue
        t_probe = t_fight_ms + offset_ms
        me_p = _sample_at(tracks.get(me, []), t_probe) if offset_ms < 0 else me_at
        if me_p is None:
            continue
        for p in mates:
            if deaths.get(p, math.inf) <= t_probe:
                continue
            mp = _sample_at(tracks.get(p, []), t_probe)
            if mp is not None and math.hypot(mp[1] - me_p[1], mp[2] - me_p[2]) / 100.0 <= TRADE_M:
                if abs(offset_ms) < best_delta:
                    best_delta = abs(offset_ms)
                    better_t = round((t_probe - t0) / 1000.0, 1)
    if better_t is not None:
        delta = round(better_t - (t_fight_ms - t0) / 1000.0, 1)
        when = f"{abs(delta):.1f} s later" if delta > 0 else f"{abs(delta):.1f} s earlier"
        text = f"Your closest teammate was {nearest:.1f} m away here, and was within {int(TRADE_M)} m {when}."
    else:
        text = f"Your closest living teammate was {nearest:.1f} m away, outside trade range."
    return {"nearest_m": nearest, "better_t": better_t, "text": text}


def round_intel(doc: Json, match: Json, n: int, mine: set[str], sights_doc: Json | None = None) -> Json:
    """Build observer sound rings, fall detections, and per-fight intel/timing cues for round n."""
    t0, lo, hi = _round_window(doc, n)
    players = doc.get("players") or {}
    tracks = doc.get("tracks") or {}
    me = next((p for p in players if p in mine), None)
    steps = running_steps(doc, match, n)
    falls = detect_falls(doc, match, n)
    if me is None:
        return {"sound_radius_m": SOUND_RADIUS_M, "steps": steps, "falls": falls, "fights": []}

    my_team = players[me]["team"]
    deaths = _death_ms(match, doc, n)
    round_sights = [s for s in (sights_doc or {}).get("sights", []) if s.get("round") == n]
    round_kills = sorted(
        (k for k in match.get("kills") or [] if k["round"] == n and k.get("time_in_round_in_ms") is not None),
        key=lambda k: k["time_in_round_in_ms"],
    )

    fights: list[Json] = []
    fall_map = {f["puuid"]: f["t"] for f in falls}
    my_fall_t = fall_map.get(me)

    for k in round_kills:
        killer = k["killer"]["puuid"]
        victim = k["victim"]["puuid"]
        if me not in (killer, victim):
            continue
        t_s = round(k["time_in_round_in_ms"] / 1000.0, 2)
        t_ms = t0 + k["time_in_round_in_ms"]
        if killer == victim:
            fights.append({
                "t": t_s, "me": me, "enemy": None, "enemy_agent": None, "kind": "fall",
                "weapon": None, "clues": [], "enemy_saw": None,
                "timing": {"vulnerable": None, "teammate_sync": None,
                           "summary": f"You fell off the map at {_fmt_clock(t_s)}."},
            })
            continue

        kind = "death" if victim == me else "kill"
        enemy = killer if kind == "death" else victim
        enemy_agent = (players.get(enemy) or {}).get("agent") or "Enemy"
        weapon = (k.get("weapon") or {}).get("name")
        look_lo_ms = max(t0, t_ms - LOOK_BACK_S * 1000.0)
        clues: list[Json] = []

        # 1. Audible enemy footsteps within 32.5 m
        for b_start, b_end, min_m, max_spd in _footstep_bursts_near(
            tracks.get(enemy, []), tracks.get(me, []), t0, look_lo_ms, t_ms - 150
        ):
            span = f"from {_fmt_clock(b_start)} to {_fmt_clock(b_end)}" if b_end > b_start + 0.3 else f"at {_fmt_clock(b_start)}"
            clues.append({
                "t": b_start, "t_end": b_end, "kind": "footsteps", "m": min_m,
                "label": f"{enemy_agent} footsteps ({round(min_m)} m)",
                "text": f"{enemy_agent} sprinted within {min_m:.1f} m {span} ({max_spd:.1f} m/s, audible footsteps).",
            })

        # 2. Teammate minimap spots of this enemy before contact
        for s in round_sights:
            if s["enemy"] == enemy and s["player"] != me and (players.get(s["player"]) or {}).get("team") == my_team:
                if max(0.0, t_s - LOOK_BACK_S) <= s["t"] < t_s - 0.1:
                    spotter = (players.get(s["player"]) or {}).get("agent") or "Teammate"
                    clues.append({
                        "t": s["t"], "kind": "spotted", "m": s["m"],
                        "label": f"{spotter} spotted {enemy_agent}",
                        "text": f"{spotter} had sight of {enemy_agent} at {_fmt_clock(s['t'])} ({s['m']:.0f} m away), placing them on your minimap.",
                    })
                    break

        # 3. Enemy gunshots before this duel burst
        eshots = [s for s in doc.get("shots") or [] if s["puuid"] == enemy and look_lo_ms <= s["t"] <= t_ms - 700]
        if eshots:
            st_s = round((eshots[-1]["t"] - t0) / 1000.0, 1)
            clues.append({
                "t": st_s, "kind": "shot",
                "label": f"{enemy_agent} fired ({len(eshots)} shots)",
                "text": f"{enemy_agent} fired {len(eshots)} {'shot' if len(eshots) == 1 else 'shots'} by {_fmt_clock(st_s)}.",
            })

        # 4. Enemy flashes before contact
        for f in doc.get("flashes") or []:
            if f["puuid"] == enemy and look_lo_ms <= f["t"] <= t_ms - 200:
                ft_s = round((f["t"] - t0) / 1000.0, 1)
                clues.append({
                    "t": ft_s, "kind": "flash",
                    "label": f"{enemy_agent} flash",
                    "text": f"{enemy_agent} threw a flash at {_fmt_clock(ft_s)}.",
                })
                break

        # 5. Prior kill by this enemy
        for pk in round_kills:
            if pk is k:
                break
            pt_s = round(pk["time_in_round_in_ms"] / 1000.0, 1)
            if pk["killer"]["puuid"] == enemy and t_s - 15.0 <= pt_s < t_s - 0.5:
                vic_agent = (players.get(pk["victim"]["puuid"]) or {}).get("agent") or "a teammate"
                clues.append({
                    "t": pt_s, "kind": "kill",
                    "label": f"{enemy_agent} killed {vic_agent}",
                    "text": f"{enemy_agent} killed {vic_agent} at {_fmt_clock(pt_s)}.",
                })
                break

        # 6. Active smoke between you and this enemy at the fight
        me_pos_f = _sample_at(tracks.get(me, []), t_ms)
        en_pos_f = _sample_at(tracks.get(enemy, []), t_ms)
        smoke_block = _smoke_between(doc, t_ms, (me_pos_f[1], me_pos_f[2]), (en_pos_f[1], en_pos_f[2])) if (me_pos_f and en_pos_f) else None
        if smoke_block is not None:
            sm_agent = smoke_block.get("agent") or "A"
            sm_t = round(max(0.0, (smoke_block["t"] - t0) / 1000.0), 1)
            clues.append({
                "t": sm_t, "kind": "smoke",
                "label": f"{sm_agent} smoke on sightline",
                "text": f"{sm_agent} smoke sat between you and {enemy_agent} during this fight.",
            })

        clues.sort(key=lambda c: c["t"])

        # Enemy's eyes vs your eyes at first sight (annotated if a smoke blocked that static mesh sightline)
        e_sight = next((s for s in round_sights if s["player"] == enemy and s["enemy"] == me and s["t"] <= t_s + 0.2), None)
        y_sight = next((s for s in round_sights if s["player"] == me and s["enemy"] == enemy and s["t"] <= t_s + 0.2), None)
        enemy_saw = None
        if e_sight or y_sight:
            e_t = e_sight["t"] if e_sight else None
            y_t = y_sight["t"] if y_sight else None
            e_deg = round(e_sight["deg"], 1) if e_sight else None
            y_deg = round(y_sight["deg"], 1) if y_sight else None
            lead = round((y_t - e_t), 2) if (e_t is not None and y_t is not None) else 0.0
            if smoke_block is not None:
                text = (f"A {smoke_block.get('agent') or ''} smoke sat on the sightline between you and {enemy_agent} "
                        f"at {_fmt_clock(t_s)}, so static wall sightlines were obscured.").replace("A  smoke", "A smoke")
            elif e_sight and y_sight:
                text = (f"{enemy_agent} saw you at {_fmt_clock(e_t)} aimed {e_deg:.1f}° off your head, "
                        f"while your crosshair was {y_deg:.1f}° off theirs.")
            elif e_sight:
                text = f"{enemy_agent} saw you at {_fmt_clock(e_t)} aimed {e_deg:.1f}° off your head."
            else:
                text = f"You saw {enemy_agent} at {_fmt_clock(y_t)} with your crosshair {y_deg:.1f}° off their head."
            enemy_saw = {"enemy_t": e_t, "enemy_deg": e_deg, "you_t": y_t, "you_deg": y_deg,
                         "lead_s": lead, "smoked": smoke_block is not None, "text": text}

        vulnerable = _vulnerable_window(tracks.get(enemy, []), tracks.get(me, []), t0, t_ms)
        sync = _teammate_sync(doc, deaths, me, my_team, t0, t_ms)

        if kind == "death":
            if clues and clues[0]["kind"] == "footsteps":
                summary = (f"{enemy_agent} made audible footsteps {t_s - clues[0]['t']:.1f} s before killing you. "
                           f"Turning at {_fmt_clock(clues[0]['t'])} gives you the first check on that angle.")
            elif clues:
                summary = f"You had a clue on {enemy_agent} at {_fmt_clock(clues[0]['t'])} ({clues[0]['label']})."
            elif vulnerable:
                summary = vulnerable["text"]
            elif sync and sync["nearest_m"] > TRADE_M:
                summary = sync["text"]
            else:
                summary = f"{enemy_agent} caught you cleanly with no prior sound or minimap clue in the last {int(LOOK_BACK_S)} s."
        else:
            summary = f"You won the duel against {enemy_agent} at {_fmt_clock(t_s)}."

        fights.append({
            "t": t_s, "me": me, "enemy": enemy, "enemy_agent": enemy_agent,
            "kind": kind, "weapon": weapon, "clues": clues, "enemy_saw": enemy_saw,
            "timing": {"vulnerable": vulnerable, "teammate_sync": sync, "summary": summary},
        })

    # If me fell off the map without a self-kill entry in match["kills"], still record the fall fight.
    if my_fall_t is not None and not any(f["kind"] == "fall" for f in fights):
        fights.append({
            "t": my_fall_t, "me": me, "enemy": None, "enemy_agent": None, "kind": "fall",
            "weapon": None, "clues": [], "enemy_saw": None,
            "timing": {"vulnerable": None, "teammate_sync": None,
                       "summary": f"You fell off the map at {_fmt_clock(my_fall_t)}."},
        })
        fights.sort(key=lambda f: f["t"])

    return {"sound_radius_m": SOUND_RADIUS_M, "steps": steps, "falls": falls, "fights": fights}
