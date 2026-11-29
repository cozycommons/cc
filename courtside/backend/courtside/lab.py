"""Prospective experiment: frozen ESPN baseline versus a fixed minutes adjustment."""
from . import jobs
import json
import math
import time
from datetime import date, datetime, timedelta, timezone

from cryptography.fernet import InvalidToken
from espn.pacing import jittered
from espn.espn_client import EspnClient, EspnError
from espn.lineup import OUT_STATUSES, STARTING_SLOT_IDS, _applied_total, _period_date_map, _scoreboard_window, find_member_team, scoring_items
from espn.scoreboard import ScoreboardClient
from .storage import SQLiteStore
from .today import fetch_games
from .outcomes import fetch_outcomes
from .role_watch import (PLAYER_ID, VERSION as ROLE_VERSION, estimate_role, history, init_role,
                         projected_role, record_game, refresh_role, role_report)

VERSION = "minutes-v1"
PRIOR_GAMES = 3  # Fixed before observing results; changing this requires a new version.


def utc(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(timezone.utc)


def estimate(player, season):
    splits = [s for s in player.get("stats", []) if s.get("seasonId") == season]
    projected = next((s for s in splits if s.get("statSourceId") == 1 and s.get("statSplitTypeId") == 0), {})
    baseline = projected.get("appliedAverage")
    minutes = projected.get("averageStats", {}).get("28")
    if not isinstance(baseline, (int, float)) or not math.isfinite(baseline):
        return None
    recent = next((s for s in splits if s.get("statSourceId") == 0 and s.get("statSplitTypeId") == 2), {})
    games = recent.get("stats", {}).get("42", 0)
    recent_minutes = recent.get("averageStats", {}).get("28")
    signal = bool(games > 0 and isinstance(recent_minutes, (int, float)) and
                  math.isfinite(recent_minutes) and isinstance(minutes, (int, float)) and 0 < minutes <= 48)
    adjusted_minutes = min(48, (PRIOR_GAMES * minutes + games * recent_minutes) / (PRIOR_GAMES + games)) if signal else minutes
    opportunity = baseline * adjusted_minutes / minutes if signal else baseline
    return {"baseline": round(baseline, 2), "opportunity": round(opportunity, 2),
            "projected_minutes": minutes, "adjusted_minutes": adjusted_minutes,
            "recent_games": games, "recent_minutes": recent_minutes, "signal": signal}


def init_lab(store):
    with store.db:
        store.db.execute("BEGIN IMMEDIATE")
        store.db.execute("""CREATE TABLE IF NOT EXISTS lab_forecasts (
            account_id TEXT, season INTEGER, period INTEGER, player_id INTEGER, version TEXT,
            day TEXT NOT NULL, tipoff TEXT NOT NULL, payload TEXT NOT NULL,
            actual REAL, settled_at TEXT, outcome_source TEXT, played INTEGER, minutes REAL,
            PRIMARY KEY(account_id,season,period,player_id,version))""")
        columns = {c[1] for c in store.db.execute("PRAGMA table_info(lab_forecasts)")}
        for column, kind in (("outcome_source", "TEXT"), ("played", "INTEGER"), ("minutes", "REAL")):
            if column not in columns:
                store.db.execute(f"ALTER TABLE lab_forecasts ADD COLUMN {column} {kind}")
    init_role(store)


def freeze(store, account, period, day, player, game, team, ours, slot, now, scoring, *, version=VERSION, prediction=None):
    tipoff = utc(game["start"])
    prediction = prediction if prediction is not None else estimate(player, account["season"])
    if prediction is None or game.get("state") != "pre" or not 0 < (tipoff-now).total_seconds() <= 86400:
        return False
    row = {**prediction, "player_id": player["id"], "name": player["fullName"], "team": team,
           "ours": ours, "pro_team_id": player["proTeamId"], "day": day.isoformat(),
           "tipoff": tipoff.isoformat(), "captured_at": now.isoformat(), "version": version,
           "starter_at_capture": slot in STARTING_SLOT_IDS, "injury_at_capture": player.get("injuryStatus"),
           "scoring": scoring}
    from .learned import version as parameter_version
    row['parameter_version'] = parameter_version()
    cursor = store.db.execute("INSERT OR IGNORE INTO lab_forecasts(account_id,season,period,player_id,version,day,tipoff,payload) VALUES(?,?,?,?,?,?,?,?)",
                              (account["id"], account["season"], period, player["id"], version,
                               row["day"], row["tipoff"], json.dumps(row)))
    store.db.commit()
    if version == VERSION:
        from . import player_clusters, learned
        try:
            learned.capture_game(store, account, period, day, player, game, team, ours, slot, now, scoring, prediction)
        except Exception:
            try:
                store.set_preference('learned_capture_status', {'error': 'Shadow capture skipped', 'at': now.isoformat()})
            except Exception:
                pass
        try:
            player_clusters.capture(store, account, period, day, player, game, team, ours,
                                    slot, now, scoring, prediction)
            if store.get_preference('player_cluster_status', {}).get('error'):
                store.set_preference('player_cluster_status', {'error': None, 'at': now.isoformat()})
        except Exception:
            # Private diagnostic writes must also be unable to stop the live collector.
            try:
                store.set_preference('player_cluster_status', {'error': 'Shadow capture skipped',
                                                              'at': now.isoformat()})
            except Exception:
                pass
    return bool(cursor.rowcount)


def entries(payload):
    return [e for t in payload.get("teams", []) for e in t.get("roster", {}).get("entries", [])]


def settle(store, account, period, payload, games, now, *, outcomes_for_game=fetch_outcomes):
    players = {e["playerId"]: e.get("playerPoolEntry", {}).get("player", {}) for e in entries(payload)}
    rows = store.db.execute("SELECT player_id,version,payload FROM lab_forecasts WHERE account_id=? AND season=? AND period=? AND actual IS NULL AND version NOT LIKE 'opportunity-%'",
                            (account["id"], account["season"], period)).fetchall()
    boxscores = {}
    for pid, version, raw in rows:
        saved = json.loads(raw)
        game = games.get(saved["pro_team_id"], {})
        if game.get("state") != "post":
            continue
        daily = [s for s in players.get(pid, {}).get("stats", []) if s.get("seasonId") == account["season"]
                 and s.get("statSourceId") == 0 and s.get("scoringPeriodId") == period
                 and s.get("statSplitTypeId") == 5 and (s.get("stats") or s.get("appliedTotal") is not None)]
        actual, source, played, minutes = None, None, None, None
        if daily:
            actual = sum(_applied_total(s, saved["scoring"]) for s in daily)
            source = "espn_league"
        elif game.get("event_id"):
            event = game["event_id"]
            if event not in boxscores:
                boxscores[event] = outcomes_for_game(event)
            result = boxscores[event].get(pid)
            if result and result["dnp"]:
                actual, source, played, minutes = 0, "confirmed_dnp", 0, 0
            elif result and not result.get("unreadable") and all(i["stat_id"] in result["stats"] for i in saved["scoring"]):
                actual = sum(result["stats"][i["stat_id"]] * i["points"] for i in saved["scoring"])
                source, played, minutes = "public_boxscore", 1, result.get("minutes")
        if actual is not None:
            store.db.execute("UPDATE lab_forecasts SET actual=?,settled_at=?,outcome_source=?,played=?,minutes=? WHERE account_id=? AND season=? AND period=? AND player_id=? AND version=? AND actual IS NULL",
                             (round(actual, 2), now.isoformat(), source, played, minutes, account["id"], account["season"], period, pid, version))
    store.db.commit()


def matchup_teams(payload, ours, target, current):
    matchup = payload.get("status", {}).get("currentMatchupPeriod")
    if target != current:
        periods = payload.get("settings", {}).get("scheduleSettings", {}).get("matchupPeriods", {})
        mapped = {p: int(m) for m, days in periods.items() for p in days}
        if mapped.get(current) != matchup:
            return {ours}  # Do not guess the next opponent when calendar metadata disagrees.
        matchup = mapped.get(target)
    match = next((m for m in payload.get("schedule", []) if m.get("matchupPeriodId") == matchup and
                  any(m.get(s, {}).get("teamId") == ours for s in ("home", "away"))), {})
    return {ours} | {match[s]["teamId"] for s in ("home", "away") if s in match}


def collect(store, account, client, *, now=None, games_for_day=fetch_games, scoreboard=None, outcomes_for_game=fetch_outcomes):
    from . import minutes_trend, opportunity
    init_lab(store)
    boxes = {}
    def cached_outcomes(event):
        if event not in boxes:
            try:
                boxes[event] = (outcomes_for_game(event), None)
            except (OSError, ValueError, KeyError, TypeError) as error:
                boxes[event] = (None, error)
        result, error = boxes[event]
        if error:
            raise error
        return result
    base = client.get_league(["mSettings", "mTeam", "mRoster", "mMatchupScore", "mScoreboard"])
    weights = scoring_items(base)
    if not weights:
        raise ValueError("Missing league scoring weights")
    period = base["scoringPeriodId"]
    day = _period_date_map(base).get(period)
    if day is None:
        start, end = _scoreboard_window(account["season"])
        first = (scoreboard or ScoreboardClient()).first_regular_season_date(start, end)
        if first is None:
            raise ValueError("No scoring calendar")
        day = first + timedelta(days=period-base.get("status", {}).get("firstScoringPeriod", 1))
    our_team = find_member_team(base, account["swid"])
    ours = our_team["id"]
    role_player = next((e.get("playerPoolEntry",{}).get("player") for e in our_team.get("roster",{}).get("entries",[])
                        if e.get("playerId") == PLAYER_ID), None)
    role_key = f"role_context:{account['id']}:{account['season']}"
    role_ready = False
    if role_player:
        try:
            refresh_role(store,account,role_player,weights,day,now or datetime.now(timezone.utc))
            role_ready = True
        except (EspnError,OSError,ValueError,KeyError,TypeError):
            store.set_preference(role_key,{**store.get_preference(role_key,{}),"error":"Role history could not refresh; no new role forecasts will be frozen."})
    targets = {period: day, period+1: day+timedelta(days=1)}
    ordinary_targets = set(targets)
    for p, d, version, source in store.db.execute("SELECT DISTINCT period,day,version,outcome_source FROM lab_forecasts WHERE account_id=? AND season=? AND actual IS NULL AND day>=?",
                                                   (account["id"], account["season"], (day-timedelta(days=7)).isoformat())):
        shadow = version.startswith('opportunity-')
        if source is None or not shadow:
            targets[p] = date.fromisoformat(d)
            if not shadow:
                ordinary_targets.add(p)
    next_game = None
    for target, target_day in sorted(targets.items()):
        teams = matchup_teams(base, ours, target, period)
        try:
            payload = base if target == period else client.get_league(["mSettings", "mTeam", "mRoster"], scoring_period_id=target)
            if payload.get("scoringPeriodId") != target:
                raise ValueError("Scoring-period response mismatch")
            games = games_for_day(target_day)
        except (EspnError, OSError, ValueError, KeyError, TypeError):
            if target in ordinary_targets:
                raise
            continue
        captured_at = now or datetime.now(timezone.utc)  # After all network reads, not request start.
        role_game = games.get(role_player.get("proTeamId")) if role_player and target in ordinary_targets else None
        if role_game:
            if role_game.get("state") == "pre" and utc(role_game["start"]) > captured_at:
                if next_game is None or utc(role_game["start"]) < utc(next_game["start"]):
                    next_game = {**role_game,"day":target_day.isoformat()}
            if role_ready and role_game.get("state") == "post":
                try:
                    record_game(store,account,role_game,now)
                except (EspnError,OSError,ValueError,KeyError,TypeError):
                    role_ready = False
                    store.set_preference(role_key,{**store.get_preference(role_key,{}),"error":"Final role box score unavailable; role forecasts paused."})
        for team in payload.get("teams", []):
            if team["id"] not in teams or target < period:
                continue
            for entry in team.get("roster", {}).get("entries", []):
                player = entry.get("playerPoolEntry", {}).get("player", {})
                game = games.get(player.get("proTeamId"))
                if game and player.get("injuryStatus") not in OUT_STATUSES:
                    freeze(store, account, target, target_day, player, game, team.get("name"),
                           team["id"] == ours, entry.get("lineupSlotId"), captured_at, weights)
                    if role_ready and player.get("id") == PLAYER_ID:
                        sample = [g for g in history(store,account) if utc(g["observed_at"]) <= captured_at and utc(g["tipoff"]) < captured_at]
                        prediction = estimate_role(projected_role(player,account["season"]),sample,weights)
                        if prediction is not None:
                            freeze(store,account,target,target_day,player,game,team.get("name"),team["id"]==ours,
                                   entry.get("lineupSlotId"),captured_at,weights,version=ROLE_VERSION,prediction=prediction)
        if target in ordinary_targets:
            settle(store, account, target, payload, games, captured_at, outcomes_for_game=cached_outcomes)
        opportunity.collect(store, account, ours, target, target_day, payload, games, captured_at, weights,
                            live=target >= period, games_for_day=games_for_day, outcomes_for_game=cached_outcomes,
                            clock=(lambda: datetime.now(timezone.utc)) if now is None else None)
        if target >= period:
            minutes_trend.collect(store, account, [(e.get('playerPoolEntry', {}).get('player', {}),
                                                    games.get(e.get('playerPoolEntry', {}).get('player', {}).get('proTeamId')),
                                                    'ONTEAM', team['id'] == ours)
                                                   for team in payload.get('teams', [])
                                                   for e in team.get('roster', {}).get('entries', [])],
                                  captured_at, weights)
    if role_player:
        store.set_preference(role_key,{**store.get_preference(role_key,{}),"next_game":next_game})


def report(store, account=None):
    init_lab(store)
    if account is None:
        accounts = store.db.execute("SELECT id,season FROM accounts").fetchall()
        account = {"id": accounts[0][0], "season": accounts[0][1]} if len(accounts) == 1 else {"id": None, "season": None}
    def rows_for(version):
        return [{**json.loads(raw),"actual":actual,"settled_at":settled,"outcome_source":source}
                for raw,actual,settled,source in store.db.execute(
                    "SELECT payload,actual,settled_at,outcome_source FROM lab_forecasts WHERE version=? AND account_id=? AND season=? ORDER BY tipoff DESC,player_id LIMIT 200",
                    (version,account["id"],account["season"]))]
    rows = rows_for(VERSION)
    role = role_report(store,account)
    role["forecasts"] = rows_for(ROLE_VERSION)
    role["metrics"] = metrics(role["forecasts"])
    # Shared live roster context is captured by Radar; the research preview remains role-v1.
    from . import radar
    roster_snapshot = store.get_preference(radar.key(account), {})
    role['player_context'] = next((p for p in roster_snapshot.get('roster_review', []) if p.get('id') == PLAYER_ID), None)
    role['roster_context_as_of'] = roster_snapshot.get('as_of')
    role['roster_deadline'] = roster_snapshot.get('roster_deadline')
    role['rules'] = roster_snapshot.get('rules')
    role['swap_model'] = roster_snapshot.get('model')
    role['preview_basis'] = 'Role research estimate; not a health-adjusted swap gain'
    role["metrics"]["minutes_only_mae"] = mae("minutes_only",[r for r in role["forecasts"] if r["actual"] is not None])
    return {"version": VERSION, "prior_games": PRIOR_GAMES, "rows": rows,
            "status": store.get_preference("lab_status", {}),"metrics":metrics(rows),"role_watch":role}


def mae(key, sample):
    return round(sum(abs(r[key]-r["actual"]) for r in sample)/len(sample),2) if sample else None


def metrics(rows):
    paired = [r for r in rows if r["actual"] is not None]
    signal = [r for r in paired if r["signal"]]
    return {"paired":len(paired),"signal_games":len(signal),"baseline_mae":mae("baseline",paired),
            "opportunity_mae":mae("opportunity",paired),"signal_baseline_mae":mae("baseline",signal),
            "signal_opportunity_mae":mae("opportunity",signal)}


@jobs.tracked('lab')
def run_once():
    store = SQLiteStore()
    try:
        account = store.get_account()
        client = EspnClient(account["espn_s2"], account["swid"], account["league_id"], account["season"])
        collect(store, account, client)
        store.set_preference("lab_status", {"last_success": datetime.now(timezone.utc).isoformat(), "error": None})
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
                store.set_preference("lab_status", {**store.get_preference("lab_status", {}),
                                     "error": "Collector could not refresh. Check ESPN login/data; existing forecasts are preserved."})
            finally:
                store.close()
        from .read_cadence import refresh_seconds
        delay = jittered(refresh_seconds())
        jobs.next_run('lab',delay)
        time.sleep(delay)
