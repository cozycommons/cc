"""One explicitly approved free-agent add/drop.

Owner CLI, explicit owner Python calls and the guarded autopilot executor
(courtside.autopilot_live, owner authorization 2026-11-03) only. No other job,
server route or public snapshot imports it.
"""
from .lineup import find_member_team
from .acquisition_limits import matchup_counter, scaled_allowance, valid_count
from contextlib import contextmanager
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo
import fcntl
import os
import uuid


class SwapRefused(ValueError):
    pass


class TransactionBusy(SwapRefused):
    pass


# CC observed ESPN execute a FREEAGENT move sent after the lock with the current scoringPeriodId
# and apply it from the next period (cozycommons/cc roster_edits.py, 2026-10-30, edit baefb882).
# That body is what next-day mode sends; a next-period scoringPeriodId has never been tried.
NEXT_DAY_NOTE = ("Effective from the next scoring period. Today's roster is locked and stays as it is, "
                 "so the dropped player's games today still count and the added player scores from tomorrow. "
                 "Observed by Cozy Commons on ESPN (2026-10-30); not yet tried from Courtside, and today's "
                 "points for the dropped player are inferred from today's roster staying unchanged.")


@contextmanager
def transaction_lock():
    """One submission in flight across manual `courtside swap --apply` and autopilot."""
    from courtside.storage import data_dir
    fd = os.open(data_dir() / "transactions.lock", os.O_CREAT | os.O_RDWR, 0o600)
    with os.fdopen(fd, "r+") as stream:
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise TransactionBusy("another roster transaction is in flight; nothing submitted") from None
        try:
            yield
        finally:
            fcntl.flock(stream, fcntl.LOCK_UN)


def _roster(team):
    return {entry["playerId"]: ((entry.get("playerPoolEntry") or {}).get("player") or {}).get("fullName")
            for entry in (team.get("roster") or {}).get("entries") or []}


def _same(left, right):
    return str(left or "").strip().casefold() == str(right or "").strip().casefold()


def _resolve(name, candidates, side):
    if not str(name or "").strip():
        raise SwapRefused(f"{side} name must match exactly one player; blank name refused")
    matches = [(pid, label) for pid, label in candidates if _same(name, label)]
    if len(matches) != 1:
        raise SwapRefused(f"{side} name must match exactly one player (found {len(matches)})")
    return matches[0]


def _saved_calendar(league, saved):
    """The simulation's dated matchup calendar when it is verified for this season."""
    if (saved and saved.get("season") == league.get("seasonId")
            and saved.get("matchup_start_revision") == 2
            and saved.get("matchup_start_source") in {
                "first_scoring_period", "scoring_period_calendar", "own_matchup_scores"}):
        return saved
    return None


def _pacific_date(now=None):
    return (now or datetime.now(timezone.utc)).astimezone(ZoneInfo("America/Los_Angeles")).date().isoformat()


def next_matchup_room(league, team, matchup):
    """Whether the next matchup can take one more add, read from ESPN's counter for it.

    Owner 2026-11-22, after Oubre waited on a boundary night: "let's not be blocked by our own guard, this
    is how we lose moves". A first add always fits a matchup with a limit of at least one per game day; a
    later one needs the matchup's scaled cap. Returns None when the counter or the limit is unreadable.
    """
    settings = (league.get("settings") or {}).get("acquisitionSettings") or {}
    rate = settings.get("matchupAcquisitionLimit")
    counter = matchup_counter((team or {}).get("transactionCounter"), matchup)
    if not counter["verified"] or not valid_count(rate) or rate < 1:
        return None
    cap = rate
    if settings.get("matchupLimitPerScoringPeriod") is True:
        from courtside.simulation import scoring_period_calendar
        periods = scoring_period_calendar(league).get(str(matchup), [])
        games = league.get("proGamesByScoringPeriod")
        calendar = None
        if (periods and all(type(p) is int for p in periods) and isinstance(games, dict)
                and all(isinstance(games.get(str(p)), list) for p in periods)):
            calendar = {"matchup_id": matchup, "scoring_periods": periods,
                        "game_days": {p: bool(games[str(p)]) for p in periods}}
        cap, _ = scaled_allowance(rate, matchup, calendar)
    used = counter["used"]
    room = used < cap if cap is not None else used == 0
    return {"matchup": matchup, "used": used, "cap": cap, "room": room, "basis": counter["basis"]}


def next_day_effect(league, lock, saved, period, now=None, *, drop_only=False, team=None):
    """Where an after-lock move lands: the next scoring period, and whether apply may submit it.

    Only after today's lock. When the next day starts another matchup, an add goes ahead only when
    ESPN's counter shows that matchup has room (next_matchup_room); the current matchup's room is
    checked by plan_swap as for any add. The lock's
    date, the Pacific date of this fresh read and the period's dated games (when ESPN dates them)
    must agree, so a read that crosses midnight cannot pair yesterday's lock with today's period.
    drop_only: a drop uses no acquisition, so the next matchup's unseen allowance cannot refuse it
    (owner 2026-11-08: Keegan Murray's drop out of IR was refused at a matchup boundary).
    """
    effective = {"mode": "next_day", "scoring_period_id": period + 1, "date": None, "note": NEXT_DAY_NOTE,
                 "refused": None}
    if lock.get("state") != "locked":
        effective["refused"] = f"next-day mode is for after today's lock; the lock is {lock.get('state')}"
        return effective
    try:
        effective["date"] = (date.fromisoformat(lock.get("date")) + timedelta(days=1)).isoformat()
    except (TypeError, ValueError):
        effective["refused"] = "today's lock date is unverified, so the effective date is too"
        return effective
    from .lineup import _period_date_map
    dated = _period_date_map(league).get(period)
    if lock.get("date") != _pacific_date(now) or (dated is not None and dated.isoformat() != lock.get("date")):
        effective["refused"] = "the lock date, today's Pacific date and the scoring period disagree; preview again"
        return effective
    from courtside.simulation import scoring_period_calendar
    matchup = (league.get("status") or {}).get("currentMatchupPeriod")
    periods = scoring_period_calendar(league).get(str(matchup), [])
    calendar = _saved_calendar(league, saved)
    if periods and all(type(p) is int for p in periods):
        inside = period + 1 in periods
    elif calendar and calendar.get("matchup_id") == matchup and calendar.get("through"):
        inside = effective["date"] <= calendar["through"]
    else:
        inside = None
    if inside is False and not drop_only:
        room = next_matchup_room(league, team, matchup + 1) if type(matchup) is int else None
        effective["next_matchup"] = room
        if room is None:
            effective["refused"] = "the next scoring day starts another matchup; its acquisition counter is unverified"
        elif not room["room"]:
            effective["refused"] = "the next scoring day starts another matchup; its acquisition limit is used up"
    elif inside is None:
        effective["refused"] = "the current matchup's last day is unverified"
    return effective


def _allowance(league, team, saved=None):
    settings = (league.get("settings") or {}).get("acquisitionSettings") or {}
    cap = settings.get("matchupAcquisitionLimit")
    matchup = (league.get("status") or {}).get("currentMatchupPeriod")
    counter = matchup_counter(team.get("transactionCounter"), matchup)
    used = counter['used']
    if settings.get("matchupLimitPerScoringPeriod") is True:
        from courtside.simulation import scoring_period_calendar
        periods = scoring_period_calendar(league).get(str(matchup), [])
        current = league.get("scoringPeriodId")
        games = league.get("proGamesByScoringPeriod")
        calendar = None
        if (periods and all(type(p) is int for p in periods) and current in periods
                and sorted(periods) == list(range(min(periods), max(periods)+1))
                and isinstance(games, dict) and all(isinstance(games.get(str(p)), list) for p in periods)):
            # Scoring days are daily; only a non-identity ESPN calendar proves the span,
            # and only an explicit games list per period proves which days count.
            calendar = {"matchup_id": matchup, "scoring_periods": periods,
                        "game_days": {p: bool(games[str(p)]) for p in periods}}
        elif _saved_calendar(league, saved):
            calendar = saved
        cap, _ = scaled_allowance(cap, matchup, calendar)
    return {"cap": cap, "used": used, "verified": valid_count(cap) and counter['verified'],
            "counter_basis": counter['basis']}


def plan_swap(client, account, policy, *, add_id=None, add_name=None, drop_id=None, drop_name=None,
              add=None, drop=None, saved=None, fresh=None):
    if add is not None and (add_id is not None or add_name is not None):
        raise SwapRefused("use --add or --add-id/--add-name")
    if drop is not None and (drop_id is not None or drop_name is not None):
        raise SwapRefused("use --drop or --drop-id/--drop-name")
    if (add_id is None) != (add_name is None) or (drop_id is None) != (drop_name is None):
        raise SwapRefused("each id requires its matching name")
    if add is None and drop is None and add_id is None and drop_id is None:
        raise SwapRefused("specify at least one add or drop")
    league = client.get_league(["mTeam", "mRoster", "mSettings"]) or {}
    if fresh is not None:
        fresh["league"] = league  # The revalidation read, for a caller's final gate.
    team = find_member_team(league, account["swid"])
    period = league.get("scoringPeriodId") or (league.get("status") or {}).get("currentScoringPeriod")
    if period is None:
        raise SwapRefused("ESPN did not return the current scoring period")
    roster = _roster(team)
    if drop is not None:
        drop_id, drop_name = _resolve(drop, roster.items(), "drop")
    if drop_id is not None:
        if drop_id not in roster:
            raise SwapRefused(f"{drop_name} is not on the roster")
        if not _same(roster[drop_id], drop_name):
            raise SwapRefused(f"drop id belongs to {roster[drop_id]}, not {drop_name}")
        from courtside.roster_policy import protected_ids
        if drop_id in protected_ids(policy):
            raise SwapRefused(f"{drop_name} is protected")
    if add is not None:
        # Fetch every page: a popularity-limited first page cannot prove uniqueness.
        pool = []
        offset = 0
        while True:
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
        for member in league.get("teams", []):
            candidates.update(_roster(member))
        add_id, add_name = _resolve(add, candidates.items(), "add")
    if add_id is not None:
        if add_id in roster:
            raise SwapRefused(f"{add_name} is already on the roster")
        pool = {p.get("id"): p for p in client.get_available_players(limit=10, ids=[add_id])}
        entry = pool.get(add_id)
        player = (entry or {}).get("player") or {}
        if not entry or entry.get("status") != "FREEAGENT" or entry.get("onTeamId"):
            raise SwapRefused(f"{add_name} is not a free agent")
        if not _same(player.get("fullName"), add_name):
            raise SwapRefused(f"add id belongs to {player.get('fullName')}, not {add_name}")
        injury = player.get("injuryStatus") or ("INJURED" if player.get("injured") else "ACTIVE")
        if injury != "ACTIVE" or player.get("injured"):
            raise SwapRefused(f"{add_name} is listed {injury}")
        entries = (team.get("roster") or {}).get("entries") or []
        dropped = next((e for e in entries if e.get("playerId") == drop_id), {})
        if drop_id is None or str(dropped.get("lineupSlotId")) == "13":
            counts = ((league.get("settings") or {}).get("rosterSettings") or {}).get("lineupSlotCounts") or {}
            # IR spots cannot be filled by the healthy adds supported here.
            capacity = sum(v for k, v in counts.items() if str(k) not in {"13"})
            entries = (team.get("roster") or {}).get("entries") or []
            occupied = sum(str(e.get("lineupSlotId")) not in {"13"} for e in entries)
            if capacity <= occupied:
                raise SwapRefused("no verified open roster spot")
    allowance = _allowance(league, team, saved)
    if add_id is not None and allowance["verified"] and allowance["used"] >= allowance["cap"]:
        raise SwapRefused("matchup acquisition limit used up")
    return {"team_id": team.get("id"), "scoring_period_id": period,
            "add": {"id": add_id, "name": add_name} if add_id is not None else None,
            "drop": {"id": drop_id, "name": drop_name} if drop_id is not None else None,
            "acquisitions": allowance}


def run_swap(client, account, policy, *, lock, apply=False, store=None, before_submit=None, next_day=False, now=None,
             **players):
    """next_day: the owner's explicit after-lock mode (`courtside swap --next-day`); autopilot never sets it."""
    if hasattr(client, 'fresh_reads') and not client.read_fresh:
        with client.fresh_reads():
            return run_swap(client, account, policy, lock=lock, apply=apply, store=store,
                            before_submit=before_submit, next_day=next_day, now=now, **players)
    if apply:
        # Held from revalidation through the outcome record; a second submitter is refused.
        with transaction_lock():
            return _run_swap(client, account, policy, lock=lock, apply=True, store=store,
                             before_submit=before_submit, next_day=next_day, now=now, **players)
    return _run_swap(client, account, policy, lock=lock, store=store, next_day=next_day, now=now, **players)


def _run_swap(client, account, policy, *, lock, apply=False, store=None, before_submit=None, next_day=False,
              now=None, **players):
    if store is None and account.get("id"):
        from courtside.storage import SQLiteStore
        with_store = SQLiteStore()
        try:
            saved = with_store.get_preference(f"simulation:{account['id']}", {})
        finally:
            with_store.close()
    else:
        saved = store.get_preference(f"simulation:{account.get('id')}", {}) if store else None
    fresh = {}
    plan = plan_swap(client, account, policy, saved=saved, fresh=fresh, **players)
    plan["roster_lock"] = lock
    if next_day:
        plan["effective"] = next_day_effect(fresh["league"], lock, saved, plan["scoring_period_id"], now,
                                            drop_only=plan.get("add") is None,
                                            team=find_member_team(fresh["league"], account["swid"]))
    if not apply:
        return {**plan, "status": "preview"}
    if next_day:
        if plan["effective"]["refused"]:
            raise SwapRefused(f"{plan['effective']['refused']}; transaction refused")
    # A verified empty slate under a known lock rule has nothing to lock.
    elif lock.get("state") not in ("open", "no_games"):
        hint = "; after the lock, preview with --next-day" if lock.get("state") == "locked" else ""
        raise SwapRefused(f"roster lock is {lock.get('state')}; transaction refused{hint}")
    if plan["add"] and not plan["acquisitions"]["verified"]:
        raise SwapRefused("ESPN matchup acquisition counter or allowance unavailable")
    if before_submit is not None:
        # After every revalidation read, before the intent and POST; raising aborts unsubmitted.
        before_submit(plan, fresh["league"])
    if next_day and lock.get("date") != _pacific_date(now):
        raise SwapRefused("the Pacific date changed since today's lock was read; preview again")
    if store is None:
        from courtside.storage import SQLiteStore
        store = SQLiteStore()
        try:
            return _submit(client, account, plan, store)
        finally:
            store.close()
    return _submit(client, account, plan, store)


def _submit(client, account, plan, store):
    attempt = str(uuid.uuid4())
    def record(status, espn_status=None, confirmed=None):
        store.append_swap({"attempt_id": attempt, "account_id": account.get("id"),
                           "time": datetime.now(timezone.utc).isoformat(),
                           "team_id": plan["team_id"], "scoring_period_id": plan["scoring_period_id"],
                           "acquisitions": plan["acquisitions"], "roster_lock": plan["roster_lock"],
                           "add": plan["add"], "drop": plan["drop"], "status": status,
                           "espn_status": espn_status, "roster_confirmed": confirmed,
                           **({"effective": plan["effective"]} if plan.get("effective") else {})})
    # Commit intent before the network call; a crash leaves an explicit unknown outcome.
    record("submitting")
    add_id = plan["add"]["id"] if plan["add"] else None
    drop_id = plan["drop"]["id"] if plan["drop"] else None
    response = {}
    effective = (plan.get("effective") or {}).get("scoring_period_id")
    today = None
    try:
        response = client.post_free_agent_swap(account["swid"], plan["team_id"], plan["scoring_period_id"], add_id, drop_id)
        if effective is None:
            roster = _roster(find_member_team(client.get_league(["mTeam", "mRoster"]) or {}, account["swid"]))
        else:
            # The move lands next period, so only that period's roster can confirm it.
            roster = _roster(find_member_team(
                client.get_league(["mTeam", "mRoster"], scoring_period_id=effective) or {}, account["swid"]))
            current = _roster(find_member_team(
                client.get_league(["mTeam", "mRoster"], scoring_period_id=plan["scoring_period_id"]) or {},
                account["swid"]))
            # Evidence for the preview's claim that today's games still count; it decides nothing.
            today = (add_id is None or add_id not in current) and (drop_id is None or drop_id in current)
        confirmed = (add_id is None or add_id in roster) and (drop_id is None or drop_id not in roster)
    except Exception:
        # Exception text may contain credentials; never persist it.
        record("unknown", response.get("status"))
        raise
    # Next-day mode promised today's roster stays put; an immediate move contradicts that contract.
    status = "ok" if confirmed and today is not False else "verify_mismatch"
    if effective is not None:
        plan = {**plan, "effective": {**plan["effective"], "today_unchanged": today}}
    record(status, response.get("status"), confirmed)
    return {**plan, "status": status, "espn_status": response.get("status"), "roster_confirmed": confirmed,
            "attempt_id": attempt}


def swap(client, account, policy, *, apply=False, lock=None, store=None, before_submit=None, next_day=False,
         **players):
    """Preview by default. Explicit apply=True submits; next_day=True targets tomorrow after the
    lock. See docs/roster-swap.md."""
    if lock is None:
        from courtside.roster_policy import roster_lock
        lock = roster_lock(client)
    return run_swap(client, account, policy, apply=apply, lock=lock, store=store,
                    before_submit=before_submit, next_day=next_day, **players)
