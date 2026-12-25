"""Tests for Cozy Arcade Player Profiles: passport, combat record parsers, card editing, directory, and bug fixes."""
from __future__ import annotations

import base64
from datetime import datetime, timedelta, timezone
import json
import math
import struct
import threading
import time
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
        self._range: tuple[int, int] | None = None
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

    def gte(self, col: str, val):
        self._filters.append(("gte", col, val))
        return self

    def order(self, col: str, desc: bool = False):
        self._orders.append((col, desc))
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    def range(self, start: int, end: int):
        self._range = (start, end)
        return self

    @staticmethod
    def _to_comparable(val):
        if isinstance(val, (int, float)) and not isinstance(val, bool):
            return float(val)
        if isinstance(val, str):
            raw = val.strip()
            if raw.endswith("Z"):
                raw = raw[:-1] + "+00:00"
            try:
                dt = datetime.fromisoformat(raw)
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=timezone.utc)
                return dt.timestamp()
            except ValueError:
                return val
        return val

    def _matches(self, row: dict) -> bool:
        for op, col, val in self._filters:
            if op == "eq" and row.get(col) != val:
                return False
            if op == "in" and row.get(col) not in val:
                return False
            if op == "gte":
                rv = row.get(col)
                if rv is None:
                    return False
                if type(rv) is type(val):
                    if rv < val:
                        return False
                else:
                    if self._to_comparable(rv) < self._to_comparable(val):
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
        if self._range is not None:
            start, end = self._range
            matched = matched[start : end + 1]
        elif self._limit is not None:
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
        self.rpc_calls: list[tuple[str, dict]] = []
        self.leaderboards: dict[tuple[str, str], list[dict]] = {}
        self.rivals_map: dict[str, list[dict]] = {}
        self.totals_map: dict[str, list[dict]] = {}
        self.bests_map: dict[tuple[str, str], list[dict]] = {}

    def table(self, name: str):
        return _FakeTableQuery(self, name)

    def rpc(self, name: str, params: dict):
        self.rpc_calls.append((name, dict(params)))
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
        if name == "arcade_tetris_totals":
            uid = params["p_user_id"]
            recorded_runs = 0
            lines = 0
            four_line_clears = 0
            max_combo = 0
            for row in self.tables["arcade_runs"]:
                if row.get("user_id") != uid or not row.get("has_record"):
                    continue
                recorded_runs += 1
                met = row.get("metrics") if isinstance(row.get("metrics"), dict) else {}
                lval = met.get("lines")
                if isinstance(lval, int) and not isinstance(lval, bool) and lval > 0:
                    lines += lval
                fval = met.get("four_line_clears")
                if fval is None:
                    fval = met.get("tetrises")
                if isinstance(fval, int) and not isinstance(fval, bool) and fval > 0:
                    four_line_clears += fval
                cval = met.get("max_combo")
                if isinstance(cval, int) and not isinstance(cval, bool) and cval > max_combo:
                    max_combo = cval
            rival_wins = sum(
                int(row.get("wins") or 0)
                for row in self.tables["arcade_head_to_head"]
                if row.get("user_id") == uid
            )
            return _FakeRpcCall({
                "recorded_runs": recorded_runs,
                "lines": lines,
                "four_line_clears": four_line_clears,
                "max_combo": max_combo,
                "rival_wins": rival_wins,
            })
        if name == "arcade_player_directory":
            from arcade import matches as m
            out = []
            match_by_uid: dict[str, list[dict]] = {}
            for row in self.tables["arcade_match_results"]:
                uid = str(row.get("user_id") or "")
                if uid and row.get("game") in m.GAMES:
                    match_by_uid.setdefault(uid, []).append(row)
            standings_by_uid: dict[str, list[dict]] = {}
            for row in self.tables["arcade_standings"]:
                uid = str(row.get("user_id") or "")
                if uid and (
                    (row.get("runs_recorded") or 0) > 0
                    or row.get("best_time_ms") is not None
                    or row.get("best_score") is not None
                    or row.get("rank") is not None
                ):
                    standings_by_uid.setdefault(uid, []).append(row)
            runs_by_uid: dict[str, int] = {}
            for row in self.tables["arcade_runs"]:
                uid = str(row.get("user_id") or "")
                if uid and row.get("has_record"):
                    runs_by_uid[uid] = runs_by_uid.get(uid, 0) + 1
            active_uids = set(match_by_uid) | set(standings_by_uid) | set(runs_by_uid)
            for uid in sorted(active_uids):
                cp = next((r for r in self.tables["commons_profiles"] if r["user_id"] == uid), {})
                ap = next((r for r in self.tables["arcade_profiles"] if r["user_id"] == uid), {})
                ap_settings = ap.get("settings") if isinstance(ap.get("settings"), dict) else {}
                nickname = str(ap.get("nickname") or "").strip()
                real_name = cp.get("display_name")
                username = cp.get("username")
                handle = nickname or username or ""
                display = nickname or real_name or handle or "Player"
                um = match_by_uid.get(uid, [])
                us = standings_by_uid.get(uid, [])
                ur = runs_by_uid.get(uid, 0)
                titles: set[str] = set()
                wins = 0
                kills = 0
                for r in um:
                    g, mode = r.get("game"), r.get("mode")
                    if g == "bo1" and mode in m.ZOMBIES:
                        titles.add("bo1-zm")
                    elif g in m.GAMES:
                        titles.add(g)
                    if r.get("result") == "won":
                        wins += 1
                    if isinstance(r.get("kills"), int):
                        kills += r["kills"]
                if us or ur > 0:
                    titles.add("rstris")
                tetris_runs = sum(int(s.get("runs_recorded") or 0) for s in us)
                sprint_vals = [s["best_time_ms"] for s in us if s.get("game") == "sprint" and (s.get("best_time_ms") or 0) > 0]
                battle_vals = [s["rank"] for s in us if s.get("game") == "battle" and (s.get("rank") or 0) > 0]
                mc_raw = str(ap_settings.get("minecraft_username") or "")
                mc_name = mc_raw if player_profiles.MC_USERNAME_RE.fullmatch(mc_raw) else None
                out.append({
                    "user_id": uid,
                    "handle": handle,
                    "username": username,
                    "name": display,
                    "nickname": nickname,
                    "real_name": real_name,
                    "avatar": ap.get("avatar"),
                    "card_raw": ap_settings.get("profile") if isinstance(ap_settings.get("profile"), dict) else {},
                    "minecraft_username": mc_name,
                    "games_played": len(titles),
                    "mw2_played": "mw2" in titles,
                    "total_matches": len(um) + max(tetris_runs, ur),
                    "total_wins": wins,
                    "total_kills": kills,
                    "sprint_best_ms": min(sprint_vals) if sprint_vals else None,
                    "battle_rank": max(battle_vals) if battle_vals else None,
                })
            return _FakeRpcCall(out)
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
        {"user_id": "alice", "opponent_id": "bob", "wins": 5, "losses": 2, "draws": 0, "last_played_at": "2026-12-23T08:00:00+00:00"},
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
        assert set(item) == {
            "name", "platform", "platform_slug", "play_ms", "last_played_at",
            "saved_at", "save_source", "trainer", "save_play_seconds", "save_count",
            "id", "uploaded", "playable",
        }
        assert not item["name"].endswith((".gba", ".gbc", ".nds", ".zip"))
        assert item["platform"] in {"Game Boy Advance", "Game Boy Color", "Game Boy", "Nintendo DS"}

    # Worlds
    assert data["worlds"]["minecraft"] == {
        "linked": True, "username": "AliceCraft", "verified": True, "linked_at": 1700001234,
    }

    # Career
    assert data["career"]["games_total"] == 6
    assert data["career"]["games_played"] == 6
    assert data["career"]["arcade_level"] >= 2

    # Earned medals strictly from real stats + full 16-medal progress
    medal_ids = {m["id"] for m in data["medals"]}
    assert {
        "sprint-finisher", "sub-60-sprinter", "marathon-master", "battle-contender",
        "zombie-survivor", "zombie-slayer", "prestige-operator", "bo1-veteran",
        "mw3-arsenal", "halo-spartan", "battlefront-commander", "sharpshooter",
        "multi-game-regular", "handheld-trainer", "beta-pioneer", "rival-victor",
    }.issubset(medal_ids)
    assert len(data["medal_progress"]) == 16
    assert all(item["earned"] for item in data["medal_progress"])

    # 30-day activity summary shape
    assert data["activity"]["window_days"] == 30
    assert len(data["activity"]["days"]) == 30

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

    # Directory: ONLY active players (Carol has 0 matches & 0 Tetris runs so she is omitted!)
    dir_resp = env.api.get("/arcade/players")
    assert dir_resp.status_code == 200
    players = dir_resp.json()["players"]
    assert [p["username"] for p in players] == ["bob_b", "alice_dev"]
    assert players[0]["is_me"] is True
    assert players[1]["is_me"] is False
    for p in players:
        for forbidden in ("user_id", "sub", "email", "avatar_url", "venmo", "legacyUsername"):
            assert forbidden not in p

    # Resolve by Commons username (with/without @, case-insensitive) and exact/case-insensitive nickname
    for handle in ("alice_dev", "@ALICE_DEV", "Soggy Noodle", "soggy noodle"):
        peer = env.api.get(f"/arcade/players/{handle}")
        assert peer.status_code == 200, handle
        pbody = peer.json()
        assert pbody["username"] == "alice_dev"
        assert pbody["is_me"] is False
        assert pbody["vs_me"]["tetris_h2h"] == {
            "wins": 2, "losses": 5, "draws": 0, "last_played_at": "2026-12-23T08:00:00+00:00",
        }
        assert set(pbody["vs_me"]) == {"tetris_h2h", "summary", "career", "metrics"}
        # Peer privacy: handhelds, activity, handheld-trainer medal, linked_at, tetris.rivals, and room are omitted
        assert "handhelds" not in pbody
        assert "activity" not in pbody
        assert "rivals" not in pbody["tetris"]
        assert "linked_at" not in pbody["worlds"]["minecraft"]
        assert all(m["id"] != "handheld-trainer" for m in pbody["medals"])
        assert all(m["id"] != "handheld-trainer" for m in pbody["medal_progress"])

    # Loose punctuation/whitespace normalization must NOT misroute across handles
    assert env.api.get("/arcade/players/soggy_noodle").status_code == 404
    assert env.api.get("/arcade/players/SoggyNoodle").status_code == 404

    # Viewing inactive Carol (0 matches, 0 Tetris runs) returns 404 and never inserts an arcade_profiles row
    carol_resp = env.api.get("/arcade/players/carol_n")
    assert carol_resp.status_code == 404
    assert all(r["user_id"] != "carol" for r in env.db.tables["arcade_profiles"])

    # Carol viewing HER OWN profile (via /player or /players/carol_n) still succeeds with 200!
    env.active["user"] = SimpleNamespace(id="carol")
    carol_self = env.api.get("/arcade/players/carol_n")
    assert carol_self.status_code == 200
    assert carol_self.json()["is_me"] is True
    assert carol_self.json()["career"]["games_total"] == 5

    # Unknown handle returns 404
    assert env.api.get("/arcade/players/does_not_exist").status_code == 404


def test_peer_exact_key_set_privacy_contract(monkeypatch):
    """Exact-key-set guard so no private field can accidentally slip into peer responses."""
    env = _build_rich_env(monkeypatch)
    # Give Alice a recent match with a private room code to ensure room stays stripped on peer views
    env.db.tables["arcade_match_results"][0]["room"] = "private-room-99"
    env.active["user"] = SimpleNamespace(id="bob")

    resp = env.api.get("/arcade/players/alice_dev")
    assert resp.status_code == 200
    peer = resp.json()

    # Exact top-level keys allowed on peer passport (no handhelds, no activity, no user_id/email/etc.)
    assert set(peer.keys()) == {
        "name",
        "nickname",
        "real_name",
        "username",
        "is_me",
        "avatar",
        "character_url",
        "card",
        "career",
        "games",
        "recent",
        "tetris",
        "worlds",
        "medals",
        "medal_progress",
        "vs_me",
        "unavailable",
    }
    assert set(peer["card"].keys()) == {"bio", "banner", "showcase"}
    assert set(peer["career"].keys()) == {
        "arcade_level", "total_matches", "total_wins", "total_kills",
        "total_deaths", "total_seconds", "games_played", "games_total",
    }
    assert set(peer["worlds"].keys()) == {"minecraft", "has_character_service"}
    assert set(peer["worlds"]["minecraft"].keys()) == {"linked", "username", "verified"}
    assert set(peer["tetris"].keys()) == {"standings", "runs", "ranks", "totals"}
    assert "rivals" not in peer["tetris"]
    assert peer["unavailable"] == []

    # No handhelds, no activity, no room codes, no trainer/ROM strings anywhere in peer response
    assert "handhelds" not in peer
    assert "activity" not in peer
    assert peer["recent"]
    for item in peer["recent"]:
        assert "room" not in item
    assert all(m["id"] != "handheld-trainer" for m in peer["medals"])
    assert all(m["id"] != "handheld-trainer" for m in peer["medal_progress"])
    serialized = json.dumps(peer)
    assert "Pokemon Emerald" not in serialized
    assert "MAY" not in serialized
    assert "private-room-99" not in serialized
    assert "1700001234" not in serialized

    # Exact key set on GET /arcade/players directory items
    dir_resp = env.api.get("/arcade/players")
    assert dir_resp.status_code == 200
    for entry in dir_resp.json()["players"]:
        assert set(entry.keys()) == {
            "handle", "username", "name", "nickname", "real_name", "avatar",
            "character_url", "card", "games_played", "games_total",
            "total_matches", "total_wins", "total_kills",
            "minecraft_username", "sprint_best_ms", "battle_rank", "is_me",
        }


def test_passport_degrades_optional_reads_with_unavailable_and_logs(monkeypatch, caplog):
    env = _build_rich_env(monkeypatch)

    class _BrokenStore:
        def get(self, *_args, **_kwargs):
            raise RuntimeError("storage offline")

        def games(self, *_args, **_kwargs):
            raise RuntimeError("vault offline")

        client = object()

    with caplog.at_level("WARNING", logger=player_profiles.logger.name):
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
    assert "handhelds" not in passport
    assert set(passport["unavailable"]) >= {"bo1_progress", "mw3_progress", "handhelds"}
    assert all(m["id"] != "handheld-trainer" for m in passport["medal_progress"])
    assert any("handhelds" in rec.message for rec in caplog.records)
    assert any("bo1_progress" in rec.message for rec in caplog.records)


def test_main_reads_fail_instead_of_empty_profile_and_directory_never_caches_errors(monkeypatch):
    env = _build_rich_env(monkeypatch)
    state = Store(env.db)

    # 1. Failing match_totals must propagate instead of returning zero matches
    def _boom_totals(*_args, **_kwargs):
        raise RuntimeError("db down")

    monkeypatch.setattr(state, "match_totals", _boom_totals)
    with pytest.raises(RuntimeError, match="db down"):
        player_profiles.build_player_passport(state, env.web_profiles, None, "alice", viewer_user_id="alice")

    # 2. Failing standings must propagate
    state2 = Store(env.db)
    monkeypatch.setattr(state2, "standings", lambda *_a, **_kw: (_ for _ in ()).throw(RuntimeError("standings down")))
    with pytest.raises(RuntimeError, match="standings down"):
        player_profiles.build_player_passport(state2, env.web_profiles, None, "alice", viewer_user_id="alice")

    # 3. Failing player_directory must propagate AND must NOT cache an empty list
    calls = {"n": 0}
    state3 = Store(env.db)
    orig_dir = state3.player_directory

    def _flaky_dir():
        calls["n"] += 1
        if calls["n"] == 1:
            raise RuntimeError("directory down")
        return orig_dir()

    monkeypatch.setattr(state3, "player_directory", _flaky_dir)
    player_profiles.invalidate_players_cache(state3)
    with pytest.raises(RuntimeError, match="directory down"):
        player_profiles.list_arcade_players(state3, "alice")

    # Next call immediately succeeds (nothing was cached on failure)
    recovered = player_profiles.list_arcade_players(state3, "alice")
    assert calls["n"] == 2
    assert len(recovered) == 2
    assert recovered[0]["username"] == "alice_dev"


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
        "has_profile": False,
        "username": "Notch",
        "verified": True,
        "is_me": True,
    }]

    # Once Alice has an active Arcade match, has_profile becomes True
    db.tables["arcade_match_results"].append({
        "id": "m1", "user_id": "alice", "game": "halo-ce", "mode": "slayer", "result": "won", "kills": 10,
    })
    status_active = api.get("/arcade/minecraft/status").json()
    assert status_active["allowlist"][0]["has_profile"] is True



# ---------------------------------------------------------------------------
# 6. Security, Reliability & Edge-Case Hardening Tests
# ---------------------------------------------------------------------------

def test_unicode_avatar_regex_and_invisible_bio_guards(monkeypatch):
    env = _build_rich_env(monkeypatch)

    # Unicode digits (Arabic-Indic U+0661, Fullwidth U+FF11) must return 422 on both endpoints
    for bad_avatar in ("1\u0661.gif", "\u0661\u0662.gif", "1\uff12.gif", "0.gif", "1000.gif"):
        assert env.api.put("/arcade/profile/card", json={"avatar": bad_avatar}).status_code == 422
        assert env.api.put("/arcade/profile", json={"avatar": bad_avatar}).status_code == 422

    # Valid ASCII avatars succeed on both endpoints
    assert env.api.put("/arcade/profile/card", json={"avatar": "19.gif"}).status_code == 200
    assert env.api.put("/arcade/profile", json={"avatar": "999.gif"}).status_code == 200

    # Invisible letters rejected in ProfileCardUpdate.bio
    for bad_bio in ("hi\u034fthere", "\u2800blank", "tag\ufe0f", "hangul\u115f"):
        assert env.api.put("/arcade/profile/card", json={"bio": bad_bio}).status_code == 422

    # Previously stored invisible bio is scrubbed on read
    assert player_profiles.read_profile_card({"profile": {"bio": "sneaky\u034fbio"}})["bio"] == ""


def test_save_parser_hardening_bounds_validation_clamp_and_dedup():
    # Oversized base64 rejected before decode
    assert player_profiles.parse_bo1_progress({"save/progress.bin": "A" * (player_profiles.BO1_MAX_B64_LEN + 4)}) is None
    assert player_profiles.parse_mw3_progress({"save/profile.json": "A" * (player_profiles.MW3_MAX_B64_LEN + 4)}) is None

    # Invalid base64 chars rejected strictly by validate=True
    valid_mw3 = _make_mw3_files(500)["save/profile.json"]
    assert player_profiles.parse_mw3_progress({"save/profile.json": valid_mw3 + "!!!"}) is None
    valid_bo1 = _make_bo1_bin(xp=500)
    assert player_profiles.parse_bo1_progress({"save/progress.bin": valid_bo1[:10] + "!" + valid_bo1[11:]}) is None

    # MW3 version rejects bool True and float 1.0
    for bad_doc in ({"version": True, "xp": 500}, {"version": 1.0, "xp": 500}, {"version": "1", "xp": 500}):
        b64 = base64.b64encode(json.dumps(bad_doc).encode("utf-8")).decode("ascii")
        assert player_profiles.parse_mw3_progress({"save/profile.json": b64}) is None

    # BO1 prestige clamped to 0..15 and duplicate attachments deduplicated preserving order
    buf = bytearray(base64.b64decode(_make_bo1_bin(
        xp=1000,
        prestige=99,
        primary=26,        # AK47: 4=elbit (Red Dot Sight), 9=silencer (Suppressor)
        primary_top=4,
        primary_muzzle=9,
    )))
    # Also set primary_bottom and primary_trigger to duplicates (4 and 9)
    c0 = player_profiles.BO1_CLASSES
    _bo1_set_bits(buf, c0 + player_profiles.BO1_FIELDS["primary_bottom"], 8, 4)
    _bo1_set_bits(buf, c0 + player_profiles.BO1_FIELDS["primary_trigger"], 8, 9)
    rec = player_profiles.parse_bo1_progress({"save/progress.bin": base64.b64encode(bytes(buf)).decode("ascii")})
    assert rec is not None
    assert rec["prestige"] == 15
    assert rec["loadout"]["primary_attachments"] == ["Red Dot Sight", "Suppressor"]


def test_nan_inf_bool_safety_in_handhelds_and_worlds():
    db = _FakeClient()
    db.tables["arcade_profiles"].append({
        "user_id": "alice",
        "nickname": "Ada",
        "avatar": None,
        "legacy_settings": None,
        "legacy_launch_name": None,
        "settings": {
            **DEFAULTS,
            "nickname": "Ada",
            "minecraft_username": "Notch",
            "minecraft_verified": True,
            "minecraft_linked_at": float("nan"),
        },
    })
    db.tables["arcade_vault_games"].append({
        "id": 1,
        "user_id": "alice",
        "rom_sha256": "a" * 64,
        "file_name": "Pokemon Platinum.nds",
        "platform": "nds",
        "head_save_id": 10,
        "head_at": "2026-12-20T00:00:00+00:00",
        "play_ms": float("inf"),
        "last_played_at": "2026-12-20T00:00:00+00:00",
        "rom_blob": "blob",
        "rom_bytes": 1024,
    })
    db.tables["arcade_vault_saves"].append({
        "id": 10,
        "game_id": 1,
        "user_id": "alice",
        "kind": "save",
        "file_name": "plat.sav",
        "blob": "s",
        "save_count": True,
        "source": "play",
        "info": {"trainer": "DAWN", "play_seconds": float("nan")},
    })

    passport = player_profiles.build_player_passport(Store(db), None, SaveVault(db), "alice", viewer_user_id="alice")
    assert passport["worlds"]["minecraft"]["linked_at"] is None
    assert passport["handhelds"]["total_play_ms"] == 0
    assert len(passport["handhelds"]["games"]) == 1
    hh = passport["handhelds"]["games"][0]
    assert hh["play_ms"] == 0
    assert hh["save_play_seconds"] is None
    assert hh["save_count"] is None

    # Also test bool True and -inf for minecraft_linked_at
    for bad_val in (True, False, 0, -5, float("inf"), float("-inf")):
        db.tables["arcade_profiles"][0]["settings"]["minecraft_linked_at"] = bad_val
        p = player_profiles.build_player_passport(Store(db), None, None, "alice", viewer_user_id="alice")
        assert p["worlds"]["minecraft"]["linked_at"] is None


def test_arcade_name_key_symbols_and_stale_settings_nickname_ignored():
    assert player_profiles.arcade_name_key("A+B") == "ab"
    assert player_profiles.arcade_name_key("$Player^1~") == "player1"
    assert player_profiles.arcade_name_key("  Foo - Bar! = Baz  ") == "foobarbaz"

    db = _FakeClient()
    db.tables["commons_profiles"].append({"user_id": "alice", "display_name": "Alice Real", "username": "alice_dev"})
    db.tables["arcade_profiles"].append({
        "user_id": "alice",
        "nickname": None,
        "avatar": None,
        "legacy_settings": None,
        "legacy_launch_name": None,
        "settings": {**DEFAULTS, "nickname": "StaleOldNick"},
    })
    db.tables["arcade_match_results"].append({
        "id": "m1", "user_id": "alice", "game": "halo-ce", "mode": "slayer", "result": "won", "kills": 10,
    })
    players = player_profiles.list_arcade_players(Store(db), "alice")
    assert len(players) == 1
    assert players[0]["nickname"] == ""
    assert players[0]["name"] == "Alice Real"


def test_peer_privacy_strips_room_from_recent_matches():
    db = _FakeClient()
    db.tables["commons_profiles"] = [
        {"user_id": "alice", "display_name": "Alice", "username": "alice_dev"},
        {"user_id": "bob", "display_name": "Bob", "username": "bob_b"},
    ]
    db.tables["arcade_profiles"] = [
        {"user_id": "alice", "nickname": "Ada", "avatar": None, "legacy_settings": None, "legacy_launch_name": None, "settings": {**DEFAULTS, "nickname": "Ada"}},
    ]
    db.tables["arcade_match_results"] = [
        {"id": "m1", "user_id": "alice", "game": "halo-ce", "mode": "slayer", "map": "bloodgulch",
         "started_at": "2026-12-23T10:00:00+00:00", "ended_at": "2026-12-23T10:15:00+00:00",
         "result": "won", "score": 25, "kills": 15, "deaths": 4, "extras": {},
         "room": "secret-room-42", "room_players": 4, "reported_by": "player"},
    ]
    db.totals_map["alice"] = [
        {"game": "halo-ce", "mode": "slayer", "matches": 1, "won": 1, "lost": 0, "drawn": 0, "kills": 15, "deaths": 4,
         "seconds": 900, "best_score": 25, "best_kills": 15, "last_played_at": "2026-12-23T10:15:00+00:00", "bests": {}},
    ]

    state = Store(db)
    self_view = player_profiles.build_player_passport(state, None, None, "alice", viewer_user_id="alice")
    assert self_view["recent"][0]["room"] == "secret-room-42"

    peer_view = player_profiles.build_player_passport(state, None, None, "alice", viewer_user_id="bob")
    assert "room" not in peer_view["recent"][0]


def test_concurrent_settings_write_safety_and_no_redundant_profile_read():
    db = _FakeClient()
    db.tables["arcade_profiles"].append({
        "user_id": "alice",
        "nickname": "Ada",
        "avatar": "12.gif",
        "legacy_settings": None,
        "legacy_launch_name": None,
        "settings": {**DEFAULTS, "nickname": "Ada"},
    })
    state = Store(db)

    # Passing nickname skips redundant SELECT
    db.queries.clear()
    state.save_profile("alice", {**DEFAULTS, "das_ms": 133}, nickname="Ada")
    selects = [q for q in db.queries if q[0] == "arcade_profiles" and q[1] == "select"]
    assert selects == []

    # Concurrent read-modify-writes via separate Store instances on the same client preserve both patches
    barrier = threading.Barrier(2)
    errors: list[Exception] = []

    def write_card():
        try:
            s = Store(db)
            def patch_card(saved):
                time.sleep(0.03)
                return {"profile": {"bio": "No clobber", "banner": "crimson-ops", "showcase": "bo1"}}
            barrier.wait()
            s.merge_profile_settings("alice", patch_card, avatar="22.gif")
        except Exception as exc:
            errors.append(exc)

    def write_kids():
        try:
            s = Store(db)
            def patch_kids(saved):
                time.sleep(0.03)
                return {"kids": {"hidden_ids": ["bo1"], "hold_to_exit": True, "muted": True, "preset": "toddler"}}
            barrier.wait()
            s.merge_profile_settings("alice", patch_kids)
        except Exception as exc:
            errors.append(exc)

    t1 = threading.Thread(target=write_card)
    t2 = threading.Thread(target=write_kids)
    t1.start()
    t2.start()
    t1.join()
    t2.join()

    assert errors == []
    final_settings = db.tables["arcade_profiles"][0]["settings"]
    assert final_settings["profile"] == {"bio": "No clobber", "banner": "crimson-ops", "showcase": "bo1"}
    assert final_settings["kids"]["preset"] == "toddler"
    assert final_settings["nickname"] == "Ada"
    assert db.tables["arcade_profiles"][0]["avatar"] == "22.gif"


# ---------------------------------------------------------------------------
# 7. New Cross-Game Features: NDS Handhelds, Battlefront/Halo Campaigns,
#    16-Medal Progress, Multi-Game vs_me, 30-Day Activity
# ---------------------------------------------------------------------------

def test_nds_browser_played_handhelds_sorting_filtering_and_owner_vs_peer_keys():
    db = _FakeClient()
    db.tables["arcade_profiles"].append({
        "user_id": "alice", "nickname": "Ada", "avatar": None,
        "legacy_settings": None, "legacy_launch_name": None, "settings": {**DEFAULTS, "nickname": "Ada"},
    })
    db.tables["arcade_vault_games"] = [
        # Unplayed Fridge ROM: play_ms == 0 and head_save_id is None -> MUST be hidden
        {
            "id": 1, "user_id": "alice", "rom_sha256": "1" * 64, "file_name": "Unplayed Fridge.nds",
            "platform": "nds", "head_save_id": None, "head_at": None, "play_ms": 0,
            "last_played_at": None, "rom_blob": "rom-1", "rom_bytes": 1000,
        },
        # Browser-played NDS game with newer head_at (even with older last_played_at) -> sorts FIRST
        {
            "id": 2, "user_id": "alice", "rom_sha256": "2" * 64, "file_name": "Pokemon HeartGold.nds.zip",
            "platform": "nds", "head_save_id": 20, "head_at": "2026-12-24T12:00:00+00:00", "play_ms": 120_000,
            "last_played_at": "2026-12-10T00:00:00+00:00", "rom_blob": "rom-2", "rom_bytes": 2000,
        },
        # GBA game with blank save -> trainer must be skipped
        {
            "id": 3, "user_id": "alice", "rom_sha256": "3" * 64, "file_name": "Metroid Fusion.gba",
            "platform": "gba", "head_save_id": 30, "head_at": "2026-12-20T00:00:00+00:00", "play_ms": 60_000,
            "last_played_at": "2026-12-20T00:00:00+00:00", "rom_blob": None, "rom_bytes": 0,
        },
    ]
    db.tables["arcade_vault_saves"] = [
        {
            "id": 20, "game_id": 2, "user_id": "alice", "kind": "save", "file_name": "hg.sav",
            "blob": "secret-20", "save_count": 7, "source": "play", "trainer_id": 99999,
            "info": {"trainer": "ETHAN", "play_seconds": 3600},
        },
        {
            "id": 30, "game_id": 3, "user_id": "alice", "kind": "save", "file_name": "mf.sav",
            "blob": "secret-30", "save_count": 1, "source": "device",
            "info": {"blank": True, "trainer": "SHOULD_SKIP"},
        },
    ]

    vault = SaveVault(db)
    owner = player_profiles.build_player_passport(Store(db), None, vault, "alice", viewer_user_id="alice")["handhelds"]
    assert owner["total_play_ms"] == 180_000
    assert [g["name"] for g in owner["games"]] == ["Pokemon HeartGold", "Metroid Fusion"]

    hg = owner["games"][0]
    assert hg["platform"] == "Nintendo DS"
    assert hg["platform_slug"] == "nds"
    assert hg["saved_at"] == "2026-12-24T12:00:00+00:00"
    assert hg["save_source"] == "play"
    assert hg["trainer"] == "ETHAN"
    assert hg["id"] == 2 and hg["uploaded"] is True and hg["playable"] is True

    mf = owner["games"][1]
    assert mf["trainer"] is None
    assert mf["save_source"] == "device"
    assert mf["id"] == 3 and mf["uploaded"] is False and mf["playable"] is False

    # Add a saved match so Alice is an active peer; peer view MUST omit handhelds entirely
    db.totals_map["alice"] = [
        {"game": "halo-ce", "mode": "slayer", "matches": 1, "won": 1, "lost": 0, "drawn": 0,
         "kills": 10, "deaths": 2, "seconds": 300, "best_score": 10, "best_kills": 10,
         "last_played_at": "2026-12-23T10:00:00+00:00", "bests": {}},
    ]
    peer = player_profiles.build_player_passport(Store(db), None, vault, "alice", viewer_user_id="bob")
    assert "handhelds" not in peer
    assert all(m["id"] != "handheld-trainer" for m in peer["medals"])
    assert all(m["id"] != "handheld-trainer" for m in peer["medal_progress"])


def test_battlefront_18_mission_story_and_halo_10_mission_campaign_no_truncation():
    db = _FakeClient()
    db.tables["arcade_profiles"].append({
        "user_id": "alice", "nickname": "Commander", "avatar": None,
        "legacy_settings": None, "legacy_launch_name": None, "settings": {**DEFAULTS, "nickname": "Commander"},
    })
    # All 18 Battlefront story missions won + 12 non-campaign MP planets
    for idx, mid in enumerate(player_profiles.OPENBF_STORY_MISSIONS):
        db.tables["arcade_match_results"].append({
            "id": f"bf-c-{idx}", "user_id": "alice", "game": "openbf", "mode": "campaign", "map": mid,
            "started_at": "2026-12-20T00:00:00+00:00", "ended_at": "2026-12-20T00:10:00+00:00",
            "result": "won", "score": 100, "kills": 20, "deaths": 2, "extras": {},
            "room": None, "room_players": None, "reported_by": "player",
        })
    bf_mp_maps = [f"bf2_mp_{i}" for i in range(12)]
    db.bests_map[("alice", "openbf")] = [
        {"id": f"bf-bc-{i}", "user_id": "alice", "game": "openbf", "mode": "campaign", "map": mid,
         "result": "won", "score": 100, "kills": 20, "deaths": 2, "extras": {}, "ended_at": "2026-12-20T00:10:00+00:00"}
        for i, mid in enumerate(player_profiles.OPENBF_STORY_MISSIONS[:5])
    ] + [
        {"id": f"bf-mp-{i}", "user_id": "alice", "game": "openbf", "mode": "con", "map": mp,
         "result": "won", "score": 80 + i, "kills": 15, "deaths": 3, "extras": {}, "ended_at": "2026-12-21T00:10:00+00:00"}
        for i, mp in enumerate(bf_mp_maps)
    ]

    # All 10 Halo campaign missions + 12 MP maps
    for idx, mid in enumerate(player_profiles.HALO_CAMPAIGN_MISSIONS):
        db.tables["arcade_match_results"].append({
            "id": f"h-c-{idx}", "user_id": "alice", "game": "halo-ce", "mode": "campaign", "map": mid,
            "started_at": "2026-12-20T00:00:00+00:00", "ended_at": "2026-12-20T00:15:00+00:00",
            "result": "won", "score": 500, "kills": 40, "deaths": 1, "extras": {},
            "room": None, "room_players": None, "reported_by": "player",
        })
    db.bests_map[("alice", "halo-ce")] = [
        {"id": f"h-bc-{i}", "user_id": "alice", "game": "halo-ce", "mode": "campaign", "map": mid,
         "result": "won", "score": 500, "kills": 40, "deaths": 1, "extras": {}, "ended_at": "2026-12-20T00:15:00+00:00"}
        for i, mid in enumerate(player_profiles.HALO_CAMPAIGN_MISSIONS[:4])
    ] + [
        {"id": f"h-mp-{i}", "user_id": "alice", "game": "halo-ce", "mode": "slayer", "map": f"mp_map_{i}",
         "result": "won", "score": 25, "kills": 25, "deaths": 5, "extras": {}, "ended_at": "2026-12-21T00:15:00+00:00"}
        for i in range(12)
    ]

    db.totals_map["alice"] = [
        {"game": "openbf", "mode": "campaign", "matches": 18, "won": 18, "lost": 0, "drawn": 0,
         "kills": 360, "deaths": 36, "seconds": 3600, "best_score": 100, "best_kills": 20,
         "last_played_at": "2026-12-20T00:10:00+00:00", "bests": {}},
        {"game": "openbf", "mode": "con", "matches": 12, "won": 10, "lost": 2, "drawn": 0,
         "kills": 180, "deaths": 36, "seconds": 2400, "best_score": 91, "best_kills": 15,
         "last_played_at": "2026-12-21T00:10:00+00:00", "bests": {}},
        {"game": "halo-ce", "mode": "campaign", "matches": 10, "won": 10, "lost": 0, "drawn": 0,
         "kills": 400, "deaths": 10, "seconds": 3600, "best_score": 500, "best_kills": 40,
         "last_played_at": "2026-12-20T00:15:00+00:00", "bests": {}},
        {"game": "halo-ce", "mode": "slayer", "matches": 12, "won": 10, "lost": 2, "drawn": 0,
         "kills": 300, "deaths": 60, "seconds": 2400, "best_score": 25, "best_kills": 25,
         "last_played_at": "2026-12-21T00:15:00+00:00", "bests": {}},
    ]

    passport = player_profiles.build_player_passport(Store(db), None, None, "alice", viewer_user_id="alice")
    games = {g["id"]: g for g in passport["games"]}

    bf = games["openbf"]
    assert bf["campaign"] == {
        "completed": list(player_profiles.OPENBF_STORY_MISSIONS),
        "played": list(player_profiles.OPENBF_STORY_MISSIONS),
        "completed_count": 18,
        "total": 18,
        "next_id": None,
    }
    assert len(bf["map_bests"]) == 10
    assert all(entry["mode"] != "campaign" for entry in bf["map_bests"])

    halo = games["halo-ce"]
    assert halo["campaign_missions"] == list(player_profiles.HALO_CAMPAIGN_MISSIONS)
    assert len(halo["map_bests"]) == 10
    assert all(entry["mode"] != "campaign" for entry in halo["map_bests"])

    # Verify next_id semantics match openbfStory.js
    # 1. None played -> training (bf2_geo1)
    assert player_profiles._openbf_campaign_progress([])["next_id"] == "bf2_geo1"
    # 2. Skipped training and played bf2_myg1 (lost) -> bf2_myg1
    assert player_profiles._openbf_campaign_progress([
        {"game": "openbf", "mode": "campaign", "map": "bf2_myg1", "result": "lost"},
    ])["next_id"] == "bf2_myg1"
    # 3. Completed bf2_myg1 -> bf2_spa2
    assert player_profiles._openbf_campaign_progress([
        {"game": "openbf", "mode": "campaign", "map": "bf2_myg1", "result": "won"},
    ])["next_id"] == "bf2_spa2"
    # 4. Completed bf2_hot1 (last) while missing bf2_fel1 -> bf2_fel1
    rows_missing_fel1 = [
        {"game": "openbf", "mode": "campaign", "map": mid, "result": "won"}
        for mid in player_profiles.OPENBF_STORY_MISSIONS[1:]
        if mid != "bf2_fel1"
    ]
    assert player_profiles._openbf_campaign_progress(rows_missing_fel1)["next_id"] == "bf2_fel1"
    # 5. Completed all 17 non-training missions (skipped bf2_geo1) -> None
    rows_all_non_training = [
        {"game": "openbf", "mode": "campaign", "map": mid, "result": "won"}
        for mid in player_profiles.OPENBF_STORY_MISSIONS[1:]
    ]
    assert player_profiles._openbf_campaign_progress(rows_all_non_training)["next_id"] is None


def test_medal_progress_partial_and_tier_progression():
    db = _FakeClient()
    db.tables["arcade_profiles"].append({
        "user_id": "alice", "nickname": "Ada", "avatar": None,
        "legacy_settings": None, "legacy_launch_name": None, "settings": {**DEFAULTS, "nickname": "Ada"},
    })
    db.tables["arcade_standings"] = [
        {"user_id": "alice", "game": "sprint", "runs_recorded": 1, "best_time_ms": 75_000,
         "best_score": None, "best_level": None, "rank": None, "half_stars": None},
    ]
    db.totals_map["alice"] = [
        {"game": "bo1", "mode": "zclassic", "matches": 2, "won": 0, "lost": 0, "drawn": 0,
         "kills": 125, "deaths": 2, "seconds": 600, "best_score": 15000, "best_kills": 100,
         "last_played_at": "2026-12-23T10:00:00+00:00", "bests": {"round": 15}},
    ]
    passport = player_profiles.build_player_passport(Store(db), None, None, "alice", viewer_user_id="alice")
    by_id = {item["id"]: item for item in passport["medal_progress"]}
    # 15 active medals when MW3 is unplayed (MW3 Arsenal hidden until played)
    assert len(by_id) == 15
    assert "mw3-arsenal" not in by_id
    assert passport["career"]["games_total"] == 5
    for item in by_id.values():
        assert set(item) == {
            "id", "label", "game", "earned", "tier", "next_tier",
            "current", "target", "unit", "progress", "detail", "criteria",
        }
        assert 0.0 <= item["progress"] <= 1.0

    assert by_id["sprint-finisher"]["earned"] is True
    assert by_id["sprint-finisher"]["tier"] == "bronze"
    assert by_id["sub-60-sprinter"]["earned"] is False
    assert by_id["sub-60-sprinter"]["progress"] == 0.8  # 60000 / 75000

    # Round 15 -> Silver Zombie Survivor working toward Gold (Round 20)
    assert by_id["zombie-survivor"]["earned"] is True
    assert by_id["zombie-survivor"]["tier"] == "silver"
    assert by_id["zombie-survivor"]["next_tier"] == "gold"
    assert by_id["zombie-survivor"]["progress"] == 0.75

    # 125 kills -> halfway to Zombie Slayer (250)
    assert by_id["zombie-slayer"]["earned"] is False
    assert by_id["zombie-slayer"]["progress"] == 0.5

    # Earned medals list matches medal_progress exactly
    assert {m["id"] for m in passport["medals"]} == {mid for mid, item in by_id.items() if item["earned"]}


def test_rich_multi_game_vs_me_and_gated_viewer_profile_fetches():
    db = _FakeClient()
    db.tables["commons_profiles"] = [
        {"user_id": "alice", "display_name": "Alice", "username": "alice_dev"},
        {"user_id": "bob", "display_name": "Bob", "username": "bob_b"},
    ]
    db.tables["arcade_profiles"] = [
        {"user_id": "alice", "nickname": "Ada", "avatar": None, "legacy_settings": None, "legacy_launch_name": None, "settings": {**DEFAULTS, "nickname": "Ada"}},
        {"user_id": "bob", "nickname": "Bob", "avatar": None, "legacy_settings": None, "legacy_launch_name": None, "settings": {**DEFAULTS, "nickname": "Bob"}},
    ]
    db.tables["arcade_standings"] = [
        {"user_id": "alice", "game": "sprint", "runs_recorded": 5, "best_time_ms": 50_000, "best_score": None, "best_level": None, "rank": None, "half_stars": None},
        {"user_id": "alice", "game": "marathon", "runs_recorded": 2, "best_time_ms": None, "best_score": 200_000, "best_level": 12, "rank": None, "half_stars": None},
        {"user_id": "alice", "game": "battle", "runs_recorded": 4, "best_time_ms": None, "best_score": None, "best_level": None, "rank": 10, "half_stars": 2},
        {"user_id": "bob", "game": "sprint", "runs_recorded": 4, "best_time_ms": 45_000, "best_score": None, "best_level": None, "rank": None, "half_stars": None},
        {"user_id": "bob", "game": "marathon", "runs_recorded": 2, "best_time_ms": None, "best_score": 200_000, "best_level": 11, "rank": None, "half_stars": None},
        {"user_id": "bob", "game": "battle", "runs_recorded": 3, "best_time_ms": None, "best_score": None, "best_level": None, "rank": 6, "half_stars": 0},
    ]
    db.tables["arcade_head_to_head"] = [
        {"user_id": "bob", "opponent_id": "alice", "wins": 3, "losses": 1, "draws": 0, "last_played_at": "2026-12-23T08:00:00+00:00"},
    ]
    db.totals_map["alice"] = [
        {"game": "bo1", "mode": "zclassic", "matches": 2, "won": 0, "lost": 0, "drawn": 0, "kills": 200, "deaths": 2, "seconds": 900, "best_score": 20000, "best_kills": 150, "last_played_at": "2026-12-23T10:00:00+00:00", "bests": {"round": 25}},
        {"game": "halo-ce", "mode": "slayer", "matches": 4, "won": 3, "lost": 1, "drawn": 0, "kills": 40, "deaths": 20, "seconds": 900, "best_score": 25, "best_kills": 15, "last_played_at": "2026-12-23T10:00:00+00:00", "bests": {}},
        {"game": "openbf", "mode": "con", "matches": 4, "won": 2, "lost": 2, "drawn": 0, "kills": 50, "deaths": 10, "seconds": 900, "best_score": 80, "best_kills": 25, "last_played_at": "2026-12-23T10:00:00+00:00", "bests": {}},
    ]
    db.totals_map["bob"] = [
        {"game": "bo1", "mode": "zclassic", "matches": 1, "won": 0, "lost": 0, "drawn": 0, "kills": 100, "deaths": 1, "seconds": 600, "best_score": 12000, "best_kills": 100, "last_played_at": "2026-12-23T10:00:00+00:00", "bests": {"round": 18}},
        {"game": "halo-ce", "mode": "slayer", "matches": 2, "won": 2, "lost": 0, "drawn": 0, "kills": 30, "deaths": 5, "seconds": 600, "best_score": 25, "best_kills": 15, "last_played_at": "2026-12-23T10:00:00+00:00", "bests": {}},
        {"game": "openbf", "mode": "con", "matches": 2, "won": 1, "lost": 1, "drawn": 0, "kills": 20, "deaths": 10, "seconds": 600, "best_score": 60, "best_kills": 12, "last_played_at": "2026-12-23T10:00:00+00:00", "bests": {}},
    ]
    db.tables["arcade_match_results"] = [
        {"id": "hc1", "user_id": "alice", "game": "halo-ce", "mode": "campaign", "map": "a10", "result": "won", "ended_at": "2026-12-22T10:00:00+00:00"},
        {"id": "hc2", "user_id": "alice", "game": "halo-ce", "mode": "campaign", "map": "a30", "result": "won", "ended_at": "2026-12-22T10:00:00+00:00"},
        {"id": "hc3", "user_id": "bob", "game": "halo-ce", "mode": "campaign", "map": "a10", "result": "won", "ended_at": "2026-12-22T10:00:00+00:00"},
        {"id": "bf1", "user_id": "alice", "game": "openbf", "mode": "campaign", "map": "bf2_myg1", "result": "won", "ended_at": "2026-12-22T10:00:00+00:00"},
        {"id": "bf2", "user_id": "bob", "game": "openbf", "mode": "campaign", "map": "bf2_myg1", "result": "won", "ended_at": "2026-12-22T10:00:00+00:00"},
        {"id": "bf3", "user_id": "bob", "game": "openbf", "mode": "campaign", "map": "bf2_spa2", "result": "won", "ended_at": "2026-12-22T10:00:00+00:00"},
    ]

    fetched_profiles: list[tuple[str, str]] = []

    class _TrackingWebProfiles(WebProfileStore):
        def get(self, user_id: str, game: str):
            fetched_profiles.append((user_id, game))
            return super().get(user_id, game)

    wp = _TrackingWebProfiles(None)
    # Alice played BO1 MP, NOT MW3 -> Bob's MW3 IS still fetched so vs_me.career includes his MW3 progress
    wp.put("alice", "bo1", {"files": {"save/progress.bin": _make_bo1_bin(xp=5000, prestige=0, kills=200, deaths=100)}})
    wp.put("bob", "bo1", {"files": {"save/progress.bin": _make_bo1_bin(xp=12000, prestige=1, kills=300, deaths=100)}})
    wp.put("bob", "mw2", {"files": _make_mw3_files(2000)})

    passport = player_profiles.build_player_passport(Store(db), wp, None, "alice", viewer_user_id="bob")
    assert ("bob", "bo1") in fetched_profiles
    assert ("bob", "mw2") in fetched_profiles

    vs = passport["vs_me"]
    assert vs["tetris_h2h"]["wins"] == 3
    by_metric = {m["id"]: m for m in vs["metrics"]}
    assert by_metric["bo1-zm:round"]["leader"] == "them"
    assert by_metric["bo1:level"]["leader"] == "me"     # Prestige 1 > Prestige 0
    assert by_metric["bo1:kd"]["leader"] == "me"        # 3.00 > 2.00
    assert by_metric["halo-ce:campaign"]["leader"] == "them"
    assert by_metric["halo-ce:win_rate"]["leader"] == "me"
    assert by_metric["openbf:story"]["leader"] == "me"
    assert by_metric["openbf:win_rate"]["leader"] == "tie"
    assert by_metric["rstris:sprint"]["leader"] == "me"  # 45s < 50s (lower_is_better)
    assert by_metric["rstris:sprint"]["lower_is_better"] is True
    assert by_metric["rstris:marathon"]["leader"] == "tie"
    assert by_metric["rstris:battle"]["leader"] == "them"

    assert vs["summary"]["shared_games"] == 5
    assert vs["summary"]["my_leads"] == 5
    assert vs["summary"]["their_leads"] == 3
    assert vs["summary"]["ties"] == 2
    assert vs["career"]["their_games_played"] == 5
    assert vs["career"]["my_games_played"] == 6


def test_30_day_activity_summary_streaks_and_fallback():
    now = datetime.now(timezone.utc)
    today = now.date()

    def ts_iso(days_ago: int) -> str:
        d = today - timedelta(days=days_ago)
        return datetime(d.year, d.month, d.day, 15, 0, tzinfo=timezone.utc).isoformat()

    def ts_epoch(days_ago: int) -> int:
        d = today - timedelta(days=days_ago)
        return int(datetime(d.year, d.month, d.day, 16, 0, tzinfo=timezone.utc).timestamp())

    db = _FakeClient()
    db.tables["arcade_profiles"].append({
        "user_id": "alice", "nickname": "Ada", "avatar": None,
        "legacy_settings": None, "legacy_launch_name": None, "settings": {**DEFAULTS, "nickname": "Ada"},
    })
    db.totals_map["alice"] = [
        {"game": "bo1", "mode": "zclassic", "matches": 5, "won": 0, "lost": 0, "drawn": 0,
         "kills": 100, "deaths": 1, "seconds": 600, "best_score": 10000, "best_kills": 50,
         "last_played_at": ts_iso(0), "bests": {"round": 10}},
    ]
    db.tables["arcade_standings"] = [
        {"user_id": "alice", "game": "sprint", "runs_recorded": 3, "best_time_ms": 55_000,
         "best_score": None, "best_level": None, "rank": None, "half_stars": None},
    ]
    # Current 2-day streak (today + yesterday), older 3-day streak (days 10, 11, 12), plus out-of-window (day 40)
    db.tables["arcade_match_results"] = [
        {"id": "a1", "user_id": "alice", "game": "bo1", "mode": "zclassic", "map": "zombie_theater", "ended_at": ts_iso(0)},
        {"id": "a2", "user_id": "alice", "game": "bo1", "mode": "zclassic", "map": "zombie_theater", "ended_at": ts_iso(0)},
        {"id": "a3", "user_id": "alice", "game": "halo-ce", "mode": "slayer", "map": "bloodgulch", "ended_at": ts_iso(1)},
        {"id": "a4", "user_id": "alice", "game": "bo1", "mode": "tdm", "map": "mp_nuked", "ended_at": ts_iso(10)},
        {"id": "a5", "user_id": "alice", "game": "bo1", "mode": "tdm", "map": "mp_nuked", "ended_at": ts_iso(11)},
        {"id": "a6", "user_id": "alice", "game": "bo1", "mode": "tdm", "map": "mp_nuked", "ended_at": ts_iso(12)},
        {"id": "old", "user_id": "alice", "game": "bo1", "mode": "tdm", "map": "mp_nuked", "ended_at": ts_iso(40)},
    ]
    db.tables["arcade_runs"] = [
        {"id": "r1", "user_id": "alice", "game": "sprint", "started_at": ts_epoch(0), "has_record": True, "metrics": {}},
        {"id": "r2", "user_id": "alice", "game": "sprint", "started_at": ts_epoch(45), "has_record": True, "metrics": {}},
    ]

    passport = player_profiles.build_player_passport(Store(db), None, None, "alice", viewer_user_id="alice")
    act = passport["activity"]
    assert act["window_days"] == 30
    assert len(act["days"]) == 30
    assert act["days"][0]["date"] < act["days"][-1]["date"]
    assert act["days"][-1]["date"] == today.isoformat()
    assert act["days"][-1]["count"] == 3
    assert act["days"][-1]["top_game"] == "bo1-zm"
    assert act["total_sessions"] == 7
    assert act["active_days"] == 5
    assert act["current_streak_days"] == 2
    assert act["longest_streak_days"] == 3
    # Zero-count days omit top_game
    empty_days = [d for d in act["days"] if d["count"] == 0]
    assert empty_days and all("top_game" not in d for d in empty_days)


# ---------------------------------------------------------------------------
# 8. Performance Optimizations: Gating, Fast-Path, Pagination, Caching, Lock
# ---------------------------------------------------------------------------

def test_passport_query_gating_and_resolve_fast_path():
    db = _FakeClient()
    db.tables["commons_profiles"] = [
        {"user_id": "alice", "display_name": "Alice", "username": "alice_dev"},
    ]
    db.tables["arcade_profiles"] = [
        {"user_id": "alice", "nickname": "FastNick", "avatar": None, "legacy_settings": None, "legacy_launch_name": None,
         "settings": {**DEFAULTS, "nickname": "FastNick"}},
    ]
    db.tables["arcade_standings"] = [
        {"user_id": "alice", "game": "sprint", "runs_recorded": 1, "best_time_ms": 59_000,
         "best_score": None, "best_level": None, "rank": None, "half_stars": None},
    ]
    # Alice has NO shooter totals -> should skip display_name, match_bests, matches(), and non-sprint leaderboards!
    state = Store(db)
    passport = player_profiles.build_player_passport(state, None, None, "alice", viewer_user_id="alice")
    assert passport["name"] == "FastNick"

    rpc_names = [name for name, _ in db.rpc_calls]
    assert "arcade_own_name" not in rpc_names
    assert "arcade_match_bests" not in rpc_names
    lb_games = [params["p_game"] for name, params in db.rpc_calls if name == "arcade_leaderboard"]
    assert lb_games == ["sprint"]
    assert all(q[0] != "arcade_match_results" for q in db.queries)

    # resolve_player_handle fast-path: direct username lookup hits indexed eq without calling arcade_members
    db.queries.clear()
    db.rpc_calls.clear()
    assert player_profiles.resolve_player_handle(state, "@ALICE_DEV") == "alice"
    assert db.rpc_calls == []
    assert len(db.queries) == 1
    assert db.queries[0][0] == "commons_profiles"


def test_list_arcade_players_uses_database_rpc_and_cache_invalidation():
    db = _FakeClient()
    db.tables["commons_profiles"] = [
        {"user_id": "alice", "display_name": "Alice", "username": "alice_dev"},
        {"user_id": "bob", "display_name": "Bob", "username": "bob_inactive"},
    ]
    db.tables["arcade_profiles"] = [
        {"user_id": "alice", "nickname": "Ada", "avatar": "1.gif", "legacy_settings": None, "legacy_launch_name": None,
         "settings": {**DEFAULTS, "nickname": "Ada"}},
    ]
    # 1,250 match rows aggregated inside arcade_player_directory RPC (0 raw match table queries in Python!)
    db.tables["arcade_match_results"] = [
        {"id": f"m{i:04d}", "user_id": "alice", "game": "halo-ce", "mode": "slayer", "result": "won", "kills": 1}
        for i in range(1250)
    ]

    state = Store(db)
    first = player_profiles.list_arcade_players(state, "alice")
    assert [p["username"] for p in first] == ["alice_dev"]
    assert first[0]["total_matches"] == 1250
    assert first[0]["total_wins"] == 1250
    assert first[0]["total_kills"] == 1250
    assert first[0]["games_total"] == 5

    assert [name for name, _ in db.rpc_calls] == ["arcade_player_directory"]
    assert all(q[0] != "arcade_match_results" for q in db.queries)

    # Second call hits 30s cache (0 new RPCs!)
    db.rpc_calls.clear()
    second = player_profiles.list_arcade_players(Store(db), "alice")
    assert second[0]["total_matches"] == 1250
    assert db.rpc_calls == []

    # Updating profile card invalidates cache immediately
    player_profiles.update_profile_card(state, "alice", player_profiles.ProfileCardUpdate(bio="Updated bio"))
    db.rpc_calls.clear()
    third = player_profiles.list_arcade_players(Store(db), "alice")
    assert third[0]["card"]["bio"] == "Updated bio"
    assert [name for name, _ in db.rpc_calls] == ["arcade_player_directory"]


def test_parsed_progress_cache_by_rev_and_store_isolation():
    parse_calls = 0

    def counting_mw3_parser(files):
        nonlocal parse_calls
        parse_calls += 1
        return player_profiles.parse_mw3_progress(files)

    store_a = WebProfileStore(None)
    store_b = WebProfileStore(None)
    store_a.put("alice", "mw2", {"files": _make_mw3_files(500)})
    store_b.put("alice", "mw2", {"files": _make_mw3_files(900)})

    # Same store + same rev hits 60s parsed-summary cache without re-parsing
    r1 = player_profiles._safe_parsed_progress(store_a, "alice", "mw2", counting_mw3_parser)
    r2 = player_profiles._safe_parsed_progress(store_a, "alice", "mw2", counting_mw3_parser)
    assert r1 is not None and r1["xp"] == 500
    assert r2 is not None and r2["xp"] == 500
    assert parse_calls == 1

    # Different WebProfileStore instance never cross-contaminates even with same (user_id, game, rev)
    rb = player_profiles._safe_parsed_progress(store_b, "alice", "mw2", counting_mw3_parser)
    assert rb is not None and rb["xp"] == 900
    assert parse_calls == 2

    # put() increments rev so the cache automatically misses and re-parses the new save
    store_a.put("alice", "mw2", {"files": _make_mw3_files(4000)})
    r3 = player_profiles._safe_parsed_progress(store_a, "alice", "mw2", counting_mw3_parser)
    assert r3 is not None and r3["xp"] == 4000
    assert parse_calls == 3


# ---------------------------------------------------------------------------
# 9. Regression Tests for Bug-Hunt Pass (Items 2, 4, 5, 8, 10, 11, 12, 14, 20)
# ---------------------------------------------------------------------------

def test_resolve_handle_does_not_misroute_similar_usernames():
    db = _FakeClient()
    db.tables["commons_profiles"] = [
        {"user_id": "u1", "display_name": "Foo Dash", "username": "foo-bar"},
    ]
    state = Store(db)
    assert player_profiles.resolve_player_handle(state, "foo-bar") == "u1"
    assert player_profiles.resolve_player_handle(state, "foo_bar") is None
    assert player_profiles.resolve_player_handle(state, "foobar") is None


def test_map_bests_sorted_best_first_and_deduplicated_per_map():
    db = _FakeClient()
    db.tables["arcade_profiles"].append({
        "user_id": "alice", "nickname": "Ada", "avatar": None,
        "legacy_settings": None, "legacy_launch_name": None, "settings": {**DEFAULTS, "nickname": "Ada"},
    })
    db.totals_map["alice"] = [
        {"game": "bo1", "mode": "zclassic", "matches": 2, "won": 0, "lost": 0, "drawn": 0,
         "kills": 500, "deaths": 2, "seconds": 1800, "best_score": 50000, "best_kills": 450,
         "last_played_at": "2026-12-23T10:00:00+00:00", "bests": {"round": 28}},
        {"game": "bo1", "mode": "tdm", "matches": 2, "won": 2, "lost": 0, "drawn": 0,
         "kills": 40, "deaths": 10, "seconds": 600, "best_score": 2500, "best_kills": 25,
         "last_played_at": "2026-12-23T10:00:00+00:00", "bests": {}},
    ]
    # Returned alphabetically like Postgres DISTINCT ON (mode, map):
    # zombie_cosmodrome (R3) comes BEFORE zombie_theater (R28), and mp_nuked appears in both dom and tdm!
    db.bests_map[("alice", "bo1")] = [
        {"id": "zm-low", "game": "bo1", "mode": "zclassic", "map": "zombie_cosmodrome",
         "result": None, "score": 3000, "kills": 30, "deaths": 1, "extras": {"round": 3},
         "ended_at": "2026-12-21T10:00:00+00:00"},
        {"id": "zm-high", "game": "bo1", "mode": "zclassic", "map": "zombie_theater",
         "result": None, "score": 50000, "kills": 450, "deaths": 1, "extras": {"round": 28},
         "ended_at": "2026-12-23T10:00:00+00:00"},
        {"id": "mp-dom", "game": "bo1", "mode": "dom", "map": "mp_nuked",
         "result": "won", "score": 1200, "kills": 12, "deaths": 6, "extras": {},
         "ended_at": "2026-12-22T10:00:00+00:00"},
        {"id": "mp-tdm", "game": "bo1", "mode": "tdm", "map": "mp_nuked",
         "result": "won", "score": 2500, "kills": 25, "deaths": 4, "extras": {},
         "ended_at": "2026-12-23T10:00:00+00:00"},
    ]

    passport = player_profiles.build_player_passport(Store(db), None, None, "alice", viewer_user_id="alice")
    games = {g["id"]: g for g in passport["games"]}

    zm_maps = games["bo1-zm"]["map_bests"]
    assert [m["map"] for m in zm_maps] == ["zombie_theater", "zombie_cosmodrome"]
    assert zm_maps[0]["round"] == 28

    mp_maps = games["bo1"]["map_bests"]
    assert len(mp_maps) == 1
    assert mp_maps[0]["map"] == "mp_nuked"
    assert mp_maps[0]["score"] == 2500
    assert mp_maps[0]["kills"] == 25


def test_bo1_totals_reconciled_across_dossier_career_and_veteran_medal():
    # Case A: 1 saved match + progress.bin with 50W/30L/2T, 900K/600D, level 8
    db = _FakeClient()
    db.tables["arcade_profiles"].append({
        "user_id": "alice", "nickname": "Ada", "avatar": None,
        "legacy_settings": None, "legacy_launch_name": None, "settings": {**DEFAULTS, "nickname": "Ada"},
    })
    db.totals_map["alice"] = [
        {"game": "bo1", "mode": "tdm", "matches": 1, "won": 1, "lost": 0, "drawn": 0,
         "kills": 15, "deaths": 10, "seconds": 600, "best_score": 1500, "best_kills": 15,
         "last_played_at": "2026-12-23T10:00:00+00:00", "bests": {}},
    ]
    wp = WebProfileStore(None)
    wp.put("alice", "bo1", {"files": {"save/progress.bin": _make_bo1_bin(
        xp=12000, prestige=0, kills=900, deaths=600, wins=50, losses=30, ties=2,
    )}})
    p_a = player_profiles.build_player_passport(Store(db), wp, None, "alice", viewer_user_id="alice")
    bo1_a = next(g for g in p_a["games"] if g["id"] == "bo1")
    assert (bo1_a["matches"], bo1_a["won"], bo1_a["lost"], bo1_a["drawn"]) == (82, 50, 30, 2)
    assert (bo1_a["kills"], bo1_a["deaths"]) == (900, 600)
    assert p_a["career"]["total_matches"] == 82
    assert p_a["career"]["total_kills"] == 900
    assert "bo1-veteran" in {m["id"] for m in p_a["medals"]}

    # Case B: 3 saved matches (45K/15D) + fresh progress.bin (0K/0D) keeps 45K/15D
    db_b = _FakeClient()
    db_b.tables["arcade_profiles"].append({
        "user_id": "alice", "nickname": "Ada", "avatar": None,
        "legacy_settings": None, "legacy_launch_name": None, "settings": {**DEFAULTS, "nickname": "Ada"},
    })
    db_b.totals_map["alice"] = [
        {"game": "bo1", "mode": "tdm", "matches": 3, "won": 2, "lost": 1, "drawn": 0,
         "kills": 45, "deaths": 15, "seconds": 900, "best_score": 2000, "best_kills": 20,
         "last_played_at": "2026-12-23T10:00:00+00:00", "bests": {}},
    ]
    wp_b = WebProfileStore(None)
    wp_b.put("alice", "bo1", {"files": {"save/progress.bin": _make_bo1_bin(xp=500, prestige=0, kills=0, deaths=0)}})
    p_b = player_profiles.build_player_passport(Store(db_b), wp_b, None, "alice", viewer_user_id="alice")
    bo1_b = next(g for g in p_b["games"] if g["id"] == "bo1")
    assert (bo1_b["matches"], bo1_b["kills"], bo1_b["deaths"]) == (3, 45, 15)

    # Case C: Prestige 1 Level 1 with 0 saved matches still earns bo1-veteran AND does NOT drop Arcade Career Level vs Prestige 0 Lv 50 (#11)
    db_c = _FakeClient()
    db_c.tables["arcade_profiles"].append({
        "user_id": "alice", "nickname": "Ada", "avatar": None,
        "legacy_settings": None, "legacy_launch_name": None, "settings": {**DEFAULTS, "nickname": "Ada"},
    })
    wp_p0 = WebProfileStore(None)
    wp_p0.put("alice", "bo1", {"files": {"save/progress.bin": _make_bo1_bin(xp=player_profiles.BO1_PRESTIGE_XP, prestige=0)}})
    p_lv50 = player_profiles.build_player_passport(Store(db_c), wp_p0, None, "alice", viewer_user_id="alice")
    wp_c = WebProfileStore(None)
    wp_c.put("alice", "bo1", {"files": {"save/progress.bin": _make_bo1_bin(xp=0, prestige=1)}})
    p_c = player_profiles.build_player_passport(Store(db_c), wp_c, None, "alice", viewer_user_id="alice")
    assert "bo1-veteran" in {m["id"] for m in p_c["medals"]}
    assert p_c["career"]["arcade_level"] >= p_lv50["career"]["arcade_level"]
    assert p_c["career"]["arcade_level"] > 50


def test_tetris_all_time_totals_and_rival_victor_beyond_limits():
    db = _FakeClient()
    db.tables["arcade_profiles"].append({
        "user_id": "alice", "nickname": "Ada", "avatar": None,
        "legacy_settings": None, "legacy_launch_name": None, "settings": {**DEFAULTS, "nickname": "Ada"},
    })
    db.tables["arcade_standings"] = [
        {"user_id": "alice", "game": "sprint", "runs_recorded": 30, "best_time_ms": 58_000,
         "best_score": None, "best_level": None, "rank": None, "half_stars": None},
    ]
    # 35 finished runs: oldest run (outside 30-run display slice) holds career max_combo=15
    for idx in range(35):
        db.tables["arcade_runs"].append({
            "id": f"r-{idx:02d}",
            "user_id": "alice",
            "game": "sprint",
            "started_at": f"2026-12-01T00:{idx:02d}:00+00:00",
            "has_record": True,
            "metrics": {"lines": 40, "four_line_clears": 4, "max_combo": 15 if idx == 0 else 2},
        })
    # 9 rivals: the 8 most recent have 0 wins (shown in display slice), while the 9th oldest has 10 wins!
    db.rivals_map["alice"] = [
        {"user_id": f"opp-{i}", "name": f"Opp {i}", "avatar": None, "wins": 0, "losses": 1, "draws": 0,
         "last_played_at": f"2026-12-20T00:{10 - i:02d}:00+00:00", "real_name": f"Opp {i}", "username": f"opp_{i}"}
        for i in range(8)
    ]
    for i in range(8):
        db.tables["arcade_head_to_head"].append({
            "user_id": "alice", "opponent_id": f"opp-{i}", "wins": 0, "losses": 1, "draws": 0,
            "last_played_at": f"2026-12-20T00:{10 - i:02d}:00+00:00",
        })
    db.tables["arcade_head_to_head"].append({
        "user_id": "alice", "opponent_id": "opp-old", "wins": 10, "losses": 0, "draws": 0,
        "last_played_at": "2026-11-01T00:00:00+00:00",
    })

    passport = player_profiles.build_player_passport(Store(db), None, None, "alice", viewer_user_id="alice")
    # True all-time totals across all 35 runs (not capped at 30) and max(standings=30, recorded=35) == 35
    assert passport["tetris"]["totals"] == {
        "runs": 35,
        "lines": 1400,
        "four_line_clears": 140,
        "max_combo": 15,
    }
    rival_medal = next(m for m in passport["medal_progress"] if m["id"] == "rival-victor")
    assert rival_medal["earned"] is True
    assert rival_medal["tier"] == "gold"
    assert rival_medal["current"] == 10


def test_inactive_peer_never_downloads_private_web_profiles():
    db = _FakeClient()
    db.tables["commons_profiles"] = [
        {"user_id": "carol", "display_name": "Carol Quiet", "username": "carol_n"},
        {"user_id": "bob", "display_name": "Bob", "username": "bob_b"},
    ]
    downloaded: list[tuple[str, str]] = []

    class _SpyWebProfiles(WebProfileStore):
        def get(self, user_id: str, game: str):
            downloaded.append((user_id, game))
            return super().get(user_id, game)

    wp = _SpyWebProfiles(None)
    wp.put("carol", "bo1", {"files": {"save/progress.bin": _make_bo1_bin(xp=5000)}})

    with pytest.raises(player_profiles.PlayerInactive):
        player_profiles.build_player_passport(Store(db), wp, None, "carol", viewer_user_id="bob")
    assert downloaded == []
