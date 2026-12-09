"""Read-only opportunity watches, with independent, prospective scorekeeping."""
from . import jobs
import json
import math
import time
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from cryptography.fernet import InvalidToken
from espn.pacing import jittered
from espn.espn_client import EspnClient, EspnError
from espn.lineup import (STARTING_SLOT_IDS, _period_date_map, _scoreboard_window, find_member_team,
                         lineup_slot_counts, scoring_items)
from espn.scoreboard import SCOREBOARD_URL, ScoreboardClient
from espn.reads import public_json
from . import decision_policy, analytics_context, minutes_trend
from .forecast_model import fit_shrink, model_metadata
from .acquisitions import roster_acquisition
from .market import evaluate, player_card, swap_scenarios
from .roster_policy import get_policy, protected_ids
from .outcomes import fetch_outcomes
from .role_watch import PRIOR, WINDOW, estimate_role, projected_role, score
from .storage import SQLiteStore
from .today import fetch_games

VERSION = "breakout-role-v1"
WATCH_UPLIFT = 2
PAGE_SIZE = 250
MAX_PAGES = 20
BOX_SCORE_BUDGET = 20
ET = ZoneInfo("America/New_York")


def utc(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(timezone.utc)


def key(account):
    return f"breakouts:{account['id']}:{account['season']}:{VERSION}"


def init(store):
    store.db.executescript("""
        CREATE TABLE IF NOT EXISTS breakout_games (
            account_id TEXT, season INTEGER, player_id INTEGER, event_id TEXT, payload TEXT,
            PRIMARY KEY(account_id,season,player_id,event_id));
        CREATE TABLE IF NOT EXISTS breakout_events (
            account_id TEXT, season INTEGER, event_id TEXT, PRIMARY KEY(account_id,season,event_id));
        CREATE TABLE IF NOT EXISTS breakout_forecasts (
            account_id TEXT, season INTEGER, player_id INTEGER, event_id TEXT, version TEXT,
            tipoff TEXT, payload TEXT, actual REAL, settled_at TEXT,
            PRIMARY KEY(account_id,season,player_id,event_id,version));
        CREATE TABLE IF NOT EXISTS breakout_decisions (
            account_id TEXT, season INTEGER, player_id INTEGER, event_id TEXT, version TEXT,
            payload TEXT, actual_gain REAL, settled_at TEXT, invalidated TEXT,
            PRIMARY KEY(account_id,season,player_id,event_id,version));
    """)


def available_players(client):
    players = {}
    for page in range(MAX_PAGES):
        batch = client.get_available_players(limit=PAGE_SIZE, offset=page*PAGE_SIZE)
        ids = [e["id"] for e in batch]
        if len(set(ids)) != len(ids) or any(pid in players for pid in ids):
            return list(players.values()), False
        players.update((e["id"], e) for e in batch)
        if len(batch) < PAGE_SIZE:
            return list(players.values()), True
    return list(players.values()), False


def final_events(season, day):
    start = max(date(season-1, 10, 1), day-timedelta(days=14))
    months = {(start.year, start.month), (day.year, day.month)}
    events = {}
    for year, month in sorted(months):
        payload = public_json(SCOREBOARD_URL+f"?dates={year:04d}{month:02d}&limit=1000", timeout=15)
        for e in payload.get("events", []):
            if (e.get("season", {}).get("year") == season and e["season"].get("type") == 2
                    and e.get("status", {}).get("type", {}).get("completed") is True
                    and start <= utc(e["date"]).astimezone(ET).date() <= day):
                events[str(e["id"])] = {"event_id": str(e["id"]), "start": e["date"]}
    return sorted(events.values(), key=lambda e: e["start"], reverse=True)


def observe(store, account, events, now=None, outcomes_for_game=fetch_outcomes):
    known = {r[0] for r in store.db.execute("SELECT event_id FROM breakout_events WHERE account_id=? AND season=?",
                                           (account["id"], account["season"]))}
    required = {}
    for pid, event, raw in store.db.execute("SELECT player_id,event_id,payload FROM breakout_forecasts WHERE account_id=? AND season=? AND version=? AND actual IS NULL",
                                           (account["id"], account["season"], VERSION)):
        required[pid, event] = json.loads(raw)["scoring"]
    for raw, in store.db.execute("SELECT payload FROM breakout_decisions WHERE account_id=? AND season=? AND version=? AND actual_gain IS NULL AND invalidated IS NULL",
                                (account["id"], account["season"], VERSION)):
        decision = json.loads(raw)
        exposures = decision["fit"]["changes"]
        for e in exposures["added"]+exposures["lost"]:
            required[e["player_id"], e["event_id"]] = decision["scoring"]
    def missing_result(pid, event):
        found = store.db.execute("SELECT payload FROM breakout_games WHERE account_id=? AND season=? AND player_id=? AND event_id=?",
                                 (account["id"], account["season"], pid, event)).fetchone()
        return not found or actual_points(json.loads(found[0]), required[pid, event]) is None
    for pid, event in required:
        if missing_result(pid, event):
            known.discard(event)
    pending = [e for e in events if e["event_id"] not in known]
    for event in pending[:BOX_SCORE_BUDGET]:
        if utc(event["start"]) >= (now or datetime.now(timezone.utc)):
            continue
        outcomes = outcomes_for_game(event["event_id"])
        observed_at = now or datetime.now(timezone.utc)
        valid, replacements = [], []
        for pid, result in outcomes.items():
            values = [result.get(k) for k in ("minutes", "fga", "three_pa", "fta")]
            if (not all(isinstance(v, (int, float)) and math.isfinite(v) and v >= 0 for v in values)
                    or result["three_pa"] > result["fga"] or not isinstance(result.get("dnp"), bool)
                    or not isinstance(result.get("stats"), dict)
                    or not all(isinstance(v, (int, float)) and math.isfinite(v) and v >= 0
                               for v in result["stats"].values())):
                continue
            row = {**result, "event_id": event["event_id"], "tipoff": event["start"],
                   "observed_at": observed_at.isoformat()}
            pair = (pid, event["event_id"])
            if pair in required and missing_result(*pair) and actual_points(row, required[pair]) is not None:
                # Replace incomplete results only; complete observations and frozen inputs stay unchanged.
                replacements.append((json.dumps(row), account["id"], account["season"], *pair))
            valid.append((account["id"], account["season"], pid, event["event_id"], json.dumps(row)))
        if valid:
            with store.db:
                store.db.executemany("INSERT OR IGNORE INTO breakout_games VALUES(?,?,?,?,?)", valid)
                store.db.executemany("UPDATE breakout_games SET payload=? WHERE account_id=? AND season=? AND player_id=? AND event_id=?", replacements)
                if len(valid) == len(outcomes):
                    store.db.execute("INSERT OR IGNORE INTO breakout_events VALUES(?,?,?)",
                                     (account["id"], account["season"], event["event_id"]))
            if len(valid) == len(outcomes):
                known.add(event["event_id"])
    final_ids = {e["event_id"] for e in events if utc(e["start"]) < (now or datetime.now(timezone.utc))}
    return {"history_events": len(events), "cached_events": sum(e["event_id"] in known for e in events),
            "pending_events": sum(e["event_id"] not in known for e in events),
            "missing_results": sum(missing_result(pid, event) for pid, event in required if event in final_ids)}


def actual_points(game, scoring):
    stats = {int(k): v for k, v in game["stats"].items()}
    if game["dnp"]:
        return 0
    return round(score(stats, scoring), 2) if all(w["stat_id"] in stats for w in scoring) else None


def estimate(player, season, games, scoring):
    split = next((s for s in player.get("stats", []) if s.get("seasonId") == season
                  and s.get("statSourceId") == 1 and s.get("statSplitTypeId") == 0), {})
    base, minutes = split.get("appliedAverage"), split.get("averageStats", {}).get("28")
    if not all(isinstance(v, (int, float)) and math.isfinite(v) for v in (base, minutes)) or not 0 < minutes <= 48:
        return None
    sample = games[-WINDOW:]
    prior = projected_role(player, season)
    prediction = estimate_role(prior, sample, scoring) if prior and sample else None
    if prediction is None:
        recent = sum(g["minutes"] for g in sample)/len(sample) if sample else None
        adjusted = (PRIOR*minutes+sum(g["minutes"] for g in sample))/(PRIOR+len(sample))
        prediction = {"baseline": round(base, 2), "minutes_only": round(base*adjusted/minutes, 2),
                      "opportunity": round(base*adjusted/minutes, 2), "signal": bool(sample),
                      "recent_games": len(sample), "recent_minutes": recent, "adjusted_minutes": adjusted,
                      "projected_minutes": minutes, "input_events": [g["event_id"] for g in sample]}
    uplift = round(prediction["opportunity"]-prediction["baseline"], 2)
    evidence = [{"label": "Minutes", "prior": minutes,
                 "observed": sum(g["minutes"] for g in sample)/len(sample) if sample else None}]
    for name, field in (("Shots", "fga"), ("Three attempts", "three_pa"), ("Free throws", "fta")):
        evidence.append({"label": name, "prior": prior[field] if prior else None,
                         "observed": sum(g[field] for g in sample)/len(sample) if sample else None})
    watch = bool(sample) and uplift >= WATCH_UPLIFT
    return {**prediction, "uplift": uplift, "watch": watch, "evidence": evidence,
            "inputs": [{k: g.get(k) for k in ("event_id", "tipoff", "observed_at", "minutes", "fga", "three_pa", "fta")}
                       for g in sample],
            "model_kind": "minutes + shots" if prior else "minutes only",
            "evidence_label": ("Early watch" if len(sample) < WINDOW else "Workload watch") if watch
                              else "No history" if not sample else "Below watch threshold" if uplift > 0
                              else "No workload uplift"}


def changes(before, after, players, slates):
    by_id = {p["id"]: p for p in players}
    result = {"added": [], "lost": []}
    for old, new, slate in zip(before["days"], after["days"], slates):
        for kind, ids in (("added", set(new["starters"])-set(old["starters"])),
                          ("lost", set(old["starters"])-set(new["starters"]))):
            for pid in sorted(ids):
                p = by_id[pid]; game = slate["games"][p["team"]]
                result[kind].append({"player_id": pid, "name": p["name"], "event_id": game["event_id"],
                                     "tipoff": game["start"]})
    return result


def fit(roster, candidate, slates, payload, now, *, shrink=1.0):
    if candidate["status"] != "FREEAGENT" or candidate["injury"] != "ACTIVE":
        return {"kind": "review", "reason": "Waiver or injury designation: watch only; availability needs review."}
    # Scenarios start tomorrow; today's transaction/lineup locks must not be copied into future days.
    roster = [{**p, "lineup_locked": False, "roster_locked": False} for p in roster]
    candidate = {**candidate, "lineup_locked": False, "roster_locked": False}
    if any(p["projection"] is None for p in roster):
        return {"kind": "review", "reason": "Missing roster projections; net benefit is unknown."}
    if any(p["slot"] == 13 and p["injury"] not in {"OUT", "INJURY_RESERVE"} for p in roster):
        return {"kind": "review", "reason": "An IR activation decision is required before assessing an addition."}
    counts = lineup_slot_counts(payload)
    active = [p for p in roster if p["slot"] != 13]
    if len(active) < sum(n for slot, n in counts.items() if slot in STARTING_SLOT_IDS)+counts.get(12, 0):
        limits = payload.get("settings", {}).get("rosterSettings", {}).get("positionLimits", {})
        positions = Counter(p["position"] for p in active+[candidate])
        if any(int(cap) > 0 and positions[int(pos)] > int(cap) for pos, cap in limits.items()):
            return {"kind": "review", "reason": "Adding this position would exceed the roster cap."}
        before, after = evaluate(active, slates, counts, now, shrink=shrink), evaluate(active+[candidate], slates, counts, now, shrink=shrink)
        ir = [p["name"] for p in roster if p["slot"] == 13]
        return {"kind": "open spot", "drop": None, "gain": round(after["points"]-before["points"], 2),
                "starts": sum(candidate["id"] in d["starters"] for d in after["days"]),
                "ir_returns": ir, "ir_condition_ids": [p["id"] for p in roster if p["slot"] == 13],
                "changes": changes(before, after, roster+[candidate], slates),
                "basis": "Courtside v2 health-adjusted ESPN projections; assumes IR occupants stay out throughout this window."}
    scenario = swap_scenarios(roster, [candidate], slates, payload, now, shrink=shrink)
    if not scenario["candidates"]:
        return {"kind": "review", "reason": scenario["blocked_reason"] or "No permitted fringe-player swap verified."}
    option = scenario["candidates"][0]
    changed = [p for p in roster if p["id"] != option["drop"]["id"]]+[candidate]
    return {"kind": "swap scenario", "drop": option["drop"]["name"], "gain": option["gain"],
            "starts": option["added_starts"], "lost_starts": option["lost_starts"],
            "ir_returns": [], "ir_condition_ids": [],
            "changes": changes(evaluate(roster, slates, counts, now, shrink=shrink), evaluate(changed, slates, counts, now, shrink=shrink),
                               roster+[candidate], slates),
            "basis": "Courtside v2 health-adjusted ESPN projections; one add/one drop, future unlocked dates only."}


def freeze(store, account, player, game, prediction, now):
    tipoff = utc(game["start"])
    if (not game.get("event_id") or game.get("state") != "pre" or not 0 < (tipoff-now).total_seconds() <= 86400
            or player["injury"] in {"OUT", "INJURY_RESERVE"}):
        return False
    if any(not g.get("observed_at") or not g.get("tipoff") or utc(g["observed_at"]) > now
           or utc(g["tipoff"]) >= now for g in prediction["inputs"]):
        return False
    row = {**prediction, "player_id": player["id"], "name": player["name"], "availability": player["availability"],
           "injury": player["injury"], "captured_at": now.isoformat(), "tipoff": tipoff.isoformat(),
           "event_id": game["event_id"], "version": VERSION}
    with store.db:
        cursor = store.db.execute("INSERT OR IGNORE INTO breakout_forecasts VALUES(?,?,?,?,?,?,?,NULL,NULL)",
                                  (account["id"], account["season"], player["id"], game["event_id"], VERSION,
                                   row["tipoff"], json.dumps(row)))
        scenario = row.get("fit") or {}
        exposures = scenario.get("changes", {})
        future = exposures.get("added", [])+exposures.get("lost", [])
        if (row["watch"] and scenario.get("gain", 0) > 0 and player["availability"] == "FREEAGENT"
                and player["injury"] == "ACTIVE" and future and all(utc(e["tipoff"]) > now for e in future)):
            store.db.execute("INSERT OR IGNORE INTO breakout_decisions VALUES(?,?,?,?,?,?,NULL,NULL,NULL)",
                             (account["id"], account["season"], player["id"], game["event_id"], VERSION, json.dumps(row)))
    return bool(cursor.rowcount)


def freeze_rival_roles(store, account, payload, excluded, history, slates, weights, captured):
    """Cover rostered rivals for pundit checks without adding them to pickup searches.

    Reuse the unchanged role estimator and pregame freeze. No extra network reads;
    only captures made before a take can label it stat-checked.
    """
    count = 0
    for team in payload.get('teams', []):
        for entry in team.get('roster', {}).get('entries', []):
            pl = entry.get('playerPoolEntry', {}).get('player', {})
            pid = pl.get('id')
            if not pid or pid in excluded:
                continue
            games = [g for g in history.get(pid, []) if not g.get('dnp') and not g.get('unreadable')]
            prediction = estimate(pl, account['season'], games[-WINDOW:], weights)
            if prediction is None:
                continue
            card = {**player_card(entry, account['season']), 'availability': 'ONTEAM'}
            upcoming = [slate['games'][card['team']] for slate in slates
                        if card['team'] in slate['games'] and utc(slate['games'][card['team']]['start']) > captured]
            if upcoming:
                count += freeze(store, account, card, min(upcoming, key=lambda g: g['start']),
                                {**prediction, 'scoring': weights}, captured)
    return count


def collect(store, account, client, *, now=None, events_for_day=final_events,
            outcomes_for_game=fetch_outcomes, games_for_day=fetch_games, scoreboard=None):
    init(store)
    payload = client.get_league(["mSettings", "mTeam", "mRoster", "mDraftDetail"])
    weights = scoring_items(payload)
    if not weights:
        raise ValueError("Missing league scoring weights")
    period = payload["scoringPeriodId"]
    day = _period_date_map(payload).get(period)
    if day is None:
        first = (scoreboard or ScoreboardClient()).first_regular_season_date(*_scoreboard_window(account["season"]))
        if first is None:
            raise ValueError("Cannot verify scoring calendar")
        day = first+timedelta(days=period-payload.get("status", {}).get("firstScoringPeriod", 1))
    own = find_member_team(payload, account["swid"])
    pool, complete = available_players(client)
    events = events_for_day(account["season"], day)
    event_ids = {e["event_id"] for e in events}
    for event, tipoff in store.db.execute("SELECT DISTINCT event_id,tipoff FROM breakout_forecasts WHERE account_id=? AND season=? AND version=? AND actual IS NULL",
                                         (account["id"], account["season"], VERSION)):
        if event not in event_ids and utc(tipoff) < (now or datetime.now(timezone.utc))-timedelta(days=14):
            events.insert(0, {"event_id": event, "start": tipoff})
            event_ids.add(event)
    for raw, in store.db.execute("SELECT payload FROM breakout_decisions WHERE account_id=? AND season=? AND version=? AND actual_gain IS NULL AND invalidated IS NULL",
                                (account["id"], account["season"], VERSION)):
        decision = json.loads(raw)
        for e in decision["fit"]["changes"]["added"]+decision["fit"]["changes"]["lost"]:
            if e["event_id"] not in event_ids and utc(e["tipoff"]) < (now or datetime.now(timezone.utc))-timedelta(days=14):
                events.insert(0, {"event_id": e["event_id"], "start": e["tipoff"]})
                event_ids.add(e["event_id"])
    coverage = observe(store, account, events, now, outcomes_for_game)
    slates = [{"date": (day+timedelta(days=i)).isoformat(), "games": games_for_day(day+timedelta(days=i))}
              for i in range(8)]
    captured = now or datetime.now(timezone.utc)
    history = {}
    for pid, raw in store.db.execute("SELECT player_id,payload FROM breakout_games WHERE account_id=? AND season=? ORDER BY json_extract(payload,'$.tipoff')",
                                     (account["id"], account["season"])):
        g = json.loads(raw)
        if captured-timedelta(days=14) <= utc(g["tipoff"]) < captured and utc(g["observed_at"]) <= captured:
            history.setdefault(pid, []).append(g)
    owned = {e["playerId"]: e for e in own.get("roster", {}).get("entries", [])}
    entries = {e["id"]: e for e in pool if e.get("onTeamId") == 0}
    entries.update(owned)
    protected = protected_ids(get_policy(store))
    roster = [{**player_card(e, account["season"]), "protected": e["playerId"] in protected}
              for e in owned.values()]
    shrink = fit_shrink(store.db, account['id'], account['season'], as_of=captured.isoformat())
    saved = store.get_preference(f"simulation:{account['id']}", {})
    through = saved.get('through') if saved.get('matchup_id') == payload.get('status', {}).get('currentMatchupPeriod') else None
    observed_history = analytics_context.season_history(store, account, captured)
    cached_schedule = analytics_context.cached_schedule(store, account["season"])
    role_cards = []
    rows, missing, trend_players = [], 0, []
    for pid, entry in entries.items():
        pl = entry.get("player", entry.get("playerPoolEntry", {}).get("player", {}))
        if not pl.get("proTeamId"):
            continue
        games = history.get(pid, [])[-WINDOW:]
        prediction = estimate(pl, account["season"], games, weights)
        if prediction is None:
            missing += 1
            continue
        card = player_card(entry, account["season"])
        card["protected"] = pid in owned and pid in protected
        card["availability"] = "Our roster" if pid in owned else entry["status"]
        candidate_fit = fit(roster, card, slates[1:], payload, captured, shrink=shrink["factor"]) if pid not in owned else None
        if prediction["watch"] and (card["injury"] != "ACTIVE" or
                pid not in owned and (card["availability"] != "FREEAGENT" or "gain" not in candidate_fit)):
            prediction = {**prediction, "watch": False, "evidence_label": "Role signal · review required"}
        prediction = {**prediction, "fit": candidate_fit, "fit_window": [s["date"] for s in slates[1:]]}
        upcoming = [{**s["games"][card["team"]], "day": s["date"]} for s in slates
                    if card["team"] in s["games"] and utc(s["games"][card["team"]]["start"]) > captured]
        next_game = min(upcoming, key=lambda g: g["start"]) if upcoming else None
        row = {"id": pid, "name": card["name"], "availability": card["availability"], "injury": card["injury"],
               **prediction,
               **decision_policy.classify({**card, **prediction,
                   **decision_policy.last_season_role(pl, account['season']),
                   'observed_games': len(history.get(pid, [])),
                   'acquired': roster_acquisition(entry, own['id'], (payload.get('draftDetail') or {}).get('picks', [])),
                   'patient_hold': decision_policy.patient_hold(entry, own['id'], payload,
                       {'private_ppg': prediction['opportunity'], 'public_ppg': prediction['baseline'],
                        'observed_games': len(history.get(pid, []))}),
                   'projected_fga': next((s.get('averageStats', {}).get('14') for s in pl.get('stats', [])
                       if s.get('seasonId') == account['season'] and s.get('statSourceId') == 1
                       and s.get('statSplitTypeId') == 0), None),
                   'recent_fga': sum(g['fga'] for g in games)/len(games) if games else None},
                   owned=pid in owned, format_=decision_policy.league_format(payload)),
               "next_game": next_game, "scoring": weights,
               "games": [{**g, "fantasy_points": actual_points(g, weights)} for g in games]}
        if next_game:
            freeze(store, account, card, next_game, {**prediction, "scoring": weights}, captured)
            trend_players.append((pl, next_game, "ONTEAM" if pid in owned else entry.get("status"), pid in owned))
        row.update(analytics_context.player_context(card, slates, captured, through, observed_history.get(pid, []), cached_schedule))
        role_cards.append({**card, **prediction, 'recent_minutes': prediction.get('recent_minutes'),
                           'projected_minutes': prediction.get('projected_minutes')})
        rows.append(row)
    freeze_rival_roles(store, account, payload, set(entries), history, slates, weights, captured)
    minutes_trend.collect(store, account, trend_players, captured, weights)
    # Annotate role security without changing the established research tiers or ranking.
    teammates = [player_card(e, account['season']) for team in payload.get('teams', [])
                 for e in team.get('roster', {}).get('entries', [])]
    for row, card in zip(rows, role_cards):
        row['injury_opening'] = sorted(set(decision_policy.injury_openings(card, role_cards+teammates)))
    rows.sort(key=lambda r: (not r["watch"], -r["uplift"], -r["baseline"], r["id"]))
    selected = [r for r in rows if r["availability"] != "Our roster"][:40]+[r for r in rows if r["availability"] == "Our roster"]
    with store.db:
        for pid, event, raw in store.db.execute("SELECT player_id,event_id,payload FROM breakout_forecasts WHERE account_id=? AND season=? AND version=? AND actual IS NULL",
                                               (account["id"], account["season"], VERSION)).fetchall():
            result = store.db.execute("SELECT payload FROM breakout_games WHERE account_id=? AND season=? AND player_id=? AND event_id=?",
                                      (account["id"], account["season"], pid, event)).fetchone()
            if result:
                game, frozen = json.loads(result[0]), json.loads(raw)
                if utc(game["tipoff"]) >= captured or utc(game["observed_at"]) > captured:
                    continue
                actual = actual_points(game, frozen["scoring"])
                if actual is not None:
                    store.db.execute("UPDATE breakout_forecasts SET actual=?,settled_at=? WHERE account_id=? AND season=? AND player_id=? AND event_id=? AND version=? AND actual IS NULL",
                                     (round(actual, 2), captured.isoformat(), account["id"], account["season"], pid, event, VERSION))
        for pid, event, raw in store.db.execute("SELECT player_id,event_id,payload FROM breakout_decisions WHERE account_id=? AND season=? AND version=? AND actual_gain IS NULL AND invalidated IS NULL",
                                               (account["id"], account["season"], VERSION)).fetchall():
            decision = json.loads(raw); scenario = decision["fit"]
            window_end = datetime.fromisoformat(decision["fit_window"][-1]).replace(tzinfo=ET)+timedelta(days=1)
            if captured < window_end and any(i not in owned or owned[i]["lineupSlotId"] != 13
                                             or owned[i]["playerPoolEntry"]["player"].get("injuryStatus") not in {"OUT", "INJURY_RESERVE"}
                                             for i in scenario["ir_condition_ids"]):
                store.db.execute("UPDATE breakout_decisions SET invalidated=? WHERE account_id=? AND season=? AND player_id=? AND event_id=? AND version=?",
                                 ("IR condition changed; this frozen scenario is no longer roster-legal.", account["id"], account["season"], pid, event, VERSION))
                continue
            totals = {"added": [], "lost": []}
            for kind in totals:
                for e in scenario["changes"][kind]:
                    found = store.db.execute("SELECT payload FROM breakout_games WHERE account_id=? AND season=? AND player_id=? AND event_id=?",
                                             (account["id"], account["season"], e["player_id"], e["event_id"])).fetchone()
                    g = json.loads(found[0]) if found else None
                    totals[kind].append(actual_points(g, decision["scoring"]) if g and utc(g["tipoff"]) < captured
                                        and utc(g["observed_at"]) <= captured else None)
            if all(v is not None for values in totals.values() for v in values):
                gain = round(sum(totals["added"])-sum(totals["lost"]), 2)
                store.db.execute("UPDATE breakout_decisions SET actual_gain=?,settled_at=? WHERE account_id=? AND season=? AND player_id=? AND event_id=? AND version=?",
                                 (gain, captured.isoformat(), account["id"], account["season"], pid, event, VERSION))
    from .radar import acquisition_rules
    result = {"model": model_metadata(shrink), "role_model_version": VERSION,
              "league_settings": analytics_context.league_settings(payload, cached_schedule),
              "roster_deadline": analytics_context.deadline(payload, slates, captured),
              "rules": acquisition_rules(store, account, payload, own),
              "version": VERSION, "as_of": captured.isoformat(), "read_only": True, "error": None,
              "rows": selected, "coverage": {**coverage, "available": len(pool), "pool_complete": complete,
              "modeled": len(rows), "missing_projections": missing, "with_history": sum(r["recent_games"] > 0 for r in rows),
              "watches": sum(r["watch"] for r in rows)}, "watch_uplift": WATCH_UPLIFT,
              "fit_window": [s["date"] for s in slates[1:]]}
    store.set_preference(key(account), result)
    return result


def report(store, account=None):
    init(store)
    if account is None:
        accounts = store.db.execute("SELECT id,season FROM accounts").fetchall()
        if len(accounts) != 1:
            return {"error": "One connected account is required.", "rows": [], "read_only": True}
        account = {"id": accounts[0][0], "season": accounts[0][1]}
    result = store.get_preference(key(account), {})
    forecasts = [{**json.loads(raw), "actual": actual, "settled_at": settled}
                 for raw, actual, settled in store.db.execute("SELECT payload,actual,settled_at FROM breakout_forecasts WHERE account_id=? AND season=? AND version=? ORDER BY tipoff DESC,player_id",
                                                             (account["id"], account["season"], VERSION))]
    paired = [f for f in forecasts if f["actual"] is not None]
    watches = [f for f in paired if f["watch"]]
    def error(field, sample=paired):
        return round(sum(abs(f[field]-f["actual"]) for f in sample)/len(sample), 2) if sample else None
    decisions = [{**json.loads(raw), "actual_gain": actual, "invalidated": invalidated}
                 for raw, actual, invalidated in store.db.execute("SELECT payload,actual_gain,invalidated FROM breakout_decisions WHERE account_id=? AND season=? AND version=? ORDER BY rowid DESC",
                                                                  (account["id"], account["season"], VERSION))]
    scored_decisions = [d for d in decisions if d["actual_gain"] is not None and not d["invalidated"]]
    return {**result, "rows": result.get("rows", []), "read_only": True, "decisions": decisions[:20],
            "decision_metrics": {"frozen": len(decisions), "paired": len(scored_decisions),
            "invalidated": sum(bool(d["invalidated"]) for d in decisions),
            "mean_shadow_gain": round(sum(d["actual_gain"] for d in scored_decisions)/len(scored_decisions), 2) if scored_decisions else None},
            "forecasts": forecasts[:40], "metrics": {"frozen": len(forecasts), "paired": len(paired),
            "watch_paired": len(watches), "baseline_mae": error("baseline"),
            "minutes_mae": error("minutes_only"), "opportunity_mae": error("opportunity"),
            "watch_baseline_mae": error("baseline", watches), "watch_model_mae": error("opportunity", watches),
            "overdue": sum(f["actual"] is None and utc(f["tipoff"]) < datetime.now(timezone.utc)-timedelta(days=1)
                           for f in forecasts)}}


@jobs.tracked('breakouts')
def run_once():
    store = SQLiteStore()
    try:
        account = store.get_account()
        client = EspnClient(account["espn_s2"], account["swid"], account["league_id"], account["season"])
        collect(store, account, client)
        return report(store, account)
    finally:
        store.close()


def worker():
    while True:
        try:
            run_once()
        except (EspnError, InvalidToken, OSError, ValueError, KeyError, TypeError):
            store = SQLiteStore()
            try:
                for aid, season in store.db.execute("SELECT id,season FROM accounts"):
                    account = {"id": aid, "season": season}
                    store.set_preference(key(account), {**store.get_preference(key(account), {}),
                        "error": "Opportunity scan could not refresh. Retained signals are stale; check ESPN login/data."})
            finally:
                store.close()
        from .read_cadence import refresh_seconds
        delay = jittered(refresh_seconds())
        jobs.next_run('breakouts',delay)
        time.sleep(delay)
