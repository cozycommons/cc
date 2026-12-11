#!/usr/bin/env python3
"""Once-a-day fantasy news report, produced by a fresh headless Opus session.

Zero-token gate: launchd runs this every 30 minutes in the evening. It exits
without calling any model unless every NBA game on today's Pacific slate is
final and no report exists for today yet. Inputs are compact JSON pulled from
the local Courtside server (loopback, read-only) and the public gist snapshot;
the model never reads the repo. Use --force for an on-demand run.

Standard library only. Never prints cookies or ESPN credentials.
"""
import argparse
from contextlib import closing
import json
import os
import sqlite3
import subprocess
import sys
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

PACIFIC = ZoneInfo("America/Los_Angeles")
DATA_DIR = Path(os.environ.get("COURTSIDE_DATA_DIR", Path.home() / ".local/share/courtside"))
REPORT_DIR = DATA_DIR / "reports"
GIST_JSON = DATA_DIR / "public/fantasy-latest.json"
SCOREBOARD = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates={date}"
LOCAL_API = "http://127.0.0.1:4178/api/{name}"
CLAUDE = os.environ.get("CLAUDE_BIN", "/opt/homebrew/bin/claude")
MODEL = os.environ.get("REPORT_MODEL", "claude-opus-5-5")
MAX_BUDGET_USD = os.environ.get("REPORT_MAX_BUDGET_USD", "1.50")

SYSTEM_PROMPT = """You write a short nightly fantasy basketball brief for one ESPN league manager.
If the context has ir_alert entries, open with a bold one-line alert naming each player sitting in IR while
ESPN lists him ACTIVE or DAY_TO_DAY, his next game, and that activating him needs a free roster spot (a drop,
which the manager does in the ESPN app). Also flag any OUT player left in a starting slot when a bench player
has a game. Then continue.
You get a JSON context: tonight's NBA finals, the manager's roster with today's points and injury flags,
the matchup state, the Jared McCain role watch (minutes and shot attempts vs his season prior), and the
league radar watchlist (injured or waiver players). Use WebSearch at most four times: first one search for
tonight's notable NBA injuries (query "NBA injuries <date> stretcher OR exits OR MRI"), because a star going down
changes roles for rostered players and streamers; the remaining searches only for injuries, roles or returns that
affect rostered players, the opponent, or top watchlist names. Prefer official or beat-reporter sources and name
the source inline. Do not fabricate. Output plain markdown, under 350 words:
1. Headline: two or three sentences on what mattered tonight for this roster.
2. Roster notes: one line per player who had a notable game, injury or role change tonight. Skip quiet players.
3. McCain watch: one line from the role-watch numbers (minutes, FGA, 3PA versus prior). Say "no new game" if none.
4. Watch/moves: label each idea add, stream, hold or drop, following roster_review and pickup_tiers when supplied. Up to three concrete things to check tomorrow (injury news, waiver timing, streamers). Proposals only;
   propose exact roster transactions only for explicit owner approval; never suggest dropping a configured protected player or moving a healthy player to IR.
Before any exact drop proposal, compare hold, trade and pickup/stream value using actual roster starts,
health, teammate returns, forced drops, adds and waiver/lock timing. Inspect supplied offer freshness and
coverage: an empty incoming-offer list does not prove no outgoing offer exists. If ownership, pending-offer
coverage, health or processing timing is missing, label the idea conditional and name the read-only check
needed before approval. A worthwhile trade target is not a confirmed offer. If shopping is worthwhile,
state a Pacific-time cutoff and fallback; do not sacrifice useful games to indefinite shopping.
If the context has week_ahead with matchup_ends_today true, add a fifth section "Week close-out and next matchup":
final result and the two or three things that decided it; the next week's calendar with heavy and light
starter days from the baseline (name the dates with fewest starters, those are stream days); the top one or two
schedule-swap candidates from the radar as options to review, with their gain and who they displace; IR and
injury items to resolve before the first tip (only OUT or injury-reserve players belong in IR; never suggest moving a healthy
player into IR); and the acquisition count that resets. Proposals and checks only; the Monday roster review
decides.
If postgame_review.available is true, add a section "Post-game review" (under 200 words, after the sections above):
grade the slate's decisions from postgame_review only. For each of our_moves and autopilot_steps, and the
pregame_plan's plan_day versus no_move_day, give what was expected and what happened (credited starts and
points versus the frozen pregame expectation); a step that is not complete or not settled is a partial read,
not a grade. Name any league_moves entry with beat_ours true. Count only points after acquisition, as given;
a raw box is not a credited start. Then list data_flags as suspected data issues: hypotheses, never facts
(possible garbage time, temporary absence or minutes limit, projection miss over 2x). Then end the brief with
"Hypotheses to test": up to four lines, each one mechanism plus the stat that would confirm it (for example
"<player>'s minutes drop against starting bigs: confirm if he stays under 22 minutes in those games").
These are backlog candidates; nothing in this section changes a model, a hold or a lineup.
No disclaimers, no filler, no "as an AI". Tables are fine. End with nothing after the last item."""


def fetch_json(url, timeout=20):
    req = urllib.request.Request(url, headers={"User-Agent": "courtside-nightly-report/1"})
    with urllib.request.urlopen(req, timeout=timeout) as response:
        return json.load(response)


def slate(day):
    from espn.reads import public_json
    events = public_json(SCOREBOARD.format(date=day.strftime("%Y%m%d")), timeout=20).get("events", [])
    games = []
    for event in events:
        comp = event["competitions"][0]
        status = comp["status"]["type"]
        teams = [{"team": c["team"]["abbreviation"], "score": c.get("score"),
                  "home": c.get("homeAway") == "home"} for c in comp["competitors"]]
        games.append({"id": event["id"], "status": status["detail"], "final": status.get("completed", False),
                      "teams": teams})
    return games


def local(name):
    try:
        return fetch_json(LOCAL_API.format(name=name), timeout=10)
    except Exception as exc:  # server down: report still runs on what exists
        return {"error": f"{name}: {type(exc).__name__}"}


def compact_today(today):
    players = []
    for p in today.get("players", []):
        game = p.get("game") or {}
        players.append({"name": p["name"], "slot": p.get("slot"), "starter": p.get("starter"),
                        "injury": p.get("injury"), "points": p.get("points"), "projection": p.get("projection"),
                        "game": {"opponent": game.get("opponent"), "state": game.get("state")} if game else None})
    return {"date": today.get("date"), "matchup": today.get("matchup"), "team": today.get("team"),
            "players": players, "error": today.get("error")}


def ir_alert(today):
    alerts = []
    for p in today.get("players", []):
        if p.get("slot") == "IR" and p.get("injury") in ("ACTIVE", "DAY_TO_DAY"):
            alerts.append({"name": p["name"], "injury": p.get("injury"), "projection": p.get("projection"),
                           "next_game": p.get("game")})
    return alerts


def compact_role(lab):
    role = lab.get("role_watch") or {}
    games = role.get("games") or []
    return {"prior": {k: round(v, 1) for k, v in (role.get("prior") or {}).items() if k in ("minutes", "fga", "three_pa", "fta", "baseline")},
            "recent_games": [{"tipoff": g.get("tipoff"), "minutes": g.get("minutes"), "fga": g.get("fga"),
                              "three_pa": g.get("three_pa"), "fta": g.get("fta"), "fantasy_points": g.get("fantasy_points")}
                             for g in games[-4:]],
            "estimate": role.get("estimate") or role.get("report")}


def compact_radar(radar):
    watch = radar.get("watchlist") or []
    return [{"name": w["name"], "injury": w.get("injury"), "status": w.get("status"),
             "projection": round(w.get("projection") or 0, 1)} for w in watch[:12]]


def compact_gist():
    if not GIST_JSON.exists():
        return None
    data = json.loads(GIST_JSON.read_text())
    mine = next((m for m in data.get("matchups", []) if isinstance(m, dict) and
                 any(t.get("manager") == "the owner" for t in m.get("teams", []) if isinstance(t, dict))), None)
    return {"captured_at": data.get("captured_at"), "matchup": data.get("matchup"), "ours": mine}


def compact_week_ahead(radar, season, gist, day):
    future = radar.get("future_watch") or {}
    calendar = [w for w in (season.get("calendar") or [])
                if isinstance(w.get("start"), str) and isinstance(w.get("end"), str)]
    ends = (gist or {}).get("matchup", {}).get("ends") if gist else None
    this_week = next((w for w in calendar if w.get("start") <= day.isoformat() <= w.get("end")), None)
    next_week = next((w for w in calendar if w.get("start") > day.isoformat()), None)
    ends_today = (ends == day.isoformat()) or bool(this_week and this_week.get("end") == day.isoformat())
    baseline = future.get("baseline") or {}
    days = [{"date": d["date"], "points": round(d.get("points", 0)), "starters": len(d.get("starters", []))}
            for d in baseline.get("days", [])]
    candidates = []
    for c in (future.get("candidates") or [])[:3]:
        add, drop = c.get("add") or {}, c.get("drop") or {}
        candidates.append({"add": add.get("name"), "add_injury": add.get("injury"),
                           "add_projection": round(add.get("projection") or 0, 1), "drop": drop.get("name"),
                           "gain": c.get("gain"), "added_starts": c.get("added_starts"), "lost_starts": c.get("lost_starts")})
    rules = radar.get("rules") or {}
    return {"matchup_ends_today": ends_today, "this_week": this_week, "next_week": next_week,
            "baseline_points": baseline.get("points"), "baseline_days": days, "swap_candidates": candidates,
            "ir_review": [{"name": r.get("name"), "injury": r.get("injury")} for r in (future.get("ir_review") or [])
                          if isinstance(r, dict)], "acquisitions": {k: rules.get(k) for k in ("cap", "used_matchup", "remaining_matchup", "waiver_hours")},
            "window": {"from": future.get("from_date"), "through": future.get("through")}}


def watchdog_alerts():
    path = DATA_DIR / "courtside.sqlite3"
    if not path.is_file():
        return []
    try:
        with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=5)) as db:
            return [{"name": name, "message": message, "fix": fix} for name, message, fix in
                    db.execute("SELECT name,message,fix FROM watchdog_alerts ORDER BY name")]
    except sqlite3.Error:
        return []


def autopilot_readiness(db):
    """Go-live readiness on the same read-only connection; the brief never fails on it."""
    try:
        from courtside import autopilot
        return autopilot.readiness(db, datetime.now(timezone.utc), kill_file=DATA_DIR / "autopilot.kill")
    except Exception:
        return None


def autopilot_summary(day):
    """Read-only SQLite: mode, halt, current hold list, latest diff, the day's runs and readiness."""
    path = DATA_DIR / "courtside.sqlite3"
    if not path.is_file():
        return None
    try:
        with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=5)) as db:
            mode = db.execute("SELECT payload FROM preferences WHERE key='autopilot'").fetchone()
            lists = [json.loads(raw) for (raw,) in db.execute(
                "SELECT payload FROM autopilot_hold_lists ORDER BY seq DESC LIMIT 200")]
            journal = [(kind, stamp, json.loads(raw)) for kind, stamp, raw in db.execute(
                "SELECT kind,recorded_at,payload FROM autopilot_journal WHERE kind IN ('run','halt','resume') ORDER BY seq")]
            readiness = autopilot_readiness(db)
    except (sqlite3.Error, ValueError):
        return None
    halted = None
    for kind, stamp, row in journal:
        halted = {"since": stamp, "reason": row.get("reason")} if kind == "halt" else None if kind == "resume" else halted
    runs = [row for kind, stamp, row in journal if kind == "run" and
            datetime.fromisoformat(stamp).astimezone(PACIFIC).date() == day]
    names = lambda people: ", ".join(p.get("name") or str(p.get("id")) for p in people)
    current = lists[0] if lists else None
    change = next((r for r in lists if r["diff"]["entered"] or r["diff"]["left"]), None)
    return {"mode": (json.loads(mode[0]) if mode else {}).get("mode", "shadow"), "halted": halted,
            "holds": names(p for p in current["players"] if p["hold"]) if current else None,
            "hold_count": len(current["holds"]) if current else 0,
            "hold_list_at": current["computed_at"] if current else None,
            "change": {"at": change["computed_at"], "entered": names(change["diff"]["entered"]),
                       "left": names(change["diff"]["left"])} if change else None,
            "runs": len(runs), "swaps": [r.get("reason") for r in runs if r.get("status") in ("swapped", "shadow_swap")],
            "latest": runs[-1].get("status") + ": " + str(runs[-1].get("reason")) if runs else None,
            "readiness": readiness}


def autopilot_lines(summary):
    if not summary or not (summary["halted"] or summary["hold_list_at"] or summary["runs"]):
        return []
    lines = []
    if summary["halted"]:
        lines.append(f"**AUTOPILOT HALTED — {summary['halted']['reason']}** Fix: `courtside autopilot --status`, "
                     "then `courtside autopilot --resume` after checking ESPN.")
    if summary["hold_list_at"]:
        change = summary["change"]
        lines.append(f"**AUTOPILOT ({summary['mode']}) — holds ({summary['hold_count']}): {summary['holds'] or 'none'}.** "
                     + (f"Latest change {change['at'][:10]}: +{change['entered'] or 'none'}; −{change['left'] or 'none'}."
                        if change else "No hold changes yet."))
    today = "; ".join(summary["swaps"]) or (f"no transaction ({summary['latest']})" if summary["latest"] else "no runs")
    lines.append(f"Autopilot today: {summary['runs']} runs; {today}")
    ready = summary.get("readiness")
    if ready and summary["mode"] == "shadow":
        failing = [c for c in ready["checks"] if not c["ok"]]
        lines.append(f"Autopilot go-live readiness: {'ready' if ready['ready'] else 'not ready'} "
                     f"({len(ready['checks']) - len(failing)} of {len(ready['checks'])} checks pass)"
                     + "".join(f"; {c['name']}: {c['detail']}" for c in failing) + ".")
    return lines


MISS_RATIO = 2.0  # actual at least twice, or at most half, the frozen pregame expectation
MISS_FLOOR = 8.0  # ignore ratio misses on tiny expectations
BLOWOUT = 20  # final margin that makes garbage time a candidate explanation
MINUTES_SHIFT = 0.7  # minutes below 70% (or above 1/0.7) of the recent average
RECENT_GAMES = 5
ACQUISITIONS = {"ADD", "WAIVER ADD"}


def _slate_window(day):
    """[05:00 PT the day before, 05:00 PT the day after): moves that could reach this slate, plus late ones."""
    start = datetime.combine(day - timedelta(days=1), datetime.min.time(), PACIFIC) + timedelta(hours=5)
    return start.timestamp() * 1000, (start + timedelta(days=2)).timestamp() * 1000


def _ms(stamp):
    return datetime.fromisoformat(stamp.replace("Z", "+00:00")).timestamp() * 1000


def box_lines(db, ids, day):
    """{player_id: {'today': game or None, 'recent_minutes': mean}} from the saved finals; raw league points."""
    from courtside.breakouts import ET, actual_points
    row = db.execute("SELECT payload FROM breakout_forecasts ORDER BY tipoff DESC LIMIT 1").fetchone()
    scoring = json.loads(row[0]).get("scoring") if row else None
    out = {}
    for pid in ids:
        games = sorted((json.loads(raw) for (raw,) in db.execute(
            "SELECT payload FROM breakout_games WHERE player_id=?", (pid,))), key=lambda g: g["tipoff"])
        on_day = lambda g: datetime.fromisoformat(g["tipoff"].replace("Z", "+00:00")).astimezone(ET).date() == day
        game = next((g for g in games if on_day(g)), None)
        cut = game["tipoff"] if game else "~"  # no game on the day: every saved game is earlier
        before = [g["minutes"] for g in games if g["tipoff"] < cut and not g.get("dnp")
                  and isinstance(g.get("minutes"), (int, float))][-RECENT_GAMES:]
        out[pid] = {"today": game and {"event_id": game.get("event_id"), "tipoff": game["tipoff"],
                                       "minutes": game.get("minutes"), "dnp": game.get("dnp"),
                                       "points": actual_points(game, scoring) if scoring else None},
                    "recent_minutes": round(sum(before) / len(before), 1) if len(before) >= 3 else None}
    return out


def pregame_plan(db, day):
    """add-path-v1's last capture for this scoring date while the lock was still open."""
    row = db.execute("SELECT captured_at,payload FROM add_path_plans WHERE scoring_date=? AND "
                     "json_extract(payload,'$.lock.state')='open' ORDER BY captured_at DESC LIMIT 1",
                     (day.isoformat(),)).fetchone()
    return (row[0], json.loads(row[1])) if row else (None, None)


def data_flags(name, expected, actual, minutes, recent, margin, injury):
    """Suspected data issues, each a hypothesis; no flag claims a cause."""
    flags = []
    if isinstance(expected, (int, float)) and isinstance(actual, (int, float)) and expected >= MISS_FLOOR:
        if actual >= MISS_RATIO * expected or actual * MISS_RATIO <= expected:
            flags.append(f"projection miss: {actual:g} vs {expected:.1f} expected")
    shifted = None
    if isinstance(minutes, (int, float)) and recent:
        shifted = "low" if minutes < MINUTES_SHIFT * recent else "high" if minutes * MINUTES_SHIFT > recent else None
        if shifted:
            flags.append(f"minutes {minutes:g} vs {recent:g} recent ({shifted})")
    if shifted and margin is not None and margin >= BLOWOUT:
        flags.append(f"blowout by {margin}: garbage time suspected")
    if injury and injury not in ("ACTIVE", "NORMAL"):
        flags.append(f"injury status {injury}: temporary absence or minutes limit possible")
    return [{"player": name, "flag": f} for f in flags]


def postgame_review(day, games, simulation, radar, review, db):
    """Grade the slate's decisions against saved pregame values. Read-only; private values stay local."""
    perf = next((d for d in simulation.get("performance") or [] if d.get("date") == day.isoformat()), None)
    if not perf or perf.get("state") != "final":
        return {"available": False, "reason": "the matchup capture has no final day benchmark for this date"}
    margins = {}
    for g in games:
        scores = [int(t["score"]) for t in g["teams"] if str(t.get("score") or "").isdigit()]
        if len(scores) == 2:
            margins[g["id"]] = abs(scores[0] - scores[1])
    ours = (simulation.get("team_ids") or [None])[0]
    credited = {p["id"]: p for p in (perf.get("players") or [[]])[0]}
    benched = {p["id"]: p for p in ((perf.get("lineup") or [{}])[0].get("left_out") or [])}
    lo, hi = _slate_window(day)
    moves = [{"at": e["date"], **a} for e in radar.get("events") or [] if lo <= e["date"] < hi
             for a in e.get("actions", []) if a.get("kind") in ACQUISITIONS | {"DROP"}]
    plan_at, plan = pregame_plan(db, day)
    plan_days = {label: next((d for d in (src or {}).get("days", []) if d.get("date") == day.isoformat()), None)
                 for label, src in (("plan", (plan or {}).get("plan")), ("no_move", (plan or {}).get("baseline")))}
    ids = set(credited) | set(benched) | {m["player_id"] for m in moves}
    ids |= {pid for d in plan_days.values() if d for pid in d.get("starters", [])}
    boxes = box_lines(db, ids, day)

    def result(pid, since=None):
        """Points on this slate, counting only a game that tipped after `since` (ms)."""
        box = boxes.get(pid, {}).get("today")
        tip = (credited.get(pid) or benched.get(pid) or {}).get("game", {}).get("start") or (box or {}).get("tipoff")
        if since is not None and tip and _ms(tip) <= since:
            return {"status": "acquired after tipoff", "points": None}
        if pid in credited:
            return {"status": "credited", "points": credited[pid].get("actual")}
        if pid in benched:
            return {"status": "benched", "points": benched[pid].get("actual")}
        if box:
            return {"status": "raw box, lineup credit unknown", "points": box["points"]}
        return {"status": "no game or no saved box", "points": None}

    our_moves, league_moves, ungraded = [], [], 0
    for m in moves:
        row = {"kind": m["kind"], "player": m.get("player"),
               "at": datetime.fromtimestamp(m["at"] / 1000, PACIFIC).isoformat(timespec="minutes"),
               **result(m["player_id"], m["at"] if m["kind"] in ACQUISITIONS else None)}
        if m.get("team_id") == ours:
            our_moves.append(row)
        elif m["kind"] in ACQUISITIONS and row["points"] is not None:
            league_moves.append({**row, "team": m.get("team")})
        elif m["kind"] in ACQUISITIONS:
            ungraded += 1
    best = max((r["points"] for r in our_moves if r["kind"] in ACQUISITIONS and r["status"] == "credited"
                and r["points"] is not None), default=None)
    for r in league_moves:
        r["beat_ours"] = None if best is None or r["points"] is None else r["points"] > best

    players, flags = [], []
    for pid, p in [*credited.items(), *benched.items()]:
        box = boxes.get(pid, {})
        minutes = (p.get("box") or {}).get("min")
        if minutes is None:
            minutes = (box.get("today") or {}).get("minutes")
        expected = p.get("pregame_expected", p.get("expected"))
        players.append({"name": p["name"], "credited": pid in credited, "slot": p.get("slot"),
                        "expected": round(expected, 1) if isinstance(expected, (int, float)) else None,
                        "actual": p.get("actual"), "minutes": minutes, "recent_minutes": box.get("recent_minutes"),
                        "injury": p.get("injury"), "acquired": p.get("acquired")})
        flags += data_flags(p["name"], expected, p.get("actual"), minutes, box.get("recent_minutes"),
                            margins.get((p.get("game") or {}).get("event_id")), p.get("injury"))

    def scored(d):
        if not d:
            return None
        values = [result(pid)["points"] for pid in d.get("starters", [])]
        return {"forecast_points": d.get("points"), "credited_starts": d.get("credited_starts"),
                "actual_points": round(sum(v for v in values if v is not None), 1),
                "unknown_starters": sum(v is None for v in values)}

    eye = {s.get("recorded_at"): s for s in (review.get("eye_test") or {}).get("steps", [])}
    steps = [{k: h.get(k) for k in ("status", "effective_date", "through", "expected", "add_points", "add_games",
                                     "drop_points", "drop_games", "delta", "complete", "settled")}
             | {"add": (h.get("add") or {}).get("name"), "drop": (h.get("drop") or {}).get("name"),
                "blocked_by": (h.get("blocked_by") or {}).get("name"),
                "eye_test": (eye.get(h.get("recorded_at")) or {}).get("call")}
             for h in review.get("hindsight") or []
             if datetime.fromisoformat(h["recorded_at"]).astimezone(PACIFIC).date() == day]
    from courtside import lost_starts
    lost = lost_starts.frozen_day(db, day.isoformat())
    return {"available": True, "date": day.isoformat(), "lost_starts": lost,
            "loss_days_without_regression": lost_starts.missing_regressions(db, Path(__file__).resolve().parents[1] / "tests/fixtures/ops_sim"),
            "basis": "Frozen pregame matchup expectations (each capture's forecast_version, matchup v2.2 or v2); points after acquisition only; flags are hypotheses.",
            "team_points": {"ours": perf["actual"][0], "ours_expected": perf.get("counting_expected", [None])[0],
                            "opponent": perf["actual"][1], "opponent_expected": (perf.get("counting_expected") or [None, None])[1]},
            "players": players, "our_moves": our_moves, "league_moves": league_moves,
            "league_moves_without_slate_points": ungraded,
            "pregame_plan": plan and {"captured_at": plan_at, "today_action": (plan.get("today_action") or {}).get("kind"),
                                      "steps": [{"add": s["add"].get("name"), "drop": s["drop"].get("name")}
                                                for s in (plan.get("today_action") or {}).get("steps", [])],
                                      "matchup_gain": (plan.get("plan") or {}).get("gain"),
                                      "plan_day": scored(plan_days["plan"]), "no_move_day": scored(plan_days["no_move"])},
            "autopilot_steps": steps, "data_flags": flags}


def review_context(day, games, radar):
    path = DATA_DIR / "courtside.sqlite3"
    if not path.is_file():
        return {"available": False, "reason": "no database"}
    simulation, review = local("simulation"), local("autopilot")
    try:
        with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=5)) as db:
            return postgame_review(day, games, simulation, radar, review, db)
    except Exception as exc:  # The brief never fails on the review.
        return {"available": False, "reason": f"review unavailable: {type(exc).__name__}"}


def build_context(day, games):
    radar, season, gist = local("radar"), local("season"), compact_gist()
    today = compact_today(local("today"))
    trades = local("trades")
    return {"date": day.isoformat(), "generated_at": datetime.now(timezone.utc).isoformat(),
            "watchdog_alerts": watchdog_alerts(), "autopilot": autopilot_summary(day),
            "incoming_offers": trades.get("incoming_offers", []) if not trades.get("incoming_stale", True) else [],
            "nba_finals": games, "today": today, "ir_alert": ir_alert(today), "mccain_role_watch": compact_role(local("lab")),
            "roster_review": [{k: p.get(k) for k in ('id', 'name', 'protected', 'tier', 'decision_reason')}
                              for p in radar.get('roster_review', [])],
            "pickup_tiers": [{"name": c['add']['name'], "tier": c.get('tier', 'stream'),
                              "reason": c.get('decision_reason')} for c in (radar.get('future_watch') or {}).get('candidates', [])[:5]],
            "radar_watchlist": compact_radar(radar), "public_snapshot": gist,
            "week_ahead": compact_week_ahead(radar, season, gist, day),
            "postgame_review": review_context(day, games, radar)}


def alert_banner(context):
    lines = [f"**TRADE OFFER — {', '.join(p['name'] for p in o.get('give', []))} for "
             f"{', '.join(p['name'] for p in o.get('get', []))}: {o['verdict']}.** {o['reason']}"
             for o in context.get('incoming_offers', [])]
    lines += [f"**WATCHDOG ALERT — {a['name']}: {a['message']}** Fix: `{a['fix']}`"
             for a in context.get("watchdog_alerts", [])]
    lines += autopilot_lines(context.get("autopilot"))
    lines += [f"**HEALTHY IN IR — {a['name']} ({a['injury']}).** Next game: "
              f"{json.dumps(a.get('next_game'))}. Review activation in ESPN; a free roster spot may require a drop."
              for a in context.get("ir_alert", [])]
    return "\n\n".join(lines) + "\n\n" if lines else ""


def pundit_section(context):
    """Deterministic creator-take summary appended after the model text; no model cost."""
    path = DATA_DIR / "courtside.sqlite3"
    if not path.is_file():
        return ""
    names = [p["name"] for p in (context.get("today") or {}).get("players", []) if p.get("name")]
    try:
        from courtside import pundits
        with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=5)) as db:
            return pundits.brief(db, roster_names=names)
    except Exception:  # The brief never fails on the pundit summary.
        return ""


def run_model(context, out_path):
    # The autopilot summary is a deterministic banner, not model input.
    model_context = {k: v for k, v in context.items() if k != "autopilot"}
    prompt = "Context JSON follows. Write tonight's brief.\n\n" + json.dumps(model_context, separators=(",", ":"))
    cmd = [CLAUDE, "-p", "--model", MODEL, "--output-format", "json", "--no-session-persistence",
           "--system-prompt", SYSTEM_PROMPT, "--tools", "WebSearch", "--allowedTools", "WebSearch",
           "--max-turns", "8", "--max-budget-usd", MAX_BUDGET_USD, "--safe-mode", "--strict-mcp-config",
           "--setting-sources", "", prompt]
    REPORT_DIR.mkdir(parents=True, exist_ok=True)
    proc = subprocess.run(cmd, cwd=REPORT_DIR, capture_output=True, text=True, timeout=600)
    if proc.returncode != 0:
        sys.stderr.write(proc.stderr[-2000:])
        raise SystemExit(f"claude exited {proc.returncode}")
    result = json.loads(proc.stdout)
    body = result.get("result", "").strip()
    cost = result.get("total_cost_usd")
    header = (f"# Fantasy brief {context['date']}\n\n_Generated {context['generated_at']} by {MODEL}; "
              f"cost ${cost:.2f}; {result.get('num_turns')} turns._\n\n") if cost is not None else ""
    section = pundit_section(context)
    out_path.write_text(alert_banner(context) + header + body + "\n" + ("\n" + section if section else ""))
    print(f"wrote {out_path} cost=${cost} turns={result.get('num_turns')}")


def slate_date():
    """Pacific date of the slate; before 05:00 the night's games still belong to yesterday."""
    now = datetime.now(PACIFIC)
    return (now - timedelta(hours=5)).date()


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--force", action="store_true", help="run now even if games are live or a report exists")
    parser.add_argument("--dry-run", action="store_true", help="print the gate decision and context, call no model")
    parser.add_argument("--date", help="Pacific date YYYY-MM-DD (default today)")
    args = parser.parse_args()

    day = datetime.strptime(args.date, "%Y-%m-%d").date() if args.date else slate_date()
    suffix = "-manual" if args.force else ""
    out_path = REPORT_DIR / f"{day.isoformat()}{suffix}.md"
    if out_path.exists() and not args.force:
        print(f"skip: {out_path} exists")
        return
    games = slate(day)
    live = [g for g in games if not g["final"]]
    if not games and not args.force:
        if args.dry_run:
            print("no games today; would write placeholder")
            return
        REPORT_DIR.mkdir(parents=True, exist_ok=True)
        out_path.write_text(alert_banner({"watchdog_alerts": watchdog_alerts(), "autopilot": autopilot_summary(day)})
                            + f"# Fantasy brief {day}\n\nNo NBA games today.\n")
        print("no games; wrote placeholder")
        return
    if live and not args.force:
        print(f"wait: {len(live)} of {len(games)} games not final ({', '.join(g['status'] for g in live)})")
        return
    context = build_context(day, games)
    if context["today"].get("error") and not args.force:
        print(f"wait: local server unavailable ({context['today']['error']}); keeping {out_path.name} for a later run")
        return
    if args.dry_run:
        print(json.dumps(context, indent=1)[:4000])
        print(f"\ncontext bytes={len(json.dumps(context))}; gate={'open' if not live else 'closed (forced)'}")
        return
    run_model(context, out_path)


if __name__ == "__main__":
    main()
