"""Allowlisted, read-only view of ESPN's current fantasy scoring day."""
import threading
import time
from datetime import datetime, timedelta, timezone

from cryptography.fernet import InvalidToken

from espn.pacing import jittered
from espn.espn_client import EspnAuthError, EspnClient, EspnError
from espn.lineup import (STARTING_SLOT_IDS, _period_date_map, _scoreboard_window,
                         find_member_team, plan_lineup)
from espn.scoreboard import SCOREBOARD_URL, ScoreboardClient
from espn.reads import public_json
from .storage import SQLiteStore

SLOTS = {0: "PG", 1: "SG", 2: "SF", 3: "PF", 4: "C", 5: "G", 6: "F",
         11: "UTIL", 12: "BENCH", 13: "IR"}


def fetch_games(day, strict=False):
    """Games by pro team id; strict raises EspnError unless the scoreboard shape is verified."""
    payload = public_json(SCOREBOARD_URL + "?dates=" + day.strftime("%Y%m%d"), timeout=15)
    if strict:
        events = payload.get("events") if isinstance(payload, dict) else None
        if not isinstance(events, list):
            raise EspnError("scoreboard has no events list")
        for event in events:
            competitions = event.get("competitions") if isinstance(event, dict) else None
            if not event.get("date") or not competitions or any(
                    len(c.get("competitors") or []) < 2
                    or any(t.get("id") is None for t in c["competitors"]) for c in competitions):
                raise EspnError("scoreboard event is missing its date or competitors")
    games = {}
    for event in payload.get("events", []):
        for competition in event.get("competitions", []):
            teams = competition.get("competitors", [])
            for team in teams:
                opponent = next((t for t in teams if t.get("id") != team.get("id")), {})
                games[int(team["id"])] = {
                    "event_id": event.get("id"),
                    "start": event.get("date"),
                    "state": (event.get("status") or {}).get("type", {}).get("state"),
                    "detail": (event.get("status") or {}).get("type", {}).get("shortDetail"),
                    "opponent": opponent.get("team", {}).get("abbreviation"),
                }
    return games


def summarize(payload, account, day, games, values=None):
    """values: run_lineup's hook (lineup_values.valuer), so the card shows and plans on the same start values
    the lineup job uses (owner 2026-11-18: ESPN's number "is not useful to me"); None keeps ESPN's."""
    team = find_member_team(payload, account["swid"])
    period = payload["scoringPeriodId"]
    matchup = next((m for m in payload.get("schedule", [])
                    if m.get("matchupPeriodId") == payload.get("status", {}).get("currentMatchupPeriod")
                    and any(m.get(s, {}).get("teamId") == team["id"] for s in ("home", "away"))), {})
    side = "home" if matchup.get("home", {}).get("teamId") == team["id"] else "away"
    ours, theirs = matchup.get(side, {}), matchup.get("away" if side == "home" else "home", {})
    names = {t["id"]: t.get("name", t.get("abbrev", "Team")) for t in payload.get("teams", [])}
    live_entries = {e["playerId"]: e for e in ours.get("rosterForCurrentScoringPeriod", {}).get("entries", [])}
    plan = plan_lineup(team, payload, period, set(games),
                       values=values(team, payload, period, set(games)) if values else None)
    proposed = {p["player_id"]: p for p in plan["players"]}
    rows = []
    for entry in team.get("roster", {}).get("entries", []):
        pool = entry.get("playerPoolEntry", {})
        player = pool.get("player", {})
        pid = entry["playerId"]
        game = games.get(player.get("proTeamId"))
        locked = bool(pool.get("lineupLocked")) or bool(game and game["state"] in {"in", "post"})
        live_pool = live_entries.get(pid, {}).get("playerPoolEntry", {})
        daily = [s for s in player.get("stats", []) if s.get("statSourceId") == 0
                 and s.get("scoringPeriodId") == period and s.get("statSplitTypeId") == 5]
        points = live_pool.get("appliedStatTotal")
        if points is None and daily:
            points = sum(s.get("appliedTotal", 0) for s in daily)
        target = proposed[pid]
        rows.append({"id": pid, "name": player.get("fullName"), "slot": SLOTS.get(entry.get("lineupSlotId"), "?"),
                     "starter": entry.get("lineupSlotId") in STARTING_SLOT_IDS,
                     "injury": player.get("injuryStatus", "UNKNOWN"), "locked": locked,
                     "game": game, "points": points,
                     "projection": target["value"] if target["value_source"] != "none" else None,
                     "projection_source": target["value_source"],
                     "espn_projection": target.get("espn_value"),
                     "projection_detail": target.get("value_detail"),
                     "target": SLOTS.get(target["to_slot"], "?")})
    changed = [r for r in rows if r["slot"] != r["target"]]
    blocked = bool(plan["conflicts"]) or any(r["locked"] for r in changed)
    complete = bool(games) and all(g["state"] == "post" for g in games.values())
    return {"date": day.isoformat(), "period": period, "complete": complete, "team": names.get(team["id"]),
            "matchup": {"opponent": names.get(theirs.get("teamId")),
                        "ours": ours.get("totalPointsLive", ours.get("totalPoints")),
                        "theirs": theirs.get("totalPointsLive", theirs.get("totalPoints"))},
            "players": sorted(rows, key=lambda r: (not r["starter"], r["slot"], r["name"])),
            "recommendations": [{"name": r["name"], "from": r["slot"], "to": r["target"],
                                 "actionable": not blocked} for r in changed] if not complete else [],
            "conflicts": plan["conflicts"] if not complete else [], "read_only": True}


def load_today():
    store = SQLiteStore()
    try:
        account = store.get_account()
    finally:
        store.close()
    client = EspnClient(account["espn_s2"], account["swid"], account["league_id"], account["season"])
    payload = client.get_league(["mSettings", "mTeam", "mRoster", "mMatchupScore", "mScoreboard"])
    from . import roster_versions
    store = SQLiteStore()
    try:
        roster_versions.observe(store, account, payload, datetime.now(timezone.utc))
    finally:
        store.close()
    period = payload["scoringPeriodId"]
    day = _period_date_map(payload).get(period)
    if day is None:
        start, end = _scoreboard_window(account["season"])
        first = ScoreboardClient().first_regular_season_date(start, end)
        if first is None:
            raise ValueError("Cannot date the ESPN scoring day")
        day = first + timedelta(days=period - payload.get("status", {}).get("firstScoringPeriod", 1))
    games = fetch_games(day)
    from .lineup_values import valuer
    store = SQLiteStore()
    try:
        return summarize(payload, account, day, games, values=valuer(store, account, day.isoformat()))
    finally:
        store.close()


class TodayFeed:
    def __init__(self, loader=load_today):
        self.loader, self.cached, self.next_refresh = loader, None, 0
        self.lock = threading.Lock()

    def get(self):
        with self.lock:
            if time.monotonic() < self.next_refresh:
                return self.cached
            try:
                self.cached = {**self.loader(), "fetched_at": datetime.now(timezone.utc).isoformat(),
                               "stale": False, "error": None}
            except (EspnAuthError, InvalidToken):
                self.cached = {**(self.cached or {}), "stale": True, "error": "ESPN login needs reconnecting."}
            except (EspnError, OSError, ValueError, KeyError, TypeError):
                self.cached = {**(self.cached or {}), "stale": True, "error": "Live ESPN data unavailable. Retry in one minute."}
            self.next_refresh = time.monotonic() + jittered(60)
            return self.cached
