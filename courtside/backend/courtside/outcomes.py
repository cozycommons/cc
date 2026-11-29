"""Public final box scores: independent of fantasy roster membership."""
from espn.reads import public_json

STAT_LABELS = {0: "PTS", 1: "BLK", 2: "STL", 3: "AST", 6: "REB", 11: "TO"}


class Outcomes(dict):
    complete = False


def parse_outcomes(payload):
    if not any(c.get("status", {}).get("type", {}).get("completed") is True
               for c in payload.get("header", {}).get("competitions", [])):
        return {}
    teams = payload.get("boxscore", {}).get("players", [])
    outcomes = Outcomes()
    outcomes.complete = len(teams) == 2 and all(
        any(group.get("athletes") for group in team.get("statistics", [])) for team in teams)
    for team in teams:
        for group in team.get("statistics", []):
            for row in group.get("athletes", []):
                pid = int(row["athlete"]["id"])
                # NBA starting five; None when the box omits the flag.
                starter = row["starter"] if isinstance(row.get("starter"), bool) else None
                if row.get("didNotPlay") is True:
                    outcomes[pid] = {"stats": {}, "dnp": True, "minutes": 0, "fga": 0, "three_pa": 0, "fta": 0,
                                     "starter": starter}
                    continue
                # Preserve identity even when the stats cannot be parsed; absence has meaning to the shadow.
                outcomes[pid] = {"stats": {}, "dnp": False, "minutes": None, "unreadable": True, "starter": starter}
                labels, values = group.get("labels", []), row.get("stats", [])
                if not labels or len(labels) != len(values):
                    continue
                raw = dict(zip(labels, values))
                try:
                    stats = {sid: float(raw[label]) for sid, label in STAT_LABELS.items()}
                    for label, made, attempted in [("FG", 13, 14), ("FT", 15, 16)]:
                        hits, shots = map(float, raw[label].split("-"))
                        stats[made], stats[attempted] = hits, shots
                    stats[17], three_pa = map(float, raw["3PT"].split("-"))
                except (KeyError, ValueError, TypeError):
                    continue
                try:
                    parts = str(raw["MIN"]).split(":")
                    minutes = float(parts[0]) + (float(parts[1])/60 if len(parts) == 2 else 0)
                except (KeyError, ValueError):
                    minutes = None
                outcomes[pid] = {"stats": stats, "dnp": False, "minutes": minutes,
                                 "fga": stats[14], "three_pa": three_pa, "fta": stats[16], "starter": starter}
    return outcomes


def fetch_outcomes(event_id):
    payload = public_json(
        "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/summary?event=" + str(int(event_id)),
        timeout=15)
    return parse_outcomes(payload)
