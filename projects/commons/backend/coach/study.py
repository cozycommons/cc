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
RELEASE_TRACK_TOLERANCE_MS = 150
RELEASE_LOOKBACK_MS = 100
ENEMY_FULL_BLIND_S = 1.50
ENEMY_PARTIAL_BLIND_S = 0.60
MATE_GRAZE_S = 0.60
MATE_FULL_BLIND_S = 1.25
SWING_READY_M = 20.0
EYE_Z_CM = 76.0
FLASH_PEEK_WINDOW_MS = 2000
CLOSE_FIGHT_M = 10.0


def _normalize_map_id(raw: Any) -> str:
    cleaned = str(raw or "").strip().lower()
    out = "".join(ch if ch.isalnum() or ch in ("-", "_") else "-" for ch in cleaned).strip("-")
    return out[:64]


def _pick_focus_puuid(
    doc: dict[str, Any],
    focus_handle: str = "",
    focus_handles: list[str] | None = None,
) -> str | None:
    players = doc.get("players") or {}
    if not isinstance(players, dict) or not players:
        return None
    candidates: list[str] = []
    seen: set[str] = set()
    for raw in [focus_handle, *(focus_handles or [])]:
        h = str(raw or "").strip().lower()
        if h and h not in seen:
            seen.add(h)
            candidates.append(h)
    # Exact handle match first across all of the person's linked accounts
    for wanted in candidates:
        for puuid, info in players.items():
            name = str((info or {}).get("name") or "").strip().lower()
            if name == wanted:
                return str(puuid)
    # Prefix/name match for handles without tag
    for wanted in candidates:
        if "#" in wanted:
            continue
        for puuid, info in players.items():
            name = str((info or {}).get("name") or "").strip().lower()
            if wanted in name:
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


def _flash_peek(victim: str, t_ms: int, casts: dict[str, list[int]], shot_times: dict[str, list[int]]) -> bool:
    recent = [c for c in casts.get(victim, ()) if t_ms - FLASH_PEEK_WINDOW_MS <= c <= t_ms]
    if not recent:
        return False
    cast = max(recent)
    return not any(cast <= s <= t_ms for s in shot_times.get(victim, ()))


def _close_deaths(
    kills_list: list[dict[str, Any]],
    players: dict[str, Any],
    tracks: dict[str, Any],
    casts: dict[str, list[int]],
    shot_times: dict[str, list[int]],
) -> dict[str, tuple[int, int]]:
    counts: dict[str, tuple[int, int]] = {}
    for ev in kills_list:
        killer = str(ev.get("puuid") or "")
        victim = str(ev.get("victim") or "")
        if not killer or not victim or killer == victim:
            continue
        if str((players.get(killer) or {}).get("team") or "") == str((players.get(victim) or {}).get("team") or ""):
            continue
        t_ms = int(ev.get("t") or 0)
        a = _track_sample_at(tracks.get(killer) or [], t_ms)
        b = _track_sample_at(tracks.get(victim) or [], t_ms)
        if not a or not b or len(a) < 4 or len(b) < 4 or math.dist(a[1:4], b[1:4]) >= CLOSE_FIGHT_M * 100.0:
            continue
        deaths, peeks = counts.get(victim, (0, 0))
        counts[victim] = (deaths + 1, peeks + _flash_peek(victim, t_ms, casts, shot_times))
    return counts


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


def _friendly_flash_kind(kind_raw: str, agent: str) -> str:
    k = (kind_raw or "").lower()
    if "kayo_flash" in k:
        return "KAY/O Right-click" if "underhand" in k else "KAY/O Left-click"
    if "phoenix_curveball" in k:
        if "left" in k:
            return "Phoenix Curveball (Left)"
        if "right" in k:
            return "Phoenix Curveball (Right)"
        return "Phoenix Curveball"
    if "skye" in k:
        return "Skye Bird"
    return f"{agent} flash" if agent else (kind_raw or "Flash")


def _nearest_track_row(samples: list[list[float]], t_ms: float) -> list[float] | None:
    row = min(samples, key=lambda r: abs(float(r[0]) - t_ms), default=None)
    return row if row is not None and len(row) >= 6 and abs(float(row[0]) - t_ms) <= RELEASE_TRACK_TOLERANCE_MS else None


def _recorded_flash_lab(
    mesh: flash_sim.CollisionMesh, fl: dict[str, Any], samples: list[list[float]]
) -> dict[str, Any]:
    kind_raw = str(fl.get("kind") or "")
    t_ms = float(fl.get("t") or 0)
    origin = _nearest_track_row(samples, t_ms)
    if not kind_raw.startswith("kayo_flash_drive_") or origin is None:
        cast = (float(fl["x"]), float(fl["y"]), float(fl["z"]))
        return flash_sim.evaluate_flash_lab(mesh, cast, float(fl.get("yaw") or 0), 8.0, kind="overhand")
    kind = kind_raw.removeprefix("kayo_flash_drive_")
    yaw, pitch = float(origin[4]), float(origin[5])
    path = [
        [(float(p[0]) - t_ms) / 1000, float(p[1]), float(p[2]), float(p[3])]
        for p in fl.get("path") or []
        if isinstance(p, list) and len(p) >= 4
    ]
    launch = flash_sim.recorded_velocity(path, 0.0)
    if launch is not None and 0.1 < math.hypot(*launch) < 40:
        return flash_sim.evaluate_flash_lab(mesh, tuple(path[0][1:]), yaw, pitch, kind, launch_velocity_m=launch)
    previous = _nearest_track_row(samples, t_ms - RELEASE_LOOKBACK_MS)
    eye = (float(origin[1]), float(origin[2]), float(origin[3]) + 76)
    velocity = flash_sim.release_velocity(origin, previous, 0.001)
    return flash_sim.evaluate_flash_lab(mesh, eye, yaw, pitch, kind, player_vel_m=velocity)


def _grade_flash(
    fl: dict[str, Any],
    *,
    players: dict[str, Any],
    tracks: dict[str, Any],
    kills_list: list[dict[str, Any]],
    focus_puuid: str | None,
    focus_team: str,
    mesh: flash_sim.CollisionMesh | None = None,
) -> dict[str, Any]:
    kind_raw = str(fl.get("kind") or "")
    t_throw = float(fl.get("t") or 0)
    pop = fl.get("pop") or []
    path = fl.get("path") or []
    hits = fl.get("hits") or []
    t_pop = float(pop[0]) if pop else min((float(h.get("t") or t_throw + 1200) for h in hits if isinstance(h, dict)), default=t_throw + 1200)

    enemy_full: list[dict[str, Any]] = []
    enemy_partial: list[dict[str, Any]] = []
    mate_full: list[dict[str, Any]] = []
    mate_graze: list[dict[str, Any]] = []
    self_full = False

    for h in hits:
        if isinstance(h, dict):
            target_id = str(h.get("puuid") or h.get("victim") or "")
            sec = float(h.get("seconds") if h.get("seconds") is not None else 1.5)
        else:
            target_id = str(h)
            sec = 1.5
        p_info = players.get(target_id) or {}
        t_team = str(p_info.get("team") or "")
        agent = str(p_info.get("agent") or "Player")
        if focus_puuid and target_id == focus_puuid:
            if sec >= MATE_FULL_BLIND_S:
                self_full = True
            continue
        if not t_team:
            continue
        if focus_team and t_team == focus_team:
            if sec >= MATE_FULL_BLIND_S:
                mate_full.append({"puuid": target_id, "agent": agent, "seconds": round(sec, 2)})
            elif sec >= MATE_GRAZE_S:
                mate_graze.append({"puuid": target_id, "agent": agent, "seconds": round(sec, 2)})
        else:
            if sec >= ENEMY_FULL_BLIND_S:
                enemy_full.append({"puuid": target_id, "agent": agent, "seconds": round(sec, 2)})
            elif sec >= ENEMY_PARTIAL_BLIND_S:
                enemy_partial.append({"puuid": target_id, "agent": agent, "seconds": round(sec, 2)})

    # Follow-up kill conversion (blinded enemy killed within 4.5s of pop)
    blinded_enemy_ids = {e["puuid"] for e in enemy_full + enemy_partial}
    converted = any(
        str(k.get("victim") or "") in blinded_enemy_ids
        and 0 <= (float(k.get("t") or 0) - t_pop) <= 4500.0
        for k in kills_list
    )
    swing_ready = converted
    if not swing_ready and blinded_enemy_ids:
        for eid in blinded_enemy_ids:
            epos = _track_sample_at(tracks.get(eid) or [], t_pop)
            if not epos or len(epos) < 4:
                continue
            for pid, p_info in players.items():
                if str((p_info or {}).get("team") or "") != focus_team:
                    continue
                if any(m["puuid"] == pid for m in mate_full):
                    continue
                mpos = _track_sample_at(tracks.get(pid) or [], t_pop)
                if mpos and len(mpos) >= 4 and math.dist(mpos[1:4], epos[1:4]) <= SWING_READY_M * 100.0:
                    swing_ready = True
                    break
            if swing_ready:
                break

    dodge_ms: int | None = None
    if mesh is not None and len(pop) >= 4 and path:
        dws: list[int] = []
        for eid in blinded_enemy_ids or {
            pid for pid, info in players.items()
            if str((info or {}).get("team") or "") and str((info or {}).get("team") or "") != focus_team
        }:
            epos = _track_sample_at(tracks.get(eid) or [], t_pop)
            if not epos or len(epos) < 5:
                continue
            dw = flash_sim.dodge_window_ms(
                mesh,
                path,
                pop,
                (float(epos[1]), float(epos[2]), float(epos[3]) + EYE_Z_CM),
                float(epos[4]),
                times_are_ms=True,
            )
            if dw is not None:
                dws.append(dw)
        if dws:
            dodge_ms = max(dws)

    if dodge_ms is None:
        dodge_label = "Dodge time unknown"
    elif dodge_ms <= flash_sim.POP_FLASH_MS:
        dodge_label = "Pop-flash"
    elif dodge_ms <= flash_sim.TIGHT_FLASH_MS:
        dodge_label = "Tight"
    else:
        dodge_label = "Telegraphed"

    score = 60
    if enemy_full:
        score += 25 + min(10, (len(enemy_full) - 1) * 8)
    elif enemy_partial:
        score += 8
    else:
        score -= 22
    if dodge_ms is not None:
        if dodge_ms <= flash_sim.POP_FLASH_MS:
            score += 12
        elif dodge_ms > flash_sim.TIGHT_FLASH_MS:
            score -= 14
    if converted:
        score += 10
    elif swing_ready and (enemy_full or enemy_partial):
        score += 4
    elif enemy_full or enemy_partial:
        score -= 8
    if mate_full:
        score -= 25 * len(mate_full)
    elif mate_graze and not enemy_full:
        score -= 6
    if self_full:
        score -= 16
    score = max(0, min(100, score))
    grade = "A" if score >= 85 else "B" if score >= 70 else "C" if score >= 52 else "D" if score >= 35 else "F"

    enemies_blinded = len(enemy_full) + len(enemy_partial)
    allies_blinded = len(mate_full)
    notes: list[str] = []
    if enemy_full:
        names = ", ".join(e["agent"] for e in enemy_full[:2])
        notes.append(f"Full-blinded {names} ({enemy_full[0]['seconds']:.1f} s).")
    elif enemy_partial:
        names = ", ".join(e["agent"] for e in enemy_partial[:2])
        notes.append(f"Partial blind on {names} ({enemy_partial[0]['seconds']:.1f} s).")
    else:
        notes.append("No enemy blind lasting at least 0.6 s was recorded.")
    if mate_full:
        names = ", ".join(m["agent"] for m in mate_full[:2])
        notes.append(f"Full-blinded teammate {names} ({mate_full[0]['seconds']:.1f} s).")
    if self_full:
        notes.append("Blinded yourself on the pop.")
    if (enemy_full or enemy_partial) and not swing_ready:
        notes.append("No teammate was within swing range to trade the blind.")
    verdict = " ".join(notes)

    focus_agent = str((players.get(focus_puuid) or {}).get("agent") or "") if focus_puuid else ""
    friendly_kind = _friendly_flash_kind(kind_raw, focus_agent)
    better_throw: dict[str, Any] = {
        "t_ms": int(t_throw),
        "pop_ms": int(t_pop),
        "origin_cm": [float(fl.get("x") or 0), float(fl.get("y") or 0), float(fl.get("z") or 0)],
        "yaw_deg": float(fl.get("yaw") or 0),
        "pop": pop or None,
        "path": path,
        "path_source": "recorded" if len(path) >= 2 else "missing",
        "kind_label": friendly_kind,
        "score": score,
        "dodge_ms": dodge_ms,
        "dodge_label": dodge_label,
        "enemies_blinded": enemies_blinded,
        "enemy_full": len(enemy_full),
        "enemy_partial": len(enemy_partial),
        "allies_blinded": allies_blinded,
        "mate_graze": len(mate_graze),
        "self_full": self_full,
        "converted": converted,
        "swing_ready": swing_ready,
        "verdict": verdict,
    }
    lesson_steps = [
        {"step": 1, "title": "Throw position", "detail": f"{friendly_kind} thrown at yaw {round(float(fl.get('yaw') or 0))}°."},
        {"step": 2, "title": "Outcome", "detail": verdict},
    ]

    if mesh is not None and grade in ("C", "D", "F") and fl.get("x") is not None:
        lab = _recorded_flash_lab(mesh, fl, tracks.get(str(fl.get("puuid") or "")) or [])
        better_throw["sim_blinded_spots"] = lab.get("blinded_spots", 0)
        better_throw["sim_pop_spots"] = lab.get("pop_spots", 0)
        lesson_steps.append({
            "step": 3,
            "title": "Pop-flash check",
            "detail": str(lab.get("verdict") or "Open Flash Lab in 3D to test a tighter bounce angle."),
        })

    return {
        "round_num": int(fl.get("round") or 0),
        "ability": str(kind_raw or "flash")[:64],
        "grade": grade,
        "better_throw_json": better_throw,
        "lesson_steps_json": lesson_steps,
    }


def _is_source_replay(doc: dict[str, Any]) -> bool:
    game = str(doc.get("game") or "").strip().lower()
    if game in ("cs2", "csgo"):
        return True
    has_kills = isinstance(doc.get("kills"), list)
    has_damage = isinstance(doc.get("damage"), list) and len(doc.get("damage") or []) > 0
    return has_kills and not has_damage


def _source_track_sample_at(samples: list[list[Any]], t_sec: float, *, max_stale_s: float = 1.5) -> list[Any] | None:
    if not samples:
        return None
    best: list[Any] | None = None
    best_dt = float("inf")
    for row in samples:
        if not isinstance(row, list) or len(row) < 4:
            continue
        try:
            rt = float(row[0])
        except (TypeError, ValueError):
            continue
        dt = abs(rt - t_sec)
        if dt < best_dt:
            best_dt = dt
            best = row
        elif rt > t_sec + max_stale_s:
            break
    if best is None or best_dt > max_stale_s:
        return None
    return best


def _analyze_source_document(
    doc: dict[str, Any],
    *,
    focus_handle: str = "",
    focus_handles: list[str] | None = None,
) -> dict[str, Any]:
    """Extract match summary and fight clips from a CS2 / CS:GO Source-format replay JSON."""
    players = doc.get("players") if isinstance(doc.get("players"), dict) else {}
    tracks = doc.get("tracks") if isinstance(doc.get("tracks"), dict) else {}
    rounds_raw = doc.get("rounds") if isinstance(doc.get("rounds"), list) else []
    grenades = doc.get("grenades") if isinstance(doc.get("grenades"), list) else []

    focus_puuid = _pick_focus_puuid(doc, focus_handle, focus_handles)
    focus_info = (players.get(focus_puuid) or {}) if focus_puuid else {}
    focus_team = str(focus_info.get("team") or "")

    base_round_num = int(doc.get("round") or 0) if isinstance(doc.get("round"), int) else 0
    raw_kills: list[tuple[int, dict[str, Any]]] = []
    if isinstance(doc.get("kills"), list) and doc["kills"]:
        for ev in doc["kills"]:
            if isinstance(ev, dict):
                rnum = int(ev.get("round")) if isinstance(ev.get("round"), int) else base_round_num
                raw_kills.append((rnum, ev))
    elif rounds_raw:
        for idx, r in enumerate(rounds_raw):
            if not isinstance(r, dict):
                continue
            rnum = int(r.get("round") if isinstance(r.get("round"), int) else r.get("n") if isinstance(r.get("n"), int) else idx)
            for ev in (r.get("kills") or []):
                if isinstance(ev, dict):
                    raw_kills.append((rnum, ev))

    kills_count = 0
    deaths_count = 0
    headshot_kills = 0
    fights: list[dict[str, Any]] = []
    round_end_s = float(doc.get("end") or 0.0)

    for idx, (round_num, ev) in enumerate(raw_kills):
        killer = str(ev.get("killer") or ev.get("attacker") or ev.get("puuid") or "")
        victim = str(ev.get("victim") or "")
        if focus_puuid and killer != focus_puuid and victim != focus_puuid:
            continue

        is_kill = bool(focus_puuid) and killer == focus_puuid and victim != focus_puuid
        is_hs = bool(ev.get("headshot") or ev.get("hs"))
        if is_kill:
            kills_count += 1
            if is_hs:
                headshot_kills += 1
        else:
            deaths_count += 1

        try:
            t_sec = float(ev.get("t") or 0.0)
        except (TypeError, ValueError):
            t_sec = 0.0
        t_ms = max(0, int(round(t_sec * 1000.0)))
        round_end_ms = max(t_ms + CLIP_POST_MS, int(round(round_end_s * 1000.0))) if round_end_s > 0 else t_ms + CLIP_POST_MS

        opp_id = victim if is_kill else killer
        opp_info = players.get(opp_id) or {}
        weapon = str(ev.get("weapon") or "")

        dist_m = None
        if focus_puuid and opp_id:
            a = _source_track_sample_at(tracks.get(focus_puuid) or [], t_sec)
            b = _source_track_sample_at(tracks.get(opp_id) or [], t_sec)
            if a and b:
                try:
                    dist_m = round(math.dist((float(a[1]), float(a[2]), float(a[3])), (float(b[1]), float(b[2]), float(b[3]))), 1)
                except (TypeError, ValueError):
                    dist_m = None

        traded = False
        if not is_kill and focus_team and killer:
            for other_r, other in raw_kills:
                if other_r != round_num:
                    continue
                ok = str(other.get("killer") or other.get("attacker") or other.get("puuid") or "")
                ov = str(other.get("victim") or "")
                if ov != killer:
                    continue
                if str((players.get(ok) or {}).get("team") or "") != focus_team:
                    continue
                try:
                    ot_ms = int(round(float(other.get("t") or 0.0) * 1000.0))
                except (TypeError, ValueError):
                    continue
                if 0 <= (ot_ms - t_ms) <= TRADE_WINDOW_MS:
                    traded = True
                    break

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
        if is_kill and is_hs:
            tags.append("headshot")
        if not is_kill and not traded and not fell_off:
            tags.append("untraded_death")

        clip_start = max(0, t_ms - CLIP_PRE_MS)
        clip_end = max(clip_start + 500, min(round_end_ms, t_ms + CLIP_POST_MS))

        fights.append({
            "fight_id": f"r{round_num + 1}-f{idx + 1}",
            "round_num": round_num,
            "t_ms": t_ms,
            "category": category,
            "metrics_json": {
                "t_in_round_ms": t_ms,
                "clip_start_ms": clip_start,
                "clip_end_ms": clip_end,
                "is_kill": is_kill,
                "opponent_puuid": opp_id,
                "opponent_name": str(opp_info.get("name") or opp_id[:8]),
                "opponent_agent": str(opp_info.get("team") or ""),
                "weapon": weapon,
                "distance_m": dist_m,
                "hit_part": "head" if is_hs else "body",
                "damage": 0,
                "wallbang": bool(ev.get("wallbang") or ev.get("penetrated")),
                "first_shot_speed_ms": 0.0,
                "moving_shots": 0,
                "total_shots": 0,
                "in_smoke": bool(ev.get("throughSmoke") or ev.get("thruSmoke") or ev.get("through_smoke")),
                "had_flash": bool(ev.get("flashAssist") or ev.get("assistedFlash") or ev.get("attackerBlind")),
                "traded": traded,
                "fell_off_map": fell_off,
                "intel_clues": [],
            },
            "reel_tags": tags,
        })

    flashes_thrown = sum(
        1
        for g in grenades
        if isinstance(g, dict)
        and str(g.get("kind") or "").lower() == "flash"
        and (not focus_puuid or str(g.get("thrower") or g.get("player") or "") == focus_puuid)
    )
    total_rounds = len(rounds_raw) if rounds_raw else 1

    summary = {
        "map_id": _normalize_map_id(doc.get("map_id") or doc.get("map")),
        "total_rounds": total_rounds,
        "focus_puuid": focus_puuid or "",
        "focus_name": str(focus_info.get("name") or ""),
        "focus_agent": focus_team,
        "kills": kills_count,
        "deaths": deaths_count,
        "fights_count": len(fights),
        "headshot_pct": round((100.0 * headshot_kills / kills_count), 1) if kills_count else 0.0,
        "moving_shot_pct": 0.0,
        "flashes_thrown": flashes_thrown,
        "enemies_blinded": 0,
        "allies_blinded": 0,
    }
    return {
        "summary": summary,
        "fights": fights,
        "utility_grades": [],
    }


def round_summary(doc: dict[str, Any], focus: str | None) -> dict[str, Any] | None:
    board = doc.get("scoreboard") or {}
    winners = board.get("winners") or []
    count = max(len(doc.get("rounds") or []), len(winners))
    if not count or not focus or not (board or "damage" in doc):
        return None
    players = doc.get("players") if isinstance(doc.get("players"), dict) else {}
    team = {pid: (p or {}).get("team") for pid, p in players.items()}
    mine = team.get(focus)
    stats = (board.get("stats") or {}).get(focus) or {}
    events = board.get("kills")
    if events is None:
        events = [
            {"round": d.get("round"), "t": d.get("t"), "killer": d.get("puuid"), "victim": d.get("victim")}
            for d in (doc.get("damage") or []) if isinstance(d, dict) and d.get("killed")
        ]
    rounds: list[list[dict[str, Any]]] = [[] for _ in range(count)]
    for event in events:
        if not isinstance(event, dict):
            continue
        index = event.get("round")
        if isinstance(index, int) and 0 <= index < count:
            rounds[index].append(event)
    timeline = []
    kast = 0
    has_recorded_events = bool(events) or (stats.get("kills") == 0 and stats.get("deaths") == 0)
    complete = (
        bool(board and mine)
        and has_recorded_events
        and all(e.get("assists") is not None and e.get("t") is not None for e in events)
    )
    for i, kills in enumerate(rounds):
        kills.sort(key=lambda e: e.get("t") or 0)
        duels = [e for e in kills if team.get(e.get("killer")) and team.get(e.get("victim")) and team[e["killer"]] != team[e["victim"]]]
        first = duels[0] if duels else {}
        k = sum(e.get("killer") == focus for e in duels)
        # Riot excludes spike detonation ("Bomb") deaths from player deaths & KAST
        deaths = [
            e for e in kills
            if e.get("victim") == focus and str(e.get("weapon_type") or "").strip().lower() != "bomb"
        ]
        assisted = any(focus in (e.get("assists") or []) for e in duels)
        traded = complete and any(
            e.get("victim") == death.get("killer") and e.get("killer") != focus and team.get(e.get("killer")) == mine
            and 0 <= (e.get("t") or 0) - (death.get("t") or 0) <= 5000
            for death in deaths for e in duels
        )
        kast += int(bool(k or assisted or not deaths or traded))
        winner = winners[i] if i < len(winners) else None
        timeline.append({
            "won": winner == mine if winner and mine else None,
            "k": k, "d": len(deaths), "fk": first.get("killer") == focus, "fd": first.get("victim") == focus,
        })
    hits = [stats.get(key) for key in ("headshots", "bodyshots", "legshots")]
    total_hits = sum(hits) if None not in hits else 0
    return {
        "timeline": timeline,
        "kills": stats.get("kills"), "deaths": stats.get("deaths"), "assists": stats.get("assists"),
        "acs": stats["score"] / count if stats.get("score") is not None else None,
        "adr": stats["damage"] / count if stats.get("damage") is not None else None,
        "hs": 100 * hits[0] / total_hits if total_hits else None,
        "kast": 100 * kast / count if complete else None,
        "recorded_only": not board,
    }


def analyze_replay_document(
    doc: dict[str, Any],
    *,
    focus_handle: str = "",
    focus_handles: list[str] | None = None,
    mesh: flash_sim.CollisionMesh | None = None,
) -> dict[str, Any]:
    """Extract fight clips, aim/movement summary, and graded flashes from one parsed replay."""
    if _is_source_replay(doc):
        return _analyze_source_document(doc, focus_handle=focus_handle, focus_handles=focus_handles)
    players = doc.get("players") if isinstance(doc.get("players"), dict) else {}
    rounds = doc.get("rounds") if isinstance(doc.get("rounds"), list) else []
    tracks = doc.get("tracks") if isinstance(doc.get("tracks"), dict) else {}
    shots = doc.get("shots") if isinstance(doc.get("shots"), list) else []
    damage = doc.get("damage") if isinstance(doc.get("damage"), list) else []
    flashes = doc.get("flashes") if isinstance(doc.get("flashes"), list) else []
    utility = doc.get("utility") if isinstance(doc.get("utility"), list) else []

    focus_puuid = _pick_focus_puuid(doc, focus_handle, focus_handles)
    focus_info = (players.get(focus_puuid) or {}) if focus_puuid else {}
    focus_team = str(focus_info.get("team") or "")

    # Group shots by player for quick window queries
    focus_shots = [s for s in shots if isinstance(s, dict) and str(s.get("puuid") or "") == focus_puuid]
    kills_list = [d for d in damage if isinstance(d, dict) and d.get("killed")]
    casts: dict[str, list[int]] = {}
    for f in flashes:
        if isinstance(f, dict) and f.get("puuid"):
            casts.setdefault(str(f["puuid"]), []).append(int(f.get("t") or 0))
    shot_times: dict[str, list[int]] = {}
    for s in shots:
        if isinstance(s, dict) and s.get("puuid"):
            shot_times.setdefault(str(s["puuid"]), []).append(int(s.get("t") or 0))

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

        flash_peek = (
            not is_kill
            and not fell_off
            and dist_m is not None
            and dist_m < CLOSE_FIGHT_M
            and _flash_peek(focus_puuid, t_ms, casts, shot_times)
        )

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
        if flash_peek:
            tags.append("flash_peek")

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
                "opponent_puuid": opp_id,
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
                "flash_peek": flash_peek,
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
        graded = _grade_flash(
            fl,
            players=players,
            tracks=tracks,
            kills_list=kills_list,
            focus_puuid=focus_puuid,
            focus_team=focus_team,
            mesh=mesh,
        )
        enemies_blinded_total += int(graded["better_throw_json"].get("enemies_blinded") or 0)
        allies_blinded_total += int(graded["better_throw_json"].get("allies_blinded") or 0)
        utility_grades.append({
            "grade_id": f"r{graded['round_num'] + 1}-u{idx + 1}",
            **graded,
        })

    close = _close_deaths(kills_list, players, tracks, casts, shot_times)
    lobby = [v for pid, v in close.items() if pid != focus_puuid and pid in casts]
    you_close = close.get(focus_puuid, (0, 0))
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
        "scoreboard": round_summary(doc, focus_puuid),
        "close_deaths": you_close[0],
        "flash_peeks": you_close[1],
        "lobby_close_deaths": sum(d for d, _ in lobby),
        "lobby_flash_peeks": sum(k for _, k in lobby),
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
