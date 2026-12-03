"""One explicitly approved ESPN waiver claim (owner authorization 2026-11-06).

Owner CLI (`courtside waiver`) and explicit owner Python calls only. No server route, job,
autopilot module or public snapshot imports it; autopilot never files claims.

The wire shapes copy ESPN's own web app (fantasy.espn.com bundle, read 2026-11-06):
`addPlayers` builds a claim as `type: "WAIVER"`, `executionType: "EXECUTE"`, `bidAmount` (null
outside FAAB), `scoringPeriodId` = the league's `status.latestScoringPeriod`, an ADD item
`{playerId, type, toTeamId}` and an optional DROP item `{playerId, type, fromTeamId}`.
`cancelWaiverClaim` posts `type: "WAIVER"`, `executionType: "CANCEL"` and the claim's id as
`relatedTransactionId`, with no items. Both go to the same transactions endpoint as swaps.
Neither has been sent from Courtside yet; see docs/roster-swap.md#waiver-claims.
"""
from .lineup import find_member_team
from .roster_swap import SwapRefused, _allowance, _resolve, _roster, _same, transaction_lock
from datetime import datetime, timezone
import uuid

IR_SLOT = "13"


def _body(member_id, team_id, scoring_period_id, *, execution, items=(), related=None, bid=None):
    body = {"isLeagueManager": False, "teamId": team_id, "type": "WAIVER", "memberId": member_id,
            "scoringPeriodId": scoring_period_id, "executionType": execution}
    if items:
        body["items"] = list(items)
    if execution == "EXECUTE":
        body["bidAmount"] = bid  # ESPN's app sends null when the league has no acquisition budget.
    if related is not None:
        body["relatedTransactionId"] = related
    return body


def claim_body(member_id, team_id, scoring_period_id, add_id, drop_id=None):
    items = [{"playerId": add_id, "type": "ADD", "toTeamId": team_id}]
    if drop_id is not None:
        items.append({"playerId": drop_id, "type": "DROP", "fromTeamId": team_id})
    return _body(member_id, team_id, scoring_period_id, execution="EXECUTE", items=items)


def cancel_body(member_id, team_id, scoring_period_id, claim_id):
    return _body(member_id, team_id, scoring_period_id, execution="CANCEL", related=claim_id)


def _post(client, body, what):
    data = client._post(client.transactions_url(), body, what=what)
    if not isinstance(data, dict):
        from .espn_client import EspnError
        raise EspnError(f"{what}: unexpected response (expected object)")
    return data


def post_waiver_claim(client, member_id, team_id, scoring_period_id, add_id, drop_id=None):
    return _post(client, claim_body(member_id, team_id, scoring_period_id, add_id, drop_id), "ESPN waiver claim")


def post_waiver_cancel(client, member_id, team_id, scoring_period_id, claim_id):
    return _post(client, cancel_body(member_id, team_id, scoring_period_id, claim_id), "ESPN waiver cancel")


def pending_claims(league, team_id, names=None):
    """Our pending WAIVER transactions from mPendingTransactions; None when ESPN omitted the list."""
    rows = league.get("pendingTransactions")
    if not isinstance(rows, list):
        return None
    names = names or {}
    claims = []
    for row in rows:
        if not isinstance(row, dict) or row.get("type") != "WAIVER" or row.get("teamId") != team_id:
            continue
        items = row.get("items") or []
        side = lambda kind: next(({"id": i.get("playerId"), "name": names.get(i.get("playerId"))}
                                  for i in items if i.get("type") == kind), None)
        claims.append({"id": row.get("id"), "status": row.get("status"), "add": side("ADD"), "drop": side("DROP"),
                       "bid": row.get("bidAmount"), "process_date": row.get("processDate"),
                       "proposed_date": row.get("proposedDate")})
    return claims


def held_ids(store, policy):
    """Owner holds a claim may drop only with an explicit override: guarded holds and autopilot hold pins."""
    from courtside.roster_policy import guarded_ids
    from courtside import autopilot
    return guarded_ids(policy) | set(autopilot.config(store)["pins"]["hold"])


def _league(client):
    return client.get_league(["mTeam", "mRoster", "mSettings", "mPendingTransactions"]) or {}


def _names(client, league, team):
    names = {pid: name for member in league.get("teams", []) for pid, name in _roster(member).items()}
    return {**names, **_roster(team)}


def _claims(client, league, team):
    """pending_claims with names: rosters first, then one pool read for claimed waiver players."""
    names = _names(client, league, team)
    claims = pending_claims(league, team.get("id"), names)
    missing = sorted({c["add"]["id"] for c in claims or [] if c["add"] and c["add"]["name"] is None})
    if missing:
        names.update({p.get("id"): (p.get("player") or {}).get("fullName")
                      for p in client.get_available_players(limit=len(missing), ids=missing)})
        claims = pending_claims(league, team.get("id"), names)
    return claims


def _period(league):
    # ESPN's app files claims on status.latestScoringPeriod; fall back to the league's current period.
    status = league.get("status") or {}
    period = status.get("latestScoringPeriod") or league.get("scoringPeriodId") or status.get("currentScoringPeriod")
    if type(period) is not int:
        raise SwapRefused("ESPN did not return the current scoring period")
    return period


def plan_claim(client, account, policy, store, *, add, drop=None, allow_held_drop=False, allow_injured=False,
               allow_next_matchup=False, saved=None):
    league = _league(client)
    team = find_member_team(league, account["swid"])
    settings = (league.get("settings") or {}).get("acquisitionSettings") or {}
    if not str(settings.get("acquisitionType") or "").startswith("WAIVERS"):
        raise SwapRefused("this league does not run waivers")
    if settings.get("isUsingAcquisitionBudget"):
        raise SwapRefused("FAAB bids are unsupported; claim on ESPN")
    if team.get("isTransactionLocked"):
        raise SwapRefused("ESPN has our team transaction-locked")
    period = _period(league)
    roster = _roster(team)
    names = _names(client, league, team)
    claims = pending_claims(league, team.get("id"), names)
    if claims is None:
        raise SwapRefused("ESPN pending transactions unavailable; pending claims are unverified")

    drop_id = drop_name = None
    if drop is not None:
        drop_id, drop_name = _resolve(drop, roster.items(), "drop")
        from courtside.roster_policy import protected_ids
        if drop_id in protected_ids(policy):
            raise SwapRefused(f"{drop_name} is protected")
        if drop_id in held_ids(store, policy) and not allow_held_drop:
            raise SwapRefused(f"{drop_name} is an owner hold; dropping him needs --allow-held-drop")

    pool, offset = [], 0
    while True:  # Every page: a popularity-limited first page cannot prove uniqueness.
        page = client.get_available_players(limit=100, offset=offset)
        if not page:
            break
        if {p.get("id") for p in pool} & {p.get("id") for p in page}:
            raise SwapRefused("player lookup incomplete: repeated page or unstable ordering")
        pool.extend(page)
        offset += len(page)
        if offset >= 10000:
            raise SwapRefused("player lookup incomplete")
    candidates = {p.get("id"): (p.get("player") or {}).get("fullName") for p in pool}
    candidates.update(names)
    add_id, add_name = _resolve(add, candidates.items(), "add")
    if add_id in roster:
        raise SwapRefused(f"{add_name} is already on the roster")
    entry = {p.get("id"): p for p in client.get_available_players(limit=10, ids=[add_id])}.get(add_id)
    player = (entry or {}).get("player") or {}
    if not entry or entry.get("onTeamId"):
        raise SwapRefused(f"{add_name} is not on waivers")
    if entry.get("status") == "FREEAGENT":
        raise SwapRefused(f"{add_name} is a free agent; use courtside swap")
    if entry.get("status") != "WAIVERS":
        raise SwapRefused(f"{add_name} is not on waivers")
    if not _same(player.get("fullName"), add_name):
        raise SwapRefused(f"add id belongs to {player.get('fullName')}, not {add_name}")
    injury = player.get("injuryStatus") or ("INJURED" if player.get("injured") else "ACTIVE")
    injured = injury != "ACTIVE" or bool(player.get("injured"))
    if injured and not allow_injured:
        # An injured claim is a stash: it lands on the bench like any add.
        raise SwapRefused(f"{add_name} is listed {injury}; claiming him needs --allow-injured")
    names[add_id] = add_name
    for claim in claims:
        if claim["add"] and claim["add"]["id"] == add_id and (claim["drop"] or {}).get("id") == drop_id:
            raise SwapRefused(f"this exact claim is already pending ({claim['id']})")

    entries = (team.get("roster") or {}).get("entries") or []
    dropped = next((e for e in entries if e.get("playerId") == drop_id), {})
    if drop_id is None or str(dropped.get("lineupSlotId")) == IR_SLOT:
        counts = ((league.get("settings") or {}).get("rosterSettings") or {}).get("lineupSlotCounts") or {}
        capacity = sum(v for k, v in counts.items() if str(k) != IR_SLOT)
        if capacity <= sum(str(e.get("lineupSlotId")) != IR_SLOT for e in entries):
            raise SwapRefused("no verified open roster spot; name a --drop")
    allowance = _allowance(league, team, saved)
    used_up = allowance["verified"] and allowance["used"] >= allowance["cap"]
    if used_up and not allow_next_matchup:
        # Owner override (2026-11-15): a claim filed on a matchup's last day processes after ESPN's rollover.
        raise SwapRefused("matchup acquisition limit used up; a claim that processes in the next matchup "
                          "needs --next-matchup")
    from courtside.activity import waiver_clear
    return {"kind": "waiver_claim", "team_id": team.get("id"), "scoring_period_id": period,
            "add": {"id": add_id, "name": add_name, "clears_at": waiver_clear(entry.get("waiverProcessDate"), settings),
                    "waiver_process_date": entry.get("waiverProcessDate")},
            "drop": {"id": drop_id, "name": drop_name} if drop_id is not None else None,
            "held_drop_override": bool(allow_held_drop and drop_id in held_ids(store, policy)),
            "injured_add_override": injury if injured else None,
            "next_matchup_override": bool(used_up),
            "our_priority": team.get("waiverRank") if type(team.get("waiverRank")) is int else None,
            "waiver_rules": {k: settings.get(k) for k in ("acquisitionType", "waiverHours", "waiverProcessHour",
                                                         "waiverProcessDays")},
            "acquisitions": allowance, "pending_claims": claims}


def _fresh(client, fn):
    if hasattr(client, "fresh_reads") and not client.read_fresh:
        with client.fresh_reads():
            return fn()
    return fn()


def _saved(store, account):
    return store.get_preference(f"simulation:{account.get('id')}", {})


def _record(store, account, attempt, plan, status, espn_status=None, **extra):
    # Same append-only swap_events journal as swaps, so an unresolved claim halts autopilot too.
    store.append_swap({"attempt_id": attempt, "account_id": account.get("id"), "kind": plan["kind"],
                       "time": datetime.now(timezone.utc).isoformat(), "team_id": plan["team_id"],
                       "scoring_period_id": plan["scoring_period_id"], "add": plan.get("add"),
                       "drop": plan.get("drop"), "status": status, "espn_status": espn_status,
                       # Rolling waivers send a winning claimant to the back; the rank it spent is the claim's cost.
                       "our_priority": plan.get("our_priority"), **extra})


def claim(client, account, policy, store, *, add, drop=None, allow_held_drop=False, allow_injured=False, allow_next_matchup=False,
          apply=False):
    """Preview by default. apply=True files the claim, after the owner's explicit yes on this exact claim."""
    def run():
        if not apply:
            plan = plan_claim(client, account, policy, store, add=add, drop=drop, allow_held_drop=allow_held_drop,
                              allow_injured=allow_injured, allow_next_matchup=allow_next_matchup,
                              saved=_saved(store, account))
            return {**plan, "status": "preview"}
        with transaction_lock():  # Shared with swaps and autopilot; a second submitter is refused.
            plan = plan_claim(client, account, policy, store, add=add, drop=drop, allow_held_drop=allow_held_drop,
                              allow_injured=allow_injured, allow_next_matchup=allow_next_matchup,
                              saved=_saved(store, account))
            if not plan["acquisitions"]["verified"]:
                raise SwapRefused("ESPN matchup acquisition counter or allowance unavailable")
            return _submit_claim(client, account, store, plan)
    return _fresh(client, run)


def _submit_claim(client, account, store, plan):
    attempt = str(uuid.uuid4())
    _record(store, account, attempt, plan, "submitting", held_drop_override=plan["held_drop_override"],
            injured_add_override=plan["injured_add_override"], next_matchup_override=plan["next_matchup_override"])
    add_id, drop_id = plan["add"]["id"], (plan["drop"] or {}).get("id")
    response = {}
    try:
        response = post_waiver_claim(client, account["swid"], plan["team_id"], plan["scoring_period_id"], add_id, drop_id)
        league = _league(client)
        claims = _claims(client, league, find_member_team(league, account["swid"]))
    except Exception:
        # Exception text may contain credentials; never persist it.
        _record(store, account, attempt, plan, "unknown", response.get("status"))
        raise
    found = next((c for c in claims or [] if (c["add"] or {}).get("id") == add_id
                  and (c["drop"] or {}).get("id") == drop_id), None)
    status = "pending" if found else "verify_mismatch"
    _record(store, account, attempt, plan, status, response.get("status"), claim_id=(found or {}).get("id"))
    return {**plan, "status": status, "espn_status": response.get("status"), "claim": found,
            "pending_claims": claims, "attempt_id": attempt}


def list_claims(client, account):
    def run():
        league = _league(client)
        team = find_member_team(league, account["swid"])
        claims = _claims(client, league, team)
        if claims is None:
            raise SwapRefused("ESPN pending transactions unavailable")
        return {"team_id": team.get("id"), "our_priority": team.get("waiverRank"), "pending_claims": claims}
    return _fresh(client, run)


def cancel(client, account, store, claim_id, *, apply=False):
    """Preview by default; apply=True cancels our pending claim claim_id."""
    def plan():
        league = _league(client)
        team = find_member_team(league, account["swid"])
        claims = _claims(client, league, team)
        if claims is None:
            raise SwapRefused("ESPN pending transactions unavailable")
        found = next((c for c in claims if c["id"] == claim_id), None)
        if found is None:
            raise SwapRefused(f"no pending claim {claim_id} on our team")
        return {"kind": "waiver_cancel", "team_id": team.get("id"), "scoring_period_id": _period(league),
                "claim": found, "add": found["add"], "drop": found["drop"]}

    def run():
        if not apply:
            return {**plan(), "status": "preview"}
        with transaction_lock():
            planned = plan()
            attempt = str(uuid.uuid4())
            _record(store, account, attempt, planned, "submitting", claim_id=claim_id)
            response = {}
            try:
                response = post_waiver_cancel(client, account["swid"], planned["team_id"],
                                              planned["scoring_period_id"], claim_id)
                claims = pending_claims(_league(client), planned["team_id"])
            except Exception:
                _record(store, account, attempt, planned, "unknown", response.get("status"), claim_id=claim_id)
                raise
            gone = claims is not None and all(c["id"] != claim_id for c in claims)
            status = "cancelled" if gone else "verify_mismatch"
            _record(store, account, attempt, planned, status, response.get("status"), claim_id=claim_id)
            return {**planned, "status": status, "espn_status": response.get("status"), "attempt_id": attempt}
    return _fresh(client, run)
