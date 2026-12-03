"""McCain's shot opportunities, kept separate from the minutes-only experiment."""
import json
import math
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from espn.reads import public_json
from espn.scoreboard import SCOREBOARD_URL
from .outcomes import fetch_outcomes

PLAYER_ID = 4683778
VERSION = "mccain-role-v1"
PRIOR = 3
WINDOW = 3


def init_role(store):
    store.db.execute("""CREATE TABLE IF NOT EXISTS role_games (
        account_id TEXT, season INTEGER, player_id INTEGER, event_id TEXT, payload TEXT NOT NULL,
        PRIMARY KEY(account_id,season,player_id,event_id))""")
    store.db.commit()


def projected_role(player, season):
    split = next((s for s in player.get("stats", []) if s.get("seasonId") == season and
                  s.get("statSourceId") == 1 and s.get("statSplitTypeId") == 0), {})
    avg = split.get("averageStats", {})
    try:
        minutes, fga, fgm, threes, three_pct, fta, ftm = (float(avg[k]) for k in ("28","14","13","17","21","16","15"))
        three_pa = threes / three_pct
        two_pct = (fgm-threes) / (fga-three_pa)
        ft_pct = ftm/fta if fta else 0
        baseline = float(split["appliedAverage"])
    except (KeyError, TypeError, ValueError, ZeroDivisionError):
        return None
    if not all(math.isfinite(v) for v in (minutes,fga,three_pa,fta,baseline,two_pct,three_pct,ft_pct)):
        return None
    if not (0 < minutes <= 48 and 0 <= three_pa <= fga and fta >= 0 and
            all(0 <= p <= 1 for p in (two_pct,three_pct,ft_pct))):
        return None
    return {"minutes": minutes, "fga": fga, "three_pa": three_pa, "fta": fta,
            "two_pct": two_pct, "three_pct": three_pct, "ft_pct": ft_pct, "baseline": baseline}


def score(stats, scoring):
    return sum(stats.get(i["stat_id"], 0)*i["points"] for i in scoring)


def shot_points(two_pa, three_pa, fta, prior, scoring):
    twos, threes, free = two_pa*prior["two_pct"], three_pa*prior["three_pct"], fta*prior["ft_pct"]
    return score({0:2*twos+3*threes+free, 13:twos+threes, 14:two_pa+three_pa,
                  15:free, 16:fta, 17:threes}, scoring)


def estimate_role(prior, history, scoring):
    sample = history[-WINDOW:]
    if not prior or not sample:
        return None
    games = len(sample)
    total_minutes = sum(g["minutes"] for g in sample)
    minutes = (PRIOR*prior["minutes"]+total_minutes)/(PRIOR+games)
    minutes_only = prior["baseline"]*minutes/prior["minutes"]
    exposure = PRIOR*prior["minutes"]+total_minutes
    attempts = {key: (PRIOR*prior[key]+sum(g[key] for g in sample))/exposure*minutes
                for key in ("fga","three_pa","fta")}
    usual = {key:prior[key]*minutes/prior["minutes"] for key in attempts}
    delta = (shot_points(attempts["fga"]-attempts["three_pa"],attempts["three_pa"],attempts["fta"],prior,scoring)
             - shot_points(usual["fga"]-usual["three_pa"],usual["three_pa"],usual["fta"],prior,scoring))
    return {"baseline": round(prior["baseline"],2), "opportunity": round(minutes_only+delta,2),
            "minutes_only": round(minutes_only,2), "projected_minutes": prior["minutes"],
            "adjusted_minutes": minutes, "recent_games": games, "recent_minutes": total_minutes/games,
            "signal": True, "attempts": attempts, "efficiency": {k:prior[k] for k in ("two_pct","three_pct","ft_pct")},
            "input_events": [g["event_id"] for g in sample], "role_prior":prior,
            "prior_games": PRIOR, "window_games": WINDOW}


def history(store, account):
    return [json.loads(raw) for raw, in store.db.execute(
        "SELECT payload FROM role_games WHERE account_id=? AND season=? AND player_id=? ORDER BY json_extract(payload,'$.tipoff')",
        (account["id"],account["season"],PLAYER_ID))]


def record_game(store, account, game, now=None, *, outcomes=fetch_outcomes):
    if game.get("state") != "post" or not game.get("event_id"):
        return
    event = str(game["event_id"])
    if store.db.execute("SELECT 1 FROM role_games WHERE account_id=? AND season=? AND player_id=? AND event_id=?",
                        (account["id"],account["season"],PLAYER_ID,event)).fetchone():
        return
    result = outcomes(event).get(PLAYER_ID)
    if not result or not isinstance(result.get("minutes"), (int,float)):
        return
    values = [result.get(k) for k in ("minutes","fga","three_pa","fta")]
    if not all(isinstance(v,(int,float)) and math.isfinite(v) and v >= 0 for v in values) or result["three_pa"] > result["fga"]:
        return
    observed_at = now or datetime.now(timezone.utc)
    if datetime.fromisoformat(game["start"].replace("Z","+00:00")) >= observed_at:
        return
    row = {**result, "event_id": event, "tipoff": game["start"], "observed_at": observed_at.isoformat(), "source": "espn_public_final_boxscore"}
    store.db.execute("INSERT OR IGNORE INTO role_games VALUES(?,?,?,?,?)",
                     (account["id"],account["season"],PLAYER_ID,event,json.dumps(row)))
    store.db.commit()


def recent_events(team_id, season, day):
    start = max(date(season-1,10,1),day-timedelta(days=14))
    months = {(start.year,start.month),(day.year,day.month)}
    for year, month in sorted(months):
        payload = public_json(SCOREBOARD_URL+f"?dates={year:04d}{month:02d}&limit=1000", timeout=15)
        for event in payload.get("events",[]):
            moment = datetime.fromisoformat(event["date"].replace("Z","+00:00"))
            event_day = moment.astimezone(ZoneInfo("America/New_York")).date()
            ids = {int(t["id"]) for c in event.get("competitions",[]) for t in c.get("competitors",[])}
            if (start <= event_day <= day and team_id in ids and event.get("season",{}).get("type") == 2 and
                    event.get("status",{}).get("type",{}).get("completed") is True):
                yield {"event_id":event["id"],"start":event["date"],"state":"post"}


def refresh_role(store, account, player, scoring, day, now):
    init_role(store)
    key = f"role_context:{account['id']}:{account['season']}"
    context = store.get_preference(key,{})
    scan = context.get("last_history_scan")
    if not scan or (now-datetime.fromisoformat(scan)).total_seconds() >= 21600:
        for game in recent_events(player["proTeamId"],account["season"],day):
            record_game(store,account,game)
        context["last_history_scan"] = now.isoformat()
    context.update({"prior":projected_role(player,account["season"]),"scoring":scoring,
                    "updated_at":now.isoformat(),"error":None})
    store.set_preference(key,context)


def role_report(store, account):
    context = store.get_preference(f"role_context:{account['id']}:{account['season']}",{})
    games = history(store,account)
    scoring = context.get("scoring",[])
    prior = context.get("prior")
    for game in games:
        game["stats"] = {int(k):v for k,v in game["stats"].items()}
        game["fantasy_points"] = 0 if game["dnp"] else score(game["stats"],scoring) if scoring else None
        if prior and scoring:
            shooting = score({k:v for k,v in game["stats"].items() if k in {0,13,14,15,16,17}},scoring)
            game["fixed_efficiency_points"] = (game["fantasy_points"]-shooting +
                shot_points(game["fga"]-game["three_pa"],game["three_pa"],game["fta"],prior,scoring))
    return {"version":VERSION,"prior":prior,"games":games,"sample_games":min(WINDOW,len(games)),
            "preview":estimate_role(prior,games,scoring),"next_game":context.get("next_game"),
            "context_as_of":context.get("updated_at"),"error":context.get("error")}
