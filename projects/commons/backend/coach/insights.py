"""Bounded cross-match Insights (Before-Queue brief, Learning Reels, Solo Trends).

Follows a strict two-query design over existing Postgres tables (no new tables):
1. Trends: single bounded query on `coach_matches` (`analysis_status='ready'`, ordered
   by `played_at DESC`, limit 50) reading `study_summary_json`.
2. Reels: single `.in_("match_id", playable_ids)` query on `coach_fights` strictly
   for `has_replay=true` matches (<=20 matches, safely below Supabase's 1,000-row cap)
   so every reel clip is guaranteed playable in 3D.
"""
from __future__ import annotations

import math
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from typing import Any

from .constants import DEFAULT_GAME, validate_game_id

MAX_TREND_MATCHES = 50
MAX_REEL_MATCHES = 20

REEL_LABELS: dict[str, tuple[str, str]] = {
    "moving_shot": ("Moving Shots", "Fights where you fired above accurate stop-to-shoot speed."),
    "untraded_death": ("Untraded Deaths", "Deaths where no teammate traded within 4 seconds."),
    "flash_fight": ("Flash Fights", "Duels inside a recent flash window."),
    "flash_peek": ("Flash Then Died", "Close deaths within 2 s of your own flash, before you fired a shot."),
    "smoke_fight": ("Smoke Fights", "Duels fought around an active smoke."),
    "headshot": ("Clean Headshots", "Headshot kills and crisp first-bullet timings."),
    "fall": ("Fall Deaths", "Deaths from falling off the map."),
}


def _fisher(k1: int, n1: int, k2: int, n2: int) -> float:
    k = k1 + k2
    observed = math.comb(n1, k1) * math.comb(n2, k2)
    weights = (math.comb(n1, x) * math.comb(n2, k - x) for x in range(max(0, k - n2), min(k, n1) + 1))
    return sum(w for w in weights if w <= observed) / math.comb(n1 + n2, k)


def _evidence_label(p: float) -> str:
    return "Solid" if p < 0.05 else "Leaning" if p < 0.25 else "Early call"


def flash_peek_focus(trends: list[dict[str, Any]]) -> dict[str, str] | None:
    you = sum(t["flash_peeks"] for t in trends)
    you_n = sum(t["close_deaths"] for t in trends)
    lobby = sum(t["lobby_flash_peeks"] for t in trends)
    lobby_n = sum(t["lobby_close_deaths"] for t in trends)
    if you < 2 or not you_n or not lobby_n:
        return None
    p = _fisher(you, you_n, lobby, lobby_n)
    return {
        "id": "flash-peek",
        "title": (
            f"Flash, then wait for the pop: {you} of {you_n} close deaths came within 2 s of your own flash "
            f"before you fired, vs {lobby} of {lobby_n} for other flash players in your lobbies "
            f"({_evidence_label(p)}, p = {p:.3f})"
        ),
        "action": "Throw from cover and stay there until your gun is back up and the flash pops, then swing. Or flash for the teammate next to you and swing second.",
    }


def _parse_iso(val: Any) -> datetime | None:
    if not isinstance(val, str) or not val:
        return None
    try:
        dt = datetime.fromisoformat(val.replace("Z", "+00:00"))
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def build_insights(supabase, user_id: str, game_id: str = DEFAULT_GAME, *, now: datetime | None = None) -> dict[str, Any]:
    """Build Trends, playable Learning Reels, and a Before-Queue readiness brief."""
    game_id = validate_game_id(game_id)
    now = now or datetime.now(timezone.utc)

    # 1. Fetch analyzed matches, recent 7d practice runs, and active cues in parallel.
    week_ago = now - timedelta(days=7)

    def _fetch_matches():
        return (
            supabase.table("coach_matches")
            .select("match_id,map_id,agent,mode,played_at,updated_at,has_replay,replay_pinned,study_summary_json")
            .eq("user_id", user_id)
            .eq("game_id", game_id)
            .eq("analysis_status", "ready")
            .order("played_at", desc=True, nullsfirst=False)
            .order("updated_at", desc=True)
            .limit(MAX_TREND_MATCHES)
            .execute()
            .data
            or []
        )

    def _fetch_practice():
        return (
            supabase.table("coach_practice_runs")
            .select("id,drill_type,played_at")
            .eq("user_id", user_id)
            .eq("game_id", game_id)
            .gte("played_at", week_ago.isoformat())
            .order("played_at", desc=True)
            .limit(200)
            .execute()
            .data
            or []
        )

    def _fetch_cues():
        return (
            supabase.table("coach_cues")
            .select("active_cues_json")
            .eq("user_id", user_id)
            .eq("game_id", game_id)
            .limit(1)
            .execute()
            .data
            or []
        )

    with ThreadPoolExecutor(max_workers=3) as pool:
        m_fut = pool.submit(_fetch_matches)
        p_fut = pool.submit(_fetch_practice)
        c_fut = pool.submit(_fetch_cues)
        match_rows = m_fut.result()
        practice_rows = p_fut.result()
        cue_rows = c_fut.result()

    trends: list[dict[str, Any]] = []
    match_lookup: dict[str, dict[str, Any]] = {}
    match_rank: dict[str, int] = {}
    playable_ids: list[str] = []

    for idx, row in enumerate(match_rows):
        mid = str(row["match_id"])
        match_lookup[mid] = row
        match_rank[mid] = idx
        if row.get("has_replay") and len(playable_ids) < MAX_REEL_MATCHES:
            playable_ids.append(mid)
        s = row.get("study_summary_json") or {}
        trends.append({
            "match_id": mid,
            "map_id": row.get("map_id") or s.get("map_id") or "",
            "agent": row.get("agent") or s.get("focus_agent") or "",
            "played_at": row.get("played_at") or "",
            "kills": int(s.get("kills") or 0),
            "deaths": int(s.get("deaths") or 0),
            "headshot_pct": float(s.get("headshot_pct") or 0.0),
            "moving_shot_pct": float(s.get("moving_shot_pct") or 0.0),
            "flashes_thrown": int(s.get("flashes_thrown") or 0),
            "enemies_blinded": int(s.get("enemies_blinded") or 0),
            "close_deaths": int(s.get("close_deaths") or 0),
            "flash_peeks": int(s.get("flash_peeks") or 0),
            "lobby_close_deaths": int(s.get("lobby_close_deaths") or 0),
            "lobby_flash_peeks": int(s.get("lobby_flash_peeks") or 0),
            "has_replay": bool(row.get("has_replay")),
        })
    # Chronological order for charts (oldest -> newest)
    trends.reverse()

    # 2. Playable Reels query: one .in_() query strictly over retained replays, sorted by match recency.
    reel_buckets: dict[str, list[dict[str, Any]]] = defaultdict(list)
    reel_counts: dict[str, int] = defaultdict(int)
    if playable_ids:
        fight_rows = (
            supabase.table("coach_fights")
            .select("match_id,fight_id,round_num,t_ms,category,metrics_json,reel_tags")
            .eq("user_id", user_id)
            .eq("game_id", game_id)
            .in_("match_id", playable_ids)
            .order("round_num", desc=False)
            .order("t_ms", desc=False)
            .limit(950)
            .execute()
            .data
            or []
        )
        fight_rows.sort(
            key=lambda f: (
                match_rank.get(str(f.get("match_id")), 9999),
                int(f.get("round_num") or 0),
                int(f.get("t_ms") or 0),
            )
        )
        for fight in fight_rows:
            mid = str(fight["match_id"])
            m_info = match_lookup.get(mid) or {}
            clip = {
                "match_id": mid,
                "map_id": m_info.get("map_id") or "",
                "fight_id": fight["fight_id"],
                "round_num": int(fight.get("round_num") or 0),
                "t_ms": int(fight.get("t_ms") or 0),
                "category": fight.get("category") or "",
                "metrics_json": fight.get("metrics_json") or {},
                "reel_tags": fight.get("reel_tags") or [],
            }
            for tag in fight.get("reel_tags") or []:
                if tag not in REEL_LABELS:
                    continue
                if tag == "headshot" and clip["category"] != "kill":
                    continue
                reel_counts[tag] += 1
                if len(reel_buckets[tag]) < 24:
                    reel_buckets[tag].append(clip)

    reels = []
    for tag, (title, description) in REEL_LABELS.items():
        clips = reel_buckets.get(tag, [])
        if not clips:
            continue
        reels.append({
            "tag": tag,
            "title": title,
            "description": description,
            "count": reel_counts[tag],
            "clips": clips,
        })

    # 3. Before-Queue brief: recent 7-day practice count + active cues + top habit leaks.
    practice_7d = sum(
        1
        for r in practice_rows
        if (dt := _parse_iso(r.get("played_at"))) is not None and dt >= week_ago
    )
    active_cues = (cue_rows[0].get("active_cues_json") or []) if cue_rows else []

    dated_trends = [t for t in trends if t.get("played_at")] or trends
    recent = dated_trends[-5:]
    avg_moving = round(sum(t["moving_shot_pct"] for t in recent) / len(recent), 1) if recent else 0.0
    avg_hs = round(sum(t["headshot_pct"] for t in recent) / len(recent), 1) if recent else 0.0
    focus_items: list[dict[str, str]] = []
    if peek := flash_peek_focus(trends):
        focus_items.append(peek)
    if recent and avg_moving >= 20.0:
        focus_items.append({
            "id": "moving-shots",
            "title": f"Stop before firing ({avg_moving}% moving shots over last {len(recent)} games)",
            "action": "Open Moving Shots reel and run 5 min counter-strafe warmup.",
        })
    if reel_counts.get("untraded_death", 0) >= 3:
        focus_items.append({
            "id": "untraded-deaths",
            "title": f"Tighten spacing ({reel_counts['untraded_death']} untraded deaths in retained VODs)",
            "action": "Review Untraded Deaths reel before queueing.",
        })
    if not focus_items:
        focus_items.append({
            "id": "keep-rolling",
            "title": "Mechanics trending clean" if recent else "Analyze a match to generate your queue brief",
            "action": "Check your active cues and warm up for 5 minutes before queuing.",
        })

    return {
        "game_id": game_id,
        "trends": trends,
        "reels": reels,
        "before_queue": {
            "analyzed_matches": len(trends),
            "playable_replays": len(playable_ids),
            "practice_runs_7d": practice_7d,
            "avg_moving_shot_pct": avg_moving,
            "avg_headshot_pct": avg_hs,
            "active_cues": active_cues,
            "focus_items": focus_items[:3],
        },
    }
