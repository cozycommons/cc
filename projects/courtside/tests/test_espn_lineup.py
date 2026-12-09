from courtside.storage import SQLiteStore
"""Unit tests for ESPN Fantasy v2: automatic daily lineup setting.

Everything is mocked — the ESPN wire (stateful fake client / stubbed
urlopen), Supabase (in-memory table fake), and account resolution. No live
ESPN calls: no account needs to be onboarded for these tests.

Covers: full-coverage day (no conflict), slot-overflow conflict,
eligibility-jam conflict, OUT player benched without conflict (and
QUESTIONABLE counting as scheduled), IR activation, a scheduled player
stuck on IR, auth failure recorded as an auth_error run, verify
mismatch, idempotent re-run, dry-run submitting nothing, date ->
scoring-period resolution (incl. the adhoc future-day path), tenant
isolation of the run log, the write client's payload/auth mapping, the
HTTP routes, and the MCP tools.
"""

import copy
import io
import json
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

import pytest

from espn import espn_client, lineup
from espn.espn_client import EspnAuthError, EspnClient, EspnError

PG, SG, SF, PF, C, G, F, UTIL, BE, IR = 0, 1, 2, 3, 4, 5, 6, 11, 12, 13
STARTING = {PG, SG, SF, PF, C, G, F, UTIL}
PERIOD = 5
SWID = "{SWID-1}"
ACCOUNT = {
    "id": "acc-1",
    "label": "warner",
    "league_id": 999,
    "season": 2027,
    "espn_s2": "s2-secret",
    "swid": SWID,
    "lineup_automation_enabled": False,
}


# --- fixture builders ----------------------------------------------------------


def _player(pid, team, eligible, value=None, status="ACTIVE", period=PERIOD):
    stats = []
    if value is not None:
        stats.append(
            {
                "statSourceId": 1,  # ESPN projection for the target day
                "statSplitTypeId": 5,
                "scoringPeriodId": period,
                "appliedTotal": float(value),
            }
        )
    return {
        "id": pid,
        "fullName": f"Player {pid}",
        "proTeamId": team,
        "defaultPositionId": eligible[0],
        "eligibleSlots": list(eligible),
        "injuryStatus": status,
        "stats": stats,
    }


def _entry(pid, slot, player):
    return {
        "playerId": pid,
        "lineupSlotId": slot,
        "playerPoolEntry": {"player": player},
    }


def _games(*team_ids, date_ms=None):
    games = []
    ids = list(team_ids)
    for i in range(0, len(ids), 2):
        game = {"homeProTeamId": ids[i]}
        if i + 1 < len(ids):
            game["awayProTeamId"] = ids[i + 1]
        if date_ms is not None:
            game["date"] = date_ms
        games.append(game)
    return games


def _payload(entries, games_by_period, current=PERIOD):
    return {
        "id": 999,
        "seasonId": 2027,
        "status": {"currentScoringPeriod": current, "firstScoringPeriod": 1},
        "settings": {
            "rosterSettings": {
                "lineupSlotCounts": {
                    "0": 1, "1": 1, "2": 1, "3": 1, "4": 1,
                    "5": 1, "6": 1, "11": 3, "12": 3, "13": 1,
                }
            },
            "scoringSettings": {"scoringItems": [{"statId": 0, "points": 1.0}]},
        },
        "teams": [
            {"id": 7, "owners": [SWID], "roster": {"entries": entries}}
        ],
        "proGamesByScoringPeriod": {
            str(k): v for k, v in games_by_period.items()
        },
    }


def _full_coverage_payload(period=PERIOD):
    """10 scheduled players (teams 1-4 play) who all fit; bench/IR hold
    no-game players and one OUT player parked on IR."""
    entries = [
        _entry(11, PG, _player(11, 9, [PG, G, UTIL, BE], period=period)),
        _entry(10, SG, _player(10, 2, [SG, UTIL, BE], 18, period=period)),
        _entry(12, SF, _player(12, 9, [SF, F, UTIL, BE], period=period)),
        _entry(13, PF, _player(13, 9, [PF, F, UTIL, BE], period=period)),
        _entry(9, C, _player(9, 4, [C, UTIL, BE], 19, period=period)),
        _entry(6, G, _player(6, 2, [PG, SG, G, UTIL, BE], 24, period=period)),
        _entry(7, F, _player(7, 3, [SF, PF, F, UTIL, BE], 23, period=period)),
        _entry(4, UTIL, _player(4, 2, [PF, F, UTIL, BE], 26, period=period)),
        _entry(1, UTIL, _player(1, 1, [PG, G, UTIL, BE], 30, period=period)),
        _entry(2, UTIL, _player(2, 1, [SG, G, UTIL, BE], 28, period=period)),
        _entry(3, BE, _player(3, 1, [SF, F, UTIL, BE], 27, period=period)),
        _entry(5, BE, _player(5, 3, [C, UTIL, BE], 35, period=period)),
        _entry(8, BE, _player(8, 1, [UTIL, BE], 20, period=period)),
        _entry(14, IR, _player(14, 1, [C, UTIL, BE, IR], None,
                               status="OUT", period=period)),
    ]
    return _payload(entries, {period: _games(1, 2, 3, 4)}, current=period)


# --- fakes ---------------------------------------------------------------------


class LocalStore(SQLiteStore):
    def __init__(self):
        super().__init__(":memory:")

    @property
    def _store(self):
        return [json.loads(row[0]) for row in self.db.execute(
            "SELECT payload FROM runs ORDER BY seq"
        )]


class StatefulClient:
    """ESPN fake whose roster mutates when a transaction is posted."""

    def __init__(self, payload, apply_posts=True):
        self.payload = payload
        self.apply_posts = apply_posts
        self.posts = []

    def get_league(self, views, scoring_period_id=None):
        return copy.deepcopy(self.payload)

    def post_lineup_transaction(self, member_id, team_id,
                                scoring_period_id, items, future=False):
        self.posts.append(
            {
                "member_id": member_id,
                "team_id": team_id,
                "scoring_period_id": scoring_period_id,
                "items": items,
                "future": future,
            }
        )
        if self.apply_posts:
            entries = self.payload["teams"][0]["roster"]["entries"]
            by_id = {e["playerId"]: e for e in entries}
            for item in items:
                by_id[item["playerId"]]["lineupSlotId"] = item[
                    "toLineupSlotId"
                ]
        return {"status": "EXECUTED"}


class AuthFailClient:
    def get_league(self, views, scoring_period_id=None):
        raise EspnAuthError(
            "ESPN rejected the stored cookies (HTTP 401); "
            "re-onboard with fresh espn_s2/SWID cookies"
        )

    def post_lineup_transaction(self, **kw):
        raise AssertionError("must not post after an auth failure")


def _plan_players(run):
    return {p["player_id"]: p for p in run["plan"]["players"]}


# --- planner + runner: the happy path ------------------------------------------


def test_full_coverage_day_no_conflict():
    db = LocalStore()
    client = StatefulClient(_full_coverage_payload())
    run = lineup.run_lineup(db, dict(ACCOUNT), client)
    assert run["status"] == "ok"
    assert run["conflicts"] == []
    assert run["scoring_period_id"] == PERIOD
    plan = _plan_players(run)
    assert set(run["plan"]["scheduled_player_ids"]) == set(range(1, 11))
    for pid in range(1, 11):
        assert plan[pid]["to_slot"] in STARTING
    # the OUT player stays parked on IR and is not "scheduled"
    assert plan[14]["to_slot"] == IR
    assert plan[14]["scheduled"] is False
    # exactly one transaction, for this team/period, LINEUP moves only
    (post,) = client.posts
    assert post["team_id"] == 7
    assert post["scoring_period_id"] == PERIOD
    assert post["items"] == run["moves"]
    # the run was persisted
    assert len(db._store) == 1
    assert db._store[0]["status"] == "ok"
    assert db._store[0]["account_id"] == "acc-1"


def test_idempotent_rerun_submits_nothing():
    db = LocalStore()
    client = StatefulClient(_full_coverage_payload())
    first = lineup.run_lineup(db, dict(ACCOUNT), client)
    assert first["status"] == "ok"
    assert len(client.posts) == 1
    second = lineup.run_lineup(db, dict(ACCOUNT), client)
    assert second["status"] == "noop"
    assert second["moves"] == []
    assert second["conflicts"] == []
    assert len(client.posts) == 1  # no second transaction
    assert len(db._store) == 2


def _oct26_ir_swap_payload():
    entries = [
        _entry(1, IR, _player(1, 1, [G, BE], 30)),
        _entry(2, UTIL, _player(2, 1, [UTIL, BE, IR], status="OUT")),
        _entry(3, G, _player(3, 1, [G, UTIL, BE], 20)),
        _entry(4, UTIL, _player(4, 1, [UTIL, BE], 15)),
        _entry(5, UTIL, _player(5, 1, [UTIL, BE], 10)),
    ]
    for entry, name in zip(entries, ["Brandin Podziemski", "Keegan Murray", "Egor Demin"]):
        entry["playerPoolEntry"]["player"]["fullName"] = name
    payload = _payload(entries, {PERIOD: _games(1, 2)})
    payload["settings"]["rosterSettings"]["lineupSlotCounts"] = {
        str(G): 1, str(UTIL): 3, str(BE): 3, str(IR): 1,
    }
    return payload


@pytest.mark.parametrize("future", [False, True])
def test_ir_swap_submits_before_starter_shuffle(monkeypatch, future):
    payload = _oct26_ir_swap_payload()
    if future:
        payload["status"]["currentScoringPeriod"] = PERIOD - 1
    client = StatefulClient(payload)
    previews, verifications = [], []
    original_verify = lineup._verify

    def verify(*args):
        verifications.append(len(client.posts))
        return original_verify(*args)

    monkeypatch.setattr(lineup, "_verify", verify)
    run = lineup.run_lineup(LocalStore(), dict(ACCOUNT), client,
                            scoring_period_id=PERIOD, before_submit=lambda p: previews.append(p))
    assert run["status"] == "ok"
    assert previews == [run["plan"]]
    assert verifications == [2]
    assert [[(m["playerId"], m["fromLineupSlotId"], m["toLineupSlotId"])
             for m in post["items"]] for post in client.posts] == [
        [(2, UTIL, IR)], [(1, IR, G), (3, G, UTIL)],
    ]
    assert all(post["future"] is future and post["scoring_period_id"] == PERIOD
               and post["team_id"] == 7 and post["member_id"] == SWID for post in client.posts)


@pytest.mark.parametrize("player_id,from_slot,to_slot", [(1, IR, G), (2, UTIL, IR)])
def test_activation_only_or_into_ir_only_plan_submits_once(player_id, from_slot, to_slot):
    payload = _oct26_ir_swap_payload()
    payload["teams"][0]["roster"]["entries"] = [
        e for e in payload["teams"][0]["roster"]["entries"] if e["playerId"] in (player_id, 4, 5)
    ]
    client = StatefulClient(payload)
    run = lineup.run_lineup(LocalStore(), dict(ACCOUNT), client)
    assert run["status"] == "ok"
    (post,) = client.posts
    assert post["items"] == run["moves"] == [
        {"playerId": player_id, "fromLineupSlotId": from_slot, "toLineupSlotId": to_slot},
    ]


@pytest.mark.parametrize("failure", ["exception", "REJECTED"])
def test_failed_ir_batch_does_not_submit_starter_shuffle(failure):
    class FailingIRClient(StatefulClient):
        def post_lineup_transaction(self, **kwargs):
            self.posts.append(kwargs)
            if failure == "exception":
                raise EspnError("HTTP 409: Too many players in the UTIL slot (maximum 3)")
            return {"status": failure}

    db = LocalStore()
    client = FailingIRClient(_oct26_ir_swap_payload())
    run = lineup.run_lineup(db, dict(ACCOUNT), client)
    assert len(client.posts) == 1
    assert run["status"] == ("error" if failure == "exception" else "verify_mismatch")
    assert db._store[0] == run
    if failure == "exception":
        assert "HTTP 409" in run["error"]


def test_dry_run_records_plan_and_submits_nothing():
    db = LocalStore()
    client = StatefulClient(_full_coverage_payload())
    run = lineup.run_lineup(db, dict(ACCOUNT), client, dry_run=True)
    assert run["status"] == "dry_run"
    assert run["mode"] == "dry_run"
    assert run["plan"]["moves"]  # a real plan was computed
    assert client.posts == []
    assert db._store[0]["mode"] == "dry_run"


def test_verify_mismatch_is_recorded():
    db = LocalStore()
    # ESPN "accepts" the transaction but the roster never changes.
    client = StatefulClient(_full_coverage_payload(), apply_posts=False)
    run = lineup.run_lineup(db, dict(ACCOUNT), client)
    assert run["status"] == "verify_mismatch"
    assert run["conflicts"]
    assert {c["kind"] for c in run["conflicts"]} == {"verify_mismatch"}
    assert len(client.posts) == 1


# --- conflicts -------------------------------------------------------------------


def test_slot_overflow_conflict_lowest_value_sits():
    entries = [
        _entry(1, BE, _player(1, 1, [PG, G, UTIL, BE], 30)),
        _entry(2, BE, _player(2, 1, [SG, G, UTIL, BE], 28)),
        _entry(3, BE, _player(3, 2, [SF, F, UTIL, BE], 27)),
        _entry(4, UTIL, _player(4, 2, [PF, F, UTIL, BE], 26)),
        _entry(5, C, _player(5, 3, [C, UTIL, BE], 35)),
        _entry(6, PG, _player(6, 2, [PG, SG, G, UTIL, BE], 24)),
        _entry(7, F, _player(7, 3, [SF, PF, F, UTIL, BE], 23)),
        _entry(8, UTIL, _player(8, 4, [UTIL, BE], 20)),
        _entry(9, UTIL, _player(9, 4, [C, UTIL, BE], 19)),
        _entry(10, SG, _player(10, 2, [SG, UTIL, BE], 18)),
        # 11th scheduled player — the lowest projection sits
        _entry(13, PF, _player(13, 3, [PF, F, UTIL, BE], 6)),
        _entry(11, G, _player(11, 9, [PG, G, UTIL, BE])),
        _entry(12, SF, _player(12, 9, [SF, F, UTIL, BE])),
        _entry(14, IR, _player(14, 1, [C, UTIL, BE, IR], None, status="OUT")),
    ]
    payload = _payload(entries, {PERIOD: _games(1, 2, 3, 4)})
    db = LocalStore()
    client = StatefulClient(payload)
    run = lineup.run_lineup(db, dict(ACCOUNT), client)
    assert run["status"] == "conflict"
    (conflict,) = run["conflicts"]
    assert conflict["kind"] == "slot_overflow"
    assert conflict["player_id"] == 13
    assert conflict["player_name"] == "Player 13"
    assert conflict["scoring_period_id"] == PERIOD
    assert conflict["detail"]["scheduled_count"] == 11
    assert conflict["detail"]["starting_slots"] == 10
    assert conflict["detail"]["value"] == 6
    # the best legal lineup is still submitted; the sitter goes to BE
    assert len(client.posts) == 1
    assert run["plan"]["sitting_player_ids"] == [13]
    assert _plan_players(run)[13]["to_slot"] == BE


def test_bench_over_its_count_keeps_its_players_without_a_jam():
    # 2026-11-14 07:00 PT: with PG empty ESPN held four on BE and accepted Durant SF->BE for
    # Cameron Johnson BE->SF, but the plan flagged Durant as an eligibility_jam conflict.
    entries = [
        _entry(41, SF, _player(41, 9, [SF, PF, F, UTIL, BE], 40)),      # off day
        _entry(42, BE, _player(42, 1, [SF, PF, F, UTIL, BE], 26)),      # plays, eligible for SF
        _entry(43, BE, _player(43, 9, [PF, C, F, UTIL, BE], 28)),
        _entry(44, BE, _player(44, 9, [SG, G, UTIL, BE], 32)),
        _entry(45, BE, _player(45, 9, [SG, G, UTIL, BE], 24)),
        _entry(46, IR, _player(46, 9, [PG, G, UTIL, BE, IR], 39, status="OUT")),
        _entry(47, SG, _player(47, 9, [SG, G, UTIL, BE], 30)),
        _entry(48, PF, _player(48, 2, [PF, F, UTIL, BE], 39)),
        _entry(49, C, _player(49, 2, [C, UTIL, BE], 29)),
        _entry(50, G, _player(50, 9, [SG, G, UTIL, BE], 29)),
        _entry(51, F, _player(51, 3, [PF, F, UTIL, BE], 39)),
        _entry(52, UTIL, _player(52, 9, [SF, UTIL, BE], 38)),
        _entry(53, UTIL, _player(53, 9, [SF, UTIL, BE], 33)),
        _entry(54, UTIL, _player(54, 9, [SF, UTIL, BE], 50)),
    ]
    payload = _payload(entries, {PERIOD: _games(1, 2, 3, 4)})
    client = StatefulClient(payload)
    run = lineup.run_lineup(LocalStore(), dict(ACCOUNT), client)
    plan = _plan_players(run)
    assert plan[42]["to_slot"] == SF and plan[41]["to_slot"] == BE
    assert run["conflicts"] == [] and run["status"] == "ok"
    assert len(client.posts) == 1


def test_off_day_bench_player_is_not_parked_in_an_open_start():
    # 2026-11-14 after 07:00 PT: four on BE with PG empty. Dry runs kept proposing Jared McCain
    # BE->PG on his off day, a move live skipped as zero gain every time.
    entries = [
        _entry(41, BE, _player(41, 9, [SF, PF, F, UTIL, BE], 40)),
        _entry(42, SF, _player(42, 1, [SF, PF, F, UTIL, BE], 26)),
        _entry(43, BE, _player(43, 9, [PF, C, F, UTIL, BE], 28)),
        _entry(44, BE, _player(44, 9, [SG, G, UTIL, BE], 32)),
        _entry(45, BE, _player(45, 9, [PG, SG, G, UTIL, BE], 24)),     # PG-eligible, no game
        _entry(46, IR, _player(46, 9, [PG, G, UTIL, BE, IR], 39, status="OUT")),
        _entry(47, SG, _player(47, 9, [SG, G, UTIL, BE], 30)),
        _entry(48, F, _player(48, 2, [PF, F, UTIL, BE], 39)),
        _entry(49, C, _player(49, 2, [C, UTIL, BE], 29)),
        _entry(50, G, _player(50, 9, [SG, G, UTIL, BE], 29)),
        _entry(51, PF, _player(51, 3, [PF, F, UTIL, BE], 39)),
        _entry(52, UTIL, _player(52, 9, [SF, UTIL, BE], 38)),
        _entry(53, UTIL, _player(53, 9, [SF, UTIL, BE], 33)),
        _entry(54, UTIL, _player(54, 9, [SF, UTIL, BE], 50)),
    ]
    payload = _payload(entries, {PERIOD: _games(1, 2, 3, 4)})
    client = StatefulClient(payload)
    run = lineup.run_lineup(LocalStore(), dict(ACCOUNT), client, dry_run=True)
    assert run["moves"] == [] and run["conflicts"] == []
    assert _plan_players(run)[45]["to_slot"] == BE


def test_eligibility_jam_conflict():
    entries = [
        _entry(21, BE, _player(21, 1, [C, BE], 30)),   # C-only
        _entry(22, C, _player(22, 2, [C, BE], 25)),    # C-only: jams
        _entry(23, PG, _player(23, 1, [PG, G, UTIL, BE], 28)),
        _entry(24, SG, _player(24, 2, [SG, G, UTIL, BE], 27)),
        _entry(25, SF, _player(25, 3, [SF, F, UTIL, BE], 26)),
        _entry(26, PF, _player(26, 3, [PF, F, UTIL, BE], 24)),
        _entry(27, G, _player(27, 4, [PG, SG, G, UTIL, BE], 23)),
        _entry(28, F, _player(28, 4, [SF, PF, F, UTIL, BE], 22)),
        _entry(29, UTIL, _player(29, 1, [UTIL, BE], 21)),
        _entry(30, UTIL, _player(30, 2, [UTIL, BE], 20)),
        _entry(31, UTIL, _player(31, 9, [UTIL, BE])),
        _entry(32, BE, _player(32, 9, [PG, UTIL, BE])),
        _entry(33, IR, _player(33, 9, [UTIL, BE, IR])),
    ]
    payload = _payload(entries, {PERIOD: _games(1, 2, 3, 4)})
    db = LocalStore()
    client = StatefulClient(payload)
    run = lineup.run_lineup(db, dict(ACCOUNT), client)
    assert run["status"] == "conflict"
    (conflict,) = run["conflicts"]
    assert conflict["kind"] == "eligibility_jam"
    assert conflict["player_id"] == 22
    plan = _plan_players(run)
    assert plan[21]["to_slot"] == C
    assert plan[22]["to_slot"] == BE
    # There are no moves into IR; activation stays in the original transaction.
    (post,) = client.posts
    assert post["items"] == run["moves"]


def test_out_player_benched_no_conflict_and_gtd_counts():
    entries = [
        _entry(41, BE, _player(41, 1, [PG, G, UTIL, BE], 30)),
        _entry(42, BE, _player(42, 2, [SG, G, UTIL, BE], 28)),
        _entry(43, BE, _player(43, 1, [SF, F, UTIL, BE], 27)),
        _entry(44, SF, _player(44, 3, [PF, F, UTIL, BE], 26)),
        _entry(45, C, _player(45, 4, [C, UTIL, BE], 35)),
        _entry(46, G, _player(46, 2, [PG, SG, G, UTIL, BE], 24)),
        _entry(47, F, _player(47, 3, [SF, PF, F, UTIL, BE], 23)),
        # QUESTIONABLE still counts as scheduled
        _entry(48, UTIL, _player(48, 1, [UTIL, BE], 20,
                                 status="QUESTIONABLE")),
        _entry(49, UTIL, _player(49, 4, [C, UTIL, BE], 19)),
        _entry(50, SG, _player(50, 2, [SG, UTIL, BE], 18)),
        # OUT with a huge projection: benches anyway, never a conflict
        _entry(51, UTIL, _player(51, 1, [UTIL, BE, IR], 99, status="OUT")),
        _entry(52, PG, _player(52, 9, [PG, UTIL, BE])),
        _entry(53, PF, _player(53, 9, [PF, UTIL, BE])),
        _entry(54, IR, _player(54, 9, [UTIL, BE, IR])),
    ]
    payload = _payload(entries, {PERIOD: _games(1, 2, 3, 4)})
    db = LocalStore()
    run = lineup.run_lineup(db, dict(ACCOUNT), StatefulClient(payload))
    assert run["status"] == "ok"
    assert run["conflicts"] == []
    plan = _plan_players(run)
    assert plan[48]["scheduled"] is True
    assert plan[48]["to_slot"] in STARTING
    assert plan[51]["scheduled"] is False
    assert plan[51]["out"] is True
    assert plan[51]["to_slot"] == IR


def test_ir_activation_and_out_player_parked():
    entries = [
        _entry(61, PG, _player(61, 1, [PG, G, UTIL, BE], 30)),
        _entry(62, SG, _player(62, 2, [SG, G, UTIL, BE], 28)),
        _entry(63, SF, _player(63, 1, [SF, F, UTIL, BE], 27)),
        _entry(64, PF, _player(64, 3, [PF, F, UTIL, BE], 26)),
        # healthy + scheduled, stuck on IR: activated into the C slot
        _entry(65, IR, _player(65, 1, [C, UTIL, BE, IR], 33)),
        _entry(66, G, _player(66, 2, [PG, SG, G, UTIL, BE], 24)),
        _entry(67, F, _player(67, 3, [SF, PF, F, UTIL, BE], 23)),
        _entry(68, UTIL, _player(68, 4, [UTIL, BE], 20)),
        _entry(69, UTIL, _player(69, 4, [UTIL, BE], 19)),
        _entry(70, BE, _player(70, 2, [UTIL, BE], 18)),
        _entry(71, C, _player(71, 9, [C, UTIL, BE])),
        _entry(72, BE, _player(72, 9, [UTIL, BE])),
        _entry(73, UTIL, _player(73, 9, [UTIL, BE])),
        # OUT player parks onto the freed IR slot
        _entry(74, BE, _player(74, 2, [UTIL, BE, IR], None, status="OUT")),
    ]
    payload = _payload(entries, {PERIOD: _games(1, 2, 3, 4)})
    db = LocalStore()
    client = StatefulClient(payload)
    run = lineup.run_lineup(db, dict(ACCOUNT), client)
    assert run["status"] == "ok"
    assert run["conflicts"] == []
    plan = _plan_players(run)
    assert plan[65]["to_slot"] == C
    assert plan[74]["to_slot"] == IR
    moves = {m["playerId"]: m for m in run["moves"]}
    assert moves[65]["fromLineupSlotId"] == IR
    assert moves[65]["toLineupSlotId"] == C
    assert moves[74]["toLineupSlotId"] == IR


def test_active_off_day_player_is_evacuated_from_ir():
    payload = _full_coverage_payload()
    entries = payload["teams"][0]["roster"]["entries"]
    active_ir = next(entry for entry in entries if entry["playerId"] == 14)
    active_ir["playerPoolEntry"]["player"]["injuryStatus"] = "ACTIVE"
    active_ir["playerPoolEntry"]["player"]["proTeamId"] = 9
    out_player = next(entry for entry in entries if entry["playerId"] == 8)
    out_player["playerPoolEntry"]["player"]["injuryStatus"] = "OUT"
    out_player["playerPoolEntry"]["player"]["eligibleSlots"].append(IR)

    run = lineup.run_lineup(
        LocalStore(), dict(ACCOUNT), StatefulClient(payload)
    )

    plan = _plan_players(run)
    assert plan[14]["scheduled"] is False
    assert plan[14]["from_slot"] == IR
    assert plan[14]["to_slot"] == BE
    assert plan[8]["to_slot"] == IR
    assert all(
        player["out"] or player["to_slot"] != IR
        for player in run["plan"]["players"]
    )


def _ir_hold_payload(pid=4709138):
    payload = _full_coverage_payload()
    payload["teams"][0]["roster"]["entries"][-1] = _entry(
        pid, IR, _player(pid, 1, [SG, G, UTIL, BE, IR], 100, status="DAY_TO_DAY"))
    return payload


@pytest.mark.parametrize("status", ["ACTIVE", "DAY_TO_DAY"])
def test_healthy_scheduled_ir_hold_lapses(status):
    payload = _ir_hold_payload()
    team = payload["teams"][0]
    team["roster"]["entries"][-1]["playerPoolEntry"]["player"]["injuryStatus"] = status
    plan = lineup.plan_lineup(team, payload, PERIOD, {1, 2, 3, 4},
                              ir_holds=[{"id": 4709138, "until": "2099-12-31"}])
    assert plan == lineup.plan_lineup(team, payload, PERIOD, {1, 2, 3, 4})
    assert 4709138 in plan["scheduled_player_ids"]
    assert not any(c["kind"] == "ir_hold" for c in plan["conflicts"])


@pytest.mark.parametrize("hold,held", [({"id": 4709138}, False),
                                       ({"id": 4709138, "until": "bad"}, False),
                                       ({"id": 4709138, "until": "2026-10-24"}, False),
                                       ({"id": 4709138, "until": "2026-10-25"}, True)])
def test_hold_expiry_is_inclusive_on_scoring_date(hold, held):
    payload = _ir_hold_payload()
    payload["teams"][0]["roster"]["entries"].pop(-2)  # A free roster spot permits activation.
    plan = lineup.plan_lineup(payload["teams"][0], payload, PERIOD, {2, 3, 4},
                              ir_holds=[hold], scoring_date=datetime(2026, 10, 25).date())
    assert any(c["kind"] == "ir_hold" for c in plan["conflicts"]) is held


def test_without_ir_hold_activation_is_still_proposed():
    payload = _ir_hold_payload()
    payload["teams"][0]["roster"]["entries"].pop(-2)  # A free roster spot permits activation.
    plan = lineup.plan_lineup(payload["teams"][0], payload, PERIOD, {1, 2, 3, 4})
    move = next(m for m in plan["moves"] if m["playerId"] == 4709138)
    assert move["fromLineupSlotId"] == IR and move["toLineupSlotId"] in STARTING
    assert 4709138 in plan["scheduled_player_ids"]


def test_ir_hold_does_not_affect_active_roster_player():
    payload = _full_coverage_payload()
    team = payload["teams"][0]
    expected = lineup.plan_lineup(team, payload, PERIOD, {1, 2, 3, 4})
    assert lineup.plan_lineup(team, payload, PERIOD, {1, 2, 3, 4}, ir_holds=[{"id": 3, "until": "2099-12-31"}]) == expected
    assert next(p for p in expected["players"] if p["player_id"] == 3)["to_slot"] in STARTING


def test_ir_hold_reserves_ir_slot_for_existing_occupant():
    entries = [_entry(1, IR, _player(1, 1, [SG, BE, IR], status="OUT")),
               _entry(2, BE, _player(2, 1, [SG, BE, IR], status="OUT"))]
    payload = _payload(entries, {PERIOD: _games(1)})
    plan = lineup.plan_lineup(payload["teams"][0], payload, PERIOD, {1}, ir_holds=[{"id": 1, "until": "2099-12-31"}])
    assert {p["player_id"]: p["to_slot"] for p in plan["players"]} == {1: IR, 2: BE}
    assert plan["moves"] == []
    assert [c["kind"] for c in plan["conflicts"]] == ["ir_hold"]


def test_run_lineup_reads_ir_hold_policy_in_dry_run():
    db = LocalStore()
    db.set_preference("policy", {"ir_holds": [{"id": 14, "name": "Player 14", "until": "2099-12-31"}]})
    payload = _ir_hold_payload(14)
    payload["teams"][0]["roster"]["entries"][-1]["playerPoolEntry"]["player"]["injuryStatus"] = "OUT"
    client = StatefulClient(payload)
    run = lineup.run_lineup(db, dict(ACCOUNT), client, dry_run=True)
    assert run["status"] == "dry_run"
    assert _plan_players(run)[14]["to_slot"] == IR
    assert [c["kind"] for c in run["conflicts"]] == ["ir_hold"]
    assert client.posts == []


@pytest.mark.parametrize("policy,held", [(None, False), ({"protected_players": []}, False),
                                         ({"ir_holds": []}, False)])
def test_stored_policy_ir_holds_fallback_without_rewriting(policy, held):
    from courtside.cli import POLICY, get_policy
    db = LocalStore()
    if policy is not None:
        db.set_preference("policy", policy)
    client = StatefulClient(_ir_hold_payload())
    run = lineup.run_lineup(db, dict(ACCOUNT), client, dry_run=True)
    assert run["status"] == "dry_run"
    assert any(c["kind"] == "ir_hold" for c in run["conflicts"]) is held
    assert get_policy(db)["ir_holds"] == (POLICY["ir_holds"] if held else [])
    assert db.get_preference("policy") == policy
    assert client.posts == []


def test_run_horizon_uses_ir_hold_policy_each_day():
    from courtside.cli import run_horizon
    db = LocalStore()
    db.set_preference("policy", {"ir_holds": [{"id": 14, "until": "2026-10-25"}]})
    payload = _ir_hold_payload(14)
    payload["teams"][0]["roster"]["entries"][-1]["playerPoolEntry"]["player"]["injuryStatus"] = "OUT"
    payload["proGamesByScoringPeriod"][str(PERIOD)] = _games(
        1, 2, 3, 4, date_ms=int(datetime(2026, 10, 25, 23, tzinfo=timezone.utc).timestamp() * 1000))
    client = StatefulClient(payload)
    runs = run_horizon(db, dict(ACCOUNT), start=datetime(2026, 10, 25).date(),
                       future_days=1, client=client, scoreboard=object())
    assert len(runs) == 2 and all(r["status"] == "dry_run" for r in runs)
    assert all(_plan_players(r)[14]["to_slot"] == IR for r in db._store)
    assert [c["kind"] for c in runs[0]["conflicts"]] == ["ir_hold"]
    assert runs[1]["conflicts"] == []
    assert client.posts == []


@pytest.mark.parametrize("days_ahead,status", [(0, "ok"), (1, "skipped_future_ir")])
def test_run_horizon_sends_no_ir_move_for_a_future_day(days_ahead, status):
    # 2026-11-09: a Tuesday IR move submitted Monday night got ESPN's 409 and a red failed-run banner.
    from datetime import timedelta
    from courtside.cli import run_horizon
    day = datetime(2027, 3, 1).date()  # After any real clock: tipped games lock.
    payload = _oct26_ir_swap_payload()
    payload["proGamesByScoringPeriod"][str(PERIOD)] = _games(
        1, 2, date_ms=int(datetime(2027, 3, 1, 23, tzinfo=timezone.utc).timestamp() * 1000))
    client = StatefulClient(payload)
    runs = run_horizon(LocalStore(), dict(ACCOUNT), start=day, future_days=0, apply=True, client=client,
                       scoreboard=object(), today=day - timedelta(days=days_ahead))
    assert runs[0]["status"] == status and not runs[0]["error"]
    assert bool(client.posts) == (status == "ok")


@pytest.mark.parametrize("apply_posts,settled,status", [(True, False, "ok"), (True, True, "noop"),
                                                       (False, False, "verify_mismatch")])
def test_ir_hold_note_does_not_change_runner_status(apply_posts, settled, status):
    payload = _ir_hold_payload()
    payload["teams"][0]["roster"]["entries"][-1]["playerPoolEntry"]["player"]["injuryStatus"] = "OUT"
    if settled:
        plan = lineup.plan_lineup(payload["teams"][0], payload, PERIOD, {1, 2, 3, 4}, ir_holds=[{"id": 4709138, "until": "2099-12-31"}])
        targets = {p["player_id"]: p["to_slot"] for p in plan["players"]}
        for entry in payload["teams"][0]["roster"]["entries"]:
            entry["lineupSlotId"] = targets[entry["playerId"]]
    client = StatefulClient(payload, apply_posts=apply_posts)
    db = LocalStore()
    db.set_preference("policy", {"ir_holds": [{"id": 4709138, "until": "2099-12-31"}]})
    run = lineup.run_lineup(db, dict(ACCOUNT), client)
    assert run["status"] == status
    assert _plan_players(run)[4709138]["to_slot"] == IR
    assert any(c["kind"] == "ir_hold" for c in run["conflicts"])
    assert all(m["playerId"] != 4709138 for post in client.posts for m in post["items"])


def test_scheduled_player_stuck_on_ir_is_a_conflict():
    entries = [
        _entry(81, PG, _player(81, 1, [PG, G, UTIL, BE], 30)),
        _entry(82, SG, _player(82, 2, [SG, G, UTIL, BE], 29)),
        _entry(83, SF, _player(83, 1, [SF, F, UTIL, BE], 28)),
        _entry(84, PF, _player(84, 3, [PF, F, UTIL, BE], 27)),
        _entry(85, G, _player(85, 2, [PG, SG, G, UTIL, BE], 26)),
        _entry(86, F, _player(86, 3, [SF, PF, F, UTIL, BE], 25)),
        _entry(87, UTIL, _player(87, 4, [UTIL, BE], 24)),
        _entry(88, UTIL, _player(88, 4, [UTIL, BE], 23)),
        _entry(89, BE, _player(89, 2, [SG, UTIL, BE], 22)),
        _entry(90, C, _player(90, 1, [C, BE], 40)),       # C-only
        # healthy + scheduled but C-only and the C slot is taken: stuck
        _entry(91, IR, _player(91, 2, [C, BE, IR], 10)),
        _entry(92, BE, _player(92, 9, [UTIL, BE])),
        _entry(93, BE, _player(93, 9, [UTIL, BE])),
        _entry(94, UTIL, _player(94, 9, [UTIL, BE])),
    ]
    payload = _payload(entries, {PERIOD: _games(1, 2, 3, 4)})
    db = LocalStore()
    run = lineup.run_lineup(db, dict(ACCOUNT), StatefulClient(payload))
    assert run["status"] == "conflict"
    assert any(c["kind"] == "healthy_in_ir" and c["player_id"] == 91 for c in run["conflicts"])
    conflict = next(c for c in run["conflicts"] if c["kind"] == "slot_overflow")
    assert conflict["player_id"] == 91
    assert conflict["detail"]["on_ir"] is True
    plan = _plan_players(run)
    assert plan[91]["scheduled"] is True
    # Fourteen active players cannot fit into 10 starters + 3 bench
    # slots. The runner reports the conflict and does not fabricate an
    # illegal activation (or a roster transaction).
    assert plan[91]["to_slot"] == IR


# --- failures ---------------------------------------------------------------------


def test_auth_failure_recorded_as_auth_error_run():
    db = LocalStore()
    run = lineup.run_lineup(db, dict(ACCOUNT), AuthFailClient())
    assert run["status"] == "auth_error"
    assert run["error"]
    (conflict,) = run["conflicts"]
    assert conflict["kind"] == "auth"
    assert "re-onboard" in conflict["reason"]
    # recorded, and pullable afterwards
    listed = lineup.list_runs(db, "acc-1")
    assert listed["count"] == 1
    assert listed["runs"][0]["status"] == "auth_error"
    assert listed["runs"][0]["conflicts"][0]["kind"] == "auth"


def test_missing_schedule_block_fails_the_run():
    payload = _full_coverage_payload()
    del payload["proGamesByScoringPeriod"]
    db = LocalStore()
    client = StatefulClient(payload)
    run = lineup.run_lineup(db, dict(ACCOUNT), client)
    assert run["status"] == "error"
    assert "proGamesByScoringPeriod" in run["error"]
    assert client.posts == []


# --- run log: tenant isolation + filters ------------------------------------------


def test_run_log_tenant_isolation_and_period_filter():
    db = LocalStore()
    client = StatefulClient(_full_coverage_payload())
    lineup.run_lineup(db, dict(ACCOUNT), client)
    other = dict(ACCOUNT, id="acc-2")
    lineup.run_lineup(db, other, StatefulClient(_full_coverage_payload()))

    mine = lineup.list_runs(db, "acc-1")
    assert mine["count"] == 1
    theirs = lineup.list_runs(db, "acc-2")
    assert theirs["count"] == 1
    # each account sees only its own run
    assert mine["runs"][0]["account_id"] == "acc-1"
    assert theirs["runs"][0]["account_id"] == "acc-2"

    assert lineup.list_runs(db, "acc-1", scoring_period_id=PERIOD)["count"] == 1
    assert lineup.list_runs(db, "acc-1", scoring_period_id=999)["count"] == 0
    assert lineup.list_runs(db, "nobody")["count"] == 0
    with pytest.raises(ValueError):
        lineup.list_runs(db, "acc-1", limit=0)
    with pytest.raises(ValueError):
        lineup.list_runs(db, "acc-1", limit=201)


# --- date -> scoring period resolution ----------------------------------------------

MS_OCT21_7PM_ET = int(
    datetime(2026, 10, 21, 23, 0, tzinfo=timezone.utc).timestamp() * 1000
)


def test_resolve_scoring_period():
    payload = _payload(
        [], {1: _games(1, 2, date_ms=MS_OCT21_7PM_ET)}, current=1
    )
    assert lineup.resolve_scoring_period(payload) == 1
    assert lineup.resolve_scoring_period(payload, date="2026-10-21") == 1
    # Monday 2026-10-26 is five days after the Oct 21 anchor period
    assert lineup.resolve_scoring_period(payload, date="2026-10-26") == 6
    # an explicit period always wins over a date
    assert (
        lineup.resolve_scoring_period(
            payload, date="2026-10-26", scoring_period_id=9
        )
        == 9
    )
    with pytest.raises(ValueError):
        lineup.resolve_scoring_period(payload, date="2026-10-01")
    with pytest.raises(ValueError):
        lineup.resolve_scoring_period(payload, date="10/26/2026")


def test_adhoc_run_for_future_date():
    payload = _full_coverage_payload(period=6)
    payload["status"]["currentScoringPeriod"] = 1
    payload["proGamesByScoringPeriod"]["1"] = _games(
        1, 2, date_ms=MS_OCT21_7PM_ET
    )
    db = LocalStore()
    client = StatefulClient(payload)
    run = lineup.run_lineup(db, dict(ACCOUNT), client, date="2026-10-26")
    assert run["status"] == "ok"
    assert run["scoring_period_id"] == 6
    assert run["plan"]["requested"] == {
        "date": "2026-10-26",
        "scoring_period_id": None,
    }
    (post,) = client.posts
    assert post["scoring_period_id"] == 6
    assert post["future"] is True
    # per-period idempotency: the same future day again is a noop
    again = lineup.run_lineup(db, dict(ACCOUNT), client, date="2026-10-26")
    assert again["status"] == "noop"
    assert len(client.posts) == 1


# --- player value ---------------------------------------------------------------------


def test_player_value_prefers_day_projection_then_last7():
    items = [{"stat_id": 0, "points": 1.0}]
    player = {
        "stats": [
            {"statSourceId": 0, "statSplitTypeId": 2, "appliedTotal": 70.0},
            {
                "statSourceId": 1,
                "statSplitTypeId": 5,
                "scoringPeriodId": PERIOD,
                "appliedTotal": 33.0,
            },
        ]
    }
    assert lineup.player_value(player, items, PERIOD) == (33.0, "day_projection")
    player["stats"] = player["stats"][:1]
    assert lineup.player_value(player, items, PERIOD) == (10.0, "recent7")
    # raw stat lines are scored with the league's own items when ESPN
    # did not pre-apply a total
    player["stats"] = [
        {
            "statSourceId": 1,
            "statSplitTypeId": 5,
            "scoringPeriodId": PERIOD,
            "stats": {"0": 21.0},
        }
    ]
    value, source = lineup.player_value(
        player, [{"stat_id": 0, "points": 2.0}], PERIOD
    )
    assert (value, source) == (42.0, "day_projection")


def test_current_season_projected_average_beats_empty_recent_totals():
    player = {"stats": [
        {"seasonId": 2026, "statSourceId": 1, "statSplitTypeId": 0, "appliedAverage": 99},
        {"seasonId": 2027, "statSourceId": 1, "statSplitTypeId": 0, "appliedAverage": 38.6},
        {"seasonId": 2027, "statSourceId": 0, "statSplitTypeId": 2, "appliedTotal": 0}]}
    assert lineup.player_value(player, [], PERIOD, 2027) == (38.6, "season_projection_average")
    player["stats"].append({"seasonId": 2027, "statSourceId": 1, "statSplitTypeId": 5,
                             "scoringPeriodId": PERIOD, "appliedTotal": 35})
    assert lineup.player_value(player, [], PERIOD, 2027) == (35, "day_projection")


@pytest.mark.parametrize("from_slot", [UTIL, BE])
def test_off_day_displaced_starter_uses_another_empty_eligible_slot(from_slot):
    entries = [
        _entry(1, from_slot, _player(1, 1, [PG, G, UTIL, BE], 20)),
        _entry(2, BE, _player(2, 9, [SF, F, UTIL, BE])),
        _entry(3, BE, _player(3, 9, [SG, G, UTIL, BE])),
        _entry(4, BE, _player(4, 9, [C, UTIL, BE])),
        _entry(5, PG, _player(5, 9, [PG, G, UTIL, BE])),
    ]
    payload = _payload(entries, {PERIOD: _games(1)})
    plan = lineup.plan_lineup(payload["teams"][0], payload, PERIOD, {1})
    assert plan["conflicts"] == []
    assigned = {p["player_id"]: p["to_slot"] for p in plan["players"]}
    assert assigned[1] == PG
    if from_slot == UTIL:
        # A full bench at its count: the off-day starter takes another empty eligible slot.
        assert assigned[5] in {G, UTIL} and sum(s == BE for s in assigned.values()) == 3
    else:
        # ESPN already holds four on BE; he takes the seat 1 leaves instead of a zero-gain move to G.
        assert assigned[5] == BE and sum(s == BE for s in assigned.values()) == 4


# --- write client (stubbed urlopen) ---------------------------------------------------


@pytest.fixture(autouse=True)
def _no_pacing(monkeypatch):
    monkeypatch.setattr(espn_client, "MIN_GAP_S", 0)


class FakeHTTPResponse:
    def __init__(self, payload):
        if isinstance(payload, bytes):
            self._raw = payload
        elif isinstance(payload, str):
            self._raw = payload.encode("utf-8")
        else:
            self._raw = json.dumps(payload).encode("utf-8")

    def read(self, size=-1):
        return self._raw

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


def _http_error(url, code, body=b"{}"):
    return urllib.error.HTTPError(url, code, "error", {}, io.BytesIO(body))


class StubTransport:
    def __init__(self, monkeypatch):
        self.requests = []
        self.handlers = {}
        monkeypatch.setattr(urllib.request, "urlopen", self._urlopen)

    def on(self, url_prefix, handler):
        self.handlers[url_prefix] = handler
        return self

    def _urlopen(self, req, timeout=None):
        self.requests.append(req)
        for prefix, handler in self.handlers.items():
            if req.full_url.startswith(prefix):
                return handler(req)
        raise AssertionError(f"unexpected URL: {req.full_url}")


def _ok(payload):
    return lambda req: FakeHTTPResponse(payload)


def _fail(code, body=b"{}"):
    return lambda req: (_ for _ in ()).throw(
        _http_error(req.full_url, code, body)
    )


LEAGUE_ID = 100001
SEASON = 2027
READ_URL = (
    "https://lm-api-reads.fantasy.espn.com/apis/v3/games/fba"
    f"/seasons/{SEASON}/segments/0/leagues/{LEAGUE_ID}"
)
WRITE_URL = (
    "https://lm-api-writes.fantasy.espn.com/apis/v3/games/fba"
    f"/seasons/{SEASON}/segments/0/leagues/{LEAGUE_ID}/transactions/"
)


def _wire_client():
    return EspnClient("s2-token", SWID, LEAGUE_ID, SEASON)


def test_transactions_url_and_post_payload(monkeypatch):
    t = StubTransport(monkeypatch).on(
        WRITE_URL, _ok({"status": "EXECUTED", "id": "txn-1"})
    )
    client = _wire_client()
    assert client.transactions_url() == WRITE_URL
    result = client.post_lineup_transaction(
        member_id=SWID,
        team_id=7,
        scoring_period_id=PERIOD,
        items=[{"playerId": 1, "fromLineupSlotId": BE, "toLineupSlotId": PG}],
    )
    assert result["status"] == "EXECUTED"
    (req,) = t.requests
    assert req.full_url == WRITE_URL
    assert req.get_method() == "POST"
    body = json.loads(req.data.decode("utf-8"))
    assert body["type"] == "ROSTER"
    assert body["isLeagueManager"] is False
    assert body["memberId"] == SWID
    assert body["teamId"] == 7
    assert body["scoringPeriodId"] == PERIOD
    assert body["items"] == [
        {
            "playerId": 1,
            "type": "LINEUP",
            "fromLineupSlotId": BE,
            "toLineupSlotId": PG,
        }
    ]
    headers = {k.lower(): v for k, v in req.header_items()}
    assert headers["cookie"] == f"espn_s2=s2-token; SWID={SWID}"


def test_future_lineup_request_changes_envelope_but_stays_lineup_only(monkeypatch):
    transport = StubTransport(monkeypatch).on(WRITE_URL, _ok({"status": "EXECUTED"}))
    _wire_client().post_lineup_transaction(member_id=SWID, team_id=7, scoring_period_id=9,
        items=[{"playerId": 1, "fromLineupSlotId": BE, "toLineupSlotId": PG, "type": "ADD"}], future=True)
    body = json.loads(transport.requests[0].data)
    assert body["type"] == "FUTURE_ROSTER" and body["items"][0]["type"] == "LINEUP"
    assert body["isLeagueManager"] is False
    with pytest.raises(ValueError, match="boolean"):
        _wire_client().post_lineup_transaction(member_id=SWID, team_id=7, scoring_period_id=9, items=[], future="TRADE")


def test_post_401_and_html_login_raise_auth_error(monkeypatch):
    StubTransport(monkeypatch).on(WRITE_URL, _fail(401))
    with pytest.raises(EspnAuthError):
        _wire_client().post_lineup_transaction(
            member_id=SWID, team_id=7, scoring_period_id=PERIOD, items=[]
        )
    StubTransport(monkeypatch).on(
        WRITE_URL, _ok("<html><title>ESPN Login</title></html>")
    )
    with pytest.raises(EspnAuthError):
        _wire_client().post_lineup_transaction(
            member_id=SWID, team_id=7, scoring_period_id=PERIOD, items=[]
        )


def test_post_500_raises_error_with_status(monkeypatch):
    StubTransport(monkeypatch).on(WRITE_URL, _fail(500, b"boom"))
    with pytest.raises(EspnError) as excinfo:
        _wire_client().post_lineup_transaction(
            member_id=SWID, team_id=7, scoring_period_id=PERIOD, items=[]
        )
    assert excinfo.value.status == 500
    assert not isinstance(excinfo.value, EspnAuthError)


def test_get_league_scoping_param(monkeypatch):
    t = StubTransport(monkeypatch).on(READ_URL, _ok({"id": LEAGUE_ID}))
    client = _wire_client()
    client.get_league(["mRoster"], scoring_period_id=7)
    query = urllib.parse.parse_qs(
        urllib.parse.urlparse(t.requests[0].full_url).query
    )
    assert query == {"view": ["mRoster"], "scoringPeriodId": ["7"]}
    client.get_league(["mRoster"])
    query = urllib.parse.parse_qs(
        urllib.parse.urlparse(t.requests[1].full_url).query
    )
    assert query == {"view": ["mRoster"]}


def test_full_bench_does_not_displace_legal_off_day_starter():
    entries=[_entry(99,G,_player(99,9,[PG,G,UTIL,BE]))]
    entries += [_entry(i,BE,_player(i,9,[PG,G,UTIL,BE])) for i in (1,2,3)]
    payload=_payload(entries,{PERIOD:_games(1)})
    plan=lineup.plan_lineup(payload['teams'][0],payload,PERIOD,{1})
    assert not plan['conflicts']
    assigned={p['player_id']:p['to_slot'] for p in plan['players']}
    assert assigned[99]==G
    assert all(assigned[i]==BE for i in (1,2,3))
