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
import statistics
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from typing import Any

from . import mechanics
from .constants import DEFAULT_GAME, validate_game_id

MAX_TREND_MATCHES = 50
MAX_REEL_MATCHES = 20

REEL_LABELS: dict[str, tuple[str, str]] = {
    mechanics.OFF_HEAD_HEIGHT_TAG: (
        "Crosshair Off Head Height",
        "Fights where your crosshair was above or below their head when they appeared. Opens at that moment.",
    ),
    "missed_first_head": ("First shot off the head", "Fights where the first bullet missed their head."),
    "moving_shot": ("Moving Shots", "Fights where you fired above accurate stop-to-shoot speed."),
    "untraded_death": ("Untraded Deaths", "Deaths where no teammate traded within 4 seconds."),
    "flash_fight": ("Flash Fights", "Duels inside a recent flash window."),
    "flash_peek": ("Flash Then Died", "Close deaths within 2 s of your own flash, before you fired a shot."),
    "smoke_fight": ("Smoke Fights", "Duels fought around an active smoke."),
    "headshot": ("Clean Headshots", "Headshot kills and crisp first-bullet timings."),
    "fall": ("Fall Deaths", "Deaths from falling off the map."),
}


def _fisher(k1: int, n1: int, k2: int, n2: int) -> float:
    """Exact two-sided Fisher test in log-space (sub-millisecond at 50-match scale)."""
    if n1 <= 0 or n2 <= 0 or not (0 <= k1 <= n1) or not (0 <= k2 <= n2):
        return 1.0
    k = k1 + k2
    n = n1 + n2
    lg = math.lgamma
    log_denom = lg(n + 1) - lg(k + 1) - lg(n - k + 1)

    def _log_num(x: int) -> float:
        y = k - x
        return (
            lg(n1 + 1) - lg(x + 1) - lg(n1 - x + 1)
            + lg(n2 + 1) - lg(y + 1) - lg(n2 - y + 1)
        )

    obs = _log_num(k1)
    tol = obs + 1e-12
    lo = max(0, k - n2)
    hi = min(k, n1)
    total = sum(math.exp(ln - log_denom) for x in range(lo, hi + 1) if (ln := _log_num(x)) <= tol)
    return min(1.0, max(0.0, total))


def _evidence_label(p: float) -> str:
    return "Solid" if p < 0.05 else "Leaning" if p < 0.25 else "Early call"


def flash_peek_focus(trends: list[dict[str, Any]]) -> dict[str, Any] | None:
    you = sum(t["flash_peeks"] for t in trends)
    you_n = sum(t["close_deaths"] for t in trends)
    lobby = sum(t["lobby_flash_peeks"] for t in trends)
    lobby_n = sum(t["lobby_close_deaths"] for t in trends)
    if you < 2 or not you_n or not lobby_n or (you / you_n) <= (lobby / lobby_n):
        return None
    p = _fisher(you, you_n, lobby, lobby_n)
    if p >= FOCUS_P:
        return None
    return {
        "id": "flash-peek",
        "reel": "flash_peek",
        "p": p,
        "title": (
            f"Flash, then wait for the pop: {you} of {you_n} close deaths came within 2 s of your own flash "
            f"before you fired, vs {lobby} of {lobby_n} for other flash players in your lobbies "
            f"({_evidence_label(p)}, p = {p:.3f}, n = {you_n})"
        ),
        "action": "Throw from cover and stay there until your gun is back up and the flash pops, then swing. Or flash for the teammate next to you and swing second.",
    }


FOCUS_P = 0.25
MIN_FOCUS_GAMES = 3
MECHANIC_TITLES: dict[str, str] = {
    "h": "Your crosshair starts further to the side at first sight",
    "react": "You take longer from first sight to first shot",
    "reversals": "You correct your aim more before shooting",
    "first_err": "Your first shot lands further from the head",
    "track": "Your follow-up shots drift off the head",
    "first_speed": "You are still moving at your first shot",
    "kill_time": "Your kills take longer after the first shot",
}


def _sign_test(worse: int, better: int) -> float:
    n = worse + better
    tail = sum(math.comb(n, k) for k in range(min(worse, better) + 1))
    return min(1.0, 2 * tail / (1 << n))


def _worse(you: float, lobby: float, better: str) -> bool | None:
    if better == "zero":
        you, lobby = abs(you), abs(lobby)
    if you == lobby:
        return None
    return you < lobby if better == "higher" else you > lobby


def mechanics_focus(trends: list[dict[str, Any]], *, include_all: bool = False) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    metrics = {m.key: m for m in mechanics.METRICS}
    for key, title in MECHANIC_TITLES.items():
        games = [t["mechanics"][key] for t in trends if key in (t.get("mechanics") or {})]
        verdicts = [_worse(g["you"], g["lobby"], g["better"]) for g in games]
        worse = sum(1 for v in verdicts if v is True)
        better = sum(1 for v in verdicts if v is False)
        if not games or (not include_all and (worse + better < MIN_FOCUS_GAMES or worse <= better)):
            continue
        p = _sign_test(worse, better)
        if not include_all and p >= FOCUS_P:
            continue
        metric = metrics[key]
        unit = games[0]["unit"]
        you = statistics.median(g["you"] for g in games)
        lobby = statistics.median(g["lobby"] for g in games)
        items.append({
            "id": f"mech-{key}",
            "title": (
                f"{title}: worse than your lobby in {worse} of {worse + better} games "
                f"(you {you:g}{unit}, lobby {lobby:g}{unit}, {_evidence_label(p)}, p = {p:.3f}, n = {worse + better})"
            ),
            "action": metric.fix,
            "reel": f"mech-{key}",
            "label": metric.label, "unit": unit, "you": you, "lobby": lobby,
            "n": worse + better, "worse": worse, "domain": metric.domain,
            "p": p,
        })
    return items


def rate_focus(trends: list[dict[str, Any]], *, include_all: bool = False) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    for rate in mechanics.RATES:
        games = [t["rates"][rate.key] for t in trends if rate.key in (t.get("rates") or {})]
        if not include_all and len(games) < MIN_FOCUS_GAMES:
            continue
        k, n = sum(g["you"][0] for g in games), sum(g["you"][1] for g in games)
        lk, ln = sum(g["lobby"][0] for g in games), sum(g["lobby"][1] for g in games)
        if not n or not ln or (not include_all and k / n >= lk / ln):
            continue
        p = _fisher(k, n, lk, ln)
        if not include_all and p >= FOCUS_P:
            continue
        items.append({
            "id": f"rate-{rate.key}",
            "title": (
                f"{rate.label}: you {k}/{n} ({round(100 * k / n)}%) vs lobby {round(100 * lk / ln)}% "
                f"over {len(games)} games ({_evidence_label(p)}, p = {p:.3f}, n = {n})"
            ),
            "action": rate.fix,
            "label": rate.label, "unit": "%", "you": 100 * k / n, "lobby": 100 * lk / ln,
            "n": n, "lobby_n": ln, "games": len(games), "domain": (0, 100),
            "p": p,
            **({"reel": rate.reel} if rate.reel else {}),
        })
    return items


def duels_vs_lobby(trends: list[dict[str, Any]]) -> dict[str, Any] | None:
    rows = [t for t in trends if t.get("duels_you") and t.get("duels_lobby")]
    if not rows:
        return None
    won = sum(t["duels_you"][0] for t in rows)
    total = sum(t["duels_you"][1] for t in rows)
    lobby_won = sum(t["duels_lobby"][0] for t in rows)
    lobby_total = sum(t["duels_lobby"][1] for t in rows)
    if not total or not lobby_total:
        return None
    p = _fisher(won, total, lobby_won, lobby_total)
    return {"you": [won, total], "lobby": [lobby_won, lobby_total], "games": len(rows), "p": round(p, 4), "label": _evidence_label(p)}


def week_summary(trends: list[dict[str, Any]]) -> dict[str, Any]:
    ranked = [t for t in trends if (t.get("mode") or "").lower() in {"competitive", "ranked"}]
    games = (ranked or trends)[-7:]
    playable = [g for g in games if g["has_replay"]]
    habits = rate_focus(playable, include_all=True) + mechanics_focus(playable, include_all=True)
    focus = rate_focus(playable) + mechanics_focus(playable)
    focus.sort(key=lambda item: (item["p"] >= 0.05, -abs(item["you"] - item["lobby"]) / item["domain"][1]))
    shots = [t["height_shots"] for t in playable if t.get("height_shots")]
    on, off = ([sum(s[key][i] for s in shots) for i in range(2)] for key in ("on", "off"))
    evidence = None
    if on[1] and off[1]:
        evidence = {"on": on, "off": off, "p": _fisher(*on, *off)}
    takeaways = [item for item in habits if item["n"]]
    for name, pairs in (
        ("Opening duels", [(sum(r["fk"] for r in b["timeline"]), sum(r["fd"] for r in b["timeline"]))
                            for g in games if (b := g.get("scoreboard"))]),
        ("Rounds", [(sum(r["won"] is True for r in b["timeline"]), sum(r["won"] is False for r in b["timeline"]))
                    for g in games if (b := g.get("scoreboard"))]),
    ):
        won, lost = sum(a for a, _ in pairs), sum(b for _, b in pairs)
        if won + lost:
            takeaways.append({"id": name, "label": name, "won": won, "lost": lost, "n": won + lost, "p": _sign_test(won, lost)})
    takeaways.sort(key=lambda item: item["p"])
    return {
        "ids": [g["match_id"] for g in games], "ranked": bool(ranked), "habits": habits,
        "focus": [item["id"] for item in focus], "height_shots": evidence,
        "takeaways": takeaways,
    }


def build_insights(supabase, user_id: str, game_id: str = DEFAULT_GAME) -> dict[str, Any]:
    """Build Trends, playable Learning Reels, and a Before-Queue readiness brief."""
    game_id = validate_game_id(game_id)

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

    with ThreadPoolExecutor(max_workers=2) as pool:
        m_fut = pool.submit(_fetch_matches)
        c_fut = pool.submit(_fetch_cues)
        match_rows = m_fut.result()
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
            "mode": row.get("mode") or "",
            "scoreboard": s.get("scoreboard"),
            "height_shots": (s.get("mechanics") or {}).get("height_shots"),
            "played_at": row.get("played_at") or "",
            "kills": s.get("kills"),
            "deaths": s.get("deaths"),
            "headshot_pct": s.get("headshot_pct"),
            "moving_shot_pct": float(s.get("moving_shot_pct") or 0.0),
            "flashes_thrown": int(s.get("flashes_thrown") or 0),
            "enemies_blinded": int(s.get("enemies_blinded") or 0),
            "close_deaths": int(s.get("close_deaths") or 0),
            "flash_peeks": int(s.get("flash_peeks") or 0),
            "lobby_close_deaths": int(s.get("lobby_close_deaths") or 0),
            "lobby_flash_peeks": int(s.get("lobby_flash_peeks") or 0),
            "duels_p": ((s.get("mechanics") or {}).get("duels") or {}).get("p"),
            "duels_you": ((s.get("mechanics") or {}).get("duels") or {}).get("you"),
            "duels_lobby": ((s.get("mechanics") or {}).get("duels") or {}).get("lobby"),
            "mechanics": {
                m["key"]: {"you": m["you"], "lobby": m["lobby"][1], "better": m["better"],
                           "unit": m["unit"], "p": m.get("p"), "n": m.get("n")}
                for m in (s.get("mechanics") or {}).get("metrics") or []
            },
            "rates": {
                r["key"]: {"you": r["you"], "lobby": r["lobby"], "p": r.get("p")}
                for r in (s.get("mechanics") or {}).get("rates") or []
            },
            "has_replay": bool(row.get("has_replay")),
        })
    # Chronological order for charts (oldest -> newest)
    trends.reverse()

    # 2. Playable Reels query: one .in_() query strictly over retained replays, sorted by match recency.
    week = week_summary(trends)
    reel_labels = dict(REEL_LABELS)
    for item in week["habits"]:
        if item["id"].startswith("mech-"):
            reel_labels[item["reel"]] = (item["label"], item["action"])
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
            duel = clip["metrics_json"].get("duel") or {}
            tags = list(clip["reel_tags"])
            metric_defs = {m.key: m for m in mechanics.METRICS}
            for item in week["habits"]:
                key = item["id"].removeprefix("mech-")
                if key in duel and key in metric_defs and _worse(duel[key], item["lobby"], metric_defs[key].better) is True:
                    tags.append(item["reel"])
            for tag in tags:
                if tag not in reel_labels:
                    continue
                if tag == "headshot" and clip["category"] != "kill":
                    continue
                reel_counts[tag] += 1
                if len(reel_buckets[tag]) < 24:
                    reel_buckets[tag].append(clip)

    reels = []
    for tag, (title, description) in reel_labels.items():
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

    active_cues = (cue_rows[0].get("active_cues_json") or []) if cue_rows else []
    candidates = mechanics_focus(trends) + rate_focus(trends)
    if peek := flash_peek_focus(trends):
        candidates.append(peek)
    focus_items = sorted(candidates, key=lambda item: item["p"])[:3]
    if not focus_items:
        focus_items = [{
            "id": "keep-rolling",
            "title": "No clear gap against your lobbies yet" if trends else "Analyze a match to generate your queue brief",
            "action": "Each analyzed replay adds a game to the comparison. Open the latest match card to see this game's mechanics.",
        }]

    return {
        "game_id": game_id,
        "trends": trends,
        "week": week,
        "reels": reels,
        "before_queue": {
            "analyzed_matches": len(trends),
            "playable_replays": len(playable_ids),
            "duels": duels_vs_lobby(trends),
            "active_cues": active_cues,
            "focus_items": focus_items,
        },
    }
