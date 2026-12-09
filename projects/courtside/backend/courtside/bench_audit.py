"""bench-audit-v1: checks the lineup's outcome, not any job (docs/resilience.md).

Every lineup loss so far came from a job that skipped or refused quietly: an IR hold with no end date,
a gate that turned six moves into zero, a launchd slot that came too late. This check ignores why. Shortly
before each tip it asks radar's saved roster one question: does a player with a game sit on the bench
while a starting slot he can legally fill is empty, idle (no game) or held by an OUT player? It uses the
lineup job's own matching (espn.lineup._match_scheduled), so the two cannot disagree about legality.

A hole that a pure slot move fixes is handed to the caller's `fix` (the owner CLI passes the 5-minute
auto-lineup run, which plans from a fresh ESPN read). If the start is still lost, one ntfy page names the
exact move and the tip, and repeats at out_starter's cadence (30/15/5 minutes, then a last call). A
healthy player stuck in IR is page-only: activating him needs a drop. Names and times only, never model
values. This module imports no transaction code and authorizes nothing.
"""
import urllib.request
from datetime import datetime, timedelta, timezone

from espn.lineup import IR_SLOT, OUT_STATUSES, STARTING_SLOT_IDS, _match_scheduled, _starting_instances

from . import out_starter

SENT_KEY = "bench_audit_push"
# Long enough for six 5-minute out-starter runs before a tip, short enough that the scheduled
# auto-lineup run has had the whole morning to act first.
WINDOW = timedelta(minutes=45)
BENCH = 12
SLOT_NAMES = {0: "PG", 1: "SG", 2: "SF", 3: "PF", 4: "C", 5: "G", 6: "F", 11: "UTIL"}


def _out(player):
    return out_starter._out(player) or str(player.get("injury") or "").upper() in OUT_STATUSES


def _tip(game):
    try:
        moment = datetime.fromisoformat(str(game.get("start")).replace("Z", "+00:00"))
    except ValueError:
        return None
    return moment if moment.tzinfo else None


def _started(player, games, now):
    game = games.get(player.get("team")) or {}
    tip = _tip(game)
    return bool(player.get("lineup_locked") or game.get("state") in {"in", "post"} or tip and tip <= now)


def _best(players, instances):
    """Players matched to starting slot instances, earlier players kept first (Kuhn never unmatches)."""
    return _match_scheduled([{"player_id": p["id"], "eligible_slots": list(p.get("eligible") or ())}
                             for p in players], instances)


def audit(radar, games, now):
    """The fixable lost starts in radar's saved roster, or None.

    games: {pro team id: {"start": ISO tip, "state": ...}} for radar's date; a team with a game but an
    unknown start counts as playing and as due now. Returns {"date", "deadline", "start", "sit", "empty",
    "ir"} where start names the bench players a slot move would start (each with his tip), sit the
    unmatched starters who make room (no game or OUT), and ir the healthy IR players who would add a start.
    """
    counts = {int(k): n for k, n in (((radar.get("league_settings") or {}).get("rosterSettings") or {})
                                    .get("lineupSlotCounts") or {}).items()}
    roster = radar.get("roster_review") or []
    if not counts or not roster or not games:
        return None
    plays = [p for p in roster if p.get("team") in games and not _out(p)]
    instances = _starting_instances(counts)
    for p in roster:
        # A player whose game has started is frozen where he is; his starting slot is spoken for.
        if _started(p, games, now) and p.get("slot") in STARTING_SLOT_IDS and p["slot"] in instances:
            instances.remove(p["slot"])
    movable = [p for p in plays if not _started(p, games, now)]
    starters = [p for p in movable if p.get("slot") in STARTING_SLOT_IDS]
    bench = [p for p in movable if p.get("slot") == BENCH]
    assignment = _best(starters + bench, instances)
    # Name the fewest moves: starters with a game keep their slots when the bench alone can reach the
    # same number of starts (bench player in for the idle starter); otherwise the full matching names it.
    rest = list(instances)
    for p in starters:
        if p["slot"] in rest:
            rest.remove(p["slot"])
    simple = _best(bench, rest)
    if len(simple) + len(starters) == len(assignment):
        assignment = {**{p["id"]: p["slot"] for p in starters}, **simple}
    start = [p for p in bench if p["id"] in assignment]
    ir = [p for p in movable if p.get("slot") == IR_SLOT
          and len(_best(starters + bench + [p], instances)) > len(assignment)]
    due = [p for p in start + ir if (_tip(games[p["team"]]) or now) <= now + WINDOW]
    if not due:
        return None
    playing = {p["id"] for p in plays}
    occupied = {slot: sum(p.get("slot") == slot for p in roster) for slot in STARTING_SLOT_IDS}
    idle = [p for p in roster if p.get("slot") in STARTING_SLOT_IDS and p.get("id") not in playing
            and not _started(p, games, now)]
    sit = []
    for p in start:
        # The slot he takes is open, or an idle starter in it makes room. A start that needs a
        # starter shuffle names no one here; the lineup run computes the exact chain.
        slot = assignment[p["id"]]
        if occupied[slot] < counts.get(slot, 0):
            occupied[slot] += 1
            continue
        out = next((q for q in idle if q.get("slot") == slot and q not in sit), None)
        if out:
            sit.append(out)
    sit = [{"id": p.get("id"), "name": p.get("name"), "why": "OUT" if _out(p) else "no game"} for p in sit]
    filled = sum(p.get("slot") in STARTING_SLOT_IDS and p.get("id") in playing for p in roster)
    tips = [_tip(games[p["team"]]) for p in due]
    deadline = min((t for t in tips if t), default=None)

    def named(p):
        tip = _tip(games[p["team"]])
        return {"id": p.get("id"), "name": p.get("name"), "tip": tip.isoformat() if tip else None,
                "slot": SLOT_NAMES.get(assignment.get(p["id"]))}

    return {"date": radar.get("date"), "deadline": deadline.isoformat() if deadline else None,
            "start": [named(p) for p in start], "sit": sit, "ir": [named(p) for p in ir],
            "empty": max(0, sum(n for s, n in counts.items() if s in STARTING_SLOT_IDS) - filled)}


def _at(value):
    stamp = out_starter._stamp(value) if value else None
    return f"{stamp.astimezone(out_starter.VIEWER):%-I:%M %p} ET" if stamp else "an unknown time"


def message(found, now, fix=None):
    """(title, text, priority): who to start, who sits, by when. Names and times only."""
    fix = fix or {}
    if fix.get("decision") == "ok" and fix.get("started"):
        return ("Courtside: lineup fixed",
                f"Bench audit started {' and '.join(fix['started'])} before the tip; the scheduled lineup run "
                "had left the start empty.", "default")
    parts = []
    if found["start"]:
        moves = [f"start {p['name']} ({p['slot'] or 'a starting slot'}, tip {_at(p['tip'])})" for p in found["start"]]
        sits = [f"bench {p['name']} ({p['why']})" for p in found["sit"]]
        parts.append("Lineup: " + ", ".join(moves + sits) + ".")
        if fix.get("decision"):
            parts.append(f"Auto lineup did not ({fix['decision']}); set it in ESPN.")
    for p in found["ir"]:
        parts.append(f"{p['name']} is healthy in IR with a game at {_at(p['tip'])}; activating him needs a drop "
                     f"(preview: courtside whatif --activate \"{p['name']}\" --drop NAME).")
    deadline = out_starter._stamp(found.get("deadline")) if found.get("deadline") else None
    left = int((deadline - now).total_seconds() // 60) if deadline else None
    text = " ".join(parts) + (f" {left} min to tip." if left is not None else "")
    return ("Courtside: start about to be lost", ("Last call: " if left is not None and left <= 10 else "") + text,
            "urgent" if left is None or left <= 30 else "high")


def run(store, now=None, *, games_for_day=None, fix=None, opener=urllib.request.urlopen):
    """One check. fix(): the owner CLI's lineup run, called only for a pure slot-move hole; its result
    dict ("decision", "moves") decides whether the start was saved. Pages escalate until the tip."""
    now = now or datetime.now(timezone.utc)
    radar = out_starter.load(store)
    as_of = out_starter._stamp(radar.get("as_of"))
    previous = store.get_preference(SENT_KEY, {})
    if not as_of or now - as_of > out_starter.STALE_AFTER or not radar.get("date"):
        result = {"checked_at": now.isoformat(), "status": "stale"}
        if fix is not None:
            try:
                result["fix"] = fix() or {}
            except Exception as error:
                result["fix"] = {"decision": "error", "error": type(error).__name__}
        # Failed sends stay unsent, so the next five-minute wake retries.
        sent = store.get_preference("bench_audit_stale", {})
        at = out_starter._stamp(sent.get("at"))
        if not at or now - at >= timedelta(minutes=15):
            ok = out_starter.push("Courtside: lineup coverage stale",
                                  "Radar is stale; bench starts and IR returns cannot be checked. "
                                  "Check today's lineup in ESPN. A fresh auto-lineup check was requested."
                                  if fix else "Radar is stale; check today's lineup in ESPN.",
                                  priority="urgent", opener=opener)
            result["push"] = "sent" if ok else "failed"
            if ok:
                store.set_preference("bench_audit_stale", {"at": now.isoformat()})
        return result
    games = {}
    if games_for_day is None:
        from .today import fetch_games as games_for_day
    try:
        games = games_for_day(datetime.fromisoformat(radar["date"]).date())
    except Exception:  # A scoreboard outage must not end the check: fall back to the cached schedule.
        games = {}
    if not games:
        teams = out_starter.teams_today(store, radar.get("date")) or set()
        games = {team: {"start": None} for team in teams}
    found = audit(radar, games, now)
    if not found:
        if previous.get("active"):
            # Closed: the named players start now, or their tip passed with them benched.
            starting = {p.get("id") for p in radar.get("roster_review") or [] if p.get("slot") in STARTING_SLOT_IDS}
            lost = [name for pid, name in previous.get("players", []) if pid not in starting]
            text = (f"Tip passed: {' and '.join(lost)} stayed out of the lineup; start lost." if lost
                    else "Done: the lineup is set.")
            if out_starter.push("Courtside: lineup check closed", text, priority="default", opener=opener):
                store.set_preference(SENT_KEY, {**previous, "active": False, "closed_at": now.isoformat()})
        return {"checked_at": now.isoformat(), "hole": None}
    result = {"checked_at": now.isoformat(), "hole": found}
    if found["start"] and fix is not None:
        try:
            outcome = fix() or {}
        except Exception as error:  # A failed fix must never swallow the page.
            outcome = {"decision": "error", "error": type(error).__name__}
        moves = [m for m in outcome.get("moves") or [] if m.get("from") == "BENCH"]
        moved = {m.get("id") for m in moves if m.get("id") is not None}
        # Older callers supply names only. Id-bearing results must never conflate namesakes.
        names = {m.get("name") for m in moves} if not moved else set()
        started = [p["name"] for p in found["start"] if p["id"] in moved or p["name"] in names]
        result["fix"] = {"decision": outcome.get("decision"), "started": started}
        if outcome.get("decision") == "ok" and started:
            title, text, priority = message(found, now, result["fix"])
            result["push"] = "sent" if out_starter.push(title, text, priority=priority, opener=opener) else "failed"
            store.set_preference(SENT_KEY, {"active": False, "fixed_at": now.isoformat(), "date": found["date"]})
            return result
        if outcome.get("decision") in {"skipped_no_gain", "noop"} and not outcome.get("empty_starts") \
                and not found["ir"]:
            # A fresh ESPN read found nothing to move: radar's snapshot predates the fix.
            result["push"] = "resolved_on_read"
            return result
    state = repr(sorted((p["id"], p["slot"]) for p in found["start"] + found["ir"]))
    deadline = found.get("deadline") or (now + timedelta(hours=1)).isoformat()
    if not out_starter.reminder_due(previous if previous.get("active") else None, state, deadline, now):
        result["push"] = "already_sent"
        return result
    title, text, priority = message(found, now, result.get("fix"))
    if not out_starter.push(title, text, priority=priority, opener=opener):
        result["push"] = "failed"
        return result
    left = (datetime.fromisoformat(deadline) - now).total_seconds() / 60
    store.set_preference(SENT_KEY, {"state": state, "active": True, "deadline": deadline,
                                    "sent_at": now.isoformat(), "last_call": left <= 10,
                                    "players": [[p["id"], p["name"]] for p in found["start"] + found["ir"]]})
    result["push"] = "sent"
    return result
