"""Confirmed next-day swaps overlay Radar's planning roster (docs/roster-swap.md, next-day mode)."""
from datetime import datetime, timedelta, timezone

from courtside import add_path, market, pending_moves
from courtside.radar import collect
from courtside.storage import SQLiteStore

NOW = datetime(2026, 11, 13, 2, 8, tzinfo=timezone.utc)  # 18:08 PT Nov 12, after the lock
ACCOUNT = {"id": "ours", "season": 2027, "swid": "owner"}
SETTINGS = {"settings": {"rosterSettings": {"lineupSlotCounts": {"0": 1, "12": 3, "13": 1}}}}


def entry(pid, name):
    return {"playerId": pid, "lineupSlotId": 12, "playerPoolEntry": {"player": {
        "id": pid, "fullName": name, "eligibleSlots": [0, 12], "droppable": True, "injuryStatus": "ACTIVE",
        "stats": [{"seasonId": 2027, "statSourceId": 1, "statSplitTypeId": 0, "appliedAverage": 20}]}}}


def swap(attempt, status, add, drop, period=25, day="2026-11-13", account="ours"):
    return {"attempt_id": attempt, "account_id": account, "status": status, "scoring_period_id": period - 1,
            "add": {"id": add[0], "name": add[1]}, "drop": {"id": drop[0], "name": drop[1]},
            "effective": {"mode": "next_day", "scoring_period_id": period, "date": day}}


OSO, JOHNSON, KEEP, OTHER, STRANGER = (1, "Oso Ighodaro"), (2, "Cameron Johnson"), (3, "Keeper"), (4, "Other"), (5, "Stranger")


def test_a_confirmed_next_day_swap_plans_on_tomorrows_roster_and_unresolved_ones_do_not(monkeypatch):
    store = SQLiteStore(":memory:")
    for event in (swap("a", "submitting", JOHNSON, OSO), swap("a", "ok", JOHNSON, OSO),
                  swap("b", "unknown", OTHER, KEEP), swap("c", "failed", OTHER, KEEP),
                  swap("d", "verify_mismatch", OTHER, KEEP), swap("e", "ok", STRANGER, KEEP, account="theirs")):
        store.append_swap(event)
    today = {**SETTINGS, "status": {"currentMatchupPeriod": 4}, "scoringPeriodId": 24, "seasonId": 2027,
             "teams": [{"id": 3, "owners": ["owner"], "roster": {"entries": [entry(*OSO), entry(*KEEP)]}}],
             "proGamesByScoringPeriod": {"24": [{"date": int(NOW.timestamp() * 1000)}]}}
    # ESPN's period 25 shows every move, even the unresolved ones: only the journal's `ok` row may overlay.
    tomorrow = {"scoringPeriodId": 25, "teams": [{"id": 3, "owners": ["owner"], "roster": {
        "entries": [entry(*JOHNSON), entry(*OTHER), entry(*STRANGER)]}}]}
    reads = []
    class Client:
        def get_league(self, views, scoring_period_id=None):
            reads.append(scoring_period_id)
            return tomorrow if scoring_period_id == 25 else today
        def get_available_players(self, limit=100): return []
        def get_activity(self, **kwargs): return []
    planned = {}
    def build(roster, pool, *args, **kwargs):
        planned["roster"] = roster
        return {"plan": {"steps": []}}
    monkeypatch.setattr(add_path, "build", build)
    result = collect(store, ACCOUNT, Client(), now=NOW, games_for_day=lambda day: {})
    assert reads.count(25) == 1
    ids = sorted(c["id"] for c in result["roster_review"])
    assert ids == sorted(c["id"] for c in planned["roster"]) == [2, 3]
    johnson = next(c for c in planned["roster"] if c["id"] == 2)
    assert johnson["rostered_from"] == "2026-11-13" and johnson["replaces"]["id"] == 1
    assert [(m["add"]["id"], m["drop"]["id"], m["effective_date"]) for m in result["pending_next_day"]] == [
        (2, 1, "2026-11-13")]
    assert pending_moves.espn_ids(result) == [1, 3]  # roster watch still matches ESPN's current period
    store.close()


def test_a_swap_already_effective_today_overlays_nothing():
    store = SQLiteStore(":memory:")
    store.append_swap(swap("a", "ok", JOHNSON, OSO, period=24, day="2026-11-12"))
    ours = {"roster": {"entries": [entry(*OSO)]}}
    class Client:
        def get_league(self, *args, **kwargs): raise AssertionError("no read without a pending swap")
    assert pending_moves.overlay(store, ACCOUNT, Client(), {"scoringPeriodId": 24}, ours) == {}
    assert ours["roster"]["entries"][0]["playerId"] == 1


def test_the_replaced_player_holds_the_spot_until_the_effective_date():
    start = NOW + timedelta(hours=2)
    slates = [{"date": d, "games": {t: {"state": "pre", "start": (start + timedelta(days=i)).isoformat()} for t in (1, 2)}}
              for i, d in enumerate(("2026-11-12", "2026-11-13"))]
    def card(pid, team, value):
        return {"id": pid, "name": f"P{pid}", "projection": value, "team": team, "position": 1, "eligible": [0, 12],
                "injury": "ACTIVE", "droppable": True, "slot": 12, "lineup_locked": False, "roster_locked": False}
    oso = card(1, 1, 10)
    johnson = {**card(2, 2, 30), "rostered_from": "2026-11-13", "replaces": oso}
    counts = {0: 1}
    today = market.day_lineup([johnson], slates, counts, NOW, 0)
    later = market.day_lineup([johnson], slates, counts, NOW, 1)
    assert today["starters"] == [1] and 0 < today["points"] <= 10
    assert later["starters"] == [2] and 20 < later["points"] <= 30


# ---- stack-v1 (owner 2026-11-16: "We should catch ourselves messing up with the stacking moves") ----------

def _row(kind, team, items, status="PENDING", actions=None):
    return {"type": kind, "teamId": team, "status": status, "id": f"{kind}-{team}", "items": items,
            "processDate": 1, "expirationDate": 2, **({"teamActions": actions} if actions else {})}


def test_uncertain_keeps_our_claims_and_sent_offers_only():
    base = {"pendingTransactions": [
        _row("WAIVER", 3, [{"type": "ADD", "playerId": 10, "toTeamId": 3, "fromTeamId": 0},
                           {"type": "DROP", "playerId": 11, "fromTeamId": 3, "toTeamId": 0}]),
        _row("TRADE_PROPOSAL", 3, [{"type": "TRADE", "playerId": 20, "fromTeamId": 4, "toTeamId": 3},
                                   {"type": "TRADE", "playerId": 21, "fromTeamId": 3, "toTeamId": 4}],
             actions={"3": "ACCEPTED"}),
        _row("TRADE_PROPOSAL", 7, [{"type": "TRADE", "playerId": 30, "fromTeamId": 7, "toTeamId": 3}],
             actions={"7": "ACCEPTED"}),                               # an offer to us: not ours to stack
        _row("WAIVER", 3, [{"type": "ADD", "playerId": 12, "toTeamId": 3}], status="EXECUTED"),
        _row("WAIVER", 5, [{"type": "ADD", "playerId": 13, "toTeamId": 5}])]}
    moves = pending_moves.uncertain(base, 3)
    assert [(m["kind"], m["in"], m["out"]) for m in moves] == [("claim", [10], [11]), ("trade", [20], [21])]
    assert pending_moves.uncertain({}, 3) == []


def _c(pid, name, injury="ACTIVE", eligible=(3, 4), slot=12):
    return {"id": pid, "name": name, "eligible": list(eligible) + [11, 12], "injury": injury, "slot": slot}


def test_thin_positions_catches_the_last_center_once_pending_moves_land():
    """Bam (DTD), Zion, Turner and Gafford are our C-eligible players; the Suggs claim drops Gafford, the SGA
    offer sends Zion, and the planner's next step drops Turner: Bam alone is left at C."""
    roster = [_c(1, "Bam Adebayo", "DAY_TO_DAY"), _c(2, "Zion Williamson"), _c(3, "Myles Turner", eligible=(4,)),
              _c(4, "Daniel Gafford", eligible=(4,)), _c(5, "Guard", eligible=(0, 1)), _c(6, "Wing", eligible=(1, 2)),
              _c(7, "Murray", "OUT", eligible=(0, 1), slot=13)]
    pending = [{"kind": "claim", "out": [4], "in": [8], "in_cards": [_c(8, "Jalen Suggs", eligible=(0, 1))]},
               {"kind": "trade", "out": [2], "in": [9], "in_cards": [_c(9, "SGA", eligible=(0,))]}]
    thin = pending_moves.thin_positions(roster, pending, drop=roster[2])
    assert thin["C"] == [("Bam Adebayo", "DAY_TO_DAY")]
    assert "C" not in pending_moves.thin_positions(roster, pending)      # Turner kept: Bam and Turner
    assert "C" not in pending_moves.thin_positions(roster, [], drop=roster[2])  # nothing pending: Bam, Zion, Gafford
    assert pending_moves.label({"kind": "claim", "in": [8], "out": [4], "in_names": ["Jalen Suggs"],
                                "out_names": ["Daniel Gafford"]}) == "claim + Jalen Suggs − Daniel Gafford"


def test_sanity_flags_the_drop_that_thins_a_position_after_pending_moves():
    from types import SimpleNamespace
    from courtside import sanity
    roster = [_c(1, "Bam Adebayo", "DAY_TO_DAY"), _c(2, "Zion Williamson"), _c(3, "Myles Turner", eligible=(4,)),
              _c(5, "Guard", eligible=(0, 1)), _c(6, "Guard Two", eligible=(0, 1, 2)), _c(8, "Guard Three", eligible=(0, 1, 2))]
    ctx = SimpleNamespace(saved={"roster_review": roster,
                                 "pending_offers": [{"kind": "trade", "out": [2], "in": [], "in_cards": []}]})
    check = sanity.stack_check(ctx, None, roster[2])
    assert check["level"] == "caution" and "C left with Bam Adebayo (DAY_TO_DAY)" in check["text"]
    assert "after pending moves" in check["text"]
    assert sanity.stack_check(ctx, None, roster[3])["level"] == "ok"    # two guards remain: nothing thins
    assert sanity.stack_check(ctx, None, None) is None


def test_radar_saves_pending_offers_from_its_own_read(monkeypatch):
    """The shared league snapshot drops mPendingTransactions, so Radar reads it separately (stack-v1)."""
    store = SQLiteStore(":memory:")
    rival = {"id": 4, "owners": ["rival"], "roster": {"entries": [entry(*STRANGER)]}}
    today = {**SETTINGS, "status": {"currentMatchupPeriod": 4}, "scoringPeriodId": 24, "seasonId": 2027,
             "teams": [{"id": 3, "owners": ["owner"], "roster": {"entries": [entry(*OSO), entry(*KEEP)]}}, rival],
             "proGamesByScoringPeriod": {"24": [{"date": int(NOW.timestamp() * 1000)}]}}
    offer = {"pendingTransactions": [_row("TRADE_PROPOSAL", 3, [
        {"type": "TRADE", "playerId": STRANGER[0], "fromTeamId": 4, "toTeamId": 3},
        {"type": "TRADE", "playerId": KEEP[0], "fromTeamId": 3, "toTeamId": 4}], actions={"3": "ACCEPTED"})]}
    class Client:
        def get_league(self, views, scoring_period_id=None):
            return offer if views == ["mPendingTransactions"] else today
        def get_available_players(self, limit=100): return []
        def get_activity(self, **kwargs): return []
    monkeypatch.setattr(add_path, "build", lambda *a, **k: {"plan": {"steps": []}})
    result = collect(store, ACCOUNT, Client(), now=NOW, games_for_day=lambda day: {})
    [move] = result["pending_offers"]
    assert (move["kind"], move["in_names"], move["out_names"]) == ("trade", ["Stranger"], ["Keeper"])
    assert move["in_cards"][0]["id"] == STRANGER[0] and move["in_cards"][0]["eligible"]
    store.close()
