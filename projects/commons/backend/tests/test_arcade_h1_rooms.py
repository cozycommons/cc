"""Tests for Cozy Commons Call of Duty: Modern Warfare Remastered (`h1`) Waiting Room."""
from __future__ import annotations

from types import SimpleNamespace
from uuid import uuid4

from fastapi.testclient import TestClient

from arcade.h1_rooms import (
    H1_FRIDGE_LABEL,
    H1_UDP_PORT,
    H1RoomHub,
    KICK_COOLDOWN_SECONDS,
    MAX_ROOMS,
    PINNED_H1_MOD,
    issue_tunnel_grant,
    verify_launch_ticket,
    verify_tunnel_grant,
)
from arcade.routes import current_user
from tests.test_arcade_web_shares import API, PLAYER, _make_app


class FakeFridgeLibraryStore:
    def __init__(self, libraries_by_user):
        self.libraries_by_user = libraries_by_user

    def library(self, owner_user_id, app_slug):
        assert app_slug == "arcade"
        return self.libraries_by_user.get(owner_user_id, [])


class FakeFridgeObjectsStore:
    def __init__(self, objects_by_user):
        self.objects_by_user = objects_by_user

    def objects(self, owner_user_id, since, limit):
        return self.objects_by_user.get(owner_user_id, [])


def test_h1_meta_presets_and_owner_only_saves_fridge(monkeypatch):
    env = _make_app(monkeypatch, origin=PLAYER)
    env.app.state.arcade_h1_rooms = H1RoomHub()

    alice = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
    bob = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
    env.app.state.fridge_store = FakeFridgeLibraryStore(
        {
            alice.id: [{"id": "lib-1", "label": H1_FRIDGE_LABEL}],
            bob.id: [{"id": "lib-2", "label": "other-game"}],
        }
    )

    active_user = {"u": alice}
    env.app.dependency_overrides[current_user] = lambda: active_user["u"]
    api = TestClient(env.app, base_url=API)

    meta = api.get("/arcade/h1/meta")
    assert meta.status_code == 200
    assert meta.headers.get("cache-control") == "no-store"
    body = meta.json()
    assert body["game"] == "h1"
    assert body["runtime"] == "h1-mod"
    assert body["networking"] == {
        "transport": "cozy-tunnel",
        "udp_port": H1_UDP_PORT,
        "tcp_ports": [],
        "lan_only": True,
        "public_master_server": False,
    }
    assert body["fridge"]["label"] == "h1-saves"
    assert body["fridge"]["class"] == "irreplaceable"
    assert body["fridge"]["app"] == "arcade"
    assert body["fridge"]["owner_only"] is True
    assert body["fridge"]["steam_game_excluded"] is True
    assert body["fridge"]["saves_found"] is True
    assert "393100" in body["official_links"]["steam_mwr_mp"]
    assert "cozycommons/h1-mod" in body["official_links"]["h1_mod_releases"]
    assert "auroramod/h1-mod" in body["official_links"]["h1_mod_upstream"]
    assert {g["id"] for g in body["gametypes"]} == {"war", "dm", "dom", "sd", "hq", "koth", "kc"}
    assert [d["value"] for d in body["bot_difficulties"]] == [0, 1, 2]

    # Bob must NEVER see Alice's h1-saves status.
    active_user["u"] = bob
    bob_meta = api.get("/arcade/h1/meta").json()
    assert bob_meta["fridge"]["saves_found"] is False

    # Presets endpoint returns curated MWR presets.
    presets_resp = api.get("/arcade/h1/presets")
    assert presets_resp.status_code == 200
    presets = presets_resp.json()["presets"]
    assert any(p["id"] == "shipment_ffa_chaos" for p in presets)
    assert any(p["id"] == "crash_tdm_classic" for p in presets)


def test_h1_room_lifecycle_tunnel_grant_g_password_and_host_guest_split(monkeypatch):
    env = _make_app(monkeypatch, origin=PLAYER)
    env.app.state.arcade_h1_rooms = H1RoomHub()

    alice = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
    bob = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
    env.app.state.fridge_store = FakeFridgeObjectsStore(
        {alice.id: [{"label": "h1-saves"}], bob.id: []}
    )
    names = {alice.id: "Price", bob.id: "Gaz"}
    monkeypatch.setattr("arcade.store.Store.display_name", lambda _self, uid: names.get(uid, "Player"))

    active_user = {"u": alice}
    env.app.dependency_overrides[current_user] = lambda: active_user["u"]
    api = TestClient(env.app, base_url=API)

    # Create room from preset with override.
    created = api.post(
        "/arcade/h1/rooms",
        json={"preset": "shipment_ffa_chaos", "bot_difficulty": 2},
    )
    assert created.status_code == 200
    cbody = created.json()
    code = cbody["code"]
    assert code.startswith("h1-")
    assert cbody["is_host"] is True
    assert cbody["status"] == "waiting"
    assert cbody["launch"] is None
    assert cbody["settings"]["map"] == "mp_shipment"
    assert cbody["settings"]["gametype"] == "dm"
    assert cbody["settings"]["bot_difficulty"] == 2
    assert cbody["fridge"]["saves_found"] is True

    # Bob joins, cannot edit settings or start, toggles ready.
    active_user["u"] = bob
    joined = api.get(f"/arcade/h1/rooms/{code}").json()
    assert joined["member_count"] == 2
    assert joined["is_host"] is False
    assert joined["launch"] is None
    assert joined["fridge"]["saves_found"] is False
    assert api.patch(f"/arcade/h1/rooms/{code}", json={"map": "mp_crash"}).status_code == 403
    assert api.post(f"/arcade/h1/rooms/{code}/start").status_code == 403
    ready_resp = api.post(f"/arcade/h1/rooms/{code}/ready", json={"ready": True})
    assert ready_resp.status_code == 200
    assert ready_resp.json()["all_ready"] is True

    # Alice starts -> mints UDP 27016 grant, per-room g_password, host dedicated argv + cfg, and guest connect cmd.
    active_user["u"] = alice
    started = api.post(f"/arcade/h1/rooms/{code}/start")
    assert started.status_code == 200
    sbody = started.json()
    assert sbody["status"] == "in_progress"
    assert sbody["match_seq"] == 1
    host_launch = sbody["launch"]
    assert host_launch["udp_port"] == 27016
    assert host_launch["tcp_ports"] == []
    assert host_launch["lan_only"] is True
    assert host_launch["auto_update_disabled"] is True
    assert host_launch["public_master_server"] is False
    assert host_launch["role"] == "host"
    assert host_launch["cfg_path"] == "h1-mod/cozy_h1.cfg"
    assert host_launch["bot_spawn_cmd"] == "spawnBot 11"
    assert host_launch["fridge"]["label"] == "h1-saves"
    assert host_launch["fridge"]["steam_game_excluded"] is True
    first_pw = host_launch["room_password"]
    assert len(first_pw) >= 12
    assert "+set cg_auto_update 0" in host_launch["server_cmd"]
    assert f"+set g_password {first_pw}" in host_launch["server_cmd"]
    assert "+set sv_lanOnly 1" in host_launch["server_cmd"]
    assert "+set net_port 27016" in host_launch["server_cmd"]
    assert "+exec cozy_h1.cfg" in host_launch["server_cmd"]
    assert (
        host_launch["client_cmd"]
        == f"h1-mod.exe -multiplayer +set cg_auto_update 0 +set password {first_pw} +connect 127.0.0.1:27016"
    )
    assert "set sv_lanOnly 1" in host_launch["server_cfg"]
    assert "set cg_auto_update 0" in host_launch["server_cfg"]
    assert "set bot_difficultydefault 2" in host_launch["server_cfg"]
    assert f'set g_password "{first_pw}"' in host_launch["server_cfg"]
    assert "sv_master" not in host_launch["server_cfg"].lower()

    verified = verify_tunnel_grant(host_launch["tunnel_grant"])
    assert verified is not None
    assert verified["room"] == code
    assert verified["user_id"] == alice.id
    assert verified["role"] == "host"
    assert verified["udp_port"] == 27016
    assert verified["tcp_ports"] == []

    # Bob views in-progress room -> gets guest grant + connect command, NO host server_cfg / server_argv.
    active_user["u"] = bob
    guest_view = api.get(f"/arcade/h1/rooms/{code}").json()
    guest_launch = guest_view["launch"]
    assert guest_launch["role"] == "guest"
    assert "server_cfg" not in guest_launch
    assert "server_argv" not in guest_launch
    assert guest_launch["room_password"] == first_pw
    assert (
        guest_launch["client_cmd"]
        == f"h1-mod.exe -multiplayer +set cg_auto_update 0 +set password {first_pw} +connect 127.0.0.1:27016"
    )
    assert guest_launch["tunnel_argv"] == ["cozy-tunnel", "join", "--room", code]

    # Host resets to waiting -> next start rotates per-room g_password.
    active_user["u"] = alice
    reset = api.post(f"/arcade/h1/rooms/{code}/reset")
    assert reset.status_code == 200
    assert reset.json()["status"] == "waiting"
    assert reset.json()["launch"] is None
    restarted = api.post(f"/arcade/h1/rooms/{code}/start").json()
    assert restarted["match_seq"] == 2
    assert restarted["launch"]["room_password"] != first_pw


def test_h1_host_controls_kick_transfer_leave_and_validation(monkeypatch):
    env = _make_app(monkeypatch, origin=PLAYER)
    env.app.state.arcade_h1_rooms = H1RoomHub()

    alice = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
    bob = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
    carol = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
    monkeypatch.setattr("arcade.store.Store.display_name", lambda _self, _uid: "CozyMember")

    active_user = {"u": alice}
    env.app.dependency_overrides[current_user] = lambda: active_user["u"]
    api = TestClient(env.app, base_url=API)

    # Validation rejects unknown maps, invalid modes, out-of-range bot_difficulty, unknown presets.
    assert api.post("/arcade/h1/rooms", json={"map": "mp_rust"}).status_code == 422
    assert api.post("/arcade/h1/rooms", json={"gametype": "specops"}).status_code == 422
    assert api.post("/arcade/h1/rooms", json={"bot_difficulty": 3}).status_code == 422
    assert api.post("/arcade/h1/rooms", json={"preset": "not_a_preset"}).status_code == 422
    assert api.get("/arcade/h1/rooms/BAD CODE!").status_code == 400

    code = api.post("/arcade/h1/rooms", json={"map": "mp_backlot", "gametype": "dom"}).json()["code"]

    active_user["u"] = bob
    api.get(f"/arcade/h1/rooms/{code}")
    active_user["u"] = carol
    api.get(f"/arcade/h1/rooms/{code}")

    # Non-host cannot kick or transfer host.
    assert api.post(f"/arcade/h1/rooms/{code}/kick", json={"user_id": bob.id}).status_code == 403
    assert api.post(f"/arcade/h1/rooms/{code}/transfer-host", json={"user_id": bob.id}).status_code == 403

    # Host edits settings live, kicks Carol, cannot kick self, transfers host to Bob.
    active_user["u"] = alice
    patched = api.patch(f"/arcade/h1/rooms/{code}", json={"preset": "strike_search_destroy"})
    assert patched.status_code == 200
    assert patched.json()["settings"]["map"] == "mp_strike"
    assert patched.json()["settings"]["gametype"] == "sd"

    assert api.post(f"/arcade/h1/rooms/{code}/kick", json={"user_id": alice.id}).status_code == 400
    kicked = api.post(f"/arcade/h1/rooms/{code}/kick", json={"user_id": carol.id})
    assert kicked.status_code == 200
    assert kicked.json()["member_count"] == 2

    # Looking at the room or asking to launch does not bring Carol back; Join again does, after a minute.
    active_user["u"] = carol
    refused = api.get(f"/arcade/h1/rooms/{code}")
    assert refused.status_code == 403
    assert refused.json()["detail"]["code"] == "arcade_room.kicked"
    assert api.post(f"/arcade/h1/rooms/{code}/launch-ticket").status_code == 403
    assert api.post(f"/arcade/h1/rooms/{code}/start").status_code == 403
    assert api.post(f"/arcade/h1/rooms/{code}/join").status_code == 429
    hub = env.app.state.arcade_h1_rooms
    assert carol.id not in hub._rooms[code].members
    hub._rooms[code].kicked[carol.id] -= KICK_COOLDOWN_SECONDS
    assert api.get(f"/arcade/h1/rooms/{code}").status_code == 403
    assert api.post(f"/arcade/h1/rooms/{code}/join").json()["member_count"] == 3
    assert api.get(f"/arcade/h1/rooms/{code}").status_code == 200
    assert api.post(f"/arcade/h1/rooms/{code}/leave").json() == {"ok": True}
    active_user["u"] = alice

    transferred = api.post(f"/arcade/h1/rooms/{code}/transfer-host", json={"user_id": bob.id})
    assert transferred.status_code == 200
    assert transferred.json()["is_host"] is False

    # Bob is now host and leaves -> host returns to Alice; Alice leaves -> room deleted.
    active_user["u"] = bob
    assert api.get(f"/arcade/h1/rooms/{code}").json()["is_host"] is True
    assert api.post(f"/arcade/h1/rooms/{code}/leave").json() == {"ok": True}

    active_user["u"] = alice
    assert api.get(f"/arcade/h1/rooms/{code}").json()["is_host"] is True
    assert api.post(f"/arcade/h1/rooms/{code}/leave").json() == {"ok": True}
    assert api.get(f"/arcade/h1/rooms/{code}").status_code == 404


def test_h1_tunnel_grant_verification_and_room_cap():
    grant = issue_tunnel_grant("h1-abc123", "user-1", "host", ttl_seconds=600)
    assert grant["udp_port"] == 27016
    assert grant["tcp_ports"] == []
    claims = verify_tunnel_grant(grant["grant"])
    assert claims is not None
    assert claims["role"] == "host"
    assert claims["udp_port"] == 27016

    # Tampered signature or wrong prefix rejected.
    tampered = grant["grant"][:-1] + ("A" if grant["grant"][-1] != "A" else "B")
    assert verify_tunnel_grant(tampered) is None
    assert verify_tunnel_grant("mw2t.fake.sig") is None

    # Hub enforces MAX_ROOMS ceiling cleanly.
    hub = H1RoomHub()
    for i in range(MAX_ROOMS):
        hub.create(
            user_id=f"u-{i}",
            name="Host",
            map_name="mp_crash",
            gametype="war",
            bots_count=6,
            bot_difficulty=1,
            max_clients=12,
            score_limit=75,
            time_limit=10,
            bots_autofill=True,
        )
    try:
        hub.create(
            user_id="u-overflow",
            name="Host",
            map_name="mp_crash",
            gametype="war",
            bots_count=6,
            bot_difficulty=1,
            max_clients=12,
            score_limit=75,
            time_limit=10,
            bots_autofill=True,
        )
    except Exception as exc:
        assert getattr(exc, "status_code", None) == 503
    else:
        raise AssertionError("expected 503 when MAX_ROOMS exceeded")


def test_h1_launch_ticket_and_single_use_exchange(monkeypatch):
    env = _make_app(monkeypatch, origin=PLAYER)
    env.app.state.arcade_h1_rooms = H1RoomHub()

    alice = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
    bob = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
    monkeypatch.setattr("arcade.store.Store.display_name", lambda _self, _uid: "CozyMember")

    active_user = {"u": alice}
    env.app.dependency_overrides[current_user] = lambda: active_user["u"]
    api = TestClient(env.app, base_url=API)

    code = api.post("/arcade/h1/rooms", json={"preset": "shipment_ffa_chaos"}).json()["code"]
    # Cannot mint launch ticket while waiting.
    assert api.post(f"/arcade/h1/rooms/{code}/launch-ticket").status_code == 409

    # Bob joins and Alice starts the match.
    active_user["u"] = bob
    assert api.get(f"/arcade/h1/rooms/{code}").status_code == 200
    active_user["u"] = alice
    started = api.post(f"/arcade/h1/rooms/{code}/start").json()
    tunnel_grant = started["launch"]["tunnel_grant"]

    # Mint host launch ticket with validated FPS controls profile -> domain-separated h1l. token.
    minted = api.post(
        f"/arcade/h1/rooms/{code}/launch-ticket",
        json={
            "controls": {
                "apply": True,
                "sensitivity": 2.4,
                "fov": 95,
                "fps_cap": 144,
                "raw_mouse": True,
                "invert_y": False,
                "ads_mode": "hold",
            }
        },
    )
    assert minted.status_code == 200
    assert minted.headers.get("cache-control") == "no-store"
    mbody = minted.json()
    assert mbody["game"] == "h1"
    assert mbody["room"] == code
    assert mbody["protocol_scheme"] == "cozy-arcade"
    ticket = mbody["ticket"]
    assert ticket.startswith("h1l.")
    assert verify_launch_ticket(ticket) is not None
    assert verify_tunnel_grant(ticket) is None

    # Reject out-of-range FPS controls (e.g. negative sensitivity, invalid ads_mode, extra keys).
    assert api.post(f"/arcade/h1/rooms/{code}/launch-ticket", json={"controls": {"sensitivity": -1}}).status_code == 422
    assert api.post(f"/arcade/h1/rooms/{code}/launch-ticket", json={"controls": {"ads_mode": "exec evil"}}).status_code == 422

    # Tunnel grant (`h1t.`) must be rejected by launch-exchange (domain separation).
    assert api.post("/arcade/h1/launch-exchange", json={"ticket": tunnel_grant}).status_code == 401

    # Exchange host launch ticket (no user session needed; ticket authenticates the local launcher).
    exchanged = api.post("/arcade/h1/launch-exchange", json={"ticket": ticket})
    assert exchanged.status_code == 200
    assert exchanged.headers.get("cache-control") == "no-store"
    ebody = exchanged.json()
    assert ebody["game"] == "h1"
    assert ebody["room"] == code
    assert ebody["settings"]["map"] == "mp_shipment"
    assert ebody["controls"]["apply"] is True
    assert ebody["controls"]["sensitivity"] == 2.4
    assert ebody["controls"]["fov"] == 95
    assert ebody["controls"]["ads_mode"] == "hold"
    assert ebody["launch"]["role"] == "host"
    assert ebody["launch"]["pinned_binary"]["sha256"] == PINNED_H1_MOD["sha256"]
    assert "server_cfg" in ebody["launch"]

    # Single-use: replaying the exact same ticket is rejected with 401.
    assert api.post("/arcade/h1/launch-exchange", json={"ticket": ticket}).status_code == 401

    # Guest ticket (empty body -> default apply=False) exchanges as guest with no host server_cfg.
    active_user["u"] = bob
    guest_ticket = api.post(f"/arcade/h1/rooms/{code}/launch-ticket").json()["ticket"]
    guest_ex = api.post("/arcade/h1/launch-exchange", json={"ticket": guest_ticket})
    assert guest_ex.status_code == 200
    assert guest_ex.json()["launch"]["role"] == "guest"
    assert guest_ex.json()["controls"]["apply"] is False
    assert "server_cfg" not in guest_ex.json()["launch"]

    # Ticket minted before room reset is rejected with 409 once room returns to waiting.
    active_user["u"] = alice
    stale_ticket = api.post(f"/arcade/h1/rooms/{code}/launch-ticket").json()["ticket"]
    assert api.post(f"/arcade/h1/rooms/{code}/reset").status_code == 200
    assert api.post("/arcade/h1/launch-exchange", json={"ticket": stale_ticket}).status_code == 409


def test_h1_fridge_saves_status_uses_ttl_cache_and_owned_library(monkeypatch):
    env = _make_app(monkeypatch, origin=PLAYER)
    env.app.state.arcade_h1_rooms = H1RoomHub()
    alice = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")

    class CountingFridge:
        def __init__(self):
            self.owned_calls = 0

        def owned_library(self, owner_user_id, app=None):
            self.owned_calls += 1
            return [{"id": "lib-1", "label": H1_FRIDGE_LABEL}] if owner_user_id == alice.id else []

        def library(self, owner_user_id, app=None):
            raise AssertionError("owned_library should be used instead of library")

    fridge = CountingFridge()
    env.app.state.fridge_store = fridge
    env.app.dependency_overrides[current_user] = lambda: alice
    api = TestClient(env.app, base_url=API)

    for _ in range(5):
        resp = api.get("/arcade/h1/meta")
        assert resp.status_code == 200
        assert resp.json()["fridge"]["saves_found"] is True
    assert fridge.owned_calls == 1
