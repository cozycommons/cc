"""Tests for WebProfileStore BO1 ranked isolation, plausibility validation, and daily backup restore."""
from __future__ import annotations

import base64
import hashlib
import struct
import zlib

from types import SimpleNamespace

from gotrue.errors import AuthApiError
import pytest
from fastapi.testclient import TestClient

from arcade import bo1_profile
from arcade.routes import store
from arcade.web_profiles import (
    DAY_SECONDS,
    ProfileConflict,
    WebProfileStore,
    issue_launch_ticket,
    issue_profile_token,
    verify_profile_token,
)
from tests.jwt_helpers import JwtTestIssuer
from tests.test_arcade_web_shares import API, PLAYER, _make_app


def _set_bits(buf: bytearray, bit: int, width: int, value: int) -> None:
    for i in range(width):
        at = bo1_profile.BO1_DATA_BIT + bit + i
        if (value >> i) & 1:
            buf[at >> 3] |= 1 << (at & 7)
        else:
            buf[at >> 3] &= ~(1 << (at & 7))


def _make_bo1_bytes(
    *,
    version: int = bo1_profile.BO1_VERSION,
    size: int = bo1_profile.BO1_SIZE,
    xp: int = 0,
    prestige: int = 0,
    points: int = 0,
    spent: int = 0,
    kills: int = 0,
    deaths: int = 0,
    wins: int = 0,
    losses: int = 0,
    ties: int = 0,
    completed: int = 0,
) -> bytes:
    buf = bytearray(size)
    if size >= 8:
        struct.pack_into(">I", buf, 4, version)
    if size == bo1_profile.BO1_SIZE:
        _set_bits(buf, bo1_profile.BO1_XP, 32, xp)
        _set_bits(buf, bo1_profile.BO1_PRESTIGE, 32, prestige)
        _set_bits(buf, bo1_profile.BO1_POINTS, 32, points)
        _set_bits(buf, bo1_profile.BO1_SPENT, 32, spent)
        _set_bits(buf, bo1_profile.BO1_KILLS, 32, kills)
        _set_bits(buf, bo1_profile.BO1_DEATHS, 32, deaths)
        _set_bits(buf, bo1_profile.BO1_WINS, 32, wins)
        _set_bits(buf, bo1_profile.BO1_LOSSES, 32, losses)
        _set_bits(buf, bo1_profile.BO1_TIES, 32, ties)
        _set_bits(buf, bo1_profile.BO1_COMPLETED, 32, completed)
    return bytes(buf)


def _b64(raw: bytes) -> str:
    return base64.b64encode(raw).decode("ascii")


def test_bo1_ranked_slot_is_isolated_from_combat_training(monkeypatch):
    env = _make_app(monkeypatch, origin=PLAYER)
    env.app.state.arcade_web_profiles = WebProfileStore(env.client)
    api = TestClient(env.app, base_url=API)

    ct_headers = {"x-profile-token": issue_profile_token("alice", "bo1")["token"]}
    ranked_headers = {"x-profile-token": issue_profile_token("alice", "bo1-ranked")["token"]}

    ct_save = _make_bo1_bytes(xp=1500, wins=3, completed=3)
    ranked_save = _make_bo1_bytes(xp=9000, prestige=2, wins=40, completed=50)

    # Cross-slot tokens are rejected with 401.
    assert api.get("/arcade/bo1/profile/ranked", headers=ct_headers).status_code == 401
    assert api.put("/arcade/bo1/profile/ranked", headers=ct_headers, json={"base_rev": 0, "files": {"save/progress.bin": _b64(ranked_save)}}).status_code == 401
    assert api.get("/arcade/bo1/profile", headers=ranked_headers).status_code == 401
    assert api.put("/arcade/bo1/profile", headers=ranked_headers, json={"base_rev": 0, "files": {"save/progress.bin": _b64(ct_save)}}).status_code == 401

    # Upload ranked save, then overwrite combat training with a full files map — ranked stays intact.
    r_put = api.put("/arcade/bo1/profile/ranked", headers=ranked_headers, json={"base_rev": 0, "files": {"save/progress.bin": _b64(ranked_save)}})
    assert r_put.status_code == 200 and r_put.json()["rev"] == 1

    ct_put = api.put("/arcade/bo1/profile", headers=ct_headers, json={"base_rev": 0, "files": {"save/progress.bin": _b64(ct_save)}})
    assert ct_put.status_code == 200 and ct_put.json()["rev"] == 1

    ct_v2 = _make_bo1_bytes(xp=2500, wins=4, completed=4)
    assert api.put("/arcade/bo1/profile", headers=ct_headers, json={"base_rev": 1, "files": {"save/progress.bin": _b64(ct_v2)}}).status_code == 200

    assert api.get("/arcade/bo1/profile/ranked", headers=ranked_headers).json()["files"] == {"save/progress.bin": _b64(ranked_save)}
    assert api.get("/arcade/bo1/profile", headers=ct_headers).json()["files"] == {"save/progress.bin": _b64(ct_v2)}


def test_bo1_profile_plausibility_size_version_checksum_bounds_and_progression():
    store = WebProfileStore(client=None)

    # Rejects wrong size, blank/version-0, wrong version, and out-of-bounds counters.
    for bad in (
        _make_bo1_bytes(size=1024),
        bytes(bo1_profile.BO1_SIZE),
        _make_bo1_bytes(version=99),
        _make_bo1_bytes(prestige=16),
        _make_bo1_bytes(xp=bo1_profile.BO1_MAX_XP + 1),
        _make_bo1_bytes(points=bo1_profile.BO1_MAX_POINTS + 1),
        _make_bo1_bytes(kills=bo1_profile.BO1_MAX_STAT + 1),
    ):
        with pytest.raises(ValueError):
            store.put("alice", "bo1", {"base_rev": 0, "files": {"save/progress.bin": _b64(bad)}})

    # Checksum validation (SHA-256 and crc32:)
    first = _make_bo1_bytes(xp=5000, wins=4, losses=3, ties=1, completed=8, points=1200)
    good_sha = hashlib.sha256(first).hexdigest()
    good_crc = f"crc32:{zlib.crc32(first) & 0xFFFFFFFF:08x}"

    with pytest.raises(ValueError, match="Checksum mismatch"):
        store.put("alice", "bo1", {
            "base_rev": 0,
            "files": {"save/progress.bin": _b64(first)},
            "checksums": {"save/progress.bin": "0" * 64},
        })
    with pytest.raises(ValueError, match="Checksum mismatch"):
        store.put("alice", "bo1", {
            "base_rev": 0,
            "files": {"save/progress.bin": _b64(first)},
            "checksums": {"save/progress.bin": "crc32:deadbeef"},
        })

    saved = store.put("alice", "bo1", {
        "base_rev": 0,
        "files": {"save/progress.bin": _b64(first)},
        "checksums": {"save/progress.bin": good_sha},
    })
    assert saved["rev"] == 1

    # Single loss removal (match start -> win) and XP increase with crc32 checksum succeeds.
    second = _make_bo1_bytes(xp=6000, wins=5, losses=2, ties=1, completed=9, points=2000)
    saved2 = store.put("alice", "bo1", {
        "base_rev": 1,
        "files": {"save/progress.bin": _b64(second)},
        "checksums": {"save/progress.bin": f"crc32:{zlib.crc32(second) & 0xFFFFFFFF:08x}"},
    })
    assert saved2["rev"] == 2
    assert good_crc.startswith("crc32:")

    # Regressions are rejected on same rev.
    for regressed in (
        _make_bo1_bytes(xp=5500, wins=5, losses=2, ties=1, completed=9),  # XP drop
        _make_bo1_bytes(xp=6000, wins=4, losses=2, ties=1, completed=9),  # wins drop
        _make_bo1_bytes(xp=6000, wins=5, losses=0, ties=1, completed=9),  # >1 loss drop
        _make_bo1_bytes(xp=0, prestige=1, wins=5, losses=2, ties=1, completed=9),  # prestige before level 50
    ):
        with pytest.raises(ValueError):
            store.put("alice", "bo1", {"base_rev": 2, "files": {"save/progress.bin": _b64(regressed)}})

    # Stale base_rev still reports ProfileConflict (409) instead of ValueError (400).
    with pytest.raises(ProfileConflict):
        store.put("alice", "bo1", {"base_rev": 1, "files": {"save/progress.bin": _b64(first)}})

    # Valid prestige at level 50 -> prestige + 1, xp = 0 succeeds.
    at_50 = _make_bo1_bytes(xp=bo1_profile.BO1_LEVEL_50_XP, wins=5, losses=2, ties=1, completed=10)
    assert store.put("alice", "bo1", {"base_rev": 2, "files": {"save/progress.bin": _b64(at_50)}})["rev"] == 3
    # Non-zero XP on prestige is rejected.
    with pytest.raises(ValueError, match="prestige"):
        store.put("alice", "bo1", {
            "base_rev": 3,
            "files": {"save/progress.bin": _b64(_make_bo1_bytes(xp=100, prestige=1, wins=5, losses=2, ties=1, completed=10))},
        })
    prestiged = _make_bo1_bytes(xp=0, prestige=1, wins=5, losses=2, ties=1, completed=10)
    assert store.put("alice", "bo1", {"base_rev": 3, "files": {"save/progress.bin": _b64(prestiged)}})["rev"] == 4


def test_bo1_daily_backup_list_and_restore_routes(monkeypatch):
    now = [1_700_000_000]
    monkeypatch.setattr("arcade.web_profiles.time.time", lambda: now[0])
    env = _make_app(monkeypatch, origin=PLAYER)
    env.app.dependency_overrides[store] = lambda: SimpleNamespace(display_name=lambda _uid: "Mason")
    profiles = WebProfileStore(env.client)
    env.app.state.arcade_web_profiles = profiles
    api = TestClient(env.app, base_url=API)

    day1_save = _make_bo1_bytes(xp=bo1_profile.BO1_LEVEL_50_XP, prestige=0, wins=30, completed=40, points=15000)
    day2_save = _make_bo1_bytes(xp=0, prestige=1, wins=30, completed=40, points=0)
    day3_save = _make_bo1_bytes(xp=1200, prestige=1, wins=31, completed=41, points=500)

    # Day 1 save (no earlier backup yet).
    assert api.put("/arcade/web-profiles/bo1", json={"base_rev": 0, "files": {"save/progress.bin": _b64(day1_save)}}).status_code == 200
    assert api.get("/arcade/web-profiles/bo1/backups").json() == {"game": "bo1", "backups": []}

    # Day 2 prestige saves Day 1 into daily backup slot.
    now[0] += DAY_SECONDS
    assert api.put("/arcade/web-profiles/bo1", json={"base_rev": 1, "files": {"save/progress.bin": _b64(day2_save)}}).status_code == 200

    # Day 3 progress saves Day 2 into the next daily backup slot.
    now[0] += DAY_SECONDS
    assert api.put("/arcade/web-profiles/bo1", json={"base_rev": 2, "files": {"save/progress.bin": _b64(day3_save)}}).status_code == 200

    listed = api.get("/arcade/web-profiles/bo1/backups")
    assert listed.status_code == 200
    backups = listed.json()["backups"]
    assert len(backups) == 2
    # Newest first: Day 2 (Prestige 1, Level 1), then Day 1 (Prestige 0, Level 50).
    assert backups[0]["summary"] == {"level": 1, "prestige": 1, "xp": 0, "points": 0}
    assert backups[1]["summary"] == {"level": 50, "prestige": 0, "xp": bo1_profile.BO1_LEVEL_50_XP, "points": 15000}

    day1_slot = backups[1]["slot"]
    # Bad slots and missing slots fail cleanly.
    assert api.post("/arcade/web-profiles/bo1/backups/unreadable/restore", json={}).status_code == 400
    assert api.post("/arcade/web-profiles/bo1/backups/99/restore", json={}).status_code == 400
    missing_slot = str((int(day1_slot) + 5) % 14)
    assert api.post(f"/arcade/web-profiles/bo1/backups/{missing_slot}/restore", json={}).status_code == 404

    # Stale base_rev returns 409 Conflict.
    assert api.post(f"/arcade/web-profiles/bo1/backups/{day1_slot}/restore", json={"base_rev": 1}).status_code == 409

    # Restoring Day 1 succeeds even though prestige/wins roll back, and bumps rev to 4.
    restored = api.post(f"/arcade/web-profiles/bo1/backups/{day1_slot}/restore", json={"base_rev": 3})
    assert restored.status_code == 200
    assert restored.json()["rev"] == 4
    assert restored.json()["restored_slot"] == day1_slot
    current = api.get("/arcade/web-profiles/bo1").json()
    assert current["rev"] == 4
    assert current["files"] == {"save/progress.bin": _b64(day1_save)}


def test_web_profile_token_allows_live_test_accounts_and_rejects_revoked_anon_and_cli(monkeypatch):
    issuer = JwtTestIssuer()
    tester_id = "44444444-4444-4444-8444-444444444444"
    anon_id = "55555555-5555-4555-8555-555555555555"
    tester_email = "sleepy-otter@testers.cozycommons.invalid"
    live_users = {
        tester_id: SimpleNamespace(
            id=tester_id,
            email=tester_email,
            is_anonymous=False,
            app_metadata={"commons_test_account": True},
        ),
        anon_id: SimpleNamespace(
            id=anon_id,
            email=None,
            is_anonymous=True,
            app_metadata={},
        ),
    }
    revoked: set[str] = set()
    token_to_uid: dict[str, str] = {}

    def fake_get_user(token: str):
        uid = token_to_uid.get(token)
        if not uid or uid in revoked:
            raise AuthApiError("session not found", 401, None)
        return SimpleNamespace(user=live_users[uid])

    env = _make_app(monkeypatch, origin=PLAYER)
    env.app.state.supabase_jwt = issuer.verifier()
    env.app.state.mcp_supabase = SimpleNamespace(auth=SimpleNamespace(get_user=fake_get_user))
    env.app.state.arcade_web_profiles = WebProfileStore(env.client)
    env.app.dependency_overrides[store] = lambda: SimpleNamespace(display_name=lambda _uid: "Sleepy Otter")
    api = TestClient(env.app, base_url=API)

    tester_headers = issuer.auth_header(
        tester_id,
        email=tester_email,
        app_metadata={"commons_test_account": True},
    )
    token_to_uid[tester_headers["Authorization"][7:]] = tester_id

    minted = api.post("/arcade/web-profiles/bo1-ranked/token", headers=tester_headers)
    assert minted.status_code == 200, minted.text
    assert minted.headers["cache-control"] == "no-store"
    tok = minted.json()["token"]
    assert tok.startswith("wp.")
    claims = verify_profile_token(tok, expected_game="bo1-ranked")
    assert claims is not None and claims["user_id"] == tester_id
    assert api.get("/arcade/bo1/profile/ranked", headers={"x-profile-token": tok}).status_code == 200

    # Revoked test account session is rejected immediately with 401.
    revoked.add(tester_id)
    assert api.post("/arcade/web-profiles/bo1-ranked/token", headers=tester_headers).status_code == 401

    # Anonymous users (both local JWT and live auth user) are rejected with 403.
    anon_jwt_headers = issuer.auth_header(anon_id, is_anonymous=True)
    token_to_uid[anon_jwt_headers["Authorization"][7:]] = anon_id
    assert api.post("/arcade/web-profiles/bo1-ranked/token", headers=anon_jwt_headers).status_code == 403

    anon_live_headers = issuer.auth_header(anon_id, is_anonymous=False)
    token_to_uid[anon_live_headers["Authorization"][7:]] = anon_id
    assert api.post("/arcade/web-profiles/bo1-ranked/token", headers=anon_live_headers).status_code == 403

    # CLI tokens are rejected with 401.
    assert api.post(
        "/arcade/web-profiles/bo1-ranked/token",
        headers={"Authorization": "Bearer czc_notallowed"},
    ).status_code == 401


def test_member_web_launch_profile_requires_matching_user(monkeypatch):
    env = _make_app(monkeypatch, origin=PLAYER)
    env.app.state.arcade_web_profiles = WebProfileStore(env.client)
    player = TestClient(env.app, base_url=PLAYER)

    alice_ticket = issue_launch_ticket("alice", "halo-ce", env.digest)["ticket"]
    alice_headers = {"x-profile-token": issue_profile_token("alice", "halo-ce", display_name="Alice")["token"]}
    bob_headers = {"x-profile-token": issue_profile_token("bob", "halo-ce", display_name="Bob")["token"]}

    save_b64 = _b64(b"alice-save")

    # Same-user GET and PUT succeed.
    initial = player.get(f"/arcade/w/{alice_ticket}/profile", headers=alice_headers)
    assert initial.status_code == 200
    assert initial.json()["synced"] is False
    assert initial.json()["user_id"] == "alice"

    saved = player.put(
        f"/arcade/w/{alice_ticket}/profile",
        headers=alice_headers,
        json={"base_rev": 0, "files": {"save/u/profile/savegame.bin": save_b64}},
    )
    assert saved.status_code == 200
    assert saved.json()["rev"] == 1

    fetched = player.get(f"/arcade/w/{alice_ticket}/profile", headers=alice_headers)
    assert fetched.status_code == 200
    assert fetched.json()["synced"] is True
    assert fetched.json()["files"] == {"save/u/profile/savegame.bin": save_b64}

    # Cross-user profile token on Alice's launch ticket is rejected with 403 for both GET and PUT.
    assert player.get(f"/arcade/w/{alice_ticket}/profile", headers=bob_headers).status_code == 403
    assert player.put(
        f"/arcade/w/{alice_ticket}/profile",
        headers=bob_headers,
        json={"base_rev": 0, "files": {"save/u/profile/savegame.bin": _b64(b"bob-save")}},
    ).status_code == 403

    # Missing profile token still returns 401, and Alice's saved data is unchanged.
    assert player.get(f"/arcade/w/{alice_ticket}/profile").status_code == 401
    assert player.get(f"/arcade/w/{alice_ticket}/profile", headers=alice_headers).json()["files"] == {
        "save/u/profile/savegame.bin": save_b64,
    }
