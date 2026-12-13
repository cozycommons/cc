"""Pure-Python match study analyzer for Cozy Coach.

Extracts structured Fight Study clips (kills, deaths, trades, fall-off-map deaths),
gunfight movement/aim metrics, and utility/flash grades from normalized replay JSON.
Runs in <40 ms on a full match without collision meshes, and optionally enriches
KAY/O flash grades with calibrated alternative pop-flash throws when a
`flash_sim.CollisionMesh` is supplied (e.g., on the compute worker).
"""
from __future__ import annotations

import bisect
import math
from typing import Any

from . import flash_sim

MOVING_SPEED_THRESHOLD_CM_S = 135.0  # ~1.35 m/s (above accurate stop-to-shoot speed)
CLIP_PRE_MS = 4500
CLIP_POST_MS = 1800
TRADE_WINDOW_MS = 4000
MAX_TRACK_STALE_MS = 600


def _normalize_map_id(raw: Any) -> str:
    cleaned = str(raw or "").strip().lower()
    out = "".join(ch if ch.isalnum() or ch in ("-", "_") else "-" for ch in cleaned).strip("-")
    return out[:64]


def _pick_focus_puuid(doc: dict[str, Any], focus_handle: str = "") -> str | None:
    players = doc.get("players") or {}
    if not isinstance(players, dict) or not players:
        return None
    wanted = (focus_handle or "").strip().lower()
    if wanted:
        for puuid, info in players.items():
            name = str((info or {}).get("name") or "").strip().lower()
            if name == wanted or (wanted in name and "#" not in wanted):
                return str(puuid)
    # Prefer a tracked KAY/O player if present, otherwise first tracked player.
    for puuid, info in players.items():
        if (info or {}).get("tracked") and str((info or {}).get("agent") or "").lower() in ("kay/o", "kayo"):
            return str(puuid)
    for puuid, info in players.items():
        if (info or {}).get("tracked"):
            return str(puuid)
    return str(next(iter(players)))


def _track_sample_at(samples: list[list[float]], t_ms: float, *, max_stale_ms: float = MAX_TRACK_STALE_MS) -> list[float] | None:
    if not samples:
        return None
    idx = bisect.bisect_right(samples, [t_ms, float("inf")]) - 1
    if idx < 0:
        return None
    chosen = samples[idx]
    if (t_ms - float(chosen[0])) > max_stale_ms:
        return None
    return chosen


def _max_track_time_ms(tracks: dict[str, Any]) -> int:
    last = 0
    for samples in tracks.values():
        if isinstance(samples, list) and samples and isinstance(samples[-1], list) and samples[-1]:
            t = int(samples[-1][0])
            if t > last:
                last = t
    return last


def _round_timing(rounds: list[dict[str, Any]], round_num: int, *, match_end_ms: int = 0) -> tuple[int, int, int]:
    if 0 <= round_num < len(rounds):
        cur = rounds[round_num] or {}
        start = int(cur.get("start") or 0)
        buy_end = int(cur.get("buy_end") or start)
        if round_num + 1 < len(rounds):
            nxt = int((rounds[round_num + 1] or {}).get("start") or (buy_end + 240000))
        else:
            nxt = max(match_end_ms, buy_end + 240000)
        return start, buy_end, nxt
    return 0, 0, max(match_end_ms, 240000)


def _grade_flash(
    fl: dict[str, Any],
    *,
    players: dict[str, Any],
    focus_team: str,
    mesh: flash_sim.CollisionMesh | None = None,
) -> dict[str, Any]:
    hits = fl.get("hits") or []
    enemies_blinded = 0
    allies_blinded = 0
    for h in hits:
        if isinstance(h, dict):
            target_id = str(h.get("puuid") or h.get("victim") or "")
        else:
            target_id = str(h)
        t_team = str((players.get(target_id) or {}).get("team") or "")
        if not t_team:
            continue
        if focus_team and t_team == focus_team:
            allies_blinded += 1
        else:
            enemies_blinded += 1

    if enemies_blinded >= 2 and allies_blinded == 0:
        grade = "A"
    elif enemies_blinded == 1 and allies_blinded == 0:
        grade = "B"
    elif enemies_blinded >= 1 and allies_blinded > 0:
        grade = "C"
    elif allies_blinded > 0:
        grade = "F"
    else:
        grade = "D"

    verdict = (
        f"Blinded {enemies_blinded} enemy player(s)"
        + (f" and {allies_blinded} teammate(s)." if allies_blinded else " with 0 team-flashes.")
        if enemies_blinded or allies_blinded
        else "No enemy was blinded by this flash."
    )

    better_throw: dict[str, Any] = {
        "t_ms": int(fl.get("t") or 0),
        "origin_cm": [float(fl.get("x") or 0), float(fl.get("y") or 0), float(fl.get("z") or 0)],
        "yaw_deg": float(fl.get("yaw") or 0),
        "pop": fl.get("pop"),
        "path": fl.get("path") or [],
        "enemies_blinded": enemies_blinded,
        "allies_blinded": allies_blinded,
        "verdict": verdict,
    }
    lesson_steps = [
        {"step": 1, "title": "Throw position", "detail": f"Thrown at yaw {round(float(fl.get('yaw') or 0))}°."},
        {"step": 2, "title": "Outcome", "detail": verdict},
    ]

    if mesh is not None and grade in ("C", "D", "F") and fl.get("x") is not None:
        origin = (float(fl["x"]), float(fl["y"]), float(fl["z"]))
        lab = flash_sim.evaluate_flash_lab(mesh, origin, float(fl.get("yaw") or 0), 8.0, kind="overhand")
        better_throw["sim_blinded_spots"] = lab.get("blinded_spots", 0)
        better_throw["sim_pop_spots"] = lab.get("pop_spots", 0)
        lesson_steps.append({
            "step": 3,
            "title": "Pop-flash check",
            "detail": str(lab.get("verdict") or "Open Flash Lab in 3D to test a tighter bounce angle."),
        })

    return {
        "round_num": int(fl.get("round") or 0),
        "ability": str(fl.get("kind") or "flash")[:64],
        "grade": grade,
        "better_throw_json": better_throw,
        "lesson_steps_json": lesson_steps,
    }


def analyze_replay_document(
    doc: dict[str, Any],
    *,
    focus_handle: str = "",
    mesh: flash_sim.CollisionMesh | None = None,
) -> dict[str, Any]:
    """Extract fight clips, aim/movement summary, and graded flashes from one parsed replay."""
    players = doc.get("players") if isinstance(doc.get("players"), dict) else {}
    rounds = doc.get("rounds") if isinstance(doc.get("rounds"), list) else []
    tracks = doc.get("tracks") if isinstance(doc.get("tracks"), dict) else {}
    shots = doc.get("shots") if isinstance(doc.get("shots"), list) else []
    damage = doc.get("damage") if isinstance(doc.get("damage"), list) else []
    flashes = doc.get("flashes") if isinstance(doc.get("flashes"), list) else []
    utility = doc.get("utility") if isinstance(doc.get("utility"), list) else []

    focus_puuid = _pick_focus_puuid(doc, focus_handle)
    focus_info = (players.get(focus_puuid) or {}) if focus_puuid else {}
    focus_team = str(focus_info.get("team") or "")

    # Group shots by player for quick window queries
    focus_shots = [s for s in shots if isinstance(s, dict) and str(s.get("puuid") or "") == focus_puuid]
    kills_list = [d for d in damage if isinstance(d, dict) and d.get("killed")]

    total_shots = len(focus_shots)
    moving_shots = sum(1 for s in focus_shots if float(s.get("speed") or 0) > MOVING_SPEED_THRESHOLD_CM_S)
    focus_damage_dealt = [d for d in damage if isinstance(d, dict) and str(d.get("puuid") or "") == focus_puuid]
    head_hits = sum(1 for d in focus_damage_dealt if str(d.get("part") or "").lower() == "head")
    total_hits = len(focus_damage_dealt)

    fights: list[dict[str, Any]] = []
    kills_count = 0
    deaths_count = 0
    match_end_ms = _max_track_time_ms(tracks)

    for idx, ev in enumerate(kills_list):
        killer = str(ev.get("puuid") or "")
        victim = str(ev.get("victim") or "")
        if focus_puuid and killer != focus_puuid and victim != focus_puuid:
            continue

        is_kill = killer == focus_puuid and victim != focus_puuid
        if is_kill:
            kills_count += 1
        else:
            deaths_count += 1

        t_ms = int(ev.get("t") or 0)
        round_num = int(ev.get("round") or 0)
        r_start, r_buy_end, r_end = _round_timing(rounds, round_num, match_end_ms=match_end_ms)

        opp_id = victim if is_kill else killer
        opp_info = players.get(opp_id) or {}

        # Shots fired by focus player in the 3s leading up to this kill/death
        window_shots = [s for s in focus_shots if (t_ms - 3000) <= int(s.get("t") or 0) <= (t_ms + 250)]
        first_shot_speed = float(window_shots[0].get("speed") or 0) / 100.0 if window_shots else 0.0
        win_moving = sum(1 for s in window_shots if float(s.get("speed") or 0) > MOVING_SPEED_THRESHOLD_CM_S)
        weapon = str(window_shots[-1].get("weapon") or "") if window_shots else ""

        # Distance between focus player and opponent at the event
        dist_m = None
        if focus_puuid and opp_id:
            a = _track_sample_at(tracks.get(focus_puuid) or [], t_ms)
            b = _track_sample_at(tracks.get(opp_id) or [], t_ms)
            if a and b and len(a) >= 4 and len(b) >= 4:
                dist_m = round(math.dist(a[1:4], b[1:4]) / 100.0, 1)

        # Check active smokes near the fight and recent flashes
        in_smoke = any(
            isinstance(u, dict)
            and u.get("kind") == "smoke"
            and int(u.get("t") or 0) <= t_ms <= int(u.get("end") or 0)
            and ev.get("x") is not None
            and math.dist((float(ev["x"]), float(ev["y"])), (float(u.get("x") or 0), float(u.get("y") or 0)))
            <= float(u.get("radius") or 450) + 150
            for u in utility
        )
        had_flash = any(
            isinstance(f, dict)
            and (t_ms - 3500) <= int((f.get("pop") or [f.get("t") or 0])[0]) <= t_ms
            for f in flashes
        )

        # Check trade status for deaths
        traded = False
        if not is_kill and focus_team:
            traded = any(
                str(other.get("victim") or "") == killer
                and str((players.get(str(other.get("puuid") or "")) or {}).get("team") or "") == focus_team
                and 0 <= (int(other.get("t") or 0) - t_ms) <= TRADE_WINDOW_MS
                for other in kills_list
            )

        fell_off = (not is_kill) and (not killer or killer == victim)
        if fell_off:
            category = "fall"
        elif is_kill:
            category = "kill"
        elif traded:
            category = "trade"
        else:
            category = "death"

        tags: list[str] = [category]
        if is_kill and str(ev.get("part") or "").lower() == "head":
            tags.append("headshot")
        if win_moving > 0:
            tags.append("moving_shot")
        if in_smoke:
            tags.append("smoke_fight")
        if had_flash:
            tags.append("flash_fight")
        if not is_kill and not traded and not fell_off:
            tags.append("untraded_death")

        clip_start = max(r_start, t_ms - CLIP_PRE_MS)
        clip_end = max(clip_start + 500, min(r_end, t_ms + (400 if fell_off else CLIP_POST_MS)))

        # Pre-fight intel clues ("How could I have known?" in the 5 s prior)
        intel_clues: list[dict[str, Any]] = []
        focus_pos = _track_sample_at(tracks.get(focus_puuid) or [], t_ms) if focus_puuid else None
        for s in shots:
            if not isinstance(s, dict):
                continue
            st_ms = int(s.get("t") or 0)
            if not (t_ms - 5000 <= st_ms < t_ms - 150):
                continue
            sp = str(s.get("puuid") or "")
            sp_team = str((players.get(sp) or {}).get("team") or "")
            if not sp or (focus_team and sp_team == focus_team):
                continue
            if focus_pos and s.get("x") is not None:
                d_m = round(math.dist(focus_pos[1:4], (float(s["x"]), float(s["y"]), float(s.get("z") or 0))) / 100.0, 1)
                if d_m > 38.0:
                    continue
            else:
                d_m = None
            who = str((players.get(sp) or {}).get("agent") or "Enemy")
            intel_clues.append({
                "t_ms": st_ms,
                "kind": "audio_shot",
                "text": f"{who} fired {s.get('weapon') or 'weapon'} {round((t_ms - st_ms) / 1000.0, 1)}s earlier"
                + (f" ({d_m} m away)." if d_m is not None else "."),
            })
            if len(intel_clues) >= 3:
                break
        for u in utility:
            if len(intel_clues) >= 4:
                break
            if isinstance(u, dict) and u.get("kind") == "smoke":
                ut = int(u.get("t") or 0)
                if t_ms - 5000 <= ut <= t_ms:
                    intel_clues.append({
                        "t_ms": ut,
                        "kind": "smoke",
                        "text": f"{u.get('agent') or 'Controller'} smoke deployed {round((t_ms - ut) / 1000.0, 1)}s before fight.",
                    })

        fights.append({
            "fight_id": f"r{round_num + 1}-f{idx + 1}",
            "round_num": round_num,
            "t_ms": t_ms,
            "category": category,
            "metrics_json": {
                "t_in_round_ms": max(0, t_ms - r_buy_end),
                "clip_start_ms": clip_start,
                "clip_end_ms": clip_end,
                "is_kill": is_kill,
                "opponent_name": str(opp_info.get("name") or opp_id[:8]),
                "opponent_agent": str(opp_info.get("agent") or ""),
                "weapon": weapon,
                "distance_m": dist_m,
                "hit_part": str(ev.get("part") or ""),
                "damage": int(ev.get("damage") or 0),
                "wallbang": bool(ev.get("wall")),
                "first_shot_speed_ms": round(first_shot_speed, 2),
                "moving_shots": win_moving,
                "total_shots": len(window_shots),
                "in_smoke": in_smoke,
                "had_flash": had_flash,
                "traded": traded,
                "fell_off_map": fell_off,
                "intel_clues": intel_clues,
            },
            "reel_tags": tags,
        })

    # Grade focus player's flashes
    focus_flashes = [f for f in flashes if isinstance(f, dict) and (not focus_puuid or str(f.get("puuid") or "") == focus_puuid)]
    utility_grades: list[dict[str, Any]] = []
    enemies_blinded_total = 0
    allies_blinded_total = 0
    for idx, fl in enumerate(focus_flashes):
        graded = _grade_flash(fl, players=players, focus_team=focus_team, mesh=mesh)
        enemies_blinded_total += int(graded["better_throw_json"].get("enemies_blinded") or 0)
        allies_blinded_total += int(graded["better_throw_json"].get("allies_blinded") or 0)
        utility_grades.append({
            "grade_id": f"r{graded['round_num'] + 1}-u{idx + 1}",
            **graded,
        })

    summary = {
        "map_id": _normalize_map_id(doc.get("map_id") or doc.get("map")),
        "total_rounds": len(rounds),
        "focus_puuid": focus_puuid or "",
        "focus_name": str(focus_info.get("name") or ""),
        "focus_agent": str(focus_info.get("agent") or ""),
        "kills": kills_count,
        "deaths": deaths_count,
        "fights_count": len(fights),
        "headshot_pct": round((100.0 * head_hits / total_hits), 1) if total_hits else 0.0,
        "moving_shot_pct": round((100.0 * moving_shots / total_shots), 1) if total_shots else 0.0,
        "flashes_thrown": len(utility_grades),
        "enemies_blinded": enemies_blinded_total,
        "allies_blinded": allies_blinded_total,
    }

    return {
        "summary": summary,
        "fights": fights,
        "utility_grades": utility_grades,
    }


def build_throw_snapshot(
    doc: dict[str, Any],
    *,
    focus_puuid: str,
    t_ms: int,
) -> dict[str, Any]:
    """Build exact enemy, teammate, and active smoke snapshots at t_ms for flash optimization."""
    players = doc.get("players") if isinstance(doc.get("players"), dict) else {}
    tracks = doc.get("tracks") if isinstance(doc.get("tracks"), dict) else {}
    utility = doc.get("utility") if isinstance(doc.get("utility"), list) else []

    focus_info = players.get(focus_puuid) if focus_puuid else None
    focus_team = str((focus_info or {}).get("team") or "")
    if not focus_puuid or not focus_team:
        raise ValueError("Cannot determine focus player or team for replay throw snapshot")

    enemies: list[dict[str, Any]] = []
    mates: list[dict[str, Any]] = []
    for pid, samples in tracks.items():
        if pid == focus_puuid or not isinstance(samples, list):
            continue
        sample = _track_sample_at(samples, float(t_ms))
        if not sample or len(sample) < 5:
            continue
        info = players.get(pid) or {}
        team = str(info.get("team") or "")
        if not team:
            continue
        entry = {
            "eye_cm": [float(sample[1]), float(sample[2]), float(sample[3]) + 76.0],
            "yaw_deg": float(sample[4]),
            "agent": str(info.get("agent") or info.get("name") or "player"),
        }
        if team == focus_team:
            mates.append(entry)
        else:
            enemies.append(entry)

    active_smokes: list[dict[str, Any]] = []
    for u in utility:
        if not isinstance(u, dict) or u.get("kind") != "smoke":
            continue
        if not (int(u.get("t") or 0) <= t_ms <= int(u.get("end") or 0)):
            continue
        ux, uy, uz = u.get("x"), u.get("y"), u.get("z")
        if ux is None or uy is None or uz is None:
            continue
        try:
            active_smokes.append({
                "x": float(ux),
                "y": float(uy),
                "z": float(uz),
                "radius": float(u.get("radius") if u.get("radius") is not None else 450.0),
            })
        except (TypeError, ValueError):
            continue
    return {"enemies": enemies, "mates": mates, "smokes": active_smokes}
