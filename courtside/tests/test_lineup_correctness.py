"""Offline regression cases ported from cc #111–113, plus strict retries."""
import copy
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from espn import lineup
from espn.espn_client import EspnError, EspnAuthError
from test_espn_lineup import (ACCOUNT, SWID, PERIOD, PG, SG, SF, PF, C, G, F, UTIL, BE, IR,
                            STARTING, LocalStore, StatefulClient, _entry, _player, _payload, _games,
                            _plan_players, _oct26_ir_swap_payload)


@pytest.fixture(autouse=True)
def no_espn(monkeypatch):
    def reject(*args, **kwargs):
        raise AssertionError("Tests must never call ESPN")
    monkeypatch.setattr("urllib.request.urlopen", reject)


LOCK_NOW = datetime(2026, 10, 24, 23, 30, tzinfo=timezone.utc)
PAST_TIP_MS = int(
    datetime(2026, 10, 24, 23, 0, tzinfo=timezone.utc).timestamp() * 1000
)
FUTURE_TIP_MS = int(
    datetime(2026, 10, 25, 1, 0, tzinfo=timezone.utc).timestamp() * 1000
)


def _dated_game(home, away, date_ms):
    return {"homeProTeamId": home, "awayProTeamId": away, "date": date_ms}


def _lock_payload(past_game=True):
    """10 scheduled players; teams 1/3 tip in the future, 2/4 already
    tipped (relative to LOCK_NOW) — or all four in the future when
    past_game is False."""
    late = PAST_TIP_MS if past_game else FUTURE_TIP_MS
    entries = [
        _entry(101, BE, _player(101, 1, [SG, G, UTIL, BE], 30)),
        _entry(102, SG, _player(102, 3, [SG, G, UTIL, BE], 20)),
        # team 2 (already tipped): a planned bench -> PG move, locked
        _entry(103, BE, _player(103, 2, [PG, G, UTIL, BE], 28)),
        # team 4 (already tipped): planned C -> UTIL move, locked
        _entry(104, C, _player(104, 4, [C, UTIL, BE], 22)),
        _entry(116, BE, _player(116, 1, [C, BE], 35)),
        _entry(106, SF, _player(106, 3, [SF, F, UTIL, BE], 24)),
        _entry(107, PF, _player(107, 1, [PF, F, UTIL, BE], 23)),
        _entry(108, UTIL, _player(108, 3, [PG, SG, G, UTIL, BE], 21)),
        _entry(109, F, _player(109, 1, [SF, PF, F, UTIL, BE], 19)),
        _entry(110, UTIL, _player(110, 3, [UTIL, BE], 18)),
        _entry(111, BE, _player(111, 9, [UTIL, BE])),
        _entry(112, BE, _player(112, 9, [UTIL, BE])),
        _entry(113, BE, _player(113, 9, [UTIL, BE])),
        _entry(114, IR, _player(114, 9, [C, UTIL, BE, IR], None,
                                status="OUT")),
    ]
    games = [
        _dated_game(1, 3, FUTURE_TIP_MS),
        _dated_game(2, 4, late),
    ]
    return _payload(entries, {PERIOD: games})


def test_locked_players_moves_excluded_others_applied():
    db = LocalStore()
    client = StatefulClient(_lock_payload())
    run = lineup.run_lineup(db, dict(ACCOUNT), client, now=LOCK_NOW)
    assert run["status"] == "ok"
    # a lock is not a conflict and must not look like one
    assert run["conflicts"] == []
    # exactly one transaction, carrying only the submittable moves:
    # the two locked players' own moves AND 116's move into the C
    # slot locked 104 is staying in (see the collateral test below)
    (post,) = client.posts
    posted = {m["playerId"] for m in post["items"]}
    assert posted == {101, 102, 106, 108, 109}
    assert posted == {m["playerId"] for m in run["moves"]}
    # the locked players' moves were excluded and reported as skips
    skips = {s["player_id"]: s for s in run["plan"]["locked_skips"]}
    assert set(skips) == {103, 104, 116}
    for pid in (103, 104):
        s = skips[pid]
        assert s["kind"] == "player_locked"
        assert "player_locked" in s["reason"]
        assert s["detail"]["source"] == "schedule"
        assert s["detail"]["tipoff"] == (
            datetime(2026, 10, 24, 23, 0, tzinfo=timezone.utc).isoformat()
        )
    collateral = skips[116]
    assert collateral["kind"] == "player_locked"
    assert collateral["detail"]["source"] == "blocked_by_lock"
    assert collateral["detail"]["blocked_by_player_id"] == 104
    assert "Player 104 is locked" in collateral["reason"]
    # the fake roster shows the applied moves and the locked players
    # exactly where they were (verify did not flag them)
    plan = _plan_players(run)
    assert plan[103]["from_slot"] == BE
    assert plan[104]["from_slot"] == C
    entries = {
        e["playerId"]: e["lineupSlotId"]
        for e in client.payload["teams"][0]["roster"]["entries"]
    }
    assert entries[103] == BE
    assert entries[104] == C
    assert entries[116] == BE
    assert entries[101] in STARTING


def test_move_into_locked_players_slot_is_collateral_skip():
    # The dependent-move case from the live run that followed PR
    # #111 (2026-10-24, period 5): Reid was correctly skipped at C,
    # but Jokic's move INTO C was still submitted and ESPN rejected
    # the whole batch — "Too many players in the C slot (maximum
    # 1)". A move whose target slot only overflows because a locked
    # player is staying in it must be excluded too, as a
    # blocked_by_lock skip naming the blocker — not submitted, not a
    # conflict, not an error.
    entries = [
        # team 2 already tipped: locked at C; the plan wants him at
        # PF, but he is not going anywhere
        _entry(501, C, _player(501, 2, [C, PF, F, UTIL, BE], 20)),
        # team 1 (future tip): the best player on the roster is
        # C-only, so the plan starts him at C — straight into the
        # slot 501 is locked into
        _entry(503, BE, _player(503, 1, [C, BE], 30)),
        _entry(502, PF, _player(502, 1, [PF, F, UTIL, BE], 15)),
        _entry(509, PG, _player(509, 1, [PG, G, UTIL, BE], 19)),
        _entry(504, SG, _player(504, 1, [SG, G, UTIL, BE], 18)),
        _entry(505, SF, _player(505, 3, [SF, F, UTIL, BE], 17)),
        _entry(506, G, _player(506, 1, [PG, SG, G, UTIL, BE], 16)),
        _entry(507, F, _player(507, 3, [SF, PF, F, UTIL, BE], 14)),
        _entry(508, UTIL, _player(508, 3, [UTIL, BE], 13)),
        _entry(510, BE, _player(510, 1, [SG, G, UTIL, BE], 12)),
        _entry(511, BE, _player(511, 9, [UTIL, BE])),
        _entry(512, BE, _player(512, 9, [UTIL, BE])),
        _entry(513, BE, _player(513, 9, [UTIL, BE])),
        _entry(514, IR, _player(514, 9, [C, UTIL, BE, IR], None,
                                status="OUT")),
    ]
    games = [
        _dated_game(1, 3, FUTURE_TIP_MS),
        _dated_game(2, 4, PAST_TIP_MS),
    ]
    payload = _payload(entries, {PERIOD: games})
    db = LocalStore()
    client = StatefulClient(payload)
    run = lineup.run_lineup(db, dict(ACCOUNT), client, now=LOCK_NOW)
    assert run["status"] == "ok"
    assert run["conflicts"] == []
    plan = _plan_players(run)
    # the plan really did want 501 out of C and 503 into it
    assert plan[501]["to_slot"] != C
    assert plan[503]["to_slot"] == C
    # neither move was submitted; the rest of the plan applied (the
    # matching rotates the flexible players through G/F/UTIL/SG —
    # the exact set of movers is pinned, 501/503 are not among them)
    (post,) = client.posts
    posted = {m["playerId"] for m in post["items"]}
    assert posted == {502, 504, 505, 506, 507, 510}
    assert posted == {m["playerId"] for m in run["moves"]}
    skips = {s["player_id"]: s for s in run["plan"]["locked_skips"]}
    assert set(skips) == {501, 503}
    assert skips[501]["kind"] == "player_locked"
    assert skips[501]["detail"]["source"] == "schedule"
    assert skips[503]["kind"] == "player_locked"
    assert skips[503]["detail"]["source"] == "blocked_by_lock"
    assert skips[503]["detail"]["blocked_by_player_id"] == 501
    assert "Player 501 is locked" in skips[503]["reason"]
    # verify passed with both players exactly where they started
    entries_now = {
        e["playerId"]: e["lineupSlotId"]
        for e in client.payload["teams"][0]["roster"]["entries"]
    }
    assert entries_now[501] == C
    assert entries_now[503] == BE


def test_reconcile_lock_exclusions_cascade_names_staying_blocker():
    # Pure-function view of the cascade the live 2026-10-24 run hit:
    # A (locked at C) stays -> B's move into C is collateral -> B
    # staying at UTIL overfills UTIL -> R's move into UTIL is
    # collateral too, blocked by B — who is NOT locked, so his skip
    # must name B as staying, not claim R's game has started.
    plan = {
        "players": [
            {"player_id": 1, "name": "A", "from_slot": C, "to_slot": F,
             "value": 20.0},
            {"player_id": 2, "name": "B", "from_slot": UTIL, "to_slot": C,
             "value": 30.0},
            {"player_id": 3, "name": "R", "from_slot": F, "to_slot": UTIL,
             "value": 15.0},
            {"player_id": 4, "name": "X", "from_slot": UTIL,
             "to_slot": UTIL, "value": 10.0},
            {"player_id": 5, "name": "Y", "from_slot": UTIL,
             "to_slot": UTIL, "value": 9.0},
            {"player_id": 6, "name": "Z", "from_slot": BE, "to_slot": PG,
             "value": 8.0},
        ],
        "moves": [
            {"playerId": 1, "fromLineupSlotId": C, "toLineupSlotId": F},
            {"playerId": 2, "fromLineupSlotId": UTIL, "toLineupSlotId": C},
            {"playerId": 3, "fromLineupSlotId": F, "toLineupSlotId": UTIL},
            {"playerId": 6, "fromLineupSlotId": BE, "toLineupSlotId": PG},
        ],
    }
    counts = {PG: 1, C: 1, F: 1, UTIL: 3, BE: 3}
    tipoff = datetime(2026, 10, 24, 22, 0, tzinfo=timezone.utc)
    to_submit, skips = lineup._reconcile_lock_exclusions(
        plan, {1}, {1: tipoff}, counts
    )
    assert [m["playerId"] for m in to_submit] == [6]
    assert [s["player_id"] for s in skips] == [1, 2, 3]
    by_id = {s["player_id"]: s for s in skips}
    assert by_id[1]["detail"]["source"] == "schedule"
    assert by_id[2]["detail"]["source"] == "blocked_by_lock"
    assert by_id[2]["detail"]["blocked_by_player_id"] == 1
    assert "A is locked in the slot" in by_id[2]["reason"]
    assert by_id[3]["detail"]["source"] == "blocked_by_lock"
    assert by_id[3]["detail"]["blocked_by_player_id"] == 2
    assert "B is staying in the slot" in by_id[3]["reason"]
    assert "already started" not in by_id[3]["reason"]


def test_brooks_regression_bench_player_starts_despite_locked_teammates():
    # The exact 2026-10-24 evening shape: a scheduled bench player
    # (Brooks) whose game has NOT started must be started even though
    # teammates on an already-tipped team are locked.
    entries = [
        _entry(201, BE, _player(201, 1, [SG, G, UTIL, BE], 29)),  # Brooks
        _entry(202, SG, _player(202, 3, [SG, G, UTIL, BE], 20)),
        # already-tipped team 2: C incumbent and his C-only backup —
        # the plan swaps them, but both are locked
        _entry(206, C, _player(206, 2, [C, UTIL, BE], 26)),
        _entry(207, BE, _player(207, 2, [C, BE], 30)),
        _entry(210, PG, _player(210, 9, [PG, G, UTIL, BE])),
        _entry(211, SF, _player(211, 9, [SF, F, UTIL, BE])),
        _entry(212, PF, _player(212, 9, [PF, F, UTIL, BE])),
        _entry(213, G, _player(213, 9, [PG, SG, G, UTIL, BE])),
        _entry(214, F, _player(214, 9, [SF, PF, F, UTIL, BE])),
        _entry(215, UTIL, _player(215, 9, [UTIL, BE])),
        _entry(216, UTIL, _player(216, 9, [UTIL, BE])),
        _entry(217, BE, _player(217, 9, [UTIL, BE])),
        _entry(218, BE, _player(218, 9, [UTIL, BE])),
        _entry(219, IR, _player(219, 9, [UTIL, BE, IR], None, status="OUT")),
    ]
    games = [_dated_game(1, 3, FUTURE_TIP_MS), _dated_game(2, 4, PAST_TIP_MS)]
    payload = _payload(entries, {PERIOD: games})
    # Courtside preserves off-day starters. Give this cc fixture its
    # four existing bench seats so the initial roster is legal here.
    payload["settings"]["rosterSettings"]["lineupSlotCounts"][str(BE)] = 4
    db = LocalStore()
    client = StatefulClient(payload)
    run = lineup.run_lineup(db, dict(ACCOUNT), client, now=LOCK_NOW)
    assert run["status"] == "ok"
    assert run["conflicts"] == []
    posted = {m["playerId"]: m for m in client.posts[0]["items"]}
    # Brooks got his start; neither locked teammate was submitted
    assert posted[201]["toLineupSlotId"] in STARTING
    assert 206 not in posted
    assert 207 not in posted
    assert {s["player_id"] for s in run["plan"]["locked_skips"]} == {206, 207}


class LockedOnceClient(StatefulClient):
    """First post 409s naming a locked player; later posts apply."""

    def __init__(self, payload, locked_name):
        super().__init__(payload)
        self._locked_name = locked_name
        self._attempts = 0

    def post_lineup_transaction(self, member_id, team_id,
                                scoring_period_id, items, future=False):
        self._attempts += 1
        if self._attempts == 1:
            self.posts.append(
                {
                    "member_id": member_id,
                    "team_id": team_id,
                    "scoring_period_id": scoring_period_id,
                    "items": items,
                }
            )
            raise EspnError(
                "ESPN lineup transaction -> 409 "
                '{"messages":["Lineup transaction could not be '
                f'completed, {self._locked_name} is locked"]}}',
                status=409,
            )
        return super().post_lineup_transaction(
            member_id, team_id, scoring_period_id, items, future=future
        )


def test_write_409_locked_retries_without_that_player():
    # All games tip in the future, so the pre-filter sees no locks —
    # this simulates a game tipping between plan and submit.
    db = LocalStore()
    client = LockedOnceClient(_lock_payload(past_game=False), "Player 103")
    run = lineup.run_lineup(db, dict(ACCOUNT), client, now=LOCK_NOW)
    assert run["status"] == "ok"
    assert run["conflicts"] == []
    assert len(client.posts) == 2
    first = {m["playerId"] for m in client.posts[0]["items"]}
    second = {m["playerId"] for m in client.posts[1]["items"]}
    assert 103 in first
    assert second == first - {103}
    assert second == {m["playerId"] for m in run["moves"]}
    (skip,) = run["plan"]["locked_skips"]
    assert skip["player_id"] == 103
    assert skip["kind"] == "player_locked"
    assert skip["detail"]["source"] == "espn_409"
    # the retry's moves really landed; the locked player never moved
    entries = {
        e["playerId"]: e["lineupSlotId"]
        for e in client.payload["teams"][0]["roster"]["entries"]
    }
    assert entries[103] == BE
    assert entries[116] == C


def test_all_moves_locked_no_write_noop_with_skips():
    payload = _lock_payload()
    # tip BOTH games in the past relative to LOCK_NOW
    payload["proGamesByScoringPeriod"][str(PERIOD)] = [
        _dated_game(1, 3, PAST_TIP_MS),
        _dated_game(2, 4, PAST_TIP_MS),
    ]
    db = LocalStore()
    client = StatefulClient(payload)
    run = lineup.run_lineup(db, dict(ACCOUNT), client, now=LOCK_NOW)
    assert run["status"] == "noop"
    assert run["moves"] == []
    assert run["conflicts"] == []
    assert client.posts == []  # no write was even attempted
    planned = {m["playerId"] for m in run["plan"]["moves"]}
    assert planned  # the plan did want moves
    assert {s["player_id"] for s in run["plan"]["locked_skips"]} == planned


def test_locked_players_from_scoreboard_schedule_info():
    # The fallback lock source: schedule_info carries the scoreboard
    # tip-offs as {str(team_id): ISO} when the payload has no block.
    team = {
        "id": 7,
        "owners": [SWID],
        "roster": {
            "entries": [
                _entry(401, BE, _player(401, 1, [PG, BE], 10)),
                _entry(402, BE, _player(402, 2, [SG, BE], 10)),
            ]
        },
    }
    info = {
        "source": "scoreboard",
        "team_tipoffs": {
            "1": "2026-10-24T23:00:00+00:00",
            "2": "2026-10-25T01:00:00+00:00",
        },
    }
    locked, tipoffs = lineup._locked_players(team, {}, {}, PERIOD, info, LOCK_NOW)
    assert locked == {401}
    assert tipoffs[401] == datetime(2026, 10, 24, 23, 0, tzinfo=timezone.utc)


class StrictClient(StatefulClient):
    """Atomic transport: reject locks, stale sources and *any* slot overcapacity."""

    def __init__(self, payload, locks=()):
        super().__init__(payload)
        self.locks = iter(locks)
        self.attempts, self.reads = [], []

    def get_league(self, views, scoring_period_id=None):
        self.reads.append(scoring_period_id)
        return super().get_league(views, scoring_period_id)

    def post_lineup_transaction(self, **kwargs):
        self.attempts.append(copy.deepcopy(kwargs))
        culprit = next(self.locks, None)
        if culprit:
            raise EspnError(f"HTTP 409: Player {culprit} is locked", status=409)
        entries = copy.deepcopy(self.payload["teams"][0]["roster"]["entries"])
        by_id = {e["playerId"]: e for e in entries}
        for move in kwargs["items"]:
            assert by_id[move["playerId"]]["lineupSlotId"] == move["fromLineupSlotId"]
            by_id[move["playerId"]]["lineupSlotId"] = move["toLineupSlotId"]
        counts = lineup.lineup_slot_counts(self.payload)
        for slot, occupied in Counter(e["lineupSlotId"] for e in entries).items():
            if occupied > counts.get(slot, 0):
                raise EspnError(f"HTTP 409: Too many players in slot {slot}", status=409)
        return super().post_lineup_transaction(**kwargs)


def cycle_payload():
    payload = _payload([
        _entry(1, C, _player(1, 2, [C, F, BE], 20)),
        _entry(2, UTIL, _player(2, 1, [C, BE], 30)),
        _entry(3, F, _player(3, 1, [F, UTIL, BE], 15)),
        _entry(4, BE, _player(4, 1, [PG, BE], 8)),
    ], {PERIOD: _games(1, 2, date_ms=FUTURE_TIP_MS)})
    payload["settings"]["rosterSettings"]["lineupSlotCounts"] = {
        str(PG): 1, str(C): 1, str(F): 1, str(UTIL): 1, str(BE): 2}
    return payload


def test_strict_transport_rejects_overcapacity():
    client = StrictClient(cycle_payload())
    with pytest.raises(EspnError, match="Too many players"):
        client.post_lineup_transaction(member_id=SWID, team_id=7, scoring_period_id=PERIOD,
                                      items=[{"playerId": 2, "fromLineupSlotId": UTIL, "toLineupSlotId": C}])
    assert not client.posts  # Atomic rejection leaves the original roster intact.
    assert client.payload["teams"][0]["roster"]["entries"][1]["lineupSlotId"] == UTIL


@pytest.mark.parametrize("source", ["schedule", "roster", "409"])
def test_lock_exclusion_cascade_with_strict_transport(source):
    roster = cycle_payload()
    if source == "schedule":
        roster["proGamesByScoringPeriod"][str(PERIOD)] = [
            _dated_game(1, 9, FUTURE_TIP_MS), _dated_game(2, 8, PAST_TIP_MS)]
    if source == "roster":
        roster["teams"][0]["roster"]["entries"][0]["playerPoolEntry"]["lineupLocked"] = True
    client = StrictClient(roster, locks=[1] if source == "409" else [])
    run = lineup.run_lineup(LocalStore(), ACCOUNT, client, now=LOCK_NOW)
    assert run["status"] == "ok" and not run["conflicts"]
    assert [m["playerId"] for m in run["moves"]] == [4]
    assert [m["playerId"] for m in client.posts[0]["items"]] == [4]
    assert len(client.attempts) == (2 if source == "409" else 1)
    assert {s["player_id"] for s in run["plan"]["locked_skips"]} == {1, 2, 3}
    assert client.reads[-1] == PERIOD  # Read back even after retry / exclusions.
    if source == "409":
        assert next(s for s in run["plan"]["locked_skips"] if s["player_id"] == 1)["detail"]["source"] == "espn_409"


def test_repeated_409_locks_reconcile_until_no_moves():
    client = StrictClient(cycle_payload(), locks=[1, 4])
    run = lineup.run_lineup(LocalStore(), ACCOUNT, client, now=LOCK_NOW)
    assert run["status"] == "noop" and not run["moves"]
    assert len(client.attempts) == 2 and not client.posts
    assert client.reads[-1] == PERIOD


@pytest.mark.parametrize("error", [EspnError("unrelated", status=409),
                                  EspnError("Player 1 is locked", status=500),
                                  EspnAuthError("expired", status=401)])
def test_retry_does_not_swallow_other_errors(error):
    class Broken(StrictClient):
        def post_lineup_transaction(self, **kwargs):
            self.attempts.append(kwargs)
            raise error
    client = Broken(cycle_payload())
    run = lineup.run_lineup(LocalStore(), ACCOUNT, client, now=LOCK_NOW)
    assert run["status"] == ("auth_error" if isinstance(error, EspnAuthError) else "error")
    assert len(client.attempts) == 1


@pytest.mark.parametrize("eligible", [False, True])
def test_out_without_ir_eligibility_cannot_fund_activation(eligible):
    roster = _payload([
        _entry(1, IR, _player(1, 1, [PG, BE], 30)),
        _entry(2, PG, _player(2, 2, [PG, BE] + ([IR] if eligible else []), status="OUT")),
        _entry(3, BE, _player(3, 9, [PG, BE], 10)),
    ], {PERIOD: _games(1, 2)})
    roster["settings"]["rosterSettings"]["lineupSlotCounts"] = {str(PG): 1, str(BE): 1, str(IR): 2}
    client = StrictClient(roster)
    run = lineup.run_lineup(LocalStore(), ACCOUNT, client, now=LOCK_NOW)
    plan = _plan_players(run)
    assert plan[1]["to_slot"] == (PG if eligible else IR)
    assert plan[2]["to_slot"] == (IR if eligible else BE)
    assert run["status"] == ("ok" if eligible else "conflict")
    assert not any(m["playerId"] == 1 for m in run["moves"]) if not eligible else len(client.posts) == 2


def test_two_ir_occupants_release_only_one_highest_value_player():
    roster = _payload([
        _entry(1, IR, _player(1, 1, [PG, BE], 30)),
        _entry(2, IR, _player(2, 1, [SG, BE], 20)),
        _entry(3, SG, _player(3, 9, [SG, BE], 10)),
    ], {PERIOD: _games(1)})
    roster["settings"]["rosterSettings"]["lineupSlotCounts"] = {str(PG): 1, str(SG): 1, str(IR): 2}
    plan = lineup.plan_lineup(roster["teams"][0], roster, PERIOD, {1})
    players = {p["player_id"]: p for p in plan["players"]}
    assert players[1]["to_slot"] == PG and players[2]["to_slot"] == IR


@pytest.mark.parametrize("dated", [True, False])
def test_missing_current_period_uses_today_in_eastern_time(dated):
    # UTC is already Oct 25 while ESPN's Eastern scoring day is still Oct 24.
    now = datetime(2026, 10, 25, 1, tzinfo=timezone.utc)
    roster = cycle_payload()
    del roster["status"]["currentScoringPeriod"]
    if dated:
        roster["proGamesByScoringPeriod"][str(PERIOD)] = _games(1, 2, date_ms=PAST_TIP_MS)
    else:
        del roster["proGamesByScoringPeriod"]
    board = SimpleNamespace(first_regular_season_date=lambda *a: date(2026, 10, 20),
                            teams_on=lambda day: {1, 2},
                            team_tipoffs_on=lambda day: {1: datetime(2026, 10, 25, 3, tzinfo=timezone.utc)})
    client = StrictClient(roster)
    run = lineup.run_lineup(LocalStore(), ACCOUNT, client, dry_run=True, scoreboard=board, now=now)
    assert run["status"] == "dry_run" and run["scoring_period_id"] == PERIOD
    assert run["plan"]["schedule"]["target_date"] == "2026-10-24"
    assert not client.posts


def test_missing_current_before_season_fails_closed():
    roster = cycle_payload()
    del roster["status"]["currentScoringPeriod"]
    del roster["proGamesByScoringPeriod"]
    board = SimpleNamespace(first_regular_season_date=lambda *a: date(2026, 10, 28))
    client = StrictClient(roster)
    run = lineup.run_lineup(LocalStore(), ACCOUNT, client, scoreboard=board, now=LOCK_NOW)
    assert run["status"] == "error" and not client.posts


@pytest.mark.parametrize("lock_first_batch", [True, False])
def test_ir_split_retry_reconciles_whole_plan_and_preserves_completed_batch(lock_first_batch):
    roster = _oct26_ir_swap_payload()
    # A second IR seat makes every intermediate batch capacity-legal.
    roster["settings"]["rosterSettings"]["lineupSlotCounts"].update({str(IR): 2, str(PG): 1})
    roster["teams"][0]["roster"]["entries"].append(_entry(6, BE, _player(6, 1, [PG, BE], 8)))
    for e in roster["teams"][0]["roster"]["entries"]:
        e["playerPoolEntry"]["player"]["fullName"] = f"Player {e['playerId']}"
    client = StrictClient(roster, locks=[2] if lock_first_batch else [None, 3])
    run = lineup.run_lineup(LocalStore(), ACCOUNT, client, now=LOCK_NOW)
    assert run["status"] == "ok" and not run["conflicts"]
    assert [m["playerId"] for m in run["moves"]] == ([6] if lock_first_batch else [2, 6])
    assert {s["player_id"] for s in run["plan"]["locked_skips"]} == ({1, 2, 3} if lock_first_batch else {1, 3})
    assert client.reads[-1] == PERIOD


def test_error_after_successful_ir_batch_still_rereads_espn():
    class LaterFailure(StrictClient):
        def post_lineup_transaction(self, **kwargs):
            if self.posts:
                self.attempts.append(kwargs)
                raise EspnError("later transport failure", status=500)
            return super().post_lineup_transaction(**kwargs)
    roster = _oct26_ir_swap_payload()
    roster["settings"]["rosterSettings"]["lineupSlotCounts"][str(IR)] = 2
    client = LaterFailure(roster)
    run = lineup.run_lineup(LocalStore(), ACCOUNT, client, now=LOCK_NOW)
    assert run["status"] == "error" and "later transport failure" in run["error"]
    assert [m["playerId"] for m in run["moves"]] == [2]
    assert client.reads == [None, PERIOD]
    assert not run["conflicts"]


def replacement_payload():
    roster = _payload([
        _entry(1, PG, _player(1, 1, [PG, BE], 10)),
        _entry(2, BE, _player(2, 2, [PG, BE], 30)),
        _entry(3, BE, _player(3, 1, [SG, BE], 40)),
    ], {PERIOD: _games(1, 2, date_ms=FUTURE_TIP_MS)})
    roster["settings"]["rosterSettings"]["lineupSlotCounts"] = {str(PG): 1, str(SG): 1, str(BE): 2}
    return roster


@pytest.mark.parametrize("source", ["schedule", "409"])
def test_excluded_replacement_keeps_incumbent_start_and_unrelated_gain(source):
    roster = replacement_payload()
    if source == "schedule":
        roster["proGamesByScoringPeriod"][str(PERIOD)] = [
            _dated_game(1, 9, FUTURE_TIP_MS), _dated_game(2, 8, PAST_TIP_MS)]
    client = StrictClient(roster, locks=[2] if source == "409" else [])
    run = lineup.run_lineup(LocalStore(), ACCOUNT, client, now=LOCK_NOW)
    assert [m["playerId"] for m in run["moves"]] == [3]
    assert {e["playerId"]: e["lineupSlotId"] for e in
            client.payload["teams"][0]["roster"]["entries"]} == {1: PG, 2: BE, 3: SG}
    skips = {s["player_id"]: s for s in run["plan"]["locked_skips"]}
    assert set(skips) == {1, 2}
    assert skips[1]["detail"]["blocked_by_player_id"] == 2
    assert "incumbent keeps" in skips[1]["reason"]
    assert client.reads[-1] == PERIOD


def test_excluded_replacement_preserves_outbound_chain_to_benched_starter():
    plan = {"players": [
        {"player_id": 1, "name": "One", "from_slot": PG, "to_slot": SG, "value": 20},
        {"player_id": 2, "name": "Two", "from_slot": SG, "to_slot": BE, "value": 10},
        {"player_id": 3, "name": "Three", "from_slot": BE, "to_slot": PG, "value": 30},
    ], "moves": [
        {"playerId": 1, "fromLineupSlotId": PG, "toLineupSlotId": SG},
        {"playerId": 2, "fromLineupSlotId": SG, "toLineupSlotId": BE},
        {"playerId": 3, "fromLineupSlotId": BE, "toLineupSlotId": PG},
    ]}
    moves, skips = lineup._reconcile_lock_exclusions(plan, {3}, {}, {PG: 1, SG: 1, BE: 2})
    assert moves == [] and {s["player_id"] for s in skips} == {1, 2, 3}


@pytest.mark.parametrize("culprit_in_batch", [True, False])
def test_409_matches_longest_name_and_rejects_culprit_outside_batch(culprit_in_batch):
    roster = cycle_payload()
    entries = roster["teams"][0]["roster"]["entries"]
    entries[0]["playerPoolEntry"]["player"]["fullName"] = "Jones"
    entries[1]["playerPoolEntry"]["player"]["fullName"] = "Tyus Jones"
    if not culprit_in_batch:
        entries[1]["playerPoolEntry"]["lineupLocked"] = True

    class Named(StrictClient):
        def post_lineup_transaction(self, **kwargs):
            if not self.attempts:
                self.attempts.append(kwargs)
                raise EspnError("HTTP 409: Tyus Jones is locked", status=409)
            return super().post_lineup_transaction(**kwargs)

    client = Named(roster)
    run = lineup.run_lineup(LocalStore(), ACCOUNT, client, now=LOCK_NOW)
    if culprit_in_batch:
        assert run["status"] == "ok"
        direct = [s for s in run["plan"]["locked_skips"] if s["detail"]["source"] == "espn_409"]
        assert [s["player_id"] for s in direct] == [2]
    else:
        assert run["status"] == "error" and len(client.attempts) == 1


def test_fresh_read_context_preserves_clock_and_verifies_without_cache():
    from contextlib import contextmanager

    class FreshClient(StrictClient):
        read_fresh = False

        @contextmanager
        def fresh_reads(self):
            self.read_fresh = True
            try:
                yield
            finally:
                self.read_fresh = False

        def get_league(self, views, scoring_period_id=None):
            assert self.read_fresh
            return super().get_league(views, scoring_period_id)

    client = FreshClient(cycle_payload())
    run = lineup.run_lineup(LocalStore(), ACCOUNT, client, now=LOCK_NOW)
    assert run["status"] == "ok" and not run["plan"]["locked_skips"]
    assert {m["playerId"] for m in run["moves"]} == {1, 2, 3, 4}
    assert client.reads == [None, PERIOD]
    assert not client.read_fresh
