"""Tests for Cozy Arcade Player Profiles: passport, combat record parsers, card editing, directory, and bug fixes."""
from __future__ import annotations

import base64
import json
import struct
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from arcade import mc_beta, player_profiles, routes
from arcade.origin import PlayerOriginGuard
from arcade.save_vault import SaveVault
from arcade.store import DEFAULTS, Store
from arcade.web_profiles import WebProfileStore
from commons_account.routes import current_user

API = "https://api.example.test"
PLAYER = "https://play.example.test"


# ---------------------------------------------------------------------------
# Helpers to construct binary BO1 saves and in-memory Supabase fakes
# ---------------------------------------------------------------------------

def _bo1_set_bits(buf: bytearray, bit: int, width: int, value: int) -> None:
    for i in range(width):
        at = player_profiles.BO1_DATA + bit + i
        on = (value >> i) & 1
        if on:
            buf[at >> 3] |= 1 << (at & 7)
        else:
            buf[at >> 3] &= ~(1 << (at & 7))


def _make_bo1_bin(
    *,
    xp: int = 0,
    prestige: int = 0,
    points: int = 0,
    spent: int = 0,
    kills: int = 0,
    deaths: int = 0,
    wins: int = 0,
    losses: int = 0,
    ties: int = 0,
    primary: int = 35,
    primary_top: int = 0,
    primary_muzzle: int = 0,
    primary_camo: int = 0,
    secondary: int = 3,
    secondary_muzzle: int = 0,
    lethal: int = 63,
    tactical: int = 67,
    equipment: int = 0,
    perk1: int = 150,
    perk2: int = 164,
    perk3: int = 178,
    streaks: tuple[int, int, int] = (193, 194, 203),
    owned_gun_ids: tuple[int, ...] = (),
) -> str:
    buf = bytearray(player_profiles.BO1_SIZE)
    struct.pack_into(">I", buf, 4, player_profiles.BO1_VERSION)
    _bo1_set_bits(buf, player_profiles.BO1_XP, 32, xp)
    _bo1_set_bits(buf, player_profiles.BO1_PRESTIGE, 32, prestige)
    _bo1_set_bits(buf, player_profiles.BO1_POINTS, 32, points)
    _bo1_set_bits(buf, player_profiles.BO1_SPENT, 32, spent)
    _bo1_set_bits(buf, player_profiles.BO1_KILLS, 32, kills)
    _bo1_set_bits(buf, player_profiles.BO1_DEATHS, 32, deaths)
    _bo1_set_bits(buf, player_profiles.BO1_WINS, 32, wins)
    _bo1_set_bits(buf, player_profiles.BO1_LOSSES, 32, losses)
    _bo1_set_bits(buf, player_profiles.BO1_TIES, 32, ties)

    c0 = player_profiles.BO1_CLASSES
    for name, val in (
        ("primary", primary),
        ("primary_top", primary_top),
        ("primary_muzzle", primary_muzzle),
        ("primary_camo", primary_camo),
        ("secondary", secondary),
        ("secondary_muzzle", secondary_muzzle),
        ("lethal", lethal),
        ("tactical", tactical),
        ("equipment", equipment),
        ("perk1", perk1),
        ("perk2", perk2),
        ("perk3", perk3),
    ):
        _bo1_set_bits(buf, c0 + player_profiles.BO1_FIELDS[name], 8, val)

    for bit, sid in zip(player_profiles.BO1_STREAK_BITS, streaks):
        _bo1_set_bits(buf, bit, 8, sid)

    for gid in owned_gun_ids:
        _bo1_set_bits(buf, player_profiles.BO1_ITEMS + gid * player_profiles.BO1_ITEM_BITS + player_profiles.BO1_OWNED, 1, 1)

    return base64.b64encode(bytes(buf)).decode("ascii")


def _make_mw3_files(xp: int, primary: str | None = None, version: int = 1) -> dict[str, str]:
    doc = {"version": version, "xp": xp, "primary": primary}
    return {player_profiles.MW3_PROFILE_FILE: base64.b64encode(json.dumps(doc).encode("utf-8")).decode("ascii")}


class _FakeTableQuery:
    def __init__(self, client: _FakeClient, table: str):
        self._client = client
        self._table = table
        self._mode = "select"
        self._filters: list[tuple[str, str, object]] = []
        self._orders: list[tuple[str, bool]] = []
        self._limit: int | None = None
        self._payload: dict | None = None

    def select(self, _cols: str):
        self._mode = "select"
        return self

    def insert(self, payload: dict):
        self._mode = "insert"
        self._payload = dict(payload)
        return self

    def update(self, payload: dict):
        self._mode = "update"
        self._payload = dict(payload)
        return self

    def eq(self, col: str, val):
        self._filters.append(("eq", col, val))
        return self

    def in_(self, col: str, vals):
        self._filters.append(("in", col, set(vals)))
        return self

    def order(self, col: str, desc: bool = False):
        self._orders.append((col, desc))
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    def _matches(self, row: dict) -> bool:
        for op, col, val in self._filters:
            if op == "eq" and row.get(col) != val:
                return False
            if op == "in" and row.get(col) not in val:
                return False
        return True

    def execute(self):
        rows = self._client.tables.setdefault(self._table, [])
        self._client.queries.append((self._table, self._mode, list(self._filters)))
        if self._mode == "insert":
            defaults = (
                {"settings": {}, "legacy_settings": None, "avatar": None, "nickname": None, "legacy_launch_name": None}
                if self._table == "arcade_profiles"
                else {}
            )
            row = {**defaults, **(self._payload or {})}
            rows.append(row)
            return SimpleNamespace(data=[dict(row)])
        matched = [row for row in rows if self._matches(row)]
        if self._mode == "update":
            for row in matched:
                row.update(self._payload or {})
            return SimpleNamespace(data=[dict(row) for row in matched])
        for col, desc in reversed(self._orders):
            matched.sort(key=lambda r: str(r.get(col) or ""), reverse=desc)
        if self._limit is not None:
            matched = matched[: self._limit]
        return SimpleNamespace(data=[dict(row) for row in matched])


class _FakeRpcCall:
    def __init__(self, data):
        self._data = data

    def select(self, _cols: str):
        return self

    def execute(self):
        return SimpleNamespace(data=self._data)


class _FakeClient:
    def __init__(self):
        self.tables: dict[str, list[dict]] = {
            "commons_profiles": [],
            "arcade_profiles": [],
            "arcade_standings": [],
            "arcade_runs": [],
            "arcade_match_results": [],
            "arcade_head_to_head": [],
            "arcade_vault_games": [],
            "arcade_vault_saves": [],
        }
        self.queries: list[tuple[str, str, list]] = []
        self.leaderboards: dict[tuple[str, str], list[dict]] = {}
        self.rivals_map: dict[str, list[dict]] = {}
        self.totals_map: dict[str, list[dict]] = {}
        self.bests_map: dict[tuple[str, str], list[dict]] = {}

    def table(self, name: str):
        return _FakeTableQuery(self, name)

    def rpc(self, name: str, params: dict):
        if name == "arcade_own_name":
            uid = params["p_user_id"]
            ap = next((r for r in self.tables["arcade_profiles"] if r["user_id"] == uid), None)
            if ap and ap.get("nickname"):
                return _FakeRpcCall(ap["nickname"])
            cp = next((r for r in self.tables["commons_profiles"] if r["user_id"] == uid), None)
            return _FakeRpcCall(cp["display_name"] if cp else None)
        if name == "arcade_members":
            uid_filter = params.get("p_user_id")
            out = []
            for cp in self.tables["commons_profiles"]:
                uid = cp["user_id"]
                if uid_filter and uid != uid_filter:
                    continue
                ap = next((r for r in self.tables["arcade_profiles"] if r["user_id"] == uid), None)
                handle = (ap.get("nickname") if ap else None) or cp.get("username") or ""
                out.append({
                    "sub": uid,
                    "handle": handle,
                    "displayName": cp.get("display_name") or "",
                    "legacyUsername": f"cozy_{uid[:8]}",
                })
            return _FakeRpcCall(out)
        if name == "arcade_leaderboard":
            return _FakeRpcCall(self.leaderboards.get((params["p_game"], params["p_user_id"]), []))
        if name == "arcade_rivals":
            return _FakeRpcCall(self.rivals_map.get(params["p_user_id"], [])[: params["p_limit"]])
        if name == "arcade_match_totals":
            return _FakeRpcCall(self.totals_map.get(params["p_user_id"], []))
        if name == "arcade_match_bests":
            return _FakeRpcCall(self.bests_map.get((params["p_user_id"], params["p_game"]), []))
        raise AssertionError(f"Unexpected RPC: {name}")


# ---------------------------------------------------------------------------
# 1. Settings clobber bug fix (routes.py)
# ---------------------------------------------------------------------------

def test_save_profile_preserves_minecraft_and_card_settings_and_roundtrips():
    client_db = _FakeClient()
    client_db.tables["arcade_profiles"].append({
        "user_id": "alice",
        "nickname": "Ada",
        "avatar": "12.gif",
        "legacy_settings": None,
        "legacy_launch_name": None,
        "settings": {
            **DEFAULTS,
            "nickname": "Ada",
            "minecraft_username": "Notch",
            "minecraft_uuid": "069a79f4-44e9-4726-a5be-fca90e38aaf5",
            "minecraft_verified": True,
            "minecraft_linked_at": 1700000000,
            "profile": {"bio": "Ready to play", "banner": "crimson-ops", "showcase": "bo1"},
        },
    })

    app = FastAPI()
    app.state.mcp_supabase = client_db
    app.include_router(routes.router, prefix="/arcade")
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="alice")
    api = TestClient(app)

    # GET /arcade/profile omits non-Settings keys so PUT /arcade/profile round-trips without 422
    got = api.get("/arcade/profile")
    assert got.status_code == 200
    body = got.json()
    assert "minecraft_username" not in body
    assert "profile" not in body
    assert body["avatar"] == "12.gif"

    # Saving desktop settings preserves minecraft_* and profile card customization
    saved = api.put("/arcade/profile", json={**body, "das_ms": 150, "arr_ms": 17})
    assert saved.status_code == 200
    assert saved.json()["das_ms"] == 150

    stored_settings = client_db.tables["arcade_profiles"][0]["settings"]
    assert stored_settings["das_ms"] == 150
    assert stored_settings["arr_ms"] == 17
    assert stored_settings["minecraft_username"] == "Notch"
    assert stored_settings["minecraft_verified"] is True
    assert stored_settings["minecraft_linked_at"] == 1700000000
    assert stored_settings["profile"] == {"bio": "Ready to play", "banner": "crimson-ops", "showcase": "bo1"}


# ---------------------------------------------------------------------------
# 2. Store read-only & peer helpers
# ---------------------------------------------------------------------------

def test_store_readonly_commons_profile_and_h2h_helpers():
    db = _FakeClient()
    db.tables["commons_profiles"].append({
        "user_id": "bob",
        "display_name": "Bob Builder",
        "username": "bob_b",
        "email": "bob@secret.test",
        "avatar_url": "https://google.example/pic.jpg",
        "venmo": "@bob-private",
    })
    db.tables["arcade_head_to_head"].append({
        "user_id": "alice",
        "opponent_id": "bob",
        "wins": 4,
        "losses": 2,
        "draws": 1,
        "last_played_at": "2026-12-20T12:00:00+00:00",
    })
    state = Store(db)

    # profile_readonly does NOT insert a row for a user absent from arcade_profiles
    ro = state.profile_readonly("bob")
    assert ro["nickname"] == ""
    assert ro["avatar"] is None
    assert ro["settings"]["das_ms"] == DEFAULTS["das_ms"]
    assert db.tables["arcade_profiles"] == []

    # commons_profile returns ONLY public identity columns
    cp = state.commons_profile("bob")
    assert cp == {"user_id": "bob", "display_name": "Bob Builder", "username": "bob_b"}
    assert "email" not in cp and "avatar_url" not in cp and "venmo" not in cp
    assert state.commons_profile("nobody") is None

    # head_to_head_between
    h2h = state.head_to_head_between("alice", "bob")
    assert h2h == {"wins": 4, "losses": 2, "draws": 1, "last_played_at": "2026-12-20T12:00:00+00:00"}
    assert state.head_to_head_between("alice", "alice") is None
    assert state.head_to_head_between("bob", "alice") is None


# ---------------------------------------------------------------------------
# 3. BO1 & MW3 server-side progress parsers
# ---------------------------------------------------------------------------

def test_parse_bo1_progress_matches_bit_offsets_loadout_and_streaks():
    # Level 4 starts at 300 + 900 + 1500 = 2700 XP; + 1050 = 3750 XP -> Level 4, 50% (1050/2100)
    # AK47 (id=26) fits: extclip(1), dualclip(2), acog(3), elbit(4), reflex(5), mk(6), ft(7), ir(8), silencer(9), gl(10)
    # Python (id=5) fits: acog(1), snub(2), speed(3), dw(4)
    b64 = _make_bo1_bin(
        xp=3750,
        prestige=2,
        points=4500,
        spent=12000,
        kills=321,
        deaths=190,
        wins=25,
        losses=14,
        ties=1,
        primary=26,           # AK47
        primary_top=4,        # Red Dot Sight (elbit)
        primary_muzzle=9,     # Suppressor (silencer)
        primary_camo=8,       # Tiger
        secondary=5,          # Python
        secondary_muzzle=2,   # Snub Nose
        lethal=64,            # Semtex
        tactical=70,          # Concussion
        equipment=73,         # Claymore
        perk1=155,            # Ghost Pro (154 + 1)
        perk2=169,            # Warlord Pro (168 + 1)
        perk3=172,            # Ninja (base)
        streaks=(193, 202, 205),  # Spy Plane, Blackbird, Chopper Gunner
        owned_gun_ids=(26, 5, 30),
    )
    rec = player_profiles.parse_bo1_progress({"save/progress.bin": b64})
    assert rec is not None
    assert rec["level"] == 4
    assert rec["prestige"] == 2
    assert rec["xp"] == 3750
    assert rec["left"] == 1050
    assert rec["fraction"] == 0.5
    assert (rec["points"], rec["spent"]) == (4500, 12000)
    assert (rec["kills"], rec["deaths"], rec["wins"], rec["losses"], rec["ties"]) == (321, 190, 25, 14, 1)

    # Free guns (cost==0): MP5K, M16, Olympia, HK21, Dragunov, ASP, M1911, Makarov, M72 LAW (9) + 3 bought = 12
    assert rec["guns_owned"] == 12
    assert rec["guns_total"] == 42

    assert [s["label"] for s in rec["killstreaks"]] == ["Spy Plane", "Blackbird", "Chopper Gunner"]
    assert [s["kills"] for s in rec["killstreaks"]] == [3, 8, 9]

    loadout = rec["loadout"]
    assert loadout["primary"] == "AK47"
    assert loadout["primary_attachments"] == ["Red Dot Sight", "Suppressor"]
    assert loadout["primary_camo"] == "Tiger"
    assert loadout["secondary"] == "Python"
    assert loadout["secondary_attachments"] == ["Snub Nose"]
    assert loadout["lethal"] == "Semtex"
    assert loadout["tactical"] == "Concussion"
    assert loadout["equipment"] == "Claymore"
    assert loadout["perk1"] == "Ghost Pro"
    assert loadout["perk2"] == "Warlord Pro"
    assert loadout["perk3"] == "Ninja"
    assert rec["next"] == {"level": 5, "labels": ["Enfield"]}

    # Max level (50)
    max_xp = sum(player_profiles.BO1_XP_PER_LEVEL) + 500
    max_rec = player_profiles.parse_bo1_progress({"save/progress.bin": _make_bo1_bin(xp=max_xp)})
    assert max_rec is not None
    assert max_rec["level"] == 50 and max_rec["left"] == 0 and max_rec["fraction"] == 1.0 and max_rec["next"] is None

    # Corrupt / missing saves return None safely
    assert player_profiles.parse_bo1_progress(None) is None
    assert player_profiles.parse_bo1_progress({}) is None
    assert player_profiles.parse_bo1_progress({"save/progress.bin": "not-base64!!!"}) is None
    bad_ver = bytearray(player_profiles.BO1_SIZE)
    struct.pack_into(">I", bad_ver, 4, 999)
    assert player_profiles.parse_bo1_progress({"save/progress.bin": base64.b64encode(bytes(bad_ver)).decode()}) is None


def test_parse_mw3_progress_matches_mw3_progress_js():
    # Level 4 floor = 250 * 3 * 4 = 3000; Level 5 floor = 250 * 4 * 5 = 5000 -> 4000 is 50% through level 4
    rec = player_profiles.parse_mw3_progress(_make_mw3_files(4000, "iw5_acr_mp"))
    assert rec is not None
    assert rec["level"] == 4
    assert rec["xp"] == 4000
    assert rec["left"] == 1000
    assert rec["fraction"] == 0.5
    assert rec["held"]["id"] == "iw5_acr_mp" and rec["held"]["label"] == "ACR"
    assert [w["label"] for w in rec["weapons"] if w["unlocked"]] == ["M4", "AK47", "ACR"]
    assert [s["label"] for s in rec["streaks"] if s["unlocked"]] == ["UAV", "Missile strike"]
    assert rec["next"] == {"level": 5, "labels": ["Sentry gun"]}

    # Locked primary falls back to M4
    low = player_profiles.parse_mw3_progress(_make_mw3_files(0, "iw5_mp5_mp"))
    assert low is not None and low["level"] == 1 and low["held"]["id"] == "iw5_m4_mp"

    # Max level 20
    top = player_profiles.parse_mw3_progress(_make_mw3_files(player_profiles.mw3_xp_for_level(20) + 100, "iw5_mp5_mp"))
    assert top is not None and top["level"] == 20 and top["left"] == 0 and top["fraction"] == 1.0 and top["next"] is None

    # Invalid payloads return None
    assert player_profiles.parse_mw3_progress(_make_mw3_files(100, version=2)) is None
    assert player_profiles.parse_mw3_progress(_make_mw3_files(-1)) is None
    assert player_profiles.parse_mw3_progress({"save/profile.json": base64.b64encode(b'{"version":1,"xp":true}').decode()}) is None


# ---------------------------------------------------------------------------
# 4. Passport, Card Editing, Directory, Handle Lookup, Handhelds, Medals
# ---------------------------------------------------------------------------

def _build_rich_env(monkeypatch):
    db = _FakeClient()
    db.tables["commons_profiles"] = [
        {"user_id": "alice", "display_name": "Alice Lovelace", "username": "alice_dev", "email": "alice@secret.test"},
        {"user_id": "bob", "display_name": "Bob Builder", "username": "bob_b", "email": "bob@secret.test"},
        {"user_id": "carol", "display_name": "Carol Nova", "username": "carol_n", "email": "carol@secret.test"},
    ]
    db.tables["arcade_profiles"] = [
        {
            "user_id": "alice",
            "nickname": "Soggy Noodle",
            "avatar": "19.gif",
            "legacy_settings": None,
            "legacy_launch_name": None,
            "settings": {
                **DEFAULTS,
                "nickname": "Soggy Noodle",
                "minecraft_username": "AliceCraft",
                "minecraft_verified": True,
                "minecraft_linked_at": 1700001234,
                "profile": {"bio": "T-spin fan", "banner": "pixel-violet", "showcase": "rstris"},
            },
        },
        {
            "user_id": "bob",
            "nickname": "Boss Bob",
            "avatar": "7.gif",
            "legacy_settings": None,
            "legacy_launch_name": None,
            "settings": {
                **DEFAULTS,
                "nickname": "Boss Bob",
                "profile": {"bio": "Zombies only", "banner": "crimson-ops", "showcase": "bo1-zm"},
            },
        },
    ]
    # Note: carol intentionally has NO arcade_profiles row to test profile_readonly!

    db.tables["arcade_standings"] = [
        {"user_id": "alice", "game": "sprint", "runs_recorded": 6, "best_time_ms": 54200, "best_score": None, "best_level": None, "rank": None, "half_stars": None},
        {"user_id": "alice", "game": "marathon", "runs_recorded": 3, "best_time_ms": None, "best_score": 180000, "best_level": 12, "rank": None, "half_stars": None},
        {"user_id": "alice", "game": "battle", "runs_recorded": 5, "best_time_ms": None, "best_score": None, "best_level": None, "rank": 8, "half_stars": 3},
        {"user_id": "bob", "game": "sprint", "runs_recorded": 2, "best_time_ms": 62500, "best_score": None, "best_level": None, "rank": None, "half_stars": None},
    ]
    db.tables["arcade_runs"] = [
        {"id": "r1", "user_id": "alice", "game": "sprint", "started_at": "2026-12-23T12:00:00+00:00", "has_record": True,
         "metrics": {"lines": 40, "four_line_clears": 4, "max_combo": 6, "elapsed_ms": 54200}},
        {"id": "r2", "user_id": "alice", "game": "marathon", "started_at": "2026-12-22T12:00:00+00:00", "has_record": True,
         "metrics": {"lines": 120, "four_line_clears": 10, "max_combo": 8, "score": 180000}},
    ]
    db.tables["arcade_match_results"] = [
        {"id": "m1", "user_id": "alice", "game": "bo1", "mode": "zclassic", "map": "zombie_theater",
         "started_at": "2026-12-23T10:00:00+00:00", "ended_at": "2026-12-23T10:30:00+00:00",
         "result": None, "score": 42000, "kills": 310, "deaths": 2, "extras": {"round": 24},
         "room": None, "room_players": None, "reported_by": "player"},
        {"id": "m2", "user_id": "alice", "game": "halo-ce", "mode": "slayer", "map": "bloodgulch",
         "started_at": "2026-12-22T10:00:00+00:00", "ended_at": "2026-12-22T10:15:00+00:00",
         "result": "won", "score": 25, "kills": 55, "deaths": 12, "extras": {},
         "room": None, "room_players": None, "reported_by": "player"},
        {"id": "m3", "user_id": "alice", "game": "openbf", "mode": "con", "map": "tat2",
         "started_at": "2026-12-21T10:00:00+00:00", "ended_at": "2026-12-21T10:15:00+00:00",
         "result": "won", "score": 80, "kills": 32, "deaths": 5, "extras": {},
         "room": None, "room_players": None, "reported_by": "player"},
        {"id": "m4", "user_id": "bob", "game": "bo1", "mode": "zclassic", "map": "zombie_theater",
         "started_at": "2026-12-20T10:00:00+00:00", "ended_at": "2026-12-20T10:20:00+00:00",
         "result": None, "score": 15000, "kills": 90, "deaths": 1, "extras": {"round": 12},
         "room": None, "room_players": None, "reported_by": "player"},
    ]
    db.totals_map["alice"] = [
        {"game": "bo1", "mode": "zclassic", "matches": 2, "won": 0, "lost": 0, "drawn": 0, "kills": 310, "deaths": 2,
         "seconds": 1800, "best_score": 42000, "best_kills": 310, "last_played_at": "2026-12-23T10:30:00+00:00", "bests": {"round": 24}},
        {"game": "halo-ce", "mode": "slayer", "matches": 3, "won": 2, "lost": 1, "drawn": 0, "kills": 55, "deaths": 12,
         "seconds": 900, "best_score": 25, "best_kills": 25, "last_played_at": "2026-12-22T10:15:00+00:00", "bests": {}},
        {"game": "openbf", "mode": "con", "matches": 1, "won": 1, "lost": 0, "drawn": 0, "kills": 32, "deaths": 5,
         "seconds": 900, "best_score": 80, "best_kills": 32, "last_played_at": "2026-12-21T10:15:00+00:00", "bests": {}},
    ]
    db.bests_map[("alice", "bo1")] = [db.tables["arcade_match_results"][0]]
    db.bests_map[("alice", "halo-ce")] = [db.tables["arcade_match_results"][1]]
    db.bests_map[("alice", "openbf")] = [db.tables["arcade_match_results"][2]]

    db.leaderboards[("sprint", "alice")] = [{"place": 1, "me": True, "name": "Soggy Noodle"}]
    db.leaderboards[("marathon", "alice")] = [{"place": 3, "me": True, "name": "Soggy Noodle"}]
    db.leaderboards[("battle", "alice")] = [{"place": 2, "me": True, "name": "Soggy Noodle"}]
    db.rivals_map["alice"] = [
        {"user_id": "bob", "name": "Boss Bob", "avatar": "7.gif", "wins": 5, "losses": 2, "draws": 0,
         "last_played_at": "2026-12-23T08:00:00+00:00", "real_name": "Bob Builder", "username": "bob_b"},
    ]
    db.tables["arcade_head_to_head"] = [
        {"user_id": "bob", "opponent_id": "alice", "wins": 2, "losses": 5, "draws": 0, "last_played_at": "2026-12-23T08:00:00+00:00"},
    ]

    # Handheld saves (14 games to test cap at 12 + batched head_save query + no secret leaks)
    for i in range(14):
        db.tables["arcade_vault_games"].append({
            "id": 100 + i,
            "user_id": "alice",
            "rom_sha256": f"{i:064x}",
            "file_name": f"Pokemon Emerald {i}.gba.zip" if i == 0 else f"Classic_{i}.gbc",
            "platform": "gba" if i == 0 else ("gbc" if i % 2 else "gb"),
            "head_save_id": 500 + i if i < 2 else None,
            "head_at": f"2026-12-{10 + i:02d}T00:00:00+00:00" if i < 2 else None,
            "play_ms": 60_000 * (i + 1),
            "last_played_at": f"2026-12-{10 + i:02d}T00:00:00+00:00",
            "rom_blob": f"secret-rom-blob-{i}",
            "rom_bytes": 16_000_000,
        })
    db.tables["arcade_vault_saves"] = [
        {"id": 500, "game_id": 100, "user_id": "alice", "kind": "save", "file_name": "em.sav",
         "blob": "secret-save-blob-0", "save_count": 42, "info": {"trainer": "MAY", "play_seconds": 7200}},
        {"id": 501, "game_id": 101, "user_id": "alice", "kind": "save", "file_name": "c1.sav",
         "blob": "secret-save-blob-1", "save_count": 5, "info": {}},
    ]

    web_profiles = WebProfileStore(None)
    web_profiles.put("alice", "bo1", {"files": {"save/progress.bin": _make_bo1_bin(
        xp=50000, prestige=1, kills=400, deaths=200, wins=30, losses=10, ties=2, primary=26, perk1=155,
    )}})
    web_profiles.put("alice", "mw2", {"files": _make_mw3_files(player_profiles.mw3_xp_for_level(8) + 200, "iw5_mp5_mp")})

    app = FastAPI()
    app.state.mcp_supabase = db
    app.state.arcade_web_profiles = web_profiles
    app.state.arcade_save_vault = SaveVault(db)
    app.include_router(routes.router, prefix="/arcade")
    app.add_middleware(PlayerOriginGuard, origin=PLAYER)
    active = {"user": SimpleNamespace(id="alice")}
    app.dependency_overrides[current_user] = lambda: active["user"]
    return SimpleNamespace(
        db=db,
        web_profiles=web_profiles,
        active=active,
        api=TestClient(app, base_url=API),
        player=TestClient(app, base_url=PLAYER),
    )


def test_player_passport_endpoint_and_all_sections(monkeypatch):
    env = _build_rich_env(monkeypatch)
    resp = env.api.get("/arcade/player")
    assert resp.status_code == 200
    assert resp.headers["cache-control"] == "private, no-store"
    data = resp.json()

    assert data["name"] == "Soggy Noodle"
    assert data["nickname"] == "Soggy Noodle"
    assert data["real_name"] == "Alice Lovelace"
    assert data["username"] == "alice_dev"
    assert data["is_me"] is True
    assert data["avatar"] == "19.gif"
    assert data["card"] == {"bio": "T-spin fan", "banner": "pixel-violet", "showcase": "rstris"}
    assert data["vs_me"] is None

    # Games enrichment: modes, map_bests, combat_record, server-populated BO1/MW3 rank
    games = {g["id"]: g for g in data["games"]}
    assert games["bo1"]["combat_record"]["prestige"] == 1
    assert games["bo1"]["rank"]["prestige"] == 1
    assert games["bo1"]["rank"]["kills"] == 400
    assert games["mw2"]["combat_record"]["level"] == 8
    assert games["mw2"]["rank"]["level"] == 8
    assert games["bo1-zm"]["modes"] == [{"mode": "zclassic", "label": "Classic Zombies", "matches": 2, "won": 0, "kills": 310}]
    assert games["bo1-zm"]["map_bests"][0]["map_label"] == "Kino der Toten"
    assert games["bo1-zm"]["map_bests"][0]["round"] == 24

    # Tetris ranks, rivals (no user_id!), totals
    assert data["tetris"]["ranks"] == {"sprint": 1, "marathon": 3, "battle": 2}
    assert len(data["tetris"]["rivals"]) == 1
    assert "user_id" not in data["tetris"]["rivals"][0]
    assert data["tetris"]["totals"] == {"runs": 14, "lines": 160, "four_line_clears": 14, "max_combo": 8}

    # Handhelds: capped at 12, batched single .in_ query, no secret fields, extensions stripped
    hh = data["handhelds"]
    assert len(hh["games"]) == 12
    assert hh["total_play_ms"] == sum(60_000 * (i + 1) for i in range(14))
    save_queries = [q for q in env.db.queries if q[0] == "arcade_vault_saves"]
    assert len(save_queries) <= 1
    for item in hh["games"]:
        assert set(item) == {"name", "platform", "play_ms", "last_played_at", "trainer", "save_play_seconds", "save_count"}
        assert not item["name"].endswith((".gba", ".gbc", ".zip"))
        assert item["platform"] in {"Game Boy Advance", "Game Boy Color", "Game Boy"}

    # Worlds
    assert data["worlds"]["minecraft"] == {
        "linked": True, "username": "AliceCraft", "verified": True, "linked_at": 1700001234,
    }

    # Career
    assert data["career"]["games_total"] == 6
    assert data["career"]["games_played"] == 6
    assert data["career"]["arcade_level"] >= 2

    # Earned medals strictly from real stats
    medal_ids = {m["id"] for m in data["medals"]}
    assert {
        "sprint-finisher", "sub-60-sprinter", "marathon-master", "battle-contender",
        "zombie-survivor", "zombie-slayer", "prestige-operator", "bo1-veteran",
        "mw3-arsenal", "halo-spartan", "battlefront-commander", "sharpshooter",
        "multi-game-regular", "handheld-trainer", "beta-pioneer", "rival-victor",
    }.issubset(medal_ids)

    # Player origin blocks all profile/directory routes
    assert env.player.get("/arcade/player").status_code == 404
    assert env.player.get("/arcade/players").status_code == 404
    assert env.player.get("/arcade/players/alice_dev").status_code == 404


def test_player_card_update_validation_and_persistence(monkeypatch):
    env = _build_rich_env(monkeypatch)

    res = env.api.put("/arcade/profile/card", json={
        "bio": "  Hello   Arcade \n  World  ",
        "banner": "galactic-gold",
        "showcase": "halo-ce",
        "avatar": "42.gif",
    })
    assert res.status_code == 200
    assert res.headers["cache-control"] == "private, no-store"
    assert res.json() == {
        "card": {"bio": "Hello Arcade World", "banner": "galactic-gold", "showcase": "halo-ce"},
        "avatar": "42.gif",
    }
    # Minecraft settings were not clobbered
    stored = env.db.tables["arcade_profiles"][0]["settings"]
    assert stored["minecraft_username"] == "AliceCraft"
    assert stored["profile"] == {"bio": "Hello Arcade World", "banner": "galactic-gold", "showcase": "halo-ce"}

    # Player origin rejects card updates
    assert env.player.put("/arcade/profile/card", json={"banner": "starfall"}).status_code == 404

    # Rejects invalid fields
    assert env.api.put("/arcade/profile/card", json={"banner": "neon-hacker"}).status_code == 422
    assert env.api.put("/arcade/profile/card", json={"showcase": "doom"}).status_code == 422
    assert env.api.put("/arcade/profile/card", json={"bio": "x" * 121}).status_code == 422
    assert env.api.put("/arcade/profile/card", json={"bio": "bad\x00char"}).status_code == 422
    assert env.api.put("/arcade/profile/card", json={"avatar": "../19.gif"}).status_code == 422
    assert env.api.put("/arcade/profile/card", json={"extra_field": "nope"}).status_code == 422


def test_players_directory_handle_resolution_peer_vs_me_and_readonly(monkeypatch):
    env = _build_rich_env(monkeypatch)
    # Switch signed-in viewer to Bob
    env.active["user"] = SimpleNamespace(id="bob")

    # Directory: viewer (Bob) first, then Alice (more games played), then Carol
    dir_resp = env.api.get("/arcade/players")
    assert dir_resp.status_code == 200
    players = dir_resp.json()["players"]
    assert [p["username"] for p in players] == ["bob_b", "alice_dev", "carol_n"]
    assert players[0]["is_me"] is True
    assert players[1]["is_me"] is False
    for p in players:
        for forbidden in ("user_id", "sub", "email", "avatar_url", "venmo", "legacyUsername"):
            assert forbidden not in p

    # Resolve by Commons username (with/without @, case-insensitive), handle, and normalized nickname
    for handle in ("alice_dev", "@ALICE_DEV", "Soggy Noodle", "soggy_noodle", "SoggyNoodle"):
        peer = env.api.get(f"/arcade/players/{handle}")
        assert peer.status_code == 200, handle
        pbody = peer.json()
        assert pbody["username"] == "alice_dev"
        assert pbody["is_me"] is False
        assert pbody["vs_me"] == {
            "tetris_h2h": {"wins": 2, "losses": 5, "draws": 0, "last_played_at": "2026-12-23T08:00:00+00:00"}
        }

    # Viewing Carol (who has no arcade_profiles row) must NOT insert one
    carol_resp = env.api.get("/arcade/players/carol_n")
    assert carol_resp.status_code == 200
    assert carol_resp.json()["medals"] == []
    assert carol_resp.json()["vs_me"] == {"tetris_h2h": None}
    assert all(r["user_id"] != "carol" for r in env.db.tables["arcade_profiles"])

    # Unknown handle returns 404
    assert env.api.get("/arcade/players/does_not_exist").status_code == 404


def test_passport_degrades_gracefully_when_web_profiles_or_vault_fail(monkeypatch):
    env = _build_rich_env(monkeypatch)

    class _BrokenStore:
        def get(self, *_args, **_kwargs):
            raise RuntimeError("storage offline")

        def games(self, *_args, **_kwargs):
            raise RuntimeError("vault offline")

        client = object()

    passport = player_profiles.build_player_passport(
        Store(env.db),
        _BrokenStore(),
        _BrokenStore(),
        "alice",
        viewer_user_id="alice",
    )
    games = {g["id"]: g for g in passport["games"]}
    assert games["bo1"]["combat_record"] is None
    assert games["bo1"]["rank"] is None
    assert games["mw2"]["combat_record"] is None
    assert passport["handhelds"] == {"total_play_ms": 0, "games": []}


# ---------------------------------------------------------------------------
# 5. mc_beta allowlist includes commons_username
# ---------------------------------------------------------------------------

def test_mc_beta_allowlist_includes_commons_username():
    db = _FakeClient()
    db.tables["commons_profiles"].append({
        "user_id": "alice",
        "display_name": "Alice Lovelace",
        "username": "alice_dev",
    })
    db.tables["arcade_profiles"].append({
        "user_id": "alice",
        "nickname": "Soggy Noodle",
        "settings": {"minecraft_username": "Notch", "minecraft_verified": True, "minecraft_linked_at": 1700000000},
    })

    entries = mc_beta.list_allowlist_entries(Store(db))
    assert len(entries) == 1
    assert entries[0]["username"] == "Notch"
    assert entries[0]["commons_username"] == "alice_dev"

    app = FastAPI()
    app.state.mcp_supabase = db
    app.state.arcade_mc_beta_server = mc_beta.McBetaServerClient(wake_url="", token="")
    app.include_router(mc_beta.router, prefix="/arcade")
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="alice")
    api = TestClient(app)

    status = api.get("/arcade/minecraft/status").json()
    assert status["allowlist"] == [{
        "display_name": "Alice Lovelace",
        "commons_username": "alice_dev",
        "username": "Notch",
        "verified": True,
        "is_me": True,
    }]
