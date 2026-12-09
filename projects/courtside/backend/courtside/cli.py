import argparse
import copy
import getpass
import json
import os
import sqlite3
import sys
import tempfile
import time
import uuid
from contextlib import nullcontext
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from espn.espn_client import EspnAuthError, EspnClient, EspnError
from espn.lineup import (IR_SLOT, STARTING_SLOT_IDS, _period_date_map, _scoreboard_window,
                         active_ir_holds, resolve_scoring_period, run_lineup)
from espn.scoreboard import ScoreboardClient
from . import analytics_context
from .lineup_values import valuer
from .storage import SQLiteStore
from .today import SLOTS, fetch_games

from .roster_policy import POLICY, get_policy, roster_lock, set_guarded, unprotect


def _future_ir(plan):
    """ESPN refuses IR moves on a future day (409 "IR moves not allowed for future lineup transactions",
    2026-11-09). Send nothing and record no failure; that day's own run plans the move."""
    if any(IR_SLOT in (m["fromLineupSlotId"], m["toLineupSlotId"]) for m in plan["submittable_moves"]):
        return "skipped_future_ir"


def lineup_after_move(store, account, *, lineup=None):
    """Today's lineup, applied right after a verified roster change (owner, 2026-11-13: "I don't see why
    we would make a move and then not fix the lineup"). An add lands on the bench; on 2026-11-13 the next
    scheduled lineup run came too late and the new player's start was lost. A lineup failure is reported
    beside the move, which stands."""
    today = datetime.now(ZoneInfo("America/Los_Angeles")).date()
    try:
        return (lineup or run_horizon)(store, account, start=today, future_days=0, apply=True, today=today)
    except Exception as error:
        return [{"date": today.isoformat(), "status": "error", "error": type(error).__name__}]


def autopilot_run(store, account, *, run=None, lineup=None):
    """One autopilot run; any verified roster change (free move, live or approved-plan swap) sets the lineup."""
    if run is None:
        from .autopilot_live import run
    result = run(store, account)
    if result.get("status") == "free_move_ok" or result.get("verified"):
        result["lineup"] = lineup_after_move(store, account, lineup=lineup)
    return result


def run_horizon(store, account, *, start=None, future_days=7, apply=False, client=None, scoreboard=None, today=None,
                now=None):
    if not 0 <= future_days <= 7:
        raise ValueError("future_days must be between 0 and 7")
    today = today or datetime.now(ZoneInfo("America/Los_Angeles")).date()  # ESPN's scoring day is Pacific.
    start = start or datetime.now(ZoneInfo("America/New_York")).date()
    client = client or EspnClient(account["espn_s2"], account["swid"], account["league_id"], account["season"])
    scoreboard = scoreboard or ScoreboardClient()
    result = []
    for offset in range(future_days + 1):
        day = (start + timedelta(days=offset)).isoformat()
        guard = {"before_submit": _future_ir} if day > today.isoformat() else {}
        run = run_lineup(store, account, client, dry_run=not apply, date=day, scoreboard=scoreboard, now=now,
                         values=valuer(store, account, day, now), **guard)
        result.append({"date": day, "status": run["status"], "moves": len(run["moves"]),
                       "conflicts": run["conflicts"], "error": run["error"], "run_id": run["id"]})
        if run["status"] in {"auth_error", "verify_mismatch"}:
            break
    return result


def _auto_gain(plan):
    players = {p["player_id"]: p for p in plan["players"]}
    return sum(players[m["playerId"]]["value"] *
               ((m["toLineupSlotId"] in STARTING_SLOT_IDS) -
                (m["fromLineupSlotId"] in STARTING_SLOT_IDS))
               for m in plan.get("submittable_moves", plan["moves"])
               if (players[m["playerId"]]["scheduled"] and not players[m["playerId"]]["out"])
               or players[m["playerId"]].get("long_shot"))


def _starts_filled(plan):
    """Net credited starts the submittable moves add: a player with a game into an empty or idle start.

    Owner, 2026-11-09: "no move is probably worse than a suboptimal move". A start filled by a player
    whose projection rounds under 1 FPTS (a fresh add with no ESPN projection) is still a start."""
    players = {p["player_id"]: p for p in plan["players"]}
    return sum((m["toLineupSlotId"] in STARTING_SLOT_IDS) - (m["fromLineupSlotId"] in STARTING_SLOT_IDS)
               for m in plan.get("submittable_moves", plan["moves"])
               if players[m["playerId"]]["scheduled"] and not players[m["playerId"]]["out"])


def _worth_submitting(plan):
    return _auto_gain(plan) >= 1.0 or _starts_filled(plan) > 0


def _empty_starts(plan):
    """Starting slots the plan leaves without a player who plays today, and the OUT players with a
    game. No lineup move recovers these starts; only an add before the lock does."""
    slots = sum(n for slot, n in plan.get("slot_counts", {}).items() if int(slot) in STARTING_SLOT_IDS)
    playing = sum(p["scheduled"] and not p["out"] and p.get("to_slot", p["from_slot"]) in STARTING_SLOT_IDS
                  for p in plan["players"])
    out = [p["name"] for p in plan["players"] if p["has_game"] and p["out"] and p["from_slot"] != IR_SLOT]
    return max(0, slots - playing), out


# ESPN locks a player at his tip. Owner, 2026-11-13: make the move; the old 15-minute margin cost a start.
# Then "Fix forward" (2026-11-13): 2 minutes still lost a start in ops-sim (seeds 1107, 1527, 2839: a busy lock
# delayed a free-lane add to 15:58 for a 16:00 tip). A post that races the lock is refused by ESPN and retried.
NEAR_TIP = timedelta(seconds=30)


def _tip(player, espn_tips, games):
    """A player's tip from the public scoreboard, else ESPN's own league payload; None when neither has it."""
    try:
        start = datetime.fromisoformat(games[player["pro_team_id"]]["start"].replace("Z", "+00:00"))
        if start.tzinfo is None:
            raise ValueError("game start has no timezone")
        return start
    except (AttributeError, KeyError, TypeError, ValueError):
        # The public scoreboard is down or garbled: ESPN's league payload carries each tip.
        return espn_tips.get(player["pro_team_id"])


def _auto_freeze(roster, espn_tips, games, now):
    """{player_id: source} for players the auto run keeps in place: a game under way or within NEAR_TIP,
    or a start known from neither the scoreboard nor ESPN's own league payload. run_lineup plans the
    rest of the roster around them, so one frozen player never empties a start another could fill
    (2026-11-13: one near-tip player turned six moves into zero)."""
    frozen = {}
    for p in roster:
        if not p["has_game"]:
            continue  # A confirmed off-day player has no game lock.
        game = games.get(p["pro_team_id"]) or {}
        if game.get("state") in {"in", "post"}:
            frozen[p["player_id"]] = "near_tip"
            continue
        start = _tip(p, espn_tips, games)
        if start is None:
            frozen[p["player_id"]] = "unknown_start"
        elif start <= now + NEAR_TIP:
            frozen[p["player_id"]] = "near_tip"
    return frozen


def _ir_refusals(plan, policy, now, moves=None):
    """{player_id: reason} for moves that break an IR rule: anyone but an ESPN OUT player into IR, or a
    player out of IR while his hold stands."""
    players = {p["player_id"]: p for p in plan["players"]}
    requested_day = plan.get("requested", {}).get("date")
    day = date.fromisoformat(requested_day) if requested_day else now.astimezone(ZoneInfo("America/Los_Angeles")).date()
    holds = active_ir_holds(policy["ir_holds"], day)
    holds -= {p["player_id"] for p in plan["players"]
              if p["injury_status"] in {"ACTIVE", "DAY_TO_DAY"} and p["has_game"]}
    refused = {}
    for m in plan["moves"] if moves is None else moves:
        if m["toLineupSlotId"] == IR_SLOT and players[m["playerId"]]["injury_status"] != "OUT":
            refused[m["playerId"]] = f"{players[m['playerId']]['injury_status'] or 'no status'} is not OUT; IR is for OUT only"
        elif m["fromLineupSlotId"] == IR_SLOT and m["playerId"] in holds:
            refused[m["playerId"]] = "IR hold stands"
    return refused


def _auto_gate(plan, policy, now):
    # Refused IR moves are frozen out of the plan before this gate (_run_auto); one still submittable here
    # means the plan changed under us, so the whole run stops rather than submit it.
    if _ir_refusals(plan, policy, now, plan.get("submittable_moves", plan["moves"])):
        return "blocked_policy", []
    skips = plan["locked_skips"]
    names = [s["player_name"] for s in skips if s["detail"]["source"] not in {"blocked_by_lock", "blocked_policy"}]
    if not _worth_submitting(plan) and skips:
        sources = {s["detail"]["source"] for s in skips} - {"blocked_by_lock", "blocked_policy"}
        if not sources:
            return ("blocked_policy" if plan.get("policy_refused") else "skipped_no_gain"), names
        return ("skipped_unknown_start" if sources == {"unknown_start"} else "skipped_locked"), names
    return None, names


# The lineup schedule gate's projected-teams check (ESPN's league player feed for one scoring period) reused across
# runs while no tip is within the hour (owner 2026-11-27: "increase frequency ... in evening when I'm busier, or
# escalate"). Near a tip, live, or with no saved scoreboard, every run reads fresh, as before.
PROJECTED_KEY = "lineup_projected_teams"
PROJECTED_REUSE = timedelta(minutes=30)


class _PreviewReads:
    """One lineup preview's ESPN reads, each identical league read made once (read-efficiency, 2026-11-27).

    The period lookup and run_lineup's own base read asked ESPN for the same fresh payload seconds apart, and each
    IR replan asked again. Inside one preview nothing is written, so one fresh read serves them all; callers get a
    copy each time. The apply phase never uses this: run_lineup(dry_run=False) reads fresh from the client.

    The projected-teams feed is also reused from the store for PROJECTED_REUSE when `calm` (no tip within the
    hour): the saved answer is the team set (possibly empty), replayed as one projected entry per team, which is all
    the gate reads. A failed read saves nothing."""

    def __init__(self, client, store=None, now=None, calm=False):
        self._client = client
        self._seen = {}
        self._store, self._now, self._calm = store, now, calm

    def get_league_players_for_period(self, scoring_period_id, *args, **kwargs):
        from espn.lineup import _projected_teams_from_entries
        now = self._now or datetime.now(timezone.utc)
        saved = (self._store.get_preference(PROJECTED_KEY, {}) or {}) if self._store is not None else {}
        at = saved.get("read_at")
        # An empty answer is reused too: in-season ESPN publishes none here (300 of 300 runs to 2026-11-27, p_source
        # none), and the gate then falls back to the scoreboard; near a tip every run asks again.
        if (self._calm and saved.get("period") == scoring_period_id and isinstance(saved.get("teams"), list) and at
                and timedelta(0) <= now - datetime.fromisoformat(at) < PROJECTED_REUSE):
            return [{"player": {"proTeamId": team, "stats": [{"statSourceId": 1, "scoringPeriodId": scoring_period_id}]}}
                    for team in saved["teams"]]
        entries = self._client.get_league_players_for_period(scoring_period_id, *args, **kwargs)
        teams = sorted(_projected_teams_from_entries(entries, scoring_period_id))
        if self._store is not None:
            try:
                self._store.set_preference(PROJECTED_KEY, {"period": scoring_period_id, "teams": teams,
                                                           "read_at": now.isoformat()})
            except sqlite3.OperationalError:
                pass  # A busy store costs the next run one read, never this run's lineup.
        return entries

    def get_league(self, views, scoring_period_id=None, **kwargs):
        if kwargs:
            return self._client.get_league(views, scoring_period_id, **kwargs)
        key = (tuple(views), scoring_period_id)
        if key not in self._seen:
            self._seen[key] = self._client.get_league(views, scoring_period_id)
        return copy.deepcopy(self._seen[key])

    def __getattr__(self, name):
        return getattr(self._client, name)


def _run_auto(store, account, *, start=None, client=None, scoreboard=None, games_for_day=None, now=None,
              preview_only=False):
    result = {"date": start.isoformat() if start else None, "decision": "error", "gain": 0.0,
              "moves": [], "locked": [], "run_status": "error", "run_id": None}
    try:
        client = client or EspnClient(account["espn_s2"], account["swid"], account["league_id"], account["season"])
        # A cached preview can skip before the live path ever requests fresh reads.
        # Keep preview, decision and submit in the same freshness scope.
        if hasattr(client, "fresh_reads") and not client.read_fresh:
            with client.fresh_reads():
                return _run_auto(store, account, start=start, client=client, scoreboard=scoreboard,
                                 games_for_day=games_for_day, now=now, preview_only=preview_only)
        scoreboard = scoreboard or ScoreboardClient()
        from .read_cadence import refresh_seconds
        try:
            calm = refresh_seconds(now=now) > 300   # 300: a tip within the hour, live games or no saved scoreboard.
        except Exception:  # Any doubt reads fresh.
            calm = False
        reads = _PreviewReads(client, store, now, calm)
        period = None
        if start is None:
            payload = reads.get_league(["mSettings", "mTeam", "mRoster"])
            status = payload.get("status") or {}
            # ESPN sometimes omits currentScoringPeriod; the payload's own scoringPeriodId is today's day.
            period = (resolve_scoring_period(payload) if status.get("currentScoringPeriod") is not None
                      else payload.get("scoringPeriodId") or status.get("latestScoringPeriod"))
            mapping = _period_date_map(payload)
            if period is None:
                # Missing status and period metadata: derive today's period
                # through run_lineup's dated-games / gated scoreboard path.
                start = (now or datetime.now(timezone.utc)).astimezone(ZoneInfo("America/New_York")).date()
                if mapping:
                    period = resolve_scoring_period(payload, date=start.isoformat())
            if period is not None and mapping:
                anchor = min(mapping)
                start = mapping[anchor] + timedelta(days=period - anchor)
            elif period is not None:
                first = scoreboard.first_regular_season_date(*_scoreboard_window(account["season"]))
                if first is None:
                    raise ValueError("Cannot date the ESPN scoring day")
                start = first + timedelta(days=period - payload.get("status", {}).get("firstScoringPeriod", 1))
        result["date"] = start.isoformat()

        refused, tips = {}, {}

        def freeze(roster, espn_tips):
            try:
                games = (games_for_day or fetch_games)(start)
            except (OSError, ValueError, EspnError):
                games = {}
            tips.update({p["player_id"]: _tip(p, espn_tips, games) for p in roster if p["has_game"]})
            frozen = _auto_freeze(roster, espn_tips, games, now or datetime.now(timezone.utc))
            # A refused IR move stays where it is, and the rest of the lineup is planned around him.
            return {**{pid: "blocked_policy" for pid in refused}, **frozen}

        # Owner, 2026-11-14: "We want to optimal based on our projections not espn" (lineup_values).
        value_errors = []
        target = {"date": result["date"], "scoring_period_id": period, "scoreboard": scoreboard, "now": now,
                  "freeze": freeze, "values": valuer(store, account, result["date"], now, value_errors)}
        # Owner, 2026-11-13: "Agreed with all" (docs/resilience.md, decision 4). A move that breaks an IR rule
        # is refused by name; the legal moves that do not depend on it still go in. One replan per newly
        # refused player, bounded by the roster.
        for _ in range(4):
            preview = run_lineup(store, account, reads, dry_run=True, **target)
            if preview["status"] != "dry_run":
                break
            new = {pid: why for pid, why in _ir_refusals(preview["plan"], get_policy(store),
                                                          now or datetime.now(timezone.utc)).items()
                   if pid not in refused}
            if not new:
                break
            refused.update(new)
        result.update(decision=preview["status"], run_status=preview["status"], run_id=preview["id"])
        if value_errors:
            result["value_error"] = value_errors[0]
        if preview["status"] != "dry_run":
            return result
        plan = preview["plan"]
        players = {p["player_id"]: p for p in plan["players"]}
        if refused:
            plan["policy_refused"] = refused
            result["refused"] = [{"name": players[pid]["name"], "reason": why} for pid, why in sorted(refused.items())]
        # Today's tips for rostered players outside IR; run_auto_burst re-checks before the next one.
        result["tips"] = sorted({tip.isoformat() for pid, tip in tips.items()
                                 if tip and pid in players and players[pid]["from_slot"] != IR_SLOT})

        def gate(candidate):
            return _auto_gate(candidate, get_policy(store), now or datetime.now(timezone.utc))

        decision, locked = gate(plan)
        result["locked"] = locked
        result["moves"] = [{"id": m["playerId"], "name": players[m["playerId"]]["name"],
                            "from": SLOTS.get(m["fromLineupSlotId"], m["fromLineupSlotId"]),
                            "to": SLOTS.get(m["toLineupSlotId"], m["toLineupSlotId"])} for m in plan["submittable_moves"]]
        result["gain"] = _auto_gain(plan)
        empty, out = _empty_starts(plan)
        if empty:
            result["empty_starts"] = {"count": empty, "out": out, "needs": "an add before the roster lock"}
        if decision:
            result["decision"] = decision
            return result
        if not _worth_submitting(plan):
            result["decision"] = "skipped_no_gain"
            return result
        if preview_only:
            result["decision"] = "pending"  # A tip-burst re-check found a move; the caller runs it for real.
            return result
        preview_moves = list(plan["submittable_moves"])

        def before_submit(candidate):
            if candidate["moves"] != plan["moves"]:
                result["decision"] = "verify_mismatch"
                return result["decision"]
            decision, locked = gate(candidate)
            result["locked"] = locked
            if any(m not in preview_moves for m in candidate["submittable_moves"]):
                result["decision"] = "verify_mismatch"
                return result["decision"]
            if not decision and not _worth_submitting(candidate):
                decision = "skipped_no_gain"
            if decision:
                result.update(decision=decision, locked=locked)
                return decision

        result["decision"] = None
        applied = run_lineup(store, account, client, dry_run=False, before_submit=before_submit, **target)
        result.update(run_status=applied["status"], run_id=applied["id"])
        result["decision"] = result["decision"] or applied["status"]
        if applied.get("plan"):
            actual = applied["plan"]
            result["gain"] = _auto_gain(actual)
            result["moves"] = [{"id": m["playerId"], "name": players[m["playerId"]]["name"],
                                "from": SLOTS.get(m["fromLineupSlotId"], m["fromLineupSlotId"]),
                                "to": SLOTS.get(m["toLineupSlotId"], m["toLineupSlotId"])}
                               for m in applied["moves"]]
            result["locked"] = [s["player_name"] for s in actual.get("locked_skips", [])
                                if s["detail"]["source"] not in {"blocked_by_lock", "blocked_policy"}]
    except EspnAuthError:
        result.update(decision="auth_error", run_status="auth_error")
    except (EspnError, OSError, ValueError, sqlite3.OperationalError) as error:
        # sqlite3: "database is locked" (2026-11-06) while another job held the store. A crash here
        # recorded nothing and told nobody; now it is an error run like any other, and run_auto retries.
        result.update(decision="error", run_status="error", error=type(error).__name__)
    return result


# A failed or changed run is retried once at once: the next scheduled run is five minutes away, which
# near a tip is a lost start. The retry plans from a fresh ESPN read, so moves that already landed plan
# to nothing. Auth failures and every skip are not retried.
RETRY_DECISIONS = {"error", "verify_mismatch"}


def run_auto(store, account, **kwargs):
    result = _run_auto(store, account, **kwargs)
    if result["decision"] in RETRY_DECISIONS:
        first = result["decision"]
        result = _run_auto(store, account, **kwargs)
        result["retried_after"] = first
    try:
        runs = store.list_runs(account["id"], limit=200)["runs"]
        observed = next((r for r in runs if r["id"] == result["run_id"]), None)
        if observed is None or observed["mode"] == "dry_run":
            row = {**(observed or {}), "account_id": account["id"], "mode": "live",
                   "status": result["decision"], "auto_decision": result["decision"],
                   "date": result["date"], "moves": [], "conflicts": (observed or {}).get("conflicts", [])}
            row.pop("id", None)
            row.pop("created_at", None)
            if any(c["kind"] == "healthy_in_ir" for c in row["conflicts"]) and result["decision"].startswith("skipped_"):
                row["status"] = "conflict"
            recorded = store.append_run(row)
            result.update(run_id=recorded["id"], run_status=recorded["status"])
    except sqlite3.OperationalError as error:
        # Whatever ESPN accepted stands; the bench audit checks the outcome on its own.
        result["record_error"] = type(error).__name__
    return result


# Owner, 2026-11-13: "Agreed with all" (docs/resilience.md, decision 5). Slots fall at :55 and :00, so news
# in the last minutes before a :00 or :30 tip had no run. When a rostered player tips 2 to 6 minutes after a
# slot's run, that invocation stays up and re-checks each minute until NEAR_TIP. It stops within
# TIP_BURST_LIMIT, before the next 5-minute slot (launchd starts no second instance while one runs).
# Re-checks run while the tip is 30 s to 6 minutes away (TIP_BURST, NEAR_TIP).
TIP_BURST = timedelta(minutes=6)
TIP_BURST_LIMIT = timedelta(minutes=5) - NEAR_TIP  # Ends before the next 5-minute slot starts.


class _Unrecorded:
    """The store for a tip-burst re-check: its dry run leaves no row in `runs`."""

    def __init__(self, store):
        self._store = store

    def append_run(self, run):
        return {**run, "id": None}

    def __getattr__(self, name):
        return getattr(self._store, name)


def run_auto_burst(store, account, *, start=None, client=None, clock=None, sleep=time.sleep, **kwargs):
    """The scheduled `lineup --auto`: one run_auto, then the tip burst. Each re-check is a dry run on a fresh
    ESPN read (one network read); only one that finds a move runs the real, recorded run_auto."""
    clock = clock or (lambda: datetime.now(timezone.utc))
    client = client or EspnClient(account["espn_s2"], account["swid"], account["league_id"], account["season"])
    started = clock()
    result = run_auto(store, account, start=start, client=client, now=started, **kwargs)
    soon = [tip for tip in map(datetime.fromisoformat, result.get("tips", []))
            if NEAR_TIP < tip - started <= TIP_BURST]
    if start or not soon or not result.get("date"):
        return result
    until = min(max(soon) - NEAR_TIP, started + TIP_BURST_LIMIT)
    day = date.fromisoformat(result["date"])
    fresh = getattr(client, "fresh_reads", None) or nullcontext
    burst = {"until": until.isoformat(), "checks": 0, "runs": []}
    wake = started + timedelta(minutes=1)
    while wake < until:
        sleep(max(0.0, (wake - clock()).total_seconds()))
        now = clock()
        if now >= until:
            break
        burst["checks"] += 1
        with fresh():
            check = _run_auto(_Unrecorded(store), account, start=day, client=client, now=now, preview_only=True,
                              **kwargs)
            if check["decision"] == "pending":
                result = run_auto(store, account, start=day, client=client, now=now, **kwargs)
                burst["runs"].append({"at": now.isoformat(), "decision": result["decision"]})
        wake += timedelta(minutes=1)
    result["tip_burst"] = burst
    return result


def player_value_minutes_joins(db):
    """Frozen conditional minutes-trend comparators; the experiment never reads this table."""
    from .player_value import tables, utc
    found = {}
    if 'minutes_trend_forecasts' in tables(db):
        for aid, season, pid, event, raw in db.execute('SELECT account_id,season,player_id,event_id,payload FROM minutes_trend_forecasts'):
            row = json.loads(raw)
            if utc(row['captured_at']) < utc(row['tipoff']):
                found.setdefault((aid, season), {})[pid, str(event)] = row['mean_if_play']
    return found


def player_value_capture(store):
    from .player_value import capture
    joins = player_value_minutes_joins(store.db)
    return [capture(store.db, aid, season, minutes_joins=joins.get((aid, season), {}))
            for aid, season in store.db.execute('SELECT id,season FROM accounts').fetchall()]


def save_player_value_report(result, out=None):
    from pathlib import Path
    from .storage import data_dir
    stamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')
    target = Path(out).expanduser().resolve() if out else data_dir()/'research/player-value-v1'/f'{stamp}.json'
    if target.is_relative_to(Path(__file__).resolve().parents[2]):
        raise ValueError('Player-value results must stay outside the repository')
    target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'w') as output:
        json.dump(result, output, indent=2, allow_nan=False)
    return target


def player_value_command(args):
    from .backtest import read_only_db
    from .player_value import report
    if args.player_value_action == 'capture':
        store = SQLiteStore()
        try:
            print(json.dumps({'captures': player_value_capture(store)}, indent=2))
        finally:
            store.close()
        return
    db = read_only_db()
    try:
        result = report(db, with_replay=args.replay, minutes_joins=player_value_minutes_joins(db))
    finally:
        db.close()
    target = save_player_value_report(result, args.out)
    print(json.dumps({'artifact': str(target), 'status': result['status'],
                      'leagues': [{'season': r['season'], 'counts': r['counts']} for r in result['leagues']]}))


def stats_command(args, store=None):
    """Research store only; prints counts, never payloads. Nonzero when a date or download is incomplete.

    The `nba-stats-pull` heartbeat means yesterday's ESPN games are stored. stats.nba.com
    stalls from this Mac, so it runs only on `--nba-stats`; SportsDataverse covers its data.
    """
    from espn.reads import dataverse_bytes, nba_stats_json, public_json
    from nbastats import dataverse, pull
    from nbastats import store as stats_store
    if args.stats_command in ('clean', 'coverage'):
        return stats_report(args, stats_store.path())
    if args.stats_command in ('fetch', 'manifest'):
        return backtest_data_command(args, stats_store.path().parent)
    stats = stats_store.StatsStore()
    try:
        espn = lambda url, endpoint: public_json(url, endpoint=endpoint)
        nba = nba_stats_json if getattr(args, "nba_stats", False) else None

        today = datetime.now(timezone.utc).astimezone(pull.PACIFIC).date()

        def files(season):
            return dataverse.pull(stats, fetch=dataverse_bytes, season=season, now=pull.now_utc,
                                  history=season != dataverse.season_year(today))
        yesterday = today - timedelta(days=1)
        if args.stats_command == "pull":
            result = pull.pull(args.date, stats, espn=espn, nba=nba)
            if args.date == yesterday and result["espn_complete"]:
                result["heartbeat"] = store.heartbeat("nba-stats-pull")
        elif args.stats_command == "backfill":
            try:
                result = pull.backfill(args.start, args.end, stats, espn=espn, nba=nba, today=today)
            except ValueError as error:
                print(str(error), file=sys.stderr)
                return 2
        elif args.stats_command == "lines":
            result = pull.capture_lines(args.date or today, stats, espn=espn, fresh=fresh_public_json,
                                        due_only=args.due)
        elif args.stats_command == "dataverse":
            result = files(args.season or dataverse.season_year(today))
            result["complete"] = result["status"] == "ok"
        else:
            result = pull.daily(stats, espn=espn, fresh=fresh_public_json,
                                dataverse=lambda day: files(dataverse.season_year(day)))
            if result["pull"]["espn_complete"]:
                result["heartbeat"] = store.heartbeat("nba-stats-pull")
            try:
                result['player_value'] = player_value_capture(store)
                from .player_value import report
                # Refresh the private scorecard without replay or network reads.
                save_player_value_report(report(store.db, minutes_joins=player_value_minutes_joins(store.db)))
            except (sqlite3.Error, ValueError, KeyError, TypeError, OSError) as error:
                result['player_value'] = {'error': type(error).__name__}
        result = {**result, "counts": stats.counts()}
    finally:
        stats.close()
    print(json.dumps(result, indent=2))
    return 0 if result.get("complete", True) else 1


def fresh_public_json(url, endpoint):
    """A public ESPN read past the gateway cache, stored back for later cached readers.

    Market captures need the time ESPN served the price: props are cached an hour and a
    pregame scoreboard until the first tip. Same host, budget and breaker as `public_json`.
    """
    from espn.espn_client import USER_AGENT, EspnError
    from espn.read_gateway import GatewayError
    from espn.reads import gateway, scoreboard_ttl
    ttl = scoreboard_ttl if endpoint == 'scoreboard' else 3600
    try:
        return gateway().get(url, headers={'User-Agent': USER_AGENT, 'Accept': 'application/json'},
                             host='public', endpoint=endpoint, timeout=15, ttl=ttl, refresh=True)
    except GatewayError as error:
        raise EspnError(f'ESPN public read: {error}', status=error.status) from error


def backtest_data_command(args, root):
    """Pin the archive (`manifest`) or rebuild a research store from the pins (`fetch`); public files only."""
    from espn.read_gateway import GatewayError
    from espn.reads import gateway
    from nbastats import backtest_data
    if args.stats_command == 'manifest':
        print(json.dumps(backtest_data.write_manifest(root)))
        return 0
    manifest = json.loads(backtest_data.MANIFEST.read_text())
    files = backtest_data.select(manifest, start=args.from_season, everything=args.all)
    g = gateway()
    g.set_host_budget('dataverse', max(60, len(files) + 10))

    def get(url):
        return g.get(url, host='dataverse', endpoint='backtest-data', ttl=0, timeout=120,
                     max_bytes=512 * 1024 * 1024, headers={'User-Agent': 'Courtside-research', 'Accept': '*/*'},
                     decode=lambda raw: raw, result_type='bytes')
    print(f"{len(files)} files, {sum(e['size'] for e in files) / 1e6:.0f} MB pinned "
          f"(full manifest {manifest['dataset_id']})", file=sys.stderr)
    try:
        result = backtest_data.fetch(root, files, get=get, pause=time.sleep)
    except (GatewayError, ValueError) as error:
        print(f'fetch stopped: {error}; rerun to resume', file=sys.stderr)
        return 1
    print(json.dumps(result))
    return 0


def stats_report(args, database):
    """Clean-layer rebuild and market coverage: read the raw store, never write it."""
    from nbastats import clean, coverage
    if args.stats_command == 'clean':
        try:
            summary = clean.build(database.parent, start=args.from_season)
        except (ValueError, RuntimeError) as error:
            print(str(error), file=sys.stderr)
            return 1
        print(clean.markdown(summary))
        print(json.dumps({'bytes': summary['bytes'], 'maps': summary['maps'],
                          'path': str(database.parent / 'clean')}))
        return 0
    from nbastats.pull import PACIFIC, season_start
    today = datetime.now(timezone.utc).astimezone(PACIFIC).date()
    print(coverage.markdown(coverage.market_coverage(database, args.since or season_start(today))))
    return 0


def swap_lead_guard(store, plan, next_day, *, league=None, waiver=False):
    """CLI-only execution check. Resolves the exact ids validated by the swap preview."""
    from . import whatif, lead_guard
    try:
        _, live, ctx = whatif._load(store)
        add = whatif.find(ctx['pool'], (plan.get('add') or {}).get('id')) if plan.get('add') else None
        drop = whatif.find(ctx['roster'], (plan.get('drop') or {}).get('id')) if plan.get('drop') else None
        when = (plan.get('effective') or {}).get('date') if next_day else (plan.get('roster_lock') or {}).get('date')
        lock_day = (plan.get('roster_lock') or {}).get('date')
        if next_day and not when and lock_day:
            # Before the lock next-day mode sets no effective date (apply refuses there on its own); the
            # preview still prices the next scoring day the swap would take effect.
            when = (date.fromisoformat(lock_day) + timedelta(days=1)).isoformat()
        if waiver:
            cleared = (plan.get('add') or {}).get('clears_at')
            when = whatif._stamp(cleared).astimezone(whatif.PACIFIC).date().isoformat() if cleared else None
        if not when:
            return lead_guard.unknown('effective_date_unverified')
        capture = lead_guard.saved_capture(store)
        if league is not None:
            if (capture.get('matchup_id') != league.get('status', {}).get('currentMatchupPeriod')
                    or capture.get('season') != league.get('seasonId')):
                return lead_guard.unknown('fresh_matchup_mismatch')
            team = next((t for t in league.get('teams', []) if t['id'] == plan.get('team_id')), {})
            ids = {e['playerId'] for e in team.get('roster', {}).get('entries', [])}
            if ids != {p['id'] for p in ctx['roster']}:
                return lead_guard.unknown('fresh_roster_mismatch')
        from datetime import datetime
        if when[:10] < datetime.now(whatif.PACIFIC).date().isoformat():
            return lead_guard.unknown('effective_date_stale')
        return lead_guard.odds_delta(capture, ctx, add, drop, effective=when)
    except (whatif.Unavailable, KeyError, TypeError, ValueError):
        return lead_guard.unknown('inputs_unverifiable')


def main():
    from . import errlog
    errlog.install()  # timestamps on tracebacks in launchd's *.error.log
    parser = argparse.ArgumentParser(
        prog="courtside", formatter_class=argparse.RawDescriptionHelpFormatter,
        description=("Daily reference\n"
                     "  Today: radar, whatif   Plan: next-week, streaming, waiver, trades\n"
                     "  Reference: field, injuries, holds, odds, role, reliability\n"
                     "  Use courtside COMMAND --help for options."))
    commands = parser.add_subparsers(dest="command", metavar="COMMAND", required=True,
                                     title="All commands, including research and maintenance")
    field_parser = commands.add_parser("field", help="opponents, free agents, trending and latest moves; saved data only")
    field_parser.add_argument("--json", action="store_true")
    field_parser.add_argument("--full", action="store_true", help="show the complete field report")
    moves_parser = commands.add_parser("moves", help="nba-moves-v1: NBA signings, waivers and trades in 7 days and who has each player here; saved data only")
    moves_parser.add_argument("--json", action="store_true")
    scenario = commands.add_parser("simulate", help="save an uncalibrated matchup scenario; no ESPN writes")
    scenario.add_argument("--through", type=date.fromisoformat, help="browser-verified matchup end override; otherwise use the current calendar or saved boundary")
    season_parser = commands.add_parser("season", help="save season placement scenarios; read-only ESPN access")
    season_parser.add_argument("--trials", type=int, default=10000)
    season_parser.add_argument("--seed", type=int, default=71)
    season_parser.add_argument("--forecast", choices=("season-v2.1", "season-v1"),
                               help="owner switch: private season forecast and trade odds; season-v1 rolls back. No capture")
    trades_parser = commands.add_parser("trades", help="save private trade-fit scenarios for our team; read-only ESPN access")
    trades_parser.add_argument("--weeks", type=int, choices=range(1, 5), default=4)
    trades_parser.add_argument("--trials", type=int, default=2000)
    trades_parser.add_argument("--seed", type=int, default=71)
    # trade-watch-v1 (owner 2026-11-13): saved data only, no capture; display only, authorizes nothing.
    trades_parser.add_argument("--watch", action="store_true", help="watch one package: --partner --give --get")
    trades_parser.add_argument("--partner", help="with --watch: the other team's name or id")
    trades_parser.add_argument("--give", help="with --watch: our player name or id")
    trades_parser.add_argument("--get", help="with --watch: their player name or id")
    trades_parser.add_argument("--watches", action="store_true", help="list trade watches and their status")
    trades_parser.add_argument("--unwatch", type=int, metavar="ID", help="remove one trade watch")
    scouting_parser = commands.add_parser("scouting", help="import or show private qualitative player research")
    scouting_commands = scouting_parser.add_subparsers(dest="scouting_command", required=True)
    scouting_import = scouting_commands.add_parser("import")
    scouting_import.add_argument("file")
    scouting_commands.add_parser("show")
    public = commands.add_parser("publish", help="export only public fields from the saved league simulation")
    public.add_argument("--out")
    public.add_argument("--upload", nargs="?", const="", help="upload URL; defaults to COURTSIDE_PUBLISH_URL")
    public.add_argument("--names", choices=("real", "abbrev", "initials"), default="abbrev")
    public.add_argument("--allow-stale", action="store_true")
    public.add_argument("--with-extras", "--with-managers", action="store_true",
                        help="include optional manager first names, season year, and player expectations")
    token = commands.add_parser("publish-token", help="store an encrypted upload token from a hidden prompt")
    token.add_argument("--clear", action="store_true")
    heartbeat = commands.add_parser("heartbeat", help="record or list local scheduled-task heartbeats")
    heartbeat.add_argument("name", nargs="?")
    heartbeat.add_argument("--list", action="store_true")
    watchdog = commands.add_parser("watchdog", help="check scheduled work and notify locally; no model calls")
    watchdog.add_argument("--ack", metavar="CHECK", help="silence a check until it passes again")
    out = commands.add_parser("out-starter", help="push an OUT player's unfilled start before the lock, a bench player left out before his tip (bench audit: runs the auto lineup), each finished autopilot run and tomorrow's step after the lock")
    out.add_argument("--setup", action="store_true", help="create the private ntfy topic once and print it")
    out.add_argument("--test", action="store_true", help="send one test push to the ntfy topic")
    lost = commands.add_parser("lost-starts", help="read-only lost-start points from saved finished lineups")
    lost.add_argument("--crowded", action="store_true",
                      help="crowded-days-v1: chosen starters vs best by our pregame values vs hindsight")
    commands.add_parser("swings-backfill", help="idempotently attribute saved replay swings; no ESPN access")
    backtest = commands.add_parser("backtest", help="read-only replay scoring and shrink fit; no ESPN access")
    backtest.add_argument("--moments", action="store_true",
                          help="score every saved v2 forecast by days left and phase (docs/forecast-v2.md#moment-scoring)")
    season_backtest = commands.add_parser("season-backtest", help="private actuals-only historical diagnostic; preseason gate failed")
    season_backtest.add_argument("--fetch-missing", action="store_true", help="one paced read each for missing 2024/2025 only; no retries")
    season_backtest.add_argument("--out", help="new private output directory outside git")
    season_backtest.add_argument("--coverage-summaries", help="explicit retained coverage overlay; rerun needs separate approval")
    coverage = commands.add_parser("season-coverage", help="offline historical coverage report; no fit or evaluation")
    coverage.add_argument("--summaries", required=True, help="private retained public-summary directory")
    coverage.add_argument("--out", required=True, help="new private output directory outside git")
    commands.add_parser("calibrate", help="read-only shadow availability and minutes scores; no ESPN access")
    trend = commands.add_parser("minutes-trend", help="read-only minutes-trend-v1 shadow score and gate; no ESPN access")
    trend.add_argument("--replay", action="store_true", help="also replay walk-forward on existing captures (no gate credit)")
    rest = commands.add_parser("rest-risk", help="unproven first/second-night sit probabilities; saved local data only")
    rest.add_argument("--score", action="store_true")
    rest.add_argument("--save", action="store_true")
    rest.add_argument("--json", action="store_true")
    durability_parser = commands.add_parser("durability", help="read-only durability-v1 P(play) scorecard against the live rule; no ESPN access")
    durability_parser.add_argument("--season-risk", action="store_true", help="games-missed-v2 season availability price, display only")
    durability_parser.add_argument("--forward-test", action="store_true", help="games-missed-v2.1 vs horizon-v1 prospective scorecard (ledger row g), read-only")
    durability_parser.add_argument("--json", action="store_true", help="JSON output for --forward-test")
    durability_parser.add_argument("--team", help="season-risk fantasy team ID or name")
    durability_parser.add_argument("--player", help="season-risk player name filter")
    value = commands.add_parser('player-value', help='private player-value-v1 capture/report; offline shadow only')
    value.add_argument('player_value_action', nargs='?', choices=('capture', 'report'), default='report')
    value.add_argument('--replay', action='store_true', help='include historical sanity replay, never gate credit')
    value.add_argument('--out', help='new private JSON artifact outside the repository')
    commands.add_parser("injury-returns", help="read-only score of saved ESPN injury-feed return dates; no ESPN access")
    learn = commands.add_parser("learn", help="fit private challenger from read-only local evidence; no ESPN")
    learn.add_argument("--save", action="store_true", help="append candidate to separate private parameter store")
    learn.add_argument("--as-of", help="exclusive settled-data cutoff, timezone required")
    learn.add_argument("--report", metavar="VERSION", help="score unseen frozen challenger evidence only")
    learn.add_argument("--store", help="private parameter destination; source database unchanged")
    promotion = commands.add_parser("parameters-promote", help="explicit owner-approved future-boundary activation or reversal")
    promotion.add_argument("version")
    promotion.add_argument("--effective-matchup", required=True, type=int)
    promotion.add_argument("--approved-by", required=True)
    promotion.add_argument("--store", help="private parameter store")
    backfill = commands.add_parser("learn-backfill", help="import retrospective actuals into separate private evidence; no ESPN writes")
    backfill.add_argument("--season", required=True, type=int)
    backfill.add_argument("--from-file", help="replay saved ESPN player response, without network")
    backfill.add_argument("--fetch", action="store_true", help="exactly one paced historical player read, no pagination")
    backfill.add_argument("--store", help="separate private backfill destination")
    audit = commands.add_parser("stream-audit", help="read final credited stream results from local evidence only")
    audit.add_argument("--matchup", type=int)
    pundit = commands.add_parser("pundits", help="creator takes: token-free polls, capped extraction, private scorecard")
    pundit_commands = pundit.add_subparsers(dest="pundits_command", required=True)
    pundit_poll = pundit_commands.add_parser("poll", help="detect new items, extract within the daily cap, settle scores")
    pundit_poll.add_argument("--force", action="store_true", help="ignore the 07:00-23:00 Pacific window")
    pundit_poll.add_argument("--detect-only", action="store_true", help="record new items and coverage; no model calls")
    pundit_poll.add_argument("--max-age-hours", type=float, default=48, help="extract only items published this recently")
    pundit_poll.add_argument("--jitter", type=int, default=0, help="random delay up to N seconds before polling")
    pundit_commands.add_parser("score", help="settle prospective take scores from local evidence; token-free")
    pundit_commands.add_parser("report", help="recent takes, coverage, scorecard and hypothesis backlog")
    pundit_commands.add_parser("backlog", help="mechanisms cited ahead of our stats, with evidence")
    pundit_commands.add_parser("seed", help="import paraphrased research takes with known publication times")
    judge = commands.add_parser("judge", help="judge-v1: capped structured Claude answers, display only")
    judge_commands = judge.add_subparsers(dest="judge_command", required=True)
    judge_run = judge_commands.add_parser("run", help="save today's questions, ask within the caps, settle scores")
    judge_run.add_argument("--no-ask", action="store_true", help="save questions and settle scores; no model calls")
    judge_commands.add_parser("score", help="settle prospective answer scores from local evidence; token-free")
    judge_commands.add_parser("report", help="spend, scorecard and recent answers")
    fraud = commands.add_parser("fraud-watch", help="fraud-watch-v1: fragile-production flags; token-free")
    fraud_commands = fraud.add_subparsers(dest="fraud_command", required=True)
    fraud_commands.add_parser("run", help="compute, save the run autopilot reads, freeze today and settle scores")
    fraud_commands.add_parser("score", help="settle prospective flag scores from local box lines")
    fraud_commands.add_parser("report", help="most fragile players now, with flags and the scorecard")
    fraud_replay = fraud_commands.add_parser("replay", help="read-only: low_minutes_high_rate replayed on past days from box lines")
    fraud_replay.add_argument("--json", action="store_true")
    commands.add_parser("teammate-out", help="teammate-out-v1 saved tags and scorecard; read-only")
    role_parser = commands.add_parser("role", help="role-v1: each player's role and whether it is growing, with its "
                                      "cause; our roster by default; read-only, display only")
    role_parser.add_argument("players", nargs="*", metavar="NAME", help="any player (ours, free agent or rival)")
    role_parser.add_argument("--json", action="store_true")
    reliability_parser = commands.add_parser("reliability", help="reliability-v1: scoring spread and floor "
                                             "across the last 15 played games; read-only, unproven")
    reliability_parser.add_argument("players", nargs="*", metavar="NAME", help="our roster by default")
    reliability_parser.add_argument("--team", type=int, metavar="ID", help="limit to a saved fantasy roster")
    reliability_parser.add_argument("--json", action="store_true")
    pundit_minutes_parser = commands.add_parser(
        "pundit-minutes", help="pundit-minutes-v1: learned minutes edge of pundit calls by claim, creator and age, "
                               "and each player's live shift; read-only, shadow")
    pundit_minutes_parser.add_argument("--json", action="store_true")
    gap_parser = commands.add_parser("gap", help="gap-board-v1: players whose last-5 form sits 6+/g from ESPN's "
                                     "projection, with minutes, teammate and pundit causes; read-only, display only")
    gap_parser.add_argument("--score", action="store_true", help="the prospective scorecard (judge 2027-01-15)")
    gap_parser.add_argument("--json", action="store_true")
    value_parser = commands.add_parser("value-read", help="value-read-v1: market price vs our corrected value for any "
                                       "player, and how much luck or minutes explain the gap; read-only, display only")
    value_parser.add_argument("players", nargs="*", metavar="NAME", help="any saved player (ours, free agent or rival)")
    value_parser.add_argument("--who", choices=("all", "ours", "free", "rivals"), default=None,
                              help="default: ours, or everyone when NAMEs are given")
    value_parser.add_argument("--json", action="store_true")
    card_parser = commands.add_parser("card", help="player-card-v1: one value and one verdict (hold, sell, drop "
                                      "candidate, buy, avoid, fair) per player with its reasons; read-only, display only")
    card_parser.add_argument("players", nargs="*", metavar="NAME", help="any saved player (ours, free agent or rival)")
    card_parser.add_argument("--who", choices=("all", "ours", "free", "rivals"), default=None,
                             help="default: ours, or everyone when NAMEs are given")
    card_parser.add_argument("--verdict", choices=("hold", "sell", "drop candidate", "buy", "avoid", "fair"))
    card_parser.add_argument("--json", action="store_true")
    move_list_parser = commands.add_parser("move-list", help="move-list-v1: this week's adds, drops and trades ranked "
                                           "by the change in our playoff odds, title odds beside; read-only ESPN "
                                           "access, display only")
    move_list_parser.add_argument("--saved", action="store_true", help="print the last saved list without new reads")
    move_list_parser.add_argument("--trials", type=int, default=2000)
    move_list_parser.add_argument("--limit", type=int, default=15)
    move_list_parser.add_argument("--json", action="store_true")
    move_list_parser.add_argument("--log", nargs=2, metavar=("OUTCOME", "TEXT"),
                                  help="record a move you acted on: sent, made or passed, and what it was")
    move_list_parser.add_argument("--settle", nargs=2, metavar=("ID", "OUTCOME"),
                                  help="record how a logged move ended: accepted, declined, countered or expired")
    move_list_parser.add_argument("--history", action="store_true", help="print the move log")
    upside_parser = commands.add_parser("upside", help="upside-v1: rest-of-season band from historical analogs, "
                                        "chance of finishing above replacement, and the gap to the market price; "
                                        "read-only, display only")
    upside_parser.add_argument("players", nargs="*", metavar="NAME", help="any saved player (ours, free agent or rival)")
    upside_parser.add_argument("--who", choices=("all", "ours", "free", "rivals"), default=None,
                               help="default: ours, or everyone when NAMEs are given")
    upside_parser.add_argument("--sort", choices=("median", "edge", "replacement", "up"), default=None,
                               help="default: median for ours, edge otherwise")
    upside_parser.add_argument("--limit", type=int, default=30)
    upside_parser.add_argument("--json", action="store_true")
    luck_parser = commands.add_parser("luck", help="luck-neutral-v1: how much of each player's last five and season "
                                      "is shooting luck, and the value without it; read-only, display only")
    luck_parser.add_argument("players", nargs="*", metavar="NAME", help="any saved player (ours, free agent or rival)")
    luck_parser.add_argument("--score", action="store_true", help="the prospective scorecard (judge 2027-01-25)")
    luck_parser.add_argument("--json", action="store_true")
    momentum_parser = commands.add_parser("momentum", help="momentum-v1: growing, steady or shrinking over the next "
                                          "2 weeks, with what drives it; our roster by default; read-only, display only")
    momentum_parser.add_argument("players", nargs="*", metavar="NAME", help="any player (ours, free agent or rival)")
    momentum_parser.add_argument("--json", action="store_true")
    absence_parser = commands.add_parser("absence", help="absence-v1: current absences, official report and flags; "
                                         "display only")
    absence_parser.add_argument("--run", action="store_true", help="read the official report now and rebuild")
    absence_parser.add_argument("--json", action="store_true")
    limbo_parser = commands.add_parser("limbo", help="limbo-v1: hold or pivot on our players away with no timeline; "
                                       "read-only, display only")
    limbo_parser.add_argument("--json", action="store_true")
    limbo_parser.add_argument("--sensitivity", action="store_true",
                              help="limbo-sensitivity-v1: the verdict over 729 kernel weightings")
    limbo_parser.add_argument("--compare", action="store_true", help="each case against the player, trait by trait")
    limbo_parser.add_argument("--score-similarity", action="store_true",
                              help="limbo-llm-weights-v1: score cases by rubric-v1 (Codex gpt-6.1-terra, Claude Sonnet "
                                   "fallback $2.00/day); cached, rescored only when a situation changes")
    limbo_parser.add_argument("--player", action="append", default=[], metavar="NAME",
                              help="with --score-similarity: only this player")
    limbo_parser.add_argument("--study", action="store_true",
                              help="with --score-similarity: the checked-in study (Murray as of 11-14, both passes and "
                                   "runs) and the walk-forward (each curve case against earlier cases, anonymized)")
    stash_parser = commands.add_parser("stash", help="stash-board-v1: injured or away players on rival rosters, free agency "
                                       "or waivers worth a spot; read-only, display only, unproven")
    stash_parser.add_argument("--json", action="store_true")
    stash_parser.add_argument("--capture", action="store_true",
                              help="the out-starter step now: freeze today's board once and add drop watches")
    stash_parser.add_argument("--watches", action="store_true", help="list drop watches")
    stash_parser.add_argument("--score", action="store_true", help="grade frozen boards at 30 and 60 days")
    news = commands.add_parser("news", help="news-watch-v1: web news status of our players; read-only unless --run")
    news.add_argument("--run", action="store_true", help="search now: routine on Codex gpt-6.1-terra (150 calls/day), alert tier on Claude Opus ($0.75/call, $12.00/day)")
    news.add_argument("--player", action="append", default=[], metavar="NAME",
                      help="with --run: only these players (roster or trade watch), ignoring the schedule")
    news.add_argument("--json", action="store_true")
    tag = commands.add_parser("tags", help="bench-risk-v1 display tag; token-free")
    tag_commands = tag.add_subparsers(dest="tags_command", required=True)
    tag_commands.add_parser("run", help="compute, save the run, freeze today and settle")
    tag_commands.add_parser("score", help="settle prospective tag scores from local box lines")
    tag_commands.add_parser("report", help="tagged players now, with evidence and the scorecard")
    pundit_evidence = pundit_commands.add_parser("evidence", help="read API preview: current takes and bounded adjustments")
    pundit_evidence.add_argument("player_ids", nargs="+", type=int)
    pundit_evidence.add_argument("--as-of")
    stats = commands.add_parser("stats", help="private NBA game data for research; read-only, token-free")
    stats_commands = stats.add_subparsers(dest="stats_command", required=True)
    stats_pull = stats_commands.add_parser("pull", help="store one date's finished games, lines and league-wide stats")
    stats_pull.add_argument("--date", type=date.fromisoformat, required=True)
    stats_pull.add_argument("--nba-stats", action="store_true", help="also try stats.nba.com (stalls from this Mac)")
    stats_backfill = stats_commands.add_parser("backfill", help="paced, resumable pull of current-season dates")
    stats_backfill.add_argument("--from", dest="start", type=date.fromisoformat, required=True)
    stats_backfill.add_argument("--to", dest="end", type=date.fromisoformat, required=True)
    stats_backfill.add_argument("--nba-stats", action="store_true", help="also try stats.nba.com (stalls from this Mac)")
    stats_lines = stats_commands.add_parser("lines", help="capture pregame lines and props, read fresh")
    stats_lines.add_argument("--date", type=date.fromisoformat)
    stats_lines.add_argument("--due", action="store_true",
                             help="only events in a capture slot (3-8h, 40-80m, 0-20m before tip) not yet taken")
    stats_clean = stats_commands.add_parser("clean", help="rebuild the derived clean layer and its quality report")
    stats_clean.add_argument("--from-season", type=int, default=2020, help="first season end year (default 2020)")
    stats_fetch = stats_commands.add_parser("fetch", help="download the pinned public backtest archive, then run `stats clean`")
    stats_fetch.add_argument("--from-season", type=int, default=2020, help="first season end year (default 2020)")
    stats_fetch.add_argument("--all", action="store_true", help="every archived family, not only what `stats clean` reads")
    stats_commands.add_parser("manifest", help="pin the local archive's public files in research/data")
    stats_coverage = stats_commands.add_parser("coverage", help="pregame line and props coverage by time before tip")
    stats_coverage.add_argument("--since", type=date.fromisoformat, help="first slate date (default season start)")
    stats_dataverse = stats_commands.add_parser("dataverse", help="new SportsDataverse files for one season")
    stats_dataverse.add_argument("--season", type=int, help="end year, e.g. 2026 for 2025-26 (default: current)")
    stats_commands.add_parser("daily", help="yesterday's games, today's lines and new SportsDataverse files; heartbeat")
    commands.add_parser("status")
    policy = commands.add_parser("policy", help="read local policy or remove an owner protection")
    policy_change = policy.add_mutually_exclusive_group()
    policy_change.add_argument("--unprotect", type=int, metavar="PLAYER_ID")
    policy_change.add_argument("--guard-hold", type=int, metavar="PLAYER_ID",
                               help="owner guarded hold: never a planned drop; Moves warns at +10/game")
    policy_change.add_argument("--unguard-hold", type=int, metavar="PLAYER_ID")
    policy_change.add_argument("--no-timeline", metavar="PLAYER",
                               help="owner override: planners price no games for him before --until (news-watch-v1)")
    policy_change.add_argument("--clear-no-timeline", metavar="PLAYER")
    policy_change.add_argument("--prune-expired", action="store_true",
                               help="remove IR holds and no-timeline entries whose date has passed")
    policy.add_argument("--until", type=date.fromisoformat, help="with --no-timeline: YYYY-MM-DD")
    commands.add_parser("serve")
    commands.add_parser("lab", help="capture eligible forecasts and evaluate final games locally")
    commands.add_parser("radar", help="archive league activity and assess read-only pickup scenarios")
    commands.add_parser("lineup-history", help="save every team's finished daily lineups (trailing 28 days); read-only ESPN access")
    commands.add_parser("breakouts", help="scan opportunity changes and evaluate frozen forecasts; read-only ESPN access")
    connect = commands.add_parser("connect")
    connect.add_argument("--league", type=int, required=True)
    connect.add_argument("--season", type=int, required=True)
    plan = commands.add_parser("lineup")
    plan.add_argument("--account")
    plan.add_argument("--date", type=date.fromisoformat)
    plan.add_argument("--future-days", type=int, default=None,
                      help="future days to include, 0–7 (default: 7 for dry runs, 0 with --apply-lineup)")
    mode = plan.add_mutually_exclusive_group()
    mode.add_argument("--apply-lineup", action="store_true")
    mode.add_argument("--dry-run", action="store_true", help="default; never submit moves")
    mode.add_argument("--auto", action="store_true", help="today only; submit gains of at least 1 FPTS before locks")
    swap = commands.add_parser("swap", help="preview one approved free-agent add/drop; --apply submits it")
    swap.add_argument("--account")
    swap.add_argument("--add")
    swap.add_argument("--drop")
    swap.add_argument("--add-id", type=int)
    swap.add_argument("--add-name")
    swap.add_argument("--drop-id", type=int)
    swap.add_argument("--drop-name")
    swap.add_argument("--allow-matchup-risk", action="store_true", help="owner override for lead-guard-v1")
    swap.add_argument("--apply", action="store_true")
    swap.add_argument("--next-day", action="store_true",
                      help="after today's lock: target the next scoring period (preview states the effective date)")
    waiver = commands.add_parser("waiver", help="preview one approved waiver claim; --apply files it (docs/roster-swap.md)")
    waiver.add_argument("--account")
    waiver_action = waiver.add_mutually_exclusive_group()
    waiver_action.add_argument("--add", help="exact name of a player on waivers")
    waiver_action.add_argument("--list", action="store_true", help="our pending claims, read-only")
    waiver_action.add_argument("--cancel", metavar="CLAIM_ID", help="cancel one pending claim (preview unless --apply)")
    waiver_action.add_argument("--report", action="store_true",
                               help="waiver-report-v1: every processed claim, its winner, the losing bids and our priority, read-only")
    waiver_action.add_argument("--watch", action="store_true",
                               help="claim-watch-v1: waiver players at or above our hold bar, from Radar's saved capture, read-only")
    waiver.add_argument("--drop")
    waiver.add_argument("--allow-held-drop", action="store_true",
                        help="owner override: let the claim drop a guarded hold or autopilot hold pin")
    waiver.add_argument("--allow-injured", action="store_true",
                        help="owner override: claim a player ESPN lists injured (a stash; he lands on the bench)")
    waiver.add_argument("--next-matchup", action="store_true",
                        help="owner override: this matchup's adds are used up but the claim processes after the rollover")
    waiver.add_argument("--apply", action="store_true")
    waiver.add_argument("--json", action="store_true", help="JSON output for --report")
    pilot = commands.add_parser("autopilot", help="guarded scheduled roster run (config mode off/shadow/live); see docs/autopilot.md")
    pilot.add_argument("--account")
    pilot_action = pilot.add_mutually_exclusive_group()
    pilot_action.add_argument("--status", action="store_true", help="read-only state, hold list and unresolved swaps")
    pilot_action.add_argument("--readiness", action="store_true",
                              help="read-only go-live checks before --mode live; changes nothing, exits 1 if not ready")
    pilot_action.add_argument("--halt", action="store_true", help="create the kill-switch file and journal an owner halt")
    pilot_action.add_argument("--resume", action="store_true", help="owner clear: remove the kill switch, acknowledge swap events")
    pilot_action.add_argument("--mode", choices=("off", "shadow", "live"), help="set autopilot.mode")
    pilot_action.add_argument("--pin-hold", type=int, metavar="PLAYER_ID", help="owner pin: always hold")
    pilot_action.add_argument("--pin-droppable", type=int, metavar="PLAYER_ID", help="owner pin: never computed as a hold")
    pilot_action.add_argument("--unpin", type=int, metavar="PLAYER_ID")
    pilot_action.add_argument("--signal-off", metavar="NAME",
                              help="keep a learning-loop signal (signal_gate.py) out of the core model whatever its "
                                   "gate says: pundit-minutes, borrowed-role, news-limit or news-returns")
    pilot_action.add_argument("--signal-on", metavar="NAME", help="undo --signal-off: the signal follows its gate again")
    pilot_action.add_argument("--minutes-trend", choices=("on", "off"),
                              help="owner switch for minutes-trend-v1.1 in autopilot values; off is the rollback")
    pilot_action.add_argument("--rest-risk", choices=("on", "off"), help="per-date planner rest discounts (default on; off restores constant day prices)")
    pilot_action.add_argument("--durability", choices=("on", "off"), help="games-missed-v2.1 durability in keep costs (keep-cost-v2, default on; off restores keep-cost-v1)")
    pilot_action.add_argument("--march", choices=("on", "off"), help="march-v1 light March schedule term in keep costs and trade whatif (default on; off removes it)")
    pilot_action.add_argument("--role-trajectory", choices=("on", "off"), help="role-v1.1 in the week planner: borrowed-role price and stream margin (default on; off restores prior plans)")
    pilot_action.add_argument("--fa-realized", choices=("on", "off"), help="fa-realized-v1: free agents and recent pickups shrink toward their realized per-game, 10-game weight (default on; off restores ESPN minus fa_bias exactly)")
    pilot_action.add_argument("--observed", choices=("on", "v1", "off"), help="observed-v1.1: players with 3+ played games in 15 days valued halfway between their last 5 and season FPTS per played game, no ESPN term (owner 2026-11-21); a cold slump (10+ games, last 5 at most 80%% of the earlier mean) keeps a quarter of the slump (owner 2026-11-26, cold-slump-v1). Default on; v1 restores halfway everywhere; off restores fa-/roster-realized-v1 values exactly")
    pilot_action.add_argument("--playoff-push", choices=("on", "off"), help="playoff-push-v1: in playoff matchups only, 4 rotating spots and any gain that clears the 80%% pool check (owner 2026-11-22; default on)")
    pilot_action.add_argument("--stream-worth", choices=("on", "health", "since", "off"), help="stream-worth-v1.1: an unattended add must have played 85%% of his team's games in 15 days and the latest (health, the default since 2026-11-22); on also needs 2+ credited starts while held; since (stream-worth-v1.2) counts only games since he joined his team or came off OUT; off neither")
    pilot_action.add_argument("--roster-realized", choices=("on", "off"), help="roster-realized-v1: our own players' values (hold bar, drops, trade our-price) shrink toward their realized per-game (default on; off restores the projection-only values, recent pickups keep --fa-realized)")
    pilot_action.add_argument("--free-moves", choices=("on", "off"), help="free-move execution switch (default on; mode off disables all execution)")
    pilot_action.add_argument("--risk-budget", type=float, metavar="POINTS", help="Matchup keep-cost risk budget, default 0")
    pilot_action.add_argument("--rotating-spots", type=int, metavar="N",
                              help="rotating-spots-v1.3: the N lowest-valued eligible players within 3/g of the hold bar are droppable; 0 disables")
    pilot_action.add_argument("--min-gain", type=float, metavar="POINTS",
                              help="smallest matchup gain a paid swap must add, after the 80%% pool check (default 15; autopilot-knobs-v2)")
    pilot_action.add_argument("--daily-cap", type=int, metavar="N",
                              help="paid swaps per Pacific day, 0-7, still one per run (default 1; autopilot-knobs-v2)")
    pilot_action.add_argument("--deny", type=int, metavar="PLAYER_ID",
                              help="owner denylist: autopilot and the planners never add him (needs --reason)")
    pilot_action.add_argument("--undeny", type=int, metavar="PLAYER_ID")
    pilot_action.add_argument("--approve-plan", action="store_true", help="preview the fresh week path; --confirm saves it")
    pilot_action.add_argument("--cancel-plan", action="store_true", help="clear this account's approved plan")
    pilot.add_argument("--confirm", action="store_true", help="save --approve-plan")
    pilot.add_argument("--reason", help="owner halt note, or the --deny reason")
    pilot.add_argument("--until", metavar="YYYY-MM-DD", help="--deny lapses after this Pacific date (inclusive)")
    injuries = commands.add_parser("injuries", help="ESPN injury feed on our roster, this week's and next week's opponents, with changes; read-only")
    injuries.add_argument("--team", action="append", default=[], help="another fantasy team name or id")
    injuries.add_argument("--refresh", action="store_true", help="run a fresh read-only Radar capture first")
    injuries.add_argument("--json", action="store_true")
    playbook = commands.add_parser("playbook", help="playbook-v1: snipe backtest and board, flier candidates and scorecard; read-only")
    playbook.add_argument("--json", action="store_true")
    streaming = commands.add_parser("streaming", help="streaming-study-v1: every manager's adds against what each replaced; read-only")
    streaming.add_argument("--team", action="append", default=[], metavar="ID|NAME", help="list this team's adds (default: ours)")
    streaming.add_argument("--spots", action="store_true", help="rival-spots-v1: stream spots, holds, pattern and this week's prediction (shadow)")
    streaming.add_argument("--replay", action="store_true", help="with --spots: the walk-forward replay of finished matchups (descriptive)")
    streaming.add_argument("--mistakes", action="store_true", help="mistakes-v1: re-adds, quick churn and drops a rival wanted, ours vs the league")
    streaming.add_argument("--waivers", action="store_true", help="waivers-v1: waiver claims vs free-agent adds, and how often a dropped player is claimed before he clears")
    streaming.add_argument("--json", action="store_true")
    odds = commands.add_parser("odds", help="odds-why-v1: explain headline matchup odds changes between saved captures, any size; read-only")
    odds.add_argument("--since", help="ISO time to compare the latest capture against (default: today's first, Pacific)")
    odds.add_argument("--json", action="store_true")
    overlap = commands.add_parser("game-overlap", help="game-overlap-v1: saved matchup's same-NBA-game scoring exposure, display only")
    overlap.add_argument("--json", action="store_true")
    holds = commands.add_parser("holds", help="hold-cost-v1: saved holds and their matchup cost; read-only")
    holds.add_argument("--json", action="store_true")
    next_week = commands.add_parser("next-week", help="next-week-v1: add-path plan over next matchup week from Radar's saved snapshot, and its scorecard; read-only")
    next_week.add_argument("--score", action="store_true", help="frozen plans against each finished week's credited results")
    next_week.add_argument("--rotate", action="append", default=[], metavar="NAME", help="scenario: lift this player off the hold list (never a guarded hold or pin)")
    next_week.add_argument("--for", dest="for_", metavar="NAME", help="free agents in place of this rostered player, ranked by next week's lineup delta; display only")
    next_week.add_argument("--json", action="store_true")
    deadweek = commands.add_parser("deadweek", help="deadweek-desk-v1: this matchup's expiring adds, saved odds and what they buy next week; read-only, display only")
    deadweek.add_argument("--json", action="store_true")
    whatif = commands.add_parser("whatif", help="engine price of one add, drop or swap per matchup day; Radar's saved snapshot, read-only")
    whatif.add_argument("--add", help="free agent name or id; alone, the engine picks the best legal drop")
    whatif.add_argument("--drop", help="rostered player name or id; alone, the cost of losing him; in trade mode, the forced drop")
    whatif.add_argument("--next-week", action="store_true", help="search next matchup with a fresh add budget; display only")
    whatif.add_argument("--next-day", action="store_true", help="the swap takes effect tomorrow")
    whatif.add_argument("--activate", metavar="NAME", help="our IR player moves to the bench in place of an add; give --drop")
    whatif.add_argument("--sits", action="append", default=[], metavar="NAME[@YYYY-MM-DD]",
                        help="scenario: this rostered player sits that day (default every remaining day); repeatable")
    whatif.add_argument("--partner", help="trade mode: the other team's name or id (trade workbench snapshot)")
    whatif.add_argument("--give", action="append", default=[], help="trade mode: our player name or id; repeat up to 3")
    whatif.add_argument("--get", action="append", default=[], help="trade mode: their player name or id; repeat up to 3")
    whatif.add_argument("--refresh", action="store_true", help="run a fresh read-only Radar capture first")
    whatif.add_argument("--when", action="store_true", help="earliest safe acquisition date, one row per date")
    whatif.add_argument("--json", action="store_true")
    history = commands.add_parser("swap-history", help="read local transaction audit events")
    history.add_argument("--account")
    runs = commands.add_parser("runs")
    runs.add_argument("--account")
    ops = commands.add_parser("ops-sim", help="offline operations simulator; never submits to ESPN")
    ops.add_argument("--from-day")
    ops.add_argument("--fixture")
    ops.add_argument("--sweep", type=int)
    ops.add_argument("--seconds", type=float, default=120)
    ops.add_argument("--out", default="/tmp/courtside-ops-sim")
    args = parser.parse_args()
    if args.command == "ops-sim":
        from pathlib import Path
        from . import ops_sim
        if args.sweep is not None:
            if args.sweep < 1 or args.seconds <= 0:
                parser.error("--sweep and --seconds must be positive")
            result = ops_sim.sweep(args.sweep, args.out, seconds=args.seconds)
        elif args.from_day:
            from .backtest import read_only_db
            try:
                with read_only_db() as db:
                    scenario = ops_sim.from_day(db, args.from_day)
                result = ops_sim.run(scenario)
            except ValueError as error:
                result = {"unavailable": str(error)}
        elif args.fixture:
            result = ops_sim.run(json.loads(Path(args.fixture).read_text()))
        else:
            result = ops_sim.run(ops_sim.generated(0))
        print(json.dumps(result, indent=2))
        if result.get("failures") or result.get("unavailable"):
            raise SystemExit(1)
        return
    if args.command == "lost-starts":
        from .backtest import read_only_db
        if args.crowded:
            from .crowded_days import report
        else:
            from .lost_starts import report
        with read_only_db() as db:
            print(json.dumps(report(db), indent=2))
        return
    if args.command == "publish":
        if args.upload == "":
            args.upload = os.environ.get("COURTSIDE_PUBLISH_URL")
            if not args.upload:
                parser.error("--upload requires a URL or COURTSIDE_PUBLISH_URL")
        if not args.out and args.upload is None:
            parser.error("publish requires --out or --upload")
    if args.command == "stream-audit":
        from .stream_audit import read_only_report
        print(json.dumps(read_only_report(matchup_id=args.matchup), indent=2))
        return
    if args.command == "backtest":
        if args.moments:
            from .moments import read_only_report
        else:
            from .backtest import read_only_report
        print(json.dumps(read_only_report(), indent=2))
        return
    if args.command == "season-backtest":
        from .season_backtest import run
        try:
            print(json.dumps(run(out=args.out, fetch_missing=args.fetch_missing, coverage_summaries=args.coverage_summaries)))
        except Exception as error:
            # Paths/status only on success; never print ESPN text or fit values.
            parser.exit(1, 'Season research failed: ' + type(error).__name__ + '\n')
        return
    if args.command == "season-coverage":
        from .season_coverage import report
        try:
            print(json.dumps(report(summaries=args.summaries, out=args.out)))
        except Exception as error:
            parser.exit(1, 'Season coverage failed: ' + type(error).__name__ + '\n')
        return
    if args.command == "injury-returns":
        from .injury_feed import read_only_report
        print(json.dumps(read_only_report(), indent=2))
        return
    if args.command == "minutes-trend":
        from .minutes_trend import read_only_report
        print(json.dumps(read_only_report(with_replay=args.replay), indent=2))
        return
    if args.command == "rest-risk":
        from . import rest_risk, whatif
        store = SQLiteStore()
        try:
            if args.score:
                result = rest_risk.score(store)
            else:
                _, _, ctx = whatif._load(store)
                result = rest_risk.report(store, ctx)
                if args.save:
                    rest_risk.save(store.db, result)
            print(json.dumps(result, indent=2) if args.json else rest_risk.text(result))
        finally:
            store.close()
        return
    if args.command == "durability":
        if args.forward_test:
            from . import games_missed_forward
            card = games_missed_forward.read_only()
            print(json.dumps(card, indent=2) if args.json else games_missed_forward.text(card))
            return
        if args.season_risk:
            from .games_missed import read_only_report, read_only_ranked, ranked_text
            print(read_only_report(args.player) if args.player else ranked_text(read_only_ranked(args.team)))
            return
        from .durability import read_only_report
        print(json.dumps(read_only_report(), indent=2))
        return
    if args.command == 'player-value':
        return player_value_command(args)
    if args.command == "calibrate":
        from .opportunity import read_only_report
        print(json.dumps(read_only_report(), indent=2))
        return
    if args.command in {"learn", "parameters-promote", "learn-backfill"}:
        from . import learned
        from .backtest import read_only_db
        source = read_only_db()
        destination = None
        try:
            accounts = source.execute('SELECT id,season FROM accounts').fetchall()
            if len(accounts) != 1:
                parser.error('Learning requires exactly one connected account')
            aid, season = accounts[0]
            if args.command == 'learn':
                cutoff = args.as_of or learned.now()
                if learned.utc(cutoff) > learned.utc(learned.now()):
                    parser.error('--as-of cannot be in the future')
                destination = learned.connect(args.store, write=args.save)
                if args.report:
                    if destination is None:
                        parser.error('No saved candidates')
                    result = learned.prospective_report(destination, source, args.report)
                else:
                    current = source.execute('SELECT MAX(matchup_id) FROM simulation_replays WHERE account_id=? AND season=?', (aid, season)).fetchone()[0] or 0
                    base = learned.champion(destination, aid, season, current)
                    result = learned.learn(source, aid, season, cutoff, base)
                    if args.save:
                        learned.save_set(destination, result)
            elif args.command == 'parameters-promote':
                destination = learned.connect(args.store, write=True)
                result = learned.promote(destination, source, aid, season, args.version,
                                         args.effective_matchup, args.approved_by, learned.now())
            else:
                from . import learned_backfill
                from espn.lineup import scoring_items
                if bool(args.from_file) == bool(args.fetch):
                    parser.error('Choose one of --from-file or --fetch')
                if args.season >= season:
                    parser.error('Backfill requires an earlier season')
                if args.fetch:
                    account = learned_backfill.read_account(source, learned.root())
                    artifact = learned_backfill.fetch_players(account, args.season)
                else:
                    raw = json.loads(open(args.from_file).read())
                    artifact = raw if isinstance(raw, dict) else {'source': 'espn_player_period', 'season': args.season,
                                'retrieved_at': learned.now(), 'grade': 'after_the_fact', 'players': raw}
                if artifact['season'] != args.season:
                    parser.error('Wrong season in input')
                scoring = learned_backfill.cached_scoring(source)
                destination = learned.connect(args.store, write=True)
                result = learned_backfill.import_actuals(destination, artifact, scoring)
            print(json.dumps(result, indent=2))
        except (ValueError, OSError, EspnError) as error:
            # Raw ESPN exceptions can carry server text. Credentials stay private.
            parser.exit(1, 'Learning command failed: ' + type(error).__name__ + '\n')
        finally:
            source.close()
            if destination is not None:
                destination.close()
        return
    if args.command == "simulate":
        from .simulation import capture
        result = capture(args.through)
        print(json.dumps({"captured_at": result["captured_at"], "through": result["through"], "chance": result["days"][-1]["chance"], "label": result["days"][-1]["label"]}))
        return
    if args.command == "season" and args.forecast:
        from .season_v2 import set_forecast_choice
        store = SQLiteStore()
        try:
            accounts = store.db.execute("SELECT id FROM accounts").fetchall()
            if len(accounts) != 1:
                parser.error("--forecast needs exactly one connected account")
            choice = set_forecast_choice(store, accounts[0][0], args.forecast, datetime.now(timezone.utc))
        finally:
            store.close()
        print(json.dumps({"private_season_forecast": choice}))
        return
    if args.command == "season":
        from .season import capture
        if args.trials < 1:
            parser.error('--trials must be positive')
        result = capture(trials=args.trials, seed=args.seed)
        print(json.dumps({key: result[key] for key in ('captured_at', 'matchup_id', 'weeks_remaining', 'trials', 'headline')}))
        return
    if args.command == "trades" and (args.watch or args.watches or args.unwatch is not None):
        from . import trade_watch
        store = SQLiteStore()
        try:
            if args.watch:
                if not (args.partner and args.give and args.get):
                    parser.error("--watch needs --partner, --give and --get")
                trade_watch.add(store, partner=args.partner, give=args.give, get=args.get)
            elif args.unwatch is not None:
                trade_watch.remove(store, args.unwatch)
            print(trade_watch.text(trade_watch.watches(store)))
        except trade_watch.Unavailable as error:
            print(f"trade watch blocked: {error}")
            return 1
        finally:
            store.close()
        return
    if args.command == "trades":
        from .trades import capture
        if args.trials < 1:
            parser.error('--trials must be positive')
        try:
            result = capture(weeks=args.weeks, trials=args.trials, seed=args.seed)
        except Exception:
            # ESPN/network errors can contain credentials or private URLs.
            parser.exit(1, json.dumps({'error': 'Trade analysis failed; saved report retained.'})+'\n')
        print(json.dumps(result))
        return
    if args.command == "lineup-history":
        from . import lineup_history
        store = SQLiteStore()
        try:
            account = store.get_account()
            client = EspnClient(account["espn_s2"], account["swid"], account["league_id"], account["season"])
            print(json.dumps({"written": lineup_history.collect(store, client, account)}))
        finally:
            store.close()
        return
    if args.command == "breakouts":
        from .breakouts import run_once
        result = run_once()
        print(json.dumps({"version": result["version"], "as_of": result["as_of"],
                          "coverage": result["coverage"], "metrics": result["metrics"],
                          "decision_metrics": result["decision_metrics"],
                          "watches": [{"name": r["name"], "uplift": r["uplift"], "evidence": r["evidence_label"], "fit": r["fit"]}
                                      for r in result["rows"] if r["watch"]]}, indent=2))
        return
    if args.command == "injuries":
        from . import injury_report, season, tags
        if args.refresh:
            from .radar import run_once
            run_once()
        store = SQLiteStore()
        try:
            account = store.db.execute('SELECT id,season FROM accounts').fetchall()
            if len(account) != 1:
                print("injuries blocked: one connected account is required")
                return 1
            saved = store.get_preference(f"radar:{account[0][0]}:{account[0][1]}", {})
            owners = tags.owners(store.db, *account[0])
            names = {o['team_id']: o['team'] for o in owners.values() if o.get('team')}
            teams = [("ours", saved.get("our_team")), ("this week", saved.get("opponent_id"))]
            later = ((season.report(store).get('forecast') or {}).get('four_week') or {}).get('matchups') or []
            teams += [(f"week {m['week']}", m['opponent_id']) for m in later[1:2]]
            for wanted in args.team:
                hit = [tid for tid, n in names.items() if str(tid) == wanted or wanted.lower() in n.lower()]
                if len(hit) != 1:
                    print(f"injuries blocked: {'no' if not hit else 'ambiguous'} team match for {wanted!r}")
                    return 1
                teams.append(("asked", hit[0]))
            seen = set()
            teams = [(label, tid) for label, tid in teams if tid is not None and not (tid in seen or seen.add(tid))]
            result = injury_report.report(store, saved, owners, teams)
        except ValueError as error:
            print(f"injuries blocked: {error}")
            return 1
        finally:
            store.close()
        print(json.dumps(result, indent=2) if args.json else injury_report.text(result))
        return
    if args.command == "news":
        from . import news_watch
        store = SQLiteStore()
        try:
            if args.run:
                only = None
                if args.player:
                    from .whatif import Unavailable as Missing, find
                    cards = news_watch.subjects(store)
                    try:
                        only = [find(cards, name)['id'] for name in args.player]
                    except Missing as error:
                        print(f"news blocked: {error}")
                        return 1
                result = news_watch.run(store, only=only)
                if not args.json:
                    print(json.dumps({k: result[k] for k in result if k != 'calls'}, indent=2))
                    for c in result.get('calls', []):
                        print(f"call {c['kind']} · {c['provider']} {c.get('model', '')} · {c['status']} · "
                              f"${c['cost']:.2f} · {c.get('seconds', 0)}s · {c.get('tokens') or '?'} tokens · "
                              f"{', '.join(c['players'])}"
                              + (f" · {c['error']}" if c.get('error') else ''))
            report = news_watch.report(store)
            print(json.dumps(report, indent=2) if args.json else news_watch.text(report))
        finally:
            store.close()
        return
    if args.command == "stash":
        from . import stash_board
        store = SQLiteStore()
        try:
            if args.capture:
                result = stash_board.capture(store)
            elif args.watches:
                result = stash_board.watches(store)
            elif args.score:
                result = stash_board.grade(store)
            else:
                result = stash_board.build(store)
                if not args.json:
                    print(stash_board.text(result))
                    return
            print(json.dumps(result, indent=2, ensure_ascii=False, default=str))
        finally:
            store.close()
        return
    if args.command == "limbo":
        from . import limbo
        store = SQLiteStore()
        try:
            if args.score_similarity:
                from . import limbo_llm
                done = limbo_llm.score(store, args.player, study=args.study)
                print(f"scored: {', '.join(done) or 'nobody in limbo on a trade request'}")
            report = limbo.report(store)
            view = limbo.sensitivity_text if args.sensitivity else limbo.compare_text if args.compare else limbo.text
            print(json.dumps(report, indent=2, ensure_ascii=False) if args.json else view(report))
        finally:
            store.close()
        return
    if args.command == "absence":
        from . import absence
        store = SQLiteStore()
        try:
            if args.run:
                result = absence.run(store)
                if not args.json:
                    print(json.dumps({k: v for k, v in result.items()}, indent=2))
            report = absence.report(store)
            print(json.dumps(report, indent=2) if args.json else absence.text(report))
        finally:
            store.close()
        return
    if args.command == "role":
        from . import role
        from .whatif import Unavailable
        try:
            result = role.read_only_report(args.players)
        except Unavailable as error:
            print(f"role blocked: {error}")
            return 1
        print(json.dumps(result, indent=2) if args.json else role.text(result))
        return
    if args.command == "field":
        from . import field
        try:
            result = field.read_only_report()
        except sqlite3.OperationalError as error:
            result = {"error": str(error)}
        print(json.dumps(result, indent=2) if args.json else field.text(result, full=args.full))
        return 1 if result.get("error") else None
    if args.command == "moves":
        from contextlib import closing
        from . import nba_moves
        from .backtest import read_only_db
        from .games_missed import ReadView
        try:
            with closing(read_only_db()) as db:
                result = nba_moves.build(ReadView(db), datetime.now(timezone.utc))
        except sqlite3.OperationalError as error:
            result = {"error": str(error)}
        print(json.dumps(result, indent=2) if args.json else nba_moves.text(result))
        return 1 if result.get("error") else None
    if args.command == "reliability":
        from . import reliability
        from .whatif import Unavailable
        try:
            result = reliability.read_only_report(args.players, args.team)
        except Unavailable as error:
            print(f"reliability blocked: {error}")
            return 1
        print(json.dumps(result, indent=2) if args.json else reliability.text(result))
        return 1 if result.get('error') else None
    if args.command == "pundit-minutes":
        from . import pundit_minutes
        result = pundit_minutes.read_only_report()
        print(json.dumps(result, indent=2, default=str) if args.json else pundit_minutes.text(result))
        return
    if args.command == "gap":
        from . import gap_board
        result = gap_board.read_only_report(score=args.score)
        print(json.dumps(result, indent=2) if args.json else
              gap_board.score_text(result) if args.score else gap_board.text(result))
        return
    if args.command == "value-read":
        from . import value_read
        result = value_read.read_only_report()
        who = args.who or ('all' if args.players else 'ours')
        print(json.dumps({**result, 'rows': value_read.select(result, args.players, who)}, indent=2) if args.json
              else value_read.text(result, args.players, who))
        return 0
    if args.command == "card":
        from . import player_card, value_read
        result = player_card.read_only_report()
        rows = value_read.select(result, args.players, args.who or ('all' if args.players else 'ours'))
        if args.verdict:
            rows = [r for r in rows if r['verdict'] == args.verdict]
        rows = sorted(rows, key=lambda r: -r['value'])
        print(json.dumps({**result, 'rows': rows}, indent=2) if args.json else player_card.text(result, rows))
        return 0
    if args.command == "move-list":
        from . import move_list
        if args.log or args.settle or args.history:
            store = SQLiteStore()
            try:
                saved = {}
                account = store.db.execute('SELECT id,season FROM accounts').fetchone()
                if account:
                    saved = store.get_preference(f"move_list:{account[0]}:{account[1]}", {})
                now = datetime.now(timezone.utc)
                if args.log:
                    move_list.log(store.db, args.log[0], args.log[1], now=now,
                                  list_generated_at=saved.get('generated_at'))
                if args.settle:
                    move_list.log(store.db, args.settle[1], args.settle[1], now=now, move_id=int(args.settle[0]))
                print(move_list.log_text(move_list.log_rows(store.db)))
            except ValueError as error:
                print(f"move log: {error}")
                return 1
            finally:
                store.close()
            return 0
        if args.saved:
            store = SQLiteStore()
            try:
                account = store.db.execute('SELECT id,season FROM accounts').fetchone()
                result = store.get_preference(f"move_list:{account[0]}:{account[1]}", {}) if account else {}
            finally:
                store.close()
            if not result:
                print("move list: none saved yet; run `courtside move-list`")
                return 1
        else:
            result = move_list.capture(trials=args.trials)
        print(json.dumps(result, indent=2) if args.json else move_list.text(result, args.limit))
        return 0
    if args.command == "upside":
        from . import upside, value_read
        result = upside.read_only_report()
        who = args.who or ('all' if args.players else 'ours')
        rows = value_read.select(result, args.players, who)
        key = {'median': 'median', 'edge': 'edge', 'replacement': 'p_replacement', 'up': 'p_up3'}[
            args.sort or ('median' if who == 'ours' else 'edge')]
        rows = sorted(rows, key=lambda r: (r.get(key) is None, -(r.get(key) or 0)))
        rows = rows if args.players else [r for r in rows if who == 'ours' or 'median' in r][:args.limit]
        print(json.dumps({**result, 'rows': rows}, indent=2) if args.json else upside.text(result, rows))
        return 0
    if args.command == "luck":
        from . import luck
        result = luck.read_only_report(names=args.players, score=args.score)
        print(json.dumps(result, indent=2) if args.json else
              luck.score_text(result) if args.score else luck.text(result))
        return
    if args.command == "momentum":
        from . import momentum
        from .whatif import Unavailable
        try:
            result = momentum.read_only_report(args.players)
        except Unavailable as error:
            print(f"momentum blocked: {error}")
            return 1
        print(json.dumps(result, indent=2) if args.json else momentum.text(result))
        return
    if args.command == "teammate-out":
        from . import teammate_out
        print(json.dumps(teammate_out.read_only_report(), indent=2))
        return
    if args.command == "playbook":
        from . import form_rank, fraud_watch, minutes_trend, next_week, playbook, pundit_sentiment
        from .analytics_context import cached_schedule
        from .radar import report as radar_report
        store = SQLiteStore()
        try:
            account = store.db.execute('SELECT id,season FROM accounts').fetchall()
            if len(account) != 1:
                print("playbook blocked: one connected account is required")
                return 1
            db, (aid, season) = store.db, account[0]
            now = datetime.now(timezone.utc)
            saved = radar_report(store)
            teams = {t['id']: t['name'] for t in saved.get('teams') or []}
            steps = list(((saved.get('add_plan') or {}).get('plan') or {}).get('steps') or [])
            planned = {s['add']['id'] for s in steps} | {s['add_id'] for s in (next_week.latest(db, aid, season) or {}).get('steps') or []}
            lines, scoring = minutes_trend.box_lines(db, aid, season), fraud_watch.league_scoring(db, aid, season)
            first_day = cached_schedule(store, season).get('first')
            start = datetime.fromisoformat(first_day).replace(tzinfo=playbook.PACIFIC) if first_day else now - timedelta(days=30)
            form_ranking = form_rank.report(db, aid, season, now, lines, minutes_trend.points, scoring,
                playbook.rival_adds(db, aid, season, saved.get('our_team'), start),
                minutes_trend.team_context(db, aid, season, lines)[1])
            result = {'form_rank': form_ranking, 'snipe': playbook.snipe(db, aid, season, saved.get('our_team'), planned),
                      'fliers': playbook.fliers(playbook.latest_minutes(db, aid, season, now), playbook.latest_flags(db),
                                                playbook.latest_borrowed(db), playbook.absence_signals(db, now)),
                      'scorecard': playbook.score(db, aid, season, now, lines, minutes_trend.points, scoring),
                      'herd': playbook.herd(playbook.pools(db, aid, season), lines, minutes_trend.points, scoring, now),
                      'pundit_lead': playbook.pundit_lead(db, aid, season, start),
                      'pundit_sentiment': pundit_sentiment.report(db, now),
                      'boards': playbook.score_board(db, aid, season, now, lines, minutes_trend.points, scoring,
                                                     playbook.rival_adds(db, aid, season, saved.get('our_team'), start))}
        finally:
            store.close()
        print(json.dumps(result, indent=2, default=str) if args.json else
              playbook.text(result['snipe'], result['fliers'], teams, result['scorecard'], result['herd'], result['pundit_lead'],
                            result['boards']) + '\n\n' + pundit_sentiment.text(result['pundit_sentiment'])
              + '\n\n' + form_rank.text(result['form_rank']))
        return 0
    if args.command == "streaming" and args.spots:
        from . import rival_spots
        from .radar import report as radar_report
        store = SQLiteStore()
        try:
            account = store.db.execute('SELECT id,season FROM accounts').fetchall()
            if len(account) != 1:
                print("streaming blocked: one connected account is required")
                return 1
            (aid, season), now = account[0], datetime.now(timezone.utc)
            data = rival_spots.load(store.db, aid, season, now)
            if args.replay:
                result = rival_spots.replay(data, now)
                print(json.dumps(result, indent=2, default=str))
                return 0
            ours = radar_report(store).get('our_team')
            result = rival_spots.build(data, now, ours)
            focus = []
            for value in args.team:
                tid = int(value) if str(value).isdigit() else next(
                    (t for t, name in data['names'].items() if (name or '').lower() == value.lower()), None)
                if tid is None:
                    print(f"streaming: no team named {value}")
                    return 1
                focus.append(tid)
            if not focus:  # Default: this week's and next week's opponents.
                for key in ('this_matchup', 'next_matchup'):
                    opponent = ((result['teams'].get(ours) or {}).get(key) or {}).get('opponent')
                    if opponent is not None and opponent not in focus:
                        focus.append(opponent)
            sv1 = rival_spots.streaming_rows(store, aid, season)
            for tid in focus:
                if tid in result['teams'] and tid in sv1:
                    result['teams'][tid]['streaming_v1'] = sv1[tid]
            result['score'] = rival_spots.score(store.db, aid, season, now, data)
        finally:
            store.close()
        print(json.dumps({**result, 'teams': {t: result['teams'][t] for t in focus if t in result['teams']}}, indent=2, default=str)
              if args.json else rival_spots.text(result, focus))
        return 0
    if args.command == "streaming":
        from . import fraud_watch, minutes_trend, streaming_study
        from .analytics_context import cached_schedule
        from .radar import report as radar_report
        store = SQLiteStore()
        try:
            account = store.db.execute('SELECT id,season FROM accounts').fetchall()
            if len(account) != 1:
                print("streaming blocked: one connected account is required")
                return 1
            db, (aid, season) = store.db, account[0]
            saved = radar_report(store)
            teams = {t['id']: t['name'] for t in saved.get('teams') or []}
            first_day = cached_schedule(store, season).get('first')
            start = datetime.fromisoformat(first_day).replace(tzinfo=streaming_study.PACIFIC) if first_day else None
            first_feed = db.execute('SELECT MIN(observed_at) FROM injury_feed_snapshots').fetchone()[0] \
                if db.execute("SELECT 1 FROM sqlite_master WHERE name='injury_feed_snapshots'").fetchone() else None
            box = minutes_trend.box_lines(db, aid, season)
            scoring_rules = fraud_watch.league_scoring(db, aid, season)
            result = streaming_study.report(
                streaming_study.events(db, aid, season), box,
                scoring_rules, teams, datetime.now(timezone.utc),
                lambda at: fraud_watch.latest_feed(db, at), minutes_trend.points,
                datetime.fromisoformat(first_feed) if first_feed else None, start)
        finally:
            store.close()
        focus = [int(t) if str(t).isdigit() else next((i for i, n in teams.items() if n.lower() == t.lower()), None)
                 for t in args.team] or [saved.get('our_team')]
        if args.mistakes and result['status'] == 'ok':
            found = streaming_study.mistakes(result['activity'], result['adds'], saved.get('our_team'))
            print(json.dumps(found, indent=2, default=str) if args.json else streaming_study.mistakes_text(found))
            return 0
        if args.waivers and result['status'] == 'ok':
            found = streaming_study.waivers(result['activity'], result['adds'], box, scoring_rules,
                                            datetime.now(timezone.utc), minutes_trend.points, saved.get('our_team'))
            print(json.dumps(found, indent=2, default=str) if args.json else streaming_study.waivers_text(found))
            return 0
        result.pop('activity', None)
        print(json.dumps(result, indent=2, default=str) if args.json else streaming_study.text(result, focus))
        return 0 if result['status'] == 'ok' else 1
    if args.command == "game-overlap":
        from . import game_overlap
        try:
            result = game_overlap.report()
        except sqlite3.OperationalError:
            result = {'version': game_overlap.VERSION, 'status': 'unavailable', 'error': 'Saved matchup store unavailable'}
        print(json.dumps(result, indent=2) if args.json else game_overlap.text(result))
        return 0 if result['status'] == 'ok' else 1
    if args.command == "odds":
        from . import odds_why
        store = SQLiteStore()
        try:
            account = store.db.execute('SELECT id,season FROM accounts').fetchall()
            if len(account) != 1:
                print("odds blocked: one connected account is required")
                return 1
            since = datetime.fromisoformat(args.since) if args.since else None
            if since is not None and since.tzinfo is None:
                since = since.replace(tzinfo=odds_why.PACIFIC)
            result = odds_why.report(store.db, *account[0], datetime.now(timezone.utc), since)
        finally:
            store.close()
        print(json.dumps(result, indent=2) if args.json else odds_why.text(result))
        return 0 if result['status'] == 'ok' else 1
    if args.command == "holds":
        from . import hold_costs, whatif
        store = SQLiteStore()
        try:
            result = hold_costs.report(store)
            # games-missed-v2.1 beside each hold, display only; a copy, so keep costs stay untouched.
            from . import games_missed
            history, season = games_missed.history(store.db)
            result = {**result, 'rows': [{**r, 'availability': games_missed.availability(
                games_missed.estimate(history, r['id'], season), r['value'])} for r in result['rows']]}
        except whatif.Unavailable as error:
            print(f"holds blocked: {error}")
            return 1
        finally:
            store.close()
        print(json.dumps(result, indent=2) if args.json else hold_costs.text(result))
        return
    if args.command == "deadweek":
        from . import deadweek, whatif
        from .analytics_context import cached_schedule
        from .radar import report as radar_report
        store = SQLiteStore(read_only=True)
        try:
            account = store.db.execute('SELECT id,season FROM accounts').fetchall()
            if len(account) != 1:
                print("deadweek blocked: one connected account is required")
                return 1
            saved = radar_report(store)
            days = cached_schedule(store, account[0][1]).get('days') or {}
            live = whatif.live_flags(store, saved)
            ctx = whatif.planning_context(store, saved, days, active_play=live['active_play'])
            result = deadweek.report(store, saved, days, live, ctx)
        except whatif.Unavailable as error:
            print(f"deadweek blocked: {error}")
            return 1
        finally:
            store.close()
        print(json.dumps(result, indent=2) if args.json else deadweek.text(result))
        return
    if args.command == "next-week":
        from . import next_week, whatif
        from .analytics_context import cached_schedule
        from .radar import report as radar_report
        store = SQLiteStore(read_only=True)
        try:
            account = store.db.execute('SELECT id,season FROM accounts').fetchall()
            if len(account) != 1:
                print("next-week blocked: one connected account is required")
                return 1
            if args.score:
                result = next_week.score(store.db, *account[0])
            else:
                saved = radar_report(store)
                days = cached_schedule(store, account[0][1]).get('days') or {}
                live = whatif.live_flags(store, saved)
                ctx = whatif.planning_context(store, saved, days, active_play=live['active_play'])
                if args.for_:
                    result = next_week.replacements(ctx, args.for_, live)
                else:
                    result = next_week.plan(saved, days, live, store.list_swaps(account[0][0]),
                                            rotate=args.rotate, ctx=ctx)
                    result = next_week.review_plan(store, saved, days, live, ctx, result)
        except whatif.Unavailable as error:
            print(f"next-week blocked: {error}")
            return 1
        finally:
            store.close()
        print(json.dumps(result, indent=2) if args.json else
              next_week.score_text(result) if args.score else
              next_week.replacements_text(result) if args.for_ else next_week.text(result))
        return
    if args.command == "whatif":
        from . import whatif
        if args.refresh:
            from .radar import run_once
            run_once()
        store = SQLiteStore()
        if args.partner or args.give or args.get:
            if args.next_week:
                store.close()
                print("whatif blocked: --next-week supports adds and drops, not trade mode.")
                return 1
            from . import tags  # Display only: each player's recent form beside the exact trade.
            account = store.db.execute('SELECT id,season FROM accounts').fetchall()
            try:
                box = tags.compute(store.db, *account[0], datetime.now(timezone.utc)) if len(account) == 1 else None
                result = whatif.trade(store, partner=args.partner or '', give=args.give, get=args.get,
                                      drop=[args.drop] if args.drop else (), box=box)
            except whatif.Unavailable as error:
                print(f"whatif blocked: {error}")
                return 1
            finally:
                store.close()
            print(json.dumps(result, indent=2) if args.json else whatif.trade_text(result))
            return
        try:
            result = whatif.run(store, add=args.add, drop=args.drop, next_day=args.next_day, sits=args.sits,
                                activate=args.activate, when=args.when, next_matchup=args.next_week)
            if args.when or args.next_week:
                print(json.dumps(result, indent=2) if args.json else whatif.text(result))
                return
            _, _, rest_ctx = whatif._load(store)
            whatif.rest_display(result, rest_ctx, whatif.saved_rest_risks(store))
            from . import hold_costs
            held_alternative = hold_costs.alternative(hold_costs.report(store), (result.get('drop') or {}).get('id'))
            if held_alternative:
                result['hold_cost'] = held_alternative
            from . import role  # Display only: role-v1 for the add and the drop; never priced.
            try:
                result['role'] = role.whatif_lines(store, result)
            except Exception as error:
                result['role'] = [f"role unavailable: {type(error).__name__}"]
        except whatif.Unavailable as error:
            print(f"whatif blocked: {error}")
            return 1
        finally:
            store.close()
        print(json.dumps(result, indent=2) if args.json else whatif.text(result) + ''.join(
            f"\n{line}" for line in result.get('role') or []))
        if not args.json and held_alternative:
            print(f"a hold costs more: {held_alternative['name']} · {held_alternative['tier']} · "
                  f"+{held_alternative['cost']:.1f} this matchup (unproven; authorizes nothing)")
        return
    if args.command == "radar":
        from .radar import run_once
        result = run_once()
        print(json.dumps({"events": result["coverage"], "rules": result["rules"],
                          "candidates": [{"add": c["add"]["name"], "drop": c["drop"]["name"], "gain": c["gain"]}
                                         for c in result["market"]["candidates"]]}, indent=2))
        return
    if args.command == "lab":
        from .lab import run_once
        result = run_once()
        print(json.dumps({"forecasts": len(result["rows"]), "metrics": result["metrics"], "status": result["status"]}, indent=2))
        return
    if args.command == "serve":
        from .server import serve
        serve()
        return
    if args.command == "autopilot" and args.readiness:
        # Before SQLiteStore(), which creates tables: readiness opens the store read-only.
        from .autopilot import readiness_report
        result = readiness_report(datetime.now(timezone.utc))
        print(json.dumps(result, indent=2))
        return 0 if result["ready"] else 1
    if args.command == "stats" and args.stats_command not in {"pull", "daily"}:
        return stats_command(args)
    store = SQLiteStore()
    try:
        if args.command == "stats":
            return stats_command(args, store)
        if args.command == "swings-backfill":
            from .swings import backfill
            result = backfill(store.db)
        elif args.command == "pundits":
            from . import pundits
            pundits.init(store.db)
            if args.pundits_command == "poll":
                from datetime import timedelta
                from . import pundit_watch
                if args.jitter > 0 and pundit_watch.in_window(pundits.now_utc()):
                    import random
                    import time
                    time.sleep(random.uniform(0, args.jitter))
                from . import nba_moves
                try:  # nba-moves-v1 first: two token-free reads, a page for a move that touches this league.
                    moves = nba_moves.run(store)
                except Exception as error:  # Never fail the pundit poll on ESPN's player list.
                    moves = {"error": type(error).__name__}
                result = pundit_watch.poll(store, force=args.force, extract=not args.detect_only,
                                           max_age=timedelta(hours=args.max_age_hours))
                result["nba_moves"] = moves
                if not result.get("skipped"):  # Creator replies after videos, inside the same caps.
                    from . import pundit_rankings
                    try:
                        pundit_rankings.capture(store, pundits.now_utc())
                    except Exception as error:
                        result["rankings"] = {"error": type(error).__name__}
                    from . import pundit_comments
                    result["comments"] = pundit_comments.poll(store, extract=not args.detect_only,
                                                              max_age=timedelta(hours=args.max_age_hours))
                    from . import judge
                    try:  # The judge rides this job; a judge failure must never fail the pundit poll.
                        result["judge"] = judge.run(store, ask_models=not args.detect_only)
                    except Exception as error:
                        result["judge"] = {"error": type(error).__name__}
                    from . import vacated
                    try:
                        result["vacated"] = vacated.freeze(store)
                    except Exception as error:
                        result["vacated"] = {"error": type(error).__name__}
                    from . import fraud_watch
                    try:  # fraud-watch-v1 rides the same job, after the judge; it is token-free.
                        result["fraud_watch"] = fraud_watch.run(store)
                    except Exception as error:
                        result["fraud_watch"] = {"error": type(error).__name__}
                    from . import tags
                    try:  # Bench risk rides the same job; display only and token-free.
                        result["tags"] = tags.run(store)
                    except Exception as error:
                        result["tags"] = {"error": type(error).__name__}
                    from . import absence
                    try:  # absence-v1: official report and flags, token-free; a new non-injury absence
                        # pushes once and joins news-watch's targeted call below.
                        result["absence"] = absence.run(store)
                    except Exception as error:
                        result["absence"] = {"error": type(error).__name__}
                    from . import limbo_events
                    try:  # limbo-events-v1: team changes and override reminders, token-free; a team change
                        # pushes once and joins news-watch's targeted call below.
                        result["limbo_events"] = limbo_events.run(store)
                    except Exception as error:
                        result["limbo_events"] = {"error": type(error).__name__}
                    from . import news_watch
                    try:  # news-watch-v1 rides this job like the judge; its own caps, sweep every 3 hours.
                        result["news_watch"] = news_watch.run(store, ask_models=not args.detect_only,
                                                              also=[*result["absence"].get("targeted", ()),
                                                                    *result["limbo_events"].get("targeted", ())])
                    except Exception as error:
                        result["news_watch"] = {"error": type(error).__name__}
                    from . import teammate_out
                    try:
                        result["teammate_out"] = teammate_out.run(store)
                    except Exception as error:
                        result["teammate_out"] = {"error": type(error).__name__}
                    from . import role
                    try:  # role-v1 reads teammate-out's and fraud watch's saved runs; display only, token-free.
                        result["role"] = role.run(store)
                    except Exception as error:
                        result["role"] = {"error": type(error).__name__}
                    from . import momentum
                    try:  # momentum-v1 freezes after role; display only, token-free, nothing reads it.
                        result["momentum"] = momentum.run(store)
                    except Exception as error:
                        result["momentum"] = {"error": type(error).__name__}
                    from . import gap_board
                    try:  # gap-board-v1 freezes after role (it reads role's freeze); display only, token-free.
                        result["gap_board"] = gap_board.run(store)
                    except Exception as error:
                        result["gap_board"] = {"error": type(error).__name__}
                    from . import pundit_minutes
                    try:  # pundit-minutes-v1: grade calls on minutes, learn, freeze once a day; token-free, shadow.
                        result["pundit_minutes"] = pundit_minutes.run(store)
                    except Exception as error:
                        result["pundit_minutes"] = {"error": type(error).__name__}
                    from . import miss_review
                    try:  # miss-review-v1: one capped LLM review of the loop's misses per ISO week; proposals only.
                        result["miss_review"] = miss_review.run(store, ask_models=not args.detect_only)
                    except Exception as error:
                        result["miss_review"] = {"error": type(error).__name__}
                    from . import birthdates
                    try:  # Weekly public roster read for player ages; token-free.
                        result["birthdates"] = birthdates.refresh(store, datetime.now(timezone.utc))
                    except Exception as error:
                        result["birthdates"] = {"error": type(error).__name__}
            elif args.pundits_command == "score":
                result = {"scores_settled": pundits.settle(store.db)}
            elif args.pundits_command == "seed":
                result = {"seeded": pundits.seed_research(store.db)}
            elif args.pundits_command == "backlog":
                result = pundits.backlog(store.db)
            elif args.pundits_command == "evidence":
                result = pundits.pundit_evidence(store, args.player_ids, args.as_of)
            else:
                result = pundits.report(store)
        elif args.command == "judge":
            from . import judge
            judge.init(store.db)
            if args.judge_command == "run":
                result = judge.run(store, ask_models=not args.no_ask)
            elif args.judge_command == "score":
                result = {"scores_settled": judge.settle(store.db, judge.pundits.now_utc())}
            else:
                result = judge.report(store)
        elif args.command == "fraud-watch":
            from . import fraud_watch
            fraud_watch.init(store.db)
            if args.fraud_command == "run":
                result = fraud_watch.run(store)
            elif args.fraud_command == "score":
                result = {"scores_settled": fraud_watch.settle(store.db, datetime.now(timezone.utc))}
            elif args.fraud_command == "replay":
                from .analytics_context import cached_schedule
                from . import minutes_trend
                now = datetime.now(timezone.utc)
                account = fraud_watch._account(store.db)
                first = cached_schedule(store, account[1]).get('first')
                days = fraud_watch.replay_days(first, now)
                result = fraud_watch.replay_rate(minutes_trend.box_lines(store.db, *account),
                                                 fraud_watch.league_scoring(store.db, *account), days, now)
                if not args.json:
                    print(fraud_watch.replay_text(result))
                    return
            else:
                result = fraud_watch.report(store)
        elif args.command == "tags":
            from . import tags
            tags.init(store.db)
            if args.tags_command == "run":
                result = tags.run(store)
            elif args.tags_command == "score":
                result = {"scores_settled": tags.settle(store.db, datetime.now(timezone.utc))}
            else:
                result = tags.report(store)
        elif args.command == "heartbeat":
            if not args.name and not args.list:
                parser.error("heartbeat requires a name or --list")
            result = store.list_heartbeats() if args.list else store.heartbeat(args.name)
        elif args.command == "watchdog":
            from .watchdog import run_watchdog_command
            try:
                result = run_watchdog_command(store, ack=args.ack)
            except ValueError as exc:
                parser.error(str(exc))
            print(json.dumps(result, indent=2))
            return 1 if result["alerts"] else 0
        elif args.command == "out-starter":
            from . import out_starter
            if args.setup:
                result = out_starter.setup()
            elif args.test:
                result = {"pushed": out_starter.push("Courtside test", "Courtside can reach this phone.", priority="default")}
            else:
                from . import autopilot_push
                result = out_starter.run(store)
                # A bad journal row or store error must not hide the out-starter result.
                try:
                    result["autopilot"] = autopilot_push.run(store)
                except (sqlite3.Error, ValueError, KeyError, TypeError) as exc:
                    result["autopilot"] = {"push": "failed", "error": type(exc).__name__}
                # bench-audit-v1 (docs/resilience.md): the lineup's outcome before each tip. A start a slot
                # move recovers goes through the same auto-lineup run; a lost one pages until the tip.
                from . import bench_audit
                try:
                    result["bench_audit"] = bench_audit.run(store, fix=lambda: run_auto(store, store.get_account()))
                except (sqlite3.Error, ValueError, KeyError, TypeError) as exc:
                    result["bench_audit"] = {"push": "failed", "error": type(exc).__name__}
                from . import lost_starts
                try:
                    from . import lost_start_empty
                    result["pretip_snapshot"] = lost_start_empty.capture(store)
                except Exception as exc:  # Descriptive collection must not hide the existing ledger.
                    result["pretip_snapshot"] = {"error": type(exc).__name__}
                try:
                    result["lost_starts"] = lost_starts.freeze(store)
                except (sqlite3.Error, ValueError, KeyError, TypeError) as exc:
                    result["lost_starts"] = {"error": type(exc).__name__}
                from . import tomorrow_push
                try:
                    result["tomorrow"] = tomorrow_push.run(store)
                except (sqlite3.Error, ValueError, KeyError, TypeError) as exc:
                    result["tomorrow"] = {"push": "failed", "error": type(exc).__name__}
                from . import claim_watch
                try:
                    result["claim_watch"] = claim_watch.run(store)
                except (sqlite3.Error, ValueError, KeyError, TypeError) as exc:
                    result["claim_watch"] = {"push": "failed", "error": type(exc).__name__}
                # fa-watch-v1 (owner 2026-11-26, after Kevin Porter Jr.): a free agent's ownership surge or a
                # rival's fresh drop above our weakest droppable player pushes once. Display only.
                from . import fa_watch
                try:
                    result["fa_watch"] = fa_watch.run(store)
                except (sqlite3.Error, ValueError, KeyError, TypeError) as exc:
                    result["fa_watch"] = {"push": "failed", "error": type(exc).__name__}
                from . import offer_push
                try:
                    result["offers"] = offer_push.run(store)
                except (sqlite3.Error, ValueError, KeyError, TypeError) as exc:
                    result["offers"] = {"push": "failed", "error": type(exc).__name__}
                # playbook-v1: one flier freeze per Pacific day, for its scorecard. Display only.
                from . import playbook
                try:
                    result["playbook"] = playbook.capture(store)
                except Exception as exc:  # A display-only freeze must never fail the out-starter push.
                    result["playbook"] = {"status": "failed", "error": type(exc).__name__}
                try:
                    result["playbook_board"] = playbook.capture_board(store)
                except Exception as exc:  # Same: display only.
                    result["playbook_board"] = {"status": "failed", "error": type(exc).__name__}
                from . import form_rank
                try:
                    result["form_rank"] = form_rank.capture(store)
                except Exception as exc:
                    result["form_rank"] = {"status": "failed", "error": type(exc).__name__}
                from . import games_missed
                try:
                    result["games_missed"] = {"frozen": games_missed.freeze(store.db, store.db)}
                except (sqlite3.Error, ValueError, KeyError, TypeError) as exc:
                    result["games_missed"] = {"status": "failed", "error": type(exc).__name__}
                from . import rest_risk, whatif
                try:
                    _, _, rest_ctx = whatif._load(store)
                    rest_risk.save(store.db, rest_risk.report(store, rest_ctx))
                    result["rest_risk"] = {"status": "saved"}
                except (sqlite3.Error, ValueError, KeyError, TypeError, whatif.Unavailable) as exc:
                    result["rest_risk"] = {"status": "failed", "error": type(exc).__name__}
                # next-week-v1: one saved plan per Radar capture, for its scorecard. Display only.
                from . import next_week
                try:
                    result["next_week"] = next_week.capture(store)
                except (sqlite3.Error, ValueError, KeyError, TypeError) as exc:
                    result["next_week"] = {"status": "failed", "error": type(exc).__name__}
                # wire-watch-v1: one freeze per Pacific day, for its scorecard. Display only.
                from . import autopilot as wire_autopilot, roster_policy as wire_policy, wire_watch
                try:
                    protected = wire_policy.guarded_ids(wire_policy.get_policy(store)) | \
                        set(wire_autopilot.config(store)['pins']['hold'])
                    result["wire_watch"] = wire_watch.capture(store, protected)
                except Exception as exc:  # A display-only freeze must never fail the out-starter push.
                    result["wire_watch"] = {"status": "failed", "error": type(exc).__name__}
                # rival-spots-v1: one freeze per Pacific day, graded after each matchup. Display only.
                from . import rival_spots
                try:
                    result["rival_spots"] = rival_spots.capture(store)
                except Exception as exc:  # A display-only freeze must never fail the out-starter push.
                    result["rival_spots"] = {"status": "failed", "error": type(exc).__name__}
                # stash-board-v1: one freeze per Pacific day, drop watches, one names-only push when a watched
                # player reaches free agency or waivers. Display only.
                from . import stash_board
                try:
                    result["stash_board"] = stash_board.capture(store)
                except Exception as exc:  # A display-only freeze must never fail the out-starter push.
                    result["stash_board"] = {"status": "failed", "error": type(exc).__name__}
                try:
                    result["stash_watch"] = stash_board.run_watches(store)
                except (sqlite3.Error, ValueError, KeyError, TypeError) as exc:
                    result["stash_watch"] = {"push": "failed", "error": type(exc).__name__}
                # trade-watch-v1: owner trade watches, one names-only push per status change. Display only.
                from . import trade_watch
                try:
                    result["trade_watch"] = trade_watch.run(store)
                except (sqlite3.Error, ValueError, KeyError, TypeError) as exc:
                    result["trade_watch"] = {"push": "failed", "error": type(exc).__name__}
            print(json.dumps(result, indent=2))
            failed = result.get("push") == "failed" or any(
                (result.get(k) or {}).get("push") == "failed" for k in ("autopilot", "bench_audit", "tomorrow", "trade_watch"))
            return 1 if failed or result.get("pushed") is False else 0
        elif args.command == "scouting":
            from . import scouting
            try:
                result = (scouting.import_file(store, args.file) if args.scouting_command == 'import'
                          else scouting.report(store))
            except (OSError, ValueError, TypeError, UnicodeError):
                parser.exit(1, 'Scouting unavailable: check the JSON file and note schema.\n')
        elif args.command == "publish":
            from .publish import publish, upload, PublishGuardError
            try:
                with tempfile.TemporaryDirectory(prefix='courtside-publish-') as temporary:
                    out = args.out or os.path.join(temporary, 'public.json')
                    snapshot = publish(store, out, names=args.names, allow_stale=args.allow_stale,
                                       with_extras=args.with_extras)
                    if args.upload is not None:
                        result = upload(store, args.upload, out)
                        print(json.dumps(result))
                        if result['status'] in ('missing_token', 'token_unavailable'):
                            parser.exit(1, 'Publish token unavailable: run courtside publish-token.\n')
                        return 0 if result['uploaded'] else 1
            except PublishGuardError as exc:
                parser.exit(1, str(exc) + '\n')
            except (OSError, ValueError, KeyError, TypeError):
                parser.exit(1, 'Public snapshot unavailable: check saved simulation freshness, league data and output destination.\n')
            print(json.dumps({"version": snapshot["version"], "captured_at": snapshot["captured_at"],
                              "matchups": len(snapshot["matchups"]), "names": snapshot["names"]}))
            return 0
        elif args.command == "publish-token":
            try:
                store.save_publish_token(None if args.clear else getpass.getpass("Publish token: "))
            except (OSError, ValueError, EOFError, KeyboardInterrupt):
                print('Publish token could not be saved.', file=sys.stderr)
                raise SystemExit(1) from None
            result = {"publish_token": not args.clear}
        elif args.command == "autopilot" and not (args.status or args.halt or args.resume or args.approve_plan or args.cancel_plan or args.confirm) and args.mode is None \
                and args.pin_hold is None and args.pin_droppable is None and args.unpin is None \
                and args.risk_budget is None and args.rest_risk is None and args.durability is None and args.march is None and args.role_trajectory is None and args.minutes_trend is None and args.rotating_spots is None and args.free_moves is None \
                and args.min_gain is None and args.daily_cap is None and args.fa_realized is None and args.roster_realized is None and args.observed is None and args.stream_worth is None and args.playoff_push is None and args.signal_off is None and args.signal_on is None \
                and args.deny is None and args.undeny is None:
            result = autopilot_run(store, store.get_account(args.account))
            print(json.dumps(result, indent=2))
            return 1 if result["status"] in {"error", "halted", "no_hold_list"} else 0
        elif args.command == "autopilot":
            from . import autopilot
            now = datetime.now(timezone.utc)
            try:
                if args.confirm and not args.approve_plan:
                    parser.error('--confirm requires --approve-plan')
                if args.approve_plan:
                    from .autopilot_live import approve_plan
                    result = approve_plan(store, store.get_account(args.account), confirm=args.confirm, now=now)
                elif args.cancel_plan:
                    result = autopilot.cancel_plan(store, store.get_account(args.account)['id'])
                elif args.status:
                    result = autopilot.status(store, now)
                elif args.halt:
                    account = store.get_account(args.account)
                    autopilot.cancel_plan(store, account['id'])
                    autopilot.kill_path().write_text(f"Owner halt {now.isoformat()}\n")
                    autopilot.halt(store, account["id"], now, source="owner", notifier=lambda alert: True,
                                   reason="Owner halt" + (f": {args.reason}" if args.reason else ""))
                    result = autopilot.status(store, now)
                elif args.resume:
                    account = store.get_account(args.account)
                    if autopilot.killed():
                        autopilot.cancel_plan(store, account['id'])
                    autopilot.kill_path().unlink(missing_ok=True)
                    autopilot.resume(store, account["id"], now, actor="owner")
                    result = autopilot.status(store, now)
                elif args.deny is not None or args.undeny is not None:
                    result = autopilot.set_deny(store, now, args.deny if args.deny is not None else args.undeny,
                                                reason=args.reason, until=args.until, deny=args.deny is not None)
                else:
                    result = autopilot.update_config(store, now, mode=args.mode, pin_hold=args.pin_hold,
                                                     pin_droppable=args.pin_droppable, unpin=args.unpin,
                                                     minutes_trend=args.minutes_trend, rest_risk=args.rest_risk, durability=args.durability, march=args.march, role_trajectory=args.role_trajectory, risk_budget=args.risk_budget,
                                                     rotating_spots=args.rotating_spots, free_moves=args.free_moves,
                                                     min_gain=args.min_gain, daily_cap=args.daily_cap,
                                                     fa_realized=args.fa_realized, roster_realized=args.roster_realized,
                                                     observed=args.observed, stream_worth=args.stream_worth, playoff_push=args.playoff_push,
                                                     signal_off=args.signal_off, signal_on=args.signal_on)
            except autopilot.ConfigError as error:
                parser.error(str(error))
        elif args.command == "status":
            result = store.status()
        elif args.command == "policy":
            if args.unprotect is not None:
                result = unprotect(store, args.unprotect)
            elif args.no_timeline or args.clear_no_timeline:
                from .roster_policy import clear_no_timeline, set_no_timeline
                from .whatif import Unavailable as Missing, find
                accounts = store.db.execute("SELECT id,season FROM accounts").fetchall()
                saved = store.get_preference(f"radar:{accounts[0][0]}:{accounts[0][1]}", {}) if len(accounts) == 1 else {}
                cards = (saved.get("roster_review") or []) + (saved.get("available") or [])
                try:
                    player = find(cards, args.no_timeline or args.clear_no_timeline)
                except Missing as error:
                    parser.error(str(error))
                if args.no_timeline:
                    if args.until is None:
                        parser.error("--no-timeline needs --until YYYY-MM-DD")
                    result = set_no_timeline(store, player["id"], player["name"], args.until.isoformat())
                else:
                    result = clear_no_timeline(store, player["id"])
            elif args.guard_hold is not None or args.unguard_hold is not None:
                result = set_guarded(store, args.guard_hold if args.guard_hold is not None else args.unguard_hold,
                                     args.guard_hold is not None)
            elif args.prune_expired:
                from .roster_policy import prune_expired
                result = prune_expired(store, datetime.now(ZoneInfo("America/Los_Angeles")).date())
            else:
                from .roster_policy import expired
                result = get_policy(store)
                result = {**result, "expired": expired(result, datetime.now(ZoneInfo("America/Los_Angeles")).date())}
        elif args.command == "connect":
            account = {"id": str(uuid.uuid4()), "league_id": args.league, "season": args.season,
                       "label": "Courtside", "swid": getpass.getpass("ESPN SWID: "),
                       "espn_s2": getpass.getpass("ESPN espn_s2: ")}
            EspnClient.probe(account["espn_s2"], account["swid"], args.league, args.season)
            store.save_account(account)
            store.set_preference("policy", get_policy(store))
            result = {"connected": True, "account_id": account["id"]}
        else:
            account = store.get_account(args.account)
            if args.command == "runs":
                result = store.list_runs(account["id"])
            elif args.command == "swap-history":
                result = store.list_swaps(account["id"])
            elif args.command == "swap":
                from espn.roster_swap import run_swap
                client = EspnClient(account["espn_s2"], account["swid"], account["league_id"], account["season"])
                risk = {}
                def check_matchup(plan, league=None):
                    nonlocal risk
                    risk = swap_lead_guard(store, plan, args.next_day, league=league)
                    if args.apply and risk['verdict'] != 'ok' and not args.allow_matchup_risk:
                        from espn.roster_swap import SwapRefused
                        raise SwapRefused('lead guard ' + risk['verdict'] + ': ' + risk['reason'] +
                                          '; --allow-matchup-risk required')
                result = run_swap(client, account, get_policy(store), add_id=args.add_id, add_name=args.add_name,
                                  drop_id=args.drop_id, drop_name=args.drop_name,
                                  lock=roster_lock(client), apply=args.apply, store=store, add=args.add, drop=args.drop,
                                  next_day=args.next_day, before_submit=check_matchup)
                if not args.apply:
                    check_matchup(result)
                result["lead_guard"] = risk
                result["allow_matchup_risk"] = args.allow_matchup_risk
                if args.apply and result.get("status") == "ok" and not args.next_day:
                    result["lineup"] = lineup_after_move(store, account)  # A next-day add is set by tomorrow's runs.
            elif args.command == "waiver" and args.watch:
                from . import claim_watch
                from .radar import report as radar_report
                watch = (radar_report(store) or {}).get("claim_watch")
                print(json.dumps(watch, indent=2) if args.json else claim_watch.text(watch))
                return 0
            elif args.command == "waiver" and args.report:
                from . import streaming_study, waiver_report
                client = EspnClient(account["espn_s2"], account["swid"], account["league_id"], account["season"])
                league = client.get_league(["mTeam", "mDraftDetail"])
                period = (league.get("status") or {}).get("latestScoringPeriod") or league.get("scoringPeriodId")
                names = {a["player_id"]: a.get("player") for e in streaming_study.events(store.db, account["id"], account["season"])
                         for a in e["actions"] if a.get("player")}
                from .radar import report as radar_report
                our_team = (radar_report(store) or {}).get("our_team")
                result = waiver_report.report(waiver_report.collect(client, int(period)), league, names, our_team)
                print(json.dumps(result, indent=2) if args.json else waiver_report.text(result))
                return 0
            elif args.command == "waiver":
                from espn import waiver_claim
                client = EspnClient(account["espn_s2"], account["swid"], account["league_id"], account["season"])
                if args.list:
                    result = waiver_claim.list_claims(client, account)
                elif args.cancel:
                    result = waiver_claim.cancel(client, account, store, args.cancel, apply=args.apply)
                elif args.add:
                    result = waiver_claim.claim(client, account, get_policy(store), store, add=args.add, drop=args.drop,
                                                allow_held_drop=args.allow_held_drop,
                                                allow_injured=args.allow_injured,
                                                allow_next_matchup=args.next_matchup, apply=args.apply)
                    if not args.apply:
                        result["lead_guard"] = swap_lead_guard(store, result, False, waiver=True)
                else:
                    parser.error("waiver needs --add, --list or --cancel")
            elif args.auto:
                result = run_auto_burst(store, account, start=args.date)
                print(json.dumps(result))
                success = result["decision"].startswith("skipped_") or result["decision"] == "ok"
                return 0 if success and result["run_status"] != "conflict" and "record_error" not in result else 1
            else:
                future_days = args.future_days
                if future_days is None:
                    future_days = 0 if args.apply_lineup else 7
                if args.apply_lineup and future_days > 0:
                    print(f"Warning: {future_days} future lineups will be submitted in addition to today's lineup.",
                          file=sys.stderr)
                result = run_horizon(store, account, start=args.date, future_days=future_days,
                                     apply=args.apply_lineup)
        print(json.dumps(result, indent=2))
        if args.command == "swap" and args.apply and result.get("status") != "ok":
            return 1  # An applied swap that is not verified ok (unknown, mismatch) must not read as success.
        if args.command == "waiver" and args.apply and result.get("status") not in ("pending", "cancelled"):
            return 1  # An unverified claim or cancel must not read as success.
        if args.command == "swap" and args.apply:
            # The roster just changed: the server's roster watcher reads membership on its next tick and
            # queues Radar's recapture, so the app's plans stop naming the old roster (owner 2026-11-10).
            from .roster_watch import request_check
            request_check(store, account, datetime.now(timezone.utc))
        if args.command == "waiver" and args.apply:
            # A pending claim changes no membership, so the watcher would not recapture; Radar shows it now.
            try:
                from .radar import run_once
                run_once()
            except Exception as error:  # The claim is done and verified; a failed read-only capture must not fail it.
                print(f"Radar refresh after the claim failed: {type(error).__name__}", file=sys.stderr)
    finally:
        store.close()


if __name__ == "__main__":
    raise SystemExit(main())
