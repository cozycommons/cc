"""ESPN's own add/drop page for one swap, so a recommendation opens as the exact move to confirm.

ESPN's web app routes its add button to /basketball/rosterfix: `players` is the incoming player,
`outgoingPlayers` preselects the drop, `type` is `add` (free agent) or `claim` (waivers). Verified
against league 100001 on 2026-11-06: the page lists the add as incoming and the drop as
outgoing, and nothing submits until the owner taps Continue and confirms. The ESPN Fantasy iOS
app's universal links do not claim /rosterfix, so it opens on the web. A link authorizes nothing.

After the lock the same URL works for tomorrow: rosterfix.js sets the transaction's scoring period
from the league's `status.transactionScoringPeriod`, never from the query, and its confirmation adds
"Effective {date}" when that period is not the current one (ESPN bundle, read 2026-11-06).
"""
from urllib.parse import urlencode

ESPN_FANTASY = "https://fantasy.espn.com/basketball"


def add_url(league_id, season, team_id, add_id, drop_id=None, *, waivers=False):
    """The rosterfix URL for adding add_id (and dropping drop_id), or None without every id."""
    if not all(isinstance(v, int) and v > 0 for v in (league_id, season, team_id, add_id)):
        return None
    query = {"leagueId": league_id, "seasonId": season, "teamId": team_id, "players": add_id,
             "type": "claim" if waivers else "add"}
    if isinstance(drop_id, int) and drop_id > 0:
        query["outgoingPlayers"] = drop_id
    return f"{ESPN_FANTASY}/rosterfix?{urlencode(query)}"


def league(store):
    """League id and season of the one connected account; never reads the cookie column."""
    rows = store.db.execute("SELECT league_id,season FROM accounts").fetchall()
    return {"league_id": rows[0][0], "season": rows[0][1]} if len(rows) == 1 else None


def ids(store, radar):
    """{league_id, season, team_id} for /api/radar and the push: our team from radar's snapshot."""
    found = league(store)
    return {**found, "team_id": radar.get("our_team")} if found else None


def step_url(store, radar, step):
    """add_url for one step (add and drop dicts with ids), or None."""
    found = ids(store, radar)
    if not found or not step or not step.get("add"):
        return None
    return add_url(found["league_id"], found["season"], found["team_id"], step["add"].get("id"),
                   (step.get("drop") or {}).get("id"), waivers=step["add"].get("status") == "WAIVERS")
