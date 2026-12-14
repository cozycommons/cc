"""Tests for the ESPN lineup schedule fallback (NBA schedule feed).

Two layers:

- ScoreboardClient wire tests: the NBA's public schedule document
  (cdn.nba.com scheduleLeagueV2, stubbed urlopen; no network)
  parses into per-date team sets in ESPN's canonical NBA id space —
  the same space as fantasy proTeamId (CHA 30, WAS 27, CLE 5,
  MIN 16, BOS 2, CHI 4, MIA 14, DAL 6) — via NBA tricode
  normalization, bucketed by America/New_York date, with preseason
  vs regular-season games distinguished by game-id prefix.

- Runner tests: when the fantasy league payload has NO
  proGamesByScoringPeriod block (the live preseason shape), runs
  resolve dates and playing sets from the scoreboard, gated against
  the period-scoped payload's projected teams. Covers the happy
  path, anchor calibration, gate aborts, block-over-scoreboard
  precedence, the no-date paths, and dry-run.
"""

import copy
import io
import json
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import pytest

from espn import lineup, scoreboard
from espn.espn_client import EspnAuthError, EspnError
from espn.scoreboard import ScoreboardClient

PG, SG, SF, PF, C, G, F, UTIL, BE, IR = 0, 1, 2, 3, 4, 5, 6, 11, 12, 13
STARTING = {PG, SG, SF, PF, C, G, F, UTIL}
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

_ET = ZoneInfo("America/New_York")

# The Mon 2026-10-26 fixture slate, in ESPN's canonical NBA ids
# (verified live: CHA 30, WSH 27, CLE 5, MIN 16, BOS 2, CHI 4,
# MIA 14, DAL 6).
OCT26 = date(2026, 10, 26)
OCT26_SLATE = {2, 4, 5, 6, 14, 16, 27, 30}
SEASON_START = date(2026, 10, 21)  # first regular-season date (fixture)


# --- scoreboard wire fixtures ----------------------------------------------------

# Tricodes for the fixture teams, keyed by ESPN pro team id — the
# NBA feed identifies teams by tricode, and the client must land
# them in the canonical id space (CHA 30, WAS 27, CLE 5, MIN 16,
# BOS 2, CHI 4, MIA 14, DAL 6).
_TRICODE = {
    2: "BOS", 4: "CHI", 5: "CLE", 6: "DAL", 9: "GSW", 14: "MIA",
    16: "MIN", 27: "WAS", 30: "CHA",
}


def _nba_game(gid, utc_iso, home_id, away_id):
    """One scheduleLeagueV2 game. ``gid`` carries the season-type
    prefix (001 preseason, 002 regular season)."""
    tipoff = datetime.fromisoformat(utc_iso.replace("Z", "+00:00"))
    et = tipoff.astimezone(_ET)
    return {
        "gameId": gid,
        "gameCode": (
            f"{et:%Y%m%d}/{_TRICODE[away_id]}{_TRICODE[home_id]}"
        ),
        "gameStatus": 1,
        "gameDateTimeUTC": utc_iso,
        "gameDateTimeEst": et.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "gameDateEst": et.strftime("%Y-%m-%dT00:00:00Z"),
        "gameDate": et.strftime("%m/%d/%Y 00:00:00"),
        "homeTeam": {
            "teamId": 1610612000 + home_id,
            "teamTricode": _TRICODE[home_id],
        },
        "awayTeam": {
            "teamId": 1610612000 + away_id,
            "teamTricode": _TRICODE[away_id],
        },
    }


# The same slate the old ESPN fixtures carried, in NBA feed shape.
# The 2026-10-27T01:30Z game is Oct 26 in ET — it pins the ET
# bucketing (its UTC date is the 27th).
MASTER_GAMES = [
    _nba_game("0012600001", "2026-10-14T23:00Z", 27, 30),   # preseason WAS/CHA
    _nba_game("0012600002", "2026-10-16T23:30Z", 2, 4),     # preseason BOS/CHI
    _nba_game("0022600001", "2026-10-21T23:00Z", 16, 5),    # regular MIN/CLE
    _nba_game("0022600002", "2026-10-22T00:30Z", 4, 2),     # regular, ET Oct 21
    _nba_game("0022600003", "2026-10-23T00:00Z", 6, 14),    # regular, ET Oct 22
    _nba_game("0022600004", "2026-10-27T01:30Z", 30, 27),   # regular, ET Oct 26
]

MASTER_PAYLOAD = {
    "meta": {"version": 1},
    "leagueSchedule": {
        "seasonYear": "2026-27",
        "leagueId": "00",
        "gameDates": [
            {"gameDate": "10/14/2026 00:00:00", "games": MASTER_GAMES},
        ],
    },
}


class FakeHTTPResponse:
    def __init__(self, payload):
        if isinstance(payload, (bytes, str)):
            self._raw = (
                payload.encode("utf-8") if isinstance(payload, str) else payload
            )
        else:
            self._raw = json.dumps(payload).encode("utf-8")

    def read(self):
        return self._raw

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


@pytest.fixture()
def sb_server(monkeypatch):
    """Serves the MASTER_PAYLOAD schedule document.

    The NBA feed is a single full-season document: one URL, no
    query parameters, whatever date the client is asked about.
    """
    calls = []

    def urlopen(req, timeout=None):
        calls.append(req.full_url)
        parsed = urllib.parse.urlparse(req.full_url)
        assert parsed.netloc == "cdn.nba.com"
        assert parsed.path.endswith("/staticData/scheduleLeagueV2.json")
        return FakeHTTPResponse(MASTER_PAYLOAD)

    monkeypatch.setattr(urllib.request, "urlopen", urlopen)
    return calls


def test_scoreboard_bodies_are_shared_across_runs(sb_server):
    day = date(2026, 10, 14)
    first = ScoreboardClient().get_day(day)
    first["teams"].clear()
    assert ScoreboardClient().get_day(day)["teams"] == {30, 27}
    assert len(sb_server) == 1


def test_scoreboard_parse_and_id_alignment(sb_server):
    client = ScoreboardClient()
    day = client.get_day(date(2026, 10, 14))
    # CHA 30 / WAS 27: NBA tricodes land on fantasy proTeamIds
    assert day["teams"] == {30, 27}
    assert day["season_types"] == {1}  # preseason

    day = client.get_day(date(2026, 10, 21))
    assert day["teams"] == {16, 5, 4, 2}  # MIN, CLE, CHI, BOS
    assert day["season_types"] == {2}  # regular season


def test_scoreboard_single_fetch_and_et_bucketing(sb_server):
    client = ScoreboardClient()
    found = client.first_regular_season_date(
        date(2026, 10, 1), date(2026, 11, 30)
    )
    assert found == date(2026, 10, 21)
    # one request for the whole-season document settled the window
    assert len(sb_server) == 1
    # the 2026-10-27T01:30Z tip-off is an Oct 26 ET game, served from
    # the loaded schedule — no second request
    assert client.teams_on(date(2026, 10, 26)) == {30, 27}
    assert len(sb_server) == 1
    # a day with no games in the loaded schedule is a real no-games
    # day, not a fetch failure — and also costs no request
    assert client.teams_on(date(2026, 10, 27)) == set()
    assert len(sb_server) == 1


def test_scoreboard_team_tipoffs(sb_server):
    client = ScoreboardClient()
    tipoffs = client.team_tipoffs_on(date(2026, 10, 21))
    # event 3 tips 2026-10-21T23:00Z (MIN 16 / CLE 5); event 4 tips
    # 2026-10-22T00:30Z but buckets to Oct 21 in ET (CHI 4 / BOS 2)
    assert tipoffs == {
        16: datetime(2026, 10, 21, 23, 0, tzinfo=timezone.utc),
        5: datetime(2026, 10, 21, 23, 0, tzinfo=timezone.utc),
        4: datetime(2026, 10, 22, 0, 30, tzinfo=timezone.utc),
        2: datetime(2026, 10, 22, 0, 30, tzinfo=timezone.utc),
    }
    # a no-games day has no tip-offs
    assert client.team_tipoffs_on(date(2026, 10, 27)) == {}


def test_first_regular_season_date_skips_preseason(sb_server):
    client = ScoreboardClient()
    found = client.first_regular_season_date(
        date(2026, 10, 1), date(2026, 11, 30)
    )
    assert found == date(2026, 10, 21)
    # a window covering only preseason days finds nothing
    assert (
        client.first_regular_season_date(date(2026, 10, 1), date(2026, 10, 18))
        is None
    )


def test_scoreboard_errors_are_espn_errors(monkeypatch):
    def fail(req, timeout=None):
        raise urllib.error.HTTPError(
            req.full_url, 503, "error", {}, io.BytesIO(b"down")
        )

    monkeypatch.setattr(urllib.request, "urlopen", fail)
    with pytest.raises(EspnError) as excinfo:
        ScoreboardClient().get_day(date(2026, 10, 26))
    assert excinfo.value.status == 503
    # the failure names the feed that actually failed
    assert "NBA schedule feed" in str(excinfo.value)

    monkeypatch.setattr(
        urllib.request, "urlopen", lambda req, timeout=None: FakeHTTPResponse("nope")
    )
    with pytest.raises(EspnError) as excinfo:
        ScoreboardClient().get_day(date(2026, 10, 26))
    assert "NBA schedule feed" in str(excinfo.value)


def test_scoreboard_empty_schedule_is_a_feed_error(monkeypatch):
    # A 200 whose body parses but carries no games is malformed,
    # not a season of no-games days: fail loudly, naming the feed.
    monkeypatch.setattr(
        urllib.request, "urlopen",
        lambda req, timeout=None: FakeHTTPResponse({"leagueSchedule": {}}),
    )
    with pytest.raises(EspnError) as excinfo:
        ScoreboardClient().get_day(date(2026, 10, 26))
    assert "NBA schedule feed" in str(excinfo.value)


def test_scoreboard_failed_load_is_not_retried_within_a_client(monkeypatch):
    calls = []

    def fail(req, timeout=None):
        calls.append(req.full_url)
        raise urllib.error.URLError("connection refused")

    monkeypatch.setattr(urllib.request, "urlopen", fail)
    client = ScoreboardClient()
    for _ in range(3):
        with pytest.raises(EspnError):
            client.teams_on(date(2026, 10, 26))
    assert len(calls) == 1  # one attempt per run, never a hammer


# --- tricode normalization -------------------------------------------------------


def test_tricode_map_covers_every_pro_team():
    # Every canonical abbreviation in PRO_TEAM_ABBR round-trips to
    # its own id — the map is derived from the single source of
    # truth, so the two can never drift apart.
    for team_id, abbr in scoreboard.PRO_TEAM_ABBR.items():
        assert scoreboard.team_id_for_tricode(abbr) == team_id
    assert len(scoreboard.TRICODE_TO_TEAM_ID) >= 30


@pytest.mark.parametrize(
    "tricode, team_id",
    [
        ("GSW", 9), ("GS", 9),        # Golden State variant
        ("NOP", 3), ("NO", 3),        # New Orleans variant
        ("UTA", 26), ("UTAH", 26),    # Utah variant
        ("WAS", 27), ("WSH", 27),     # Washington variant
        ("PHX", 21), ("PHO", 21),     # Phoenix variant
        ("NYK", 18), ("NY", 18),
        ("SAS", 24), ("SA", 24),
        ("cha", 30),                  # case-insensitive
    ],
)
def test_tricode_variants(tricode, team_id):
    assert scoreboard.team_id_for_tricode(tricode) == team_id


def test_tricode_unknown_is_none_not_a_guess():
    assert scoreboard.team_id_for_tricode("SEA") is None
    assert scoreboard.team_id_for_tricode("") is None
    assert scoreboard.team_id_for_tricode(None) is None


def test_parse_schedule_skips_unknown_tricodes_and_junk():
    payload = {
        "leagueSchedule": {
            "gameDates": [
                {
                    "games": [
                        _nba_game("0022600010", "2026-10-21T23:00Z", 16, 5),
                        # an unrecognized tricode: that team is
                        # skipped, its opponent still lands
                        {
                            "gameId": "0022600011",
                            "gameDateTimeUTC": "2026-10-21T23:00Z",
                            "homeTeam": {"teamTricode": "SEA"},
                            "awayTeam": {"teamTricode": "BOS"},
                        },
                        "not a game",
                        {"gameId": "0022600012"},  # no date, no teams
                    ]
                },
                "not a date block",
            ]
        }
    }
    days = scoreboard.parse_schedule(payload)
    assert days[date(2026, 10, 21)]["teams"] == {16, 5, 2}
    assert scoreboard.parse_schedule({}) == {}
    assert scoreboard.parse_schedule(None) == {}
    assert scoreboard.parse_schedule({"leagueSchedule": []}) == {}


def test_parse_schedule_tbd_tipoff_falls_back_to_feed_date():
    # A postponed game with no UTC tip-off still buckets onto the
    # feed's Eastern date, with no tip-off recorded.
    game = {
        "gameId": "0022600020",
        "gameDateTimeUTC": "",
        "gameDateEst": "2026-10-22T00:00:00Z",
        "homeTeam": {"teamTricode": "MIA"},
        "awayTeam": {"teamTricode": "DAL"},
    }
    payload = {"leagueSchedule": {"gameDates": [{"games": [game]}]}}
    days = scoreboard.parse_schedule(payload)
    day = days[date(2026, 10, 22)]
    assert day["teams"] == {14, 6}
    assert day["tipoffs"] == {}


# --- runner fakes ------------------------------------------------------------------


class FakeTable:
    def __init__(self, store):
        self._store = store
        self._rows = None

    def _base(self):
        return self._rows if self._rows is not None else list(self._store)

    def insert(self, row):
        row = dict(row)
        row["id"] = f"run-{len(self._store) + 1}"
        row["created_at"] = f"2026-10-15T00:00:{len(self._store):02d}+00:00"
        self._store.append(row)
        self._rows = [row]
        return self

    def select(self, *a):
        self._rows = list(self._store)
        return self

    def eq(self, k, v):
        self._rows = [r for r in self._base() if r.get(k) == v]
        return self

    def order(self, column, desc=False):
        self._rows = sorted(self._base(), key=lambda r: r.get(column), reverse=desc)
        return self

    def limit(self, n):
        self._rows = self._base()[:n]
        return self

    def execute(self):
        class R:
            data = self._rows

        return R()


class FakeSupabase:
    def __init__(self):
        self._store = []

    def table(self, name):
        assert name == "espn_lineup_runs"
        return FakeTable(self._store)


class StatefulClient:
    """Same payload for every scoping (projections are period-keyed
    inside it); mutates roster slots when a transaction is posted."""

    def __init__(self, payload):
        self.payload = payload
        self.posts = []

    def get_league(self, views, scoring_period_id=None, max_age=0):
        return copy.deepcopy(self.payload)

    def post_lineup_transaction(self, member_id, team_id, scoring_period_id, items):
        self.posts.append(
            {
                "member_id": member_id,
                "team_id": team_id,
                "scoring_period_id": scoring_period_id,
                "items": items,
            }
        )
        entries = self.payload["teams"][0]["roster"]["entries"]
        by_id = {e["playerId"]: e for e in entries}
        for item in items:
            by_id[item["playerId"]]["lineupSlotId"] = item["toLineupSlotId"]
        return {"status": "EXECUTED"}


class FakeScoreboard:
    """Duck-typed ScoreboardClient over a {date: teams} dict."""

    def __init__(self, days, season_start=SEASON_START):
        self.days = days
        self.season_start = season_start
        self.calls = []

    def teams_on(self, day):
        self.calls.append(("teams_on", day))
        return set(self.days.get(day, set()))

    def first_regular_season_date(self, start, end):
        self.calls.append(("first_regular_season_date", start, end))
        return self.season_start


def _fb_player(pid, team, eligible, value=None, status="ACTIVE", proj_periods=()):
    stats = [
        {
            "statSourceId": 1,  # projected split for that period
            "statSplitTypeId": 5,
            "scoringPeriodId": pp,
            "appliedTotal": float(value if value is not None else 20),
        }
        for pp in proj_periods
    ]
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
    return {"playerId": pid, "lineupSlotId": slot, "playerPoolEntry": {"player": player}}


def _no_block_payload(entries, current=1, first=1):
    """A league payload with NO proGamesByScoringPeriod (preseason shape)."""
    status = {"firstScoringPeriod": first}
    if current is not None:
        status["currentScoringPeriod"] = current
    return {
        "id": 999,
        "seasonId": 2027,
        "status": status,
        "settings": {
            "rosterSettings": {
                "lineupSlotCounts": {
                    "0": 1, "1": 1, "2": 1, "3": 1, "4": 1,
                    "5": 1, "6": 1, "11": 3, "12": 3, "13": 1,
                }
            },
            "scoringSettings": {"scoringItems": [{"statId": 0, "points": 1.0}]},
        },
        "teams": [{"id": 7, "owners": [SWID], "roster": {"entries": entries}}],
    }


def _oct26_roster(proj_period):
    """10 starters on Oct-26-slate teams (all projected for
    proj_period), plus bench/IR players on teams that do not play."""
    slate = [
        (101, BE, 2, [PG, G, UTIL, BE], 30),
        (102, BE, 4, [SG, UTIL, BE], 28),
        (103, BE, 5, [SF, F, UTIL, BE], 27),
        (104, BE, 16, [PF, F, UTIL, BE], 26),
        (105, BE, 14, [C, UTIL, BE], 29),
        (106, UTIL, 6, [PG, SG, G, UTIL, BE], 24),
        (107, UTIL, 30, [SF, PF, F, UTIL, BE], 23),
        (108, UTIL, 27, [UTIL, BE], 20),
        (109, BE, 2, [C, UTIL, BE], 19),
        (110, BE, 4, [SG, G, UTIL, BE], 18),
    ]
    entries = [
        _entry(pid, slot, _fb_player(pid, team, elig, val, proj_periods=(proj_period,)))
        for pid, slot, team, elig, val in slate
    ]
    entries += [
        _entry(111, BE, _fb_player(111, 1, [PG, G, UTIL, BE])),
        _entry(112, BE, _fb_player(112, 3, [SF, F, UTIL, BE])),
        _entry(113, BE, _fb_player(113, 9, [C, UTIL, BE])),
        _entry(114, IR, _fb_player(114, 9, [C, UTIL, BE, IR], status="OUT")),
    ]
    return entries


# --- runner: date resolution through the fallback ---------------------------------


def test_date_run_via_scoreboard_happy_path():
    db = FakeSupabase()
    payload = _no_block_payload(_oct26_roster(6))
    client = StatefulClient(payload)
    sb = FakeScoreboard({OCT26: OCT26_SLATE})
    run = lineup.run_lineup(db, dict(ACCOUNT), client, date="2026-10-26", scoreboard=sb)
    assert run["status"] == "ok"
    assert run["scoring_period_id"] == 6  # Oct 21 = period 1, +5 days
    schedule = run["plan"]["schedule"]
    assert schedule["source"] == "scoreboard"
    assert schedule["target_date"] == "2026-10-26"
    assert schedule["season_start_date"] == "2026-10-21"
    assert schedule["anchor_period"] == 6
    assert schedule["candidate_offset"] == 0
    assert schedule["gate"]["verdict"] == "match"
    # every slate player is scheduled (canonical ids line up with
    # fantasy proTeamIds); the off-slate players are not
    plan = {p["player_id"]: p for p in run["plan"]["players"]}
    for pid in range(101, 111):
        assert plan[pid]["scheduled"] is True
        assert plan[pid]["to_slot"] in STARTING
    for pid in (111, 112, 113, 114):
        assert plan[pid]["scheduled"] is False
    (post,) = client.posts
    assert post["scoring_period_id"] == 6
    # the window lookup used the season-start window for season 2027
    assert sb.calls[0] == (
        "first_regular_season_date", date(2026, 10, 1), date(2026, 11, 30)
    )


def test_date_run_calibrates_when_anchor_is_off_by_one():
    # ESPN's period 1 is Oct 20 here — one day BEFORE the scoreboard's
    # first regular-season date — so the raw anchor lands on period 6
    # for Oct 26 while the projections live on period 7.
    db = FakeSupabase()
    payload = _no_block_payload(_oct26_roster(7))
    client = StatefulClient(payload)
    sb = FakeScoreboard({OCT26: OCT26_SLATE})
    run = lineup.run_lineup(db, dict(ACCOUNT), client, date="2026-10-26", scoreboard=sb)
    assert run["status"] == "ok"
    assert run["scoring_period_id"] == 7
    schedule = run["plan"]["schedule"]
    assert schedule["anchor_period"] == 6
    assert schedule["candidate_offset"] == 1
    assert [t["period"] for t in schedule["candidates_tried"]] == [6, 5, 7]
    assert [t["passed"] for t in schedule["candidates_tried"]] == [False, False, True]
    (post,) = client.posts
    assert post["scoring_period_id"] == 7


def test_date_run_gate_abort_records_error_and_submits_nothing():
    # Projections exist for the candidate periods but for a disjoint
    # set of teams: nothing near the anchor matches the slate.
    entries = [
        _entry(201, BE, _fb_player(201, 11, [PG, G, UTIL, BE], 25, proj_periods=(3, 4, 5, 6, 7, 8, 9))),
        _entry(202, BE, _fb_player(202, 12, [SG, UTIL, BE], 24, proj_periods=(3, 4, 5, 6, 7, 8, 9))),
        _entry(203, BE, _fb_player(203, 13, [C, UTIL, BE], 23, proj_periods=(3, 4, 5, 6, 7, 8, 9))),
        _entry(204, BE, _fb_player(204, 1, [UTIL, BE])),
    ]
    db = FakeSupabase()
    client = StatefulClient(_no_block_payload(entries))
    sb = FakeScoreboard({OCT26: OCT26_SLATE})
    run = lineup.run_lineup(db, dict(ACCOUNT), client, date="2026-10-26", scoreboard=sb)
    assert run["status"] == "error"
    assert "schedule gate" in run["error"]
    assert run["plan"] is None
    assert client.posts == []
    assert len(db._store) == 1  # the failed run is still recorded


def test_date_run_dry_run_via_scoreboard_submits_nothing():
    db = FakeSupabase()
    client = StatefulClient(_no_block_payload(_oct26_roster(6)))
    sb = FakeScoreboard({OCT26: OCT26_SLATE})
    run = lineup.run_lineup(
        db, dict(ACCOUNT), client, date="2026-10-26", dry_run=True, scoreboard=sb
    )
    assert run["status"] == "dry_run"
    assert run["scoring_period_id"] == 6
    assert run["plan"]["schedule"]["source"] == "scoreboard"
    assert run["plan"]["moves"]
    assert client.posts == []


# --- runner: precedence and the other trigger paths --------------------------------


def _games(*team_ids):
    games = []
    ids = list(team_ids)
    for i in range(0, len(ids), 2):
        game = {"homeProTeamId": ids[i]}
        if i + 1 < len(ids):
            game["awayProTeamId"] = ids[i + 1]
        games.append(game)
    return games


def test_block_takes_precedence_over_scoreboard():
    payload = _no_block_payload(_oct26_roster(1), current=1)
    payload["proGamesByScoringPeriod"] = {"1": _games(2, 4, 5, 16, 14, 6, 30, 27)}

    class ExplodingScoreboard:
        def teams_on(self, day):
            raise AssertionError("scoreboard must not be consulted")

        def first_regular_season_date(self, start, end):
            raise AssertionError("scoreboard must not be consulted")

    db = FakeSupabase()
    client = StatefulClient(payload)
    run = lineup.run_lineup(db, dict(ACCOUNT), client, scoreboard=ExplodingScoreboard())
    assert run["status"] == "ok"
    assert run["plan"]["schedule"]["source"] == "pro_games_block"


def test_no_date_run_uses_scoreboard_for_today():
    today = datetime.now(_ET).date()
    entries = [
        _entry(301, BE, _fb_player(301, 1, [PG, G, UTIL, BE], 30, proj_periods=(5,))),
        _entry(302, BE, _fb_player(302, 2, [SG, G, UTIL, BE], 28, proj_periods=(5,))),
        _entry(303, BE, _fb_player(303, 3, [SF, F, UTIL, BE], 27, proj_periods=(5,))),
        _entry(304, BE, _fb_player(304, 4, [PF, F, UTIL, BE], 26, proj_periods=(5,))),
        _entry(305, BE, _fb_player(305, 9, [C, UTIL, BE])),
    ]
    payload = _no_block_payload(entries, current=5)
    db = FakeSupabase()
    client = StatefulClient(payload)
    sb = FakeScoreboard({today: {1, 2, 3, 4}}, season_start=None)
    run = lineup.run_lineup(db, dict(ACCOUNT), client, scoreboard=sb)
    assert run["status"] == "ok"
    assert run["scoring_period_id"] == 5
    assert run["plan"]["schedule"]["source"] == "scoreboard"
    assert run["plan"]["schedule"]["target_date"] == today.isoformat()
    # the scoreboard was asked about today's ET date, nothing else
    assert sb.calls == [("teams_on", today)]


def test_no_date_preseason_keeps_clean_error():
    # Season has not started yet: the first regular-season date is a
    # week in the future, so a no-date run keeps the legacy clean
    # (silent) error instead of resolving a period.
    today = datetime.now(_ET).date()
    payload = _no_block_payload(_oct26_roster(6), current=None)
    db = FakeSupabase()
    client = StatefulClient(payload)
    sb = FakeScoreboard({}, season_start=today + timedelta(days=7))
    run = lineup.run_lineup(db, dict(ACCOUNT), client, scoreboard=sb)
    assert run["status"] == "error"
    assert "currentScoringPeriod" in run["error"]
    assert client.posts == []
    # the scoreboard was consulted only to learn the season start
    assert sb.calls == [
        ("first_regular_season_date", date(2026, 10, 1), date(2026, 11, 30))
    ]


def test_no_date_run_without_current_resolves_today_via_scoreboard():
    # Opening-day shape (2026-10-20): the league payload carries NO
    # currentScoringPeriod even though the season HAS started. The
    # no-date run must resolve today via the scoreboard fallback
    # (period 1 = the first regular-season date) instead of erroring.
    today = datetime.now(_ET).date()
    payload = _no_block_payload(_oct26_roster(1), current=None)
    db = FakeSupabase()
    client = StatefulClient(payload)
    sb = FakeScoreboard({today: OCT26_SLATE}, season_start=today)
    run = lineup.run_lineup(db, dict(ACCOUNT), client, scoreboard=sb)
    assert run["status"] == "ok"
    assert run["scoring_period_id"] == 1
    schedule = run["plan"]["schedule"]
    assert schedule["source"] == "scoreboard"
    assert schedule["target_date"] == today.isoformat()
    assert schedule["season_start_date"] == today.isoformat()
    assert schedule["anchor_period"] == 1
    plan = {p["player_id"]: p for p in run["plan"]["players"]}
    for pid in range(101, 111):
        assert plan[pid]["scheduled"] is True
        assert plan[pid]["to_slot"] in STARTING
    (post,) = client.posts
    assert post["scoring_period_id"] == 1


def test_completed_guard_sees_resolved_current_period_without_metadata():
    today = datetime.now(_ET).date()
    client = StatefulClient(_no_block_payload(_oct26_roster(1), current=None))
    db = FakeSupabase()
    periods = []

    def completed(period):
        periods.append(period)
        return True

    run = lineup.run_lineup(
        db, dict(ACCOUNT), client,
        scoreboard=FakeScoreboard({today: OCT26_SLATE}, season_start=today),
        skip_if_completed=completed,
    )
    assert periods == [1]
    assert run["scoring_period_id"] == 1
    assert run["status"] == "skipped"
    assert client.posts == []
    assert db._store == []


def test_explicit_period_with_no_current_uses_season_anchor():
    # No currentScoringPeriod (preseason payload), an explicit future
    # period: its date comes from the season-start anchor.
    payload = _no_block_payload(_oct26_roster(6), current=None)
    db = FakeSupabase()
    client = StatefulClient(payload)
    sb = FakeScoreboard({OCT26: OCT26_SLATE})
    run = lineup.run_lineup(
        db, dict(ACCOUNT), client, scoring_period_id=6, scoreboard=sb
    )
    assert run["status"] == "ok"
    assert run["plan"]["schedule"]["source"] == "scoreboard"
    assert run["plan"]["schedule"]["target_date"] == "2026-10-26"
    (post,) = client.posts
    assert post["scoring_period_id"] == 6


def test_fallback_gate_failure_on_explicit_period_aborts():
    # Period 6's projections cover teams that are NOT playing on the
    # derived date: the gate refuses and nothing is submitted.
    entries = [
        _entry(401, BE, _fb_player(401, 21, [PG, G, UTIL, BE], 25, proj_periods=(6,))),
        _entry(402, BE, _fb_player(402, 22, [SG, UTIL, BE], 24, proj_periods=(6,))),
        _entry(403, BE, _fb_player(403, 1, [UTIL, BE])),
    ]
    payload = _no_block_payload(entries, current=None)
    db = FakeSupabase()
    client = StatefulClient(payload)
    sb = FakeScoreboard({OCT26: OCT26_SLATE})
    run = lineup.run_lineup(
        db, dict(ACCOUNT), client, scoring_period_id=6, scoreboard=sb
    )
    assert run["status"] == "error"
    assert "schedule gate" in run["error"]
    assert client.posts == []


def test_schedule_gate_rule():
    passed, detail = lineup._schedule_gate({1, 2, 3}, {1, 2, 3})
    assert passed and detail["verdict"] == "match"
    passed, _ = lineup._schedule_gate(set(), set())
    assert passed  # consistent no-games day
    passed, _ = lineup._schedule_gate({1, 2}, set())
    assert not passed
    passed, _ = lineup._schedule_gate(set(), {1, 2})
    assert not passed
    # a neighbouring slate shares only half the teams: both
    # coverages collapse below the threshold
    passed, detail = lineup._schedule_gate({1, 2, 3, 4}, {1, 2, 5, 6})
    assert not passed and detail["verdict"] == "poor overlap"
    # one unrostered playing team out of ten still passes
    passed, _ = lineup._schedule_gate(set(range(1, 11)), set(range(1, 10)))
    assert passed


# --- runner: kona-sourced gate projections (round 2) -----------------------------
#
# The live preseason failure this section pins: ESPN publishes NO
# per-day projected splits inside roster payloads, so the gate's P
# was empty for EVERY candidate period and the consistency gate
# rejected all of them. Per-day projections live in the kona player
# feed (filtered by scoring period); when neither source has any,
# the run resolves by the deterministic formula alone and records
# the unverifiable marker.


class KonaClient(StatefulClient):
    """StatefulClient + a kona period feed.

    ``kona`` maps scoring_period_id -> entries (or an Exception
    instance to raise). Every period asked for is recorded.
    """

    def __init__(self, payload, kona=None):
        super().__init__(payload)
        self.kona = kona or {}
        self.kona_calls = []

    def get_league_players_for_period(self, scoring_period_id, limit=1000, max_age=0):
        self.kona_calls.append(scoring_period_id)
        result = self.kona.get(scoring_period_id, [])
        if isinstance(result, Exception):
            raise result
        return copy.deepcopy(result)


def _kona_entry(pid, team, periods):
    """One kona player-feed entry: the player sits at the top level
    (unlike roster entries' playerPoolEntry nesting)."""
    player = _fb_player(pid, team, [PG, G, UTIL, BE], 20, proj_periods=periods)
    return {"id": pid, "onTeamId": None, "player": player}


def _kona_slate(period, teams=OCT26_SLATE):
    """Kona entries projecting exactly ``teams`` for ``period``."""
    return [
        _kona_entry(900 + i, team, (period,))
        for i, team in enumerate(sorted(teams))
    ]


def _strip_projections(entries):
    """The preseason roster shape: same players, NO projected splits
    anywhere in the payload."""
    out = copy.deepcopy(entries)
    for e in out:
        e["playerPoolEntry"]["player"]["stats"] = []
    return out


def _gate_candidates(run):
    return json.loads(run["error"].split("gate candidates: ", 1)[1])["candidates"]


def test_date_run_gate_passes_via_kona_when_roster_publishes_no_projections():
    db = FakeSupabase()
    payload = _no_block_payload(_strip_projections(_oct26_roster(6)))
    client = KonaClient(payload, kona={6: _kona_slate(6)})
    sb = FakeScoreboard({OCT26: OCT26_SLATE})
    run = lineup.run_lineup(db, dict(ACCOUNT), client, date="2026-10-26", scoreboard=sb)
    assert run["status"] == "ok"
    assert run["scoring_period_id"] == 6
    schedule = run["plan"]["schedule"]
    assert schedule["candidate_offset"] == 0
    assert schedule["gate"]["verdict"] == "match"
    assert schedule["gate"]["p_source"] == "kona"
    (attempt,) = schedule["candidates_tried"]
    assert attempt["p_source"] == "kona"
    assert attempt["projected_count"] == len(OCT26_SLATE)
    assert attempt["overlap"] == len(OCT26_SLATE)
    # the anchor passed at once: exactly one kona fetch, no more
    assert client.kona_calls == [6]
    (post,) = client.posts
    assert post["scoring_period_id"] == 6


def test_date_run_gate_rejection_via_kona_carries_candidate_diagnostics():
    # Kona HAS projections — for teams that are not playing that
    # day. A genuine mismatch: the gate must still refuse, and the
    # recorded error run carries the per-candidate numbers.
    disjoint = {21, 22, 23}
    kona = {p: _kona_slate(p, disjoint) for p in range(1, 15)}
    db = FakeSupabase()
    client = KonaClient(
        _no_block_payload(_strip_projections(_oct26_roster(6))), kona=kona
    )
    sb = FakeScoreboard({OCT26: OCT26_SLATE})
    run = lineup.run_lineup(db, dict(ACCOUNT), client, date="2026-10-26", scoreboard=sb)
    assert run["status"] == "error"
    assert "schedule gate" in run["error"]
    assert run["plan"] is None
    assert client.posts == []
    candidates = _gate_candidates(run)
    assert [c["period"] for c in candidates] == [6, 5, 7, 4, 8, 3, 9]
    for c in candidates:
        assert c["passed"] is False
        assert c["scoreboard_count"] == len(OCT26_SLATE)
        assert c["projected_count"] == len(disjoint)
        assert c["overlap"] == 0
        assert c["p_source"] == "kona"


def test_date_run_formula_only_when_no_projections_exist_anywhere():
    # Roster publishes nothing AND kona answers empty for every
    # period: the gate has nothing to check, so the run proceeds on
    # the deterministic formula (the anchor period), records the
    # unverifiable marker, and still plans from the scoreboard slate.
    db = FakeSupabase()
    client = KonaClient(
        _no_block_payload(_strip_projections(_oct26_roster(6))), kona={}
    )
    sb = FakeScoreboard({OCT26: OCT26_SLATE})
    run = lineup.run_lineup(db, dict(ACCOUNT), client, date="2026-10-26", scoreboard=sb)
    assert run["status"] == "ok"
    assert run["scoring_period_id"] == 6  # the formula's anchor
    schedule = run["plan"]["schedule"]
    assert schedule["gate"] == "unverifiable_no_projection_data"
    assert schedule["anchor_period"] == 6
    assert schedule["candidate_offset"] == 0
    assert schedule["formula"]["first_scoring_period"] == 1
    assert schedule["formula"]["days_since_season_start"] == 5
    # every candidate was checked in BOTH sources before falling back
    assert sorted(set(client.kona_calls)) == [3, 4, 5, 6, 7, 8, 9]
    # scheduled still comes from the authoritative scoreboard slate
    plan = {p["player_id"]: p for p in run["plan"]["players"]}
    assert all(plan[pid]["scheduled"] for pid in range(101, 111))
    (post,) = client.posts
    assert post["scoring_period_id"] == 6


def test_date_run_dry_run_formula_only_submits_nothing():
    db = FakeSupabase()
    client = KonaClient(
        _no_block_payload(_strip_projections(_oct26_roster(6))), kona={}
    )
    sb = FakeScoreboard({OCT26: OCT26_SLATE})
    run = lineup.run_lineup(
        db, dict(ACCOUNT), client, date="2026-10-26", dry_run=True, scoreboard=sb
    )
    assert run["status"] == "dry_run"
    assert run["scoring_period_id"] == 6
    assert run["plan"]["schedule"]["gate"] == "unverifiable_no_projection_data"
    assert client.posts == []


def test_formula_fallback_unreachable_when_any_candidate_has_projections():
    # Period 5 DOES have projections (for the wrong teams): data
    # exists, so the full gate applies, nothing passes, and the
    # formula-only fallback must not fire.
    kona = {5: _kona_slate(5, {21, 22, 23})}
    db = FakeSupabase()
    client = KonaClient(
        _no_block_payload(_strip_projections(_oct26_roster(6))), kona=kona
    )
    sb = FakeScoreboard({OCT26: OCT26_SLATE})
    run = lineup.run_lineup(db, dict(ACCOUNT), client, date="2026-10-26", scoreboard=sb)
    assert run["status"] == "error"
    assert "schedule gate" in run["error"]
    assert client.posts == []


def test_kona_error_blocks_formula_fallback_and_is_diagnosed():
    # A kona outage is not "no projections published": the check
    # never completed, so the fallback must not fire — and the
    # recorded diagnostics say why.
    kona = {p: EspnError("kona down", status=500) for p in range(1, 15)}
    db = FakeSupabase()
    client = KonaClient(
        _no_block_payload(_strip_projections(_oct26_roster(6))), kona=kona
    )
    sb = FakeScoreboard({OCT26: OCT26_SLATE})
    run = lineup.run_lineup(db, dict(ACCOUNT), client, date="2026-10-26", scoreboard=sb)
    assert run["status"] == "error"
    assert client.posts == []
    candidates = _gate_candidates(run)
    assert candidates
    assert all(c["p_source"] == "none" for c in candidates)
    assert all(c["p_note"].startswith("kona_error") for c in candidates)


def test_kona_auth_failure_records_auth_error_run():
    kona = {6: EspnAuthError("ESPN players -> 401: re-onboard", status=401)}
    db = FakeSupabase()
    client = KonaClient(
        _no_block_payload(_strip_projections(_oct26_roster(6))), kona=kona
    )
    sb = FakeScoreboard({OCT26: OCT26_SLATE})
    run = lineup.run_lineup(db, dict(ACCOUNT), client, date="2026-10-26", scoreboard=sb)
    assert run["status"] == "auth_error"
    assert run["conflicts"][0]["kind"] == "auth"
    assert client.posts == []


@pytest.mark.parametrize("source", ["projection", "tipoffs"])
def test_helper_429_is_recorded_as_error_and_stops_the_pass(source):
    class LimitedScoreboard(FakeScoreboard):
        def team_tipoffs_on(self, day):
            raise EspnError("ESPN scoreboard -> 429", status=429)

    payload = _no_block_payload(_oct26_roster(6))
    if source == "projection":
        payload = _no_block_payload(_strip_projections(_oct26_roster(6)))
    client = KonaClient(payload, kona={6: EspnError("ESPN kona -> 429", status=429)})
    sb_type = LimitedScoreboard if source == "tipoffs" else FakeScoreboard
    db = FakeSupabase()
    run = lineup.run_lineup(
        db, dict(ACCOUNT), client, date="2026-10-26",
        scoreboard=sb_type({OCT26: OCT26_SLATE}),
    )
    assert run["status"] == "error"
    assert "429" in run["error"]
    assert db._store[-1]["status"] == "error"
    assert client.posts == []
    if source == "projection":
        assert client.kona_calls == [6]


def test_explicit_period_gate_passes_via_kona():
    payload = _no_block_payload(_strip_projections(_oct26_roster(6)), current=None)
    db = FakeSupabase()
    client = KonaClient(payload, kona={6: _kona_slate(6)})
    sb = FakeScoreboard({OCT26: OCT26_SLATE})
    run = lineup.run_lineup(
        db, dict(ACCOUNT), client, scoring_period_id=6, scoreboard=sb
    )
    assert run["status"] == "ok"
    schedule = run["plan"]["schedule"]
    assert schedule["gate"]["verdict"] == "match"
    assert schedule["gate"]["p_source"] == "kona"
    assert schedule["target_date"] == "2026-10-26"
    (post,) = client.posts
    assert post["scoring_period_id"] == 6


def test_explicit_period_formula_only_when_no_projections():
    payload = _no_block_payload(_strip_projections(_oct26_roster(6)), current=None)
    db = FakeSupabase()
    client = KonaClient(payload, kona={})
    sb = FakeScoreboard({OCT26: OCT26_SLATE})
    run = lineup.run_lineup(
        db, dict(ACCOUNT), client, scoring_period_id=6, scoreboard=sb
    )
    assert run["status"] == "ok"
    assert run["plan"]["schedule"]["gate"] == "unverifiable_no_projection_data"
    (post,) = client.posts
    assert post["scoring_period_id"] == 6


# --- relayed ESPN scoreboard payloads ------------------------------------------
#
# The relay path: ESPN scoreboard payloads (the shape site.api.espn.com
# returns) pushed into a store by an off-backend relay, parsed with
# parse_espn_scoreboard and served while fresh; the NBA feed is the
# fallback. The fixture slate mirrors MASTER_GAMES in ESPN's shape.

def _espn_event(utc_iso, season_type, home_id, away_id):
    return {
        "date": utc_iso,
        "season": {"year": 2026, "type": season_type},
        "competitions": [
            {
                "competitors": [
                    {"id": str(home_id), "homeAway": "home"},
                    {"id": str(away_id), "homeAway": "away"},
                ]
            }
        ],
    }


ESPN_OCT_EVENTS = [
    _espn_event("2026-10-14T23:00:00Z", 1, 27, 30),   # preseason WAS/CHA
    _espn_event("2026-10-16T23:30:00Z", 1, 2, 4),     # preseason BOS/CHI
    _espn_event("2026-10-21T23:00:00Z", 2, 16, 5),    # regular MIN/CLE
    _espn_event("2026-10-22T00:30:00Z", 2, 4, 2),     # regular, ET Oct 21
    _espn_event("2026-10-23T00:00:00Z", 2, 6, 14),    # regular, ET Oct 22
    _espn_event("2026-10-27T01:30:00Z", 2, 30, 27),   # regular, ET Oct 26
]
ESPN_OCT_MONTH = {"events": ESPN_OCT_EVENTS}
ESPN_OCT26_DAY = {"events": [ESPN_OCT_EVENTS[-1]]}
ESPN_NOV_MONTH = {"events": []}

_FETCHED = datetime(2026, 10, 26, 12, 0, tzinfo=timezone.utc)


class FakeStore:
    """The scoreboard store protocol: key -> (payload, fetched_at)."""

    def __init__(self, rows=None, error=None):
        self.rows = rows or {}
        self.error = error
        self.calls = []

    def get_payload(self, request_key):
        self.calls.append(request_key)
        if self.error is not None:
            raise self.error
        return self.rows.get(request_key)


def _no_network(monkeypatch):
    calls = []

    def fail(req, timeout=None):
        calls.append(req.full_url)
        raise AssertionError("NBA feed must not be fetched")

    monkeypatch.setattr(urllib.request, "urlopen", fail)
    return calls


def _relay_client(store, *, now=_FETCHED):
    return ScoreboardClient(store=store, now=lambda: now)


def test_parse_espn_scoreboard_buckets_tipoffs_and_season_types():
    days = scoreboard.parse_espn_scoreboard(ESPN_OCT_MONTH)
    assert days[date(2026, 10, 26)]["teams"] == {27, 30}
    assert days[date(2026, 10, 26)]["season_types"] == {2}
    assert days[date(2026, 10, 21)]["teams"] == {2, 4, 5, 16}
    assert days[date(2026, 10, 14)]["season_types"] == {1}
    tipoff = days[date(2026, 10, 26)]["tipoffs"][30]
    assert tipoff == datetime(2026, 10, 27, 1, 30, tzinfo=timezone.utc)


def test_parse_espn_scoreboard_skips_junk():
    payload = {"events": [None, {"date": "junk"}, {"date": "2026-10-27T01:30:00Z",
             "competitions": [{"competitors": [{"id": "x"}, {}]}]}]}
    days = scoreboard.parse_espn_scoreboard(payload)
    assert days[date(2026, 10, 26)]["teams"] == set()
    assert scoreboard.parse_espn_scoreboard(None) == {}
    assert scoreboard.parse_espn_scoreboard({}) == {}


def test_stored_day_payload_serves_slate_without_network(monkeypatch):
    _no_network(monkeypatch)
    store = FakeStore({"20261026": (ESPN_OCT26_DAY, _FETCHED)})
    client = _relay_client(store)
    assert client.teams_on(OCT26) == {27, 30}
    tipoffs = client.team_tipoffs_on(OCT26)
    assert tipoffs[27] == datetime(2026, 10, 27, 1, 30, tzinfo=timezone.utc)
    assert store.calls == ["20261026"]  # one stored read, no refetch


def test_stored_month_payload_covers_a_day(monkeypatch):
    _no_network(monkeypatch)
    store = FakeStore({"202610": (ESPN_OCT_MONTH, _FETCHED)})
    client = _relay_client(store)
    assert client.teams_on(date(2026, 10, 21)) == {2, 4, 5, 16}
    # day key tried first, then the month key covers it
    assert store.calls == ["20261021", "202610"]


def test_stored_no_games_day_is_empty_not_a_fallback(monkeypatch):
    _no_network(monkeypatch)
    store = FakeStore({"20261026": ({"events": []}, _FETCHED)})
    client = _relay_client(store)
    assert client.teams_on(OCT26) == set()


def test_stale_stored_payload_falls_back_to_nba(sb_server):
    stale = _FETCHED - timedelta(hours=13)
    store = FakeStore({"20261026": ({"events": []}, stale)})
    client = ScoreboardClient(store=store, now=lambda: _FETCHED)
    # the stale stored slate says no games; the NBA feed's slate wins
    assert client.teams_on(OCT26) == {27, 30}


def test_stale_stored_month_payload_covers_a_day(monkeypatch):
    # The month backstop accepts any age (the Dec 12, 2026 failure:
    # the month fallback was TTL-bound, so once the relay had been
    # down longer than 12h every run failed even though a stored
    # month payload listed the day's games). A month payload lists
    # the full month's games and a scheduled game's date/tip-off
    # do not move, so a month-old month payload still answers.
    _no_network(monkeypatch)
    store = FakeStore({"202610": (ESPN_OCT_MONTH, _FETCHED)})
    client = _relay_client(store, now=_FETCHED + timedelta(days=30))
    assert client.teams_on(date(2026, 10, 21)) == {2, 4, 5, 16}
    # day key tried first (stale/absent), then the month covers it
    assert store.calls == ["20261021", "202610"]


def test_stale_day_payload_falls_back_to_stale_month(monkeypatch):
    # Both payloads stale: the day payload is NOT served (it is the
    # freshest source; older than the TTL means the relay is down
    # now), but the month payload from its last good batch is.
    _no_network(monkeypatch)
    stale = _FETCHED - timedelta(days=2)
    store = FakeStore({
        "20261026": ({"events": []}, stale),
        "202610": (ESPN_OCT_MONTH, stale),
    })
    client = _relay_client(store)
    assert client.teams_on(OCT26) == {27, 30}


def test_future_stored_payload_falls_back_to_nba(sb_server):
    # A row stamped in the future (stored before the route refused
    # one) must not serve forever as fresh.
    future = _FETCHED + timedelta(days=30)
    store = FakeStore({"20261026": ({"events": []}, future)})
    client = ScoreboardClient(store=store, now=lambda: _FETCHED)
    assert client.teams_on(OCT26) == {27, 30}


def test_store_error_degrades_to_nba(sb_server):
    store = FakeStore(error=RuntimeError("db down"))
    client = _relay_client(store)
    assert client.teams_on(OCT26) == {27, 30}


def test_missing_stored_and_nba_down_names_both_sources(monkeypatch):
    def fail(req, timeout=None):
        raise urllib.error.HTTPError(
            req.full_url, 403, "denied", {}, io.BytesIO(b"Access Denied")
        )

    monkeypatch.setattr(urllib.request, "urlopen", fail)
    client = _relay_client(FakeStore())
    with pytest.raises(EspnError) as excinfo:
        client.teams_on(OCT26)
    message = str(excinfo.value)
    assert "no relayed ESPN scoreboard payload stored for" in message
    assert "NBA schedule feed" in message
    assert "403" in message


def _nba_down(monkeypatch):
    def fail(req, timeout=None):
        raise urllib.error.HTTPError(
            req.full_url, 403, "denied", {}, io.BytesIO(b"Access Denied")
        )

    monkeypatch.setattr(urllib.request, "urlopen", fail)


class LatestStore(FakeStore):
    """FakeStore plus the store protocol's optional last-push
    diagnostic (``latest_fetched_at``)."""

    def __init__(self, rows=None, error=None, latest=None):
        super().__init__(rows, error)
        self._latest = latest

    def latest_fetched_at(self):
        return self._latest


def test_missing_payload_names_the_disabled_relay(monkeypatch):
    # The Dec 11-12, 2026 config drift: the relay token requirement
    # shipped before the variable was set on the backend, pushes
    # were refused with 503s for a day, and the only symptom was a
    # generic "slate unavailable" lineup error. With the token
    # unset, a missing payload must name the disabled relay as the
    # cause, not just report that no payload is stored.
    monkeypatch.delenv("ESPN_SCOREBOARD_RELAY_TOKEN", raising=False)
    _nba_down(monkeypatch)
    client = _relay_client(FakeStore())
    with pytest.raises(EspnError) as excinfo:
        client.teams_on(OCT26)
    message = str(excinfo.value)
    assert "scoreboard relay is disabled" in message
    assert "ESPN_SCOREBOARD_RELAY_TOKEN" in message


def test_missing_payload_names_the_last_relay_push(monkeypatch):
    monkeypatch.setenv("ESPN_SCOREBOARD_RELAY_TOKEN", "relay-secret")
    _nba_down(monkeypatch)
    last_push = _FETCHED - timedelta(hours=30)
    client = _relay_client(LatestStore(latest=last_push))
    with pytest.raises(EspnError) as excinfo:
        client.teams_on(OCT26)
    message = str(excinfo.value)
    assert "last relay push was" in message
    assert last_push.isoformat() in message


def test_missing_payload_names_a_relay_that_never_pushed(monkeypatch):
    monkeypatch.setenv("ESPN_SCOREBOARD_RELAY_TOKEN", "relay-secret")
    _nba_down(monkeypatch)
    client = _relay_client(LatestStore(latest=None))
    with pytest.raises(EspnError) as excinfo:
        client.teams_on(OCT26)
    assert "relay has never pushed a payload" in str(excinfo.value)


def test_stored_months_answer_first_regular_season_date(monkeypatch):
    _no_network(monkeypatch)
    store = FakeStore({
        "202610": (ESPN_OCT_MONTH, _FETCHED),
        "202611": (ESPN_NOV_MONTH, _FETCHED),
    })
    client = _relay_client(store)
    found = client.first_regular_season_date(date(2026, 10, 1), date(2026, 11, 30))
    assert found == date(2026, 10, 21)


def test_stale_stored_months_still_answer_first_regular_season_date(monkeypatch):
    # The season-start scan reads historical months only: a month
    # payload lists the full month's games (played and scheduled),
    # and past game dates and season types do not change. So the
    # scan accepts stored month payloads of any age — a stale
    # November payload must not sink the run when the facts it
    # carries cannot have changed. (Day payloads stay TTL-bound:
    # test_stale_stored_payload_falls_back_to_nba; the day-slate
    # month backstop is any-age for the same reason:
    # test_stale_stored_month_payload_covers_a_day.)
    _no_network(monkeypatch)
    store = FakeStore({
        "202610": (ESPN_OCT_MONTH, _FETCHED),
        "202611": (ESPN_NOV_MONTH, _FETCHED),
    })
    client = _relay_client(store, now=_FETCHED + timedelta(days=30))
    found = client.first_regular_season_date(date(2026, 10, 1), date(2026, 11, 30))
    assert found == date(2026, 10, 21)


def test_partial_stored_months_fall_back_for_season_start(sb_server):
    store = FakeStore({"202610": (ESPN_OCT_MONTH, _FETCHED)})
    client = _relay_client(store)
    found = client.first_regular_season_date(date(2026, 10, 1), date(2026, 11, 30))
    assert found == date(2026, 10, 21)  # answered by the NBA feed instead
