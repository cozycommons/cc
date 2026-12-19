"""Tests for Cozy Commons Beta Minecraft allowlist & scale-to-zero wake endpoints."""
import io
import json
import struct
import zipfile
from types import SimpleNamespace
from uuid import uuid4

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from arcade import mc_beta
from commons_account.routes import current_user


class _FakeQuery:
    def __init__(self, rows: list[dict], table: str):
        self._rows = rows
        self._table = table
        self._filters: list[tuple[str, object]] = []
        self._limit: int | None = None
        self._mode = "select"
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
        self._filters.append((col, val))
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    def execute(self):
        if self._mode == "insert":
            row = {"settings": {}, "legacy_settings": None, "avatar": None, **(self._payload or {})}
            self._rows.append(row)
            return SimpleNamespace(data=[row])
        matched = [
            row for row in self._rows
            if all(row.get(col) == val for col, val in self._filters)
        ]
        if self._mode == "update":
            for row in matched:
                row.update(self._payload or {})
            return SimpleNamespace(data=matched)
        if self._limit is not None:
            matched = matched[: self._limit]
        return SimpleNamespace(data=[dict(row) for row in matched])


class _FakeSupabase:
    def __init__(self, display_names: dict[str, str]):
        self._tables: dict[str, list[dict]] = {
            "arcade_profiles": [],
            "commons_profiles": [
                {"user_id": uid, "display_name": name} for uid, name in display_names.items()
            ],
        }

    def table(self, name: str):
        return _FakeQuery(self._tables.setdefault(name, []), name)


class FakeMcBetaServer:
    def __init__(self):
        self.configured = True
        self.running = False
        self.ready = False
        self.synced: list[list[str]] = []
        self.wake_calls = 0
        self.known = {
            "notch": ("Notch", "069a79f4-44e9-4726-a5be-fca90e38aaf5"),
            "steve_cozy": ("Steve_Cozy", "11111111-2222-3333-4444-555555555555"),
        }

    def status(self):
        return {
            "configured": True,
            "running": self.running,
            "ready": self.ready,
            "state": "online" if self.ready else ("starting" if self.running else "asleep"),
            "players_online": 0,
            "whitelist_count": len(self.synced[-1]) if self.synced else 0,
            "idle_seconds": 0,
            "idle_limit_seconds": 600,
            "version": "Beta 1.7.3",
            "address": "cozycommons.dev:25565",
        }

    def lookup_mojang(self, username: str):
        hit = self.known.get(username.lower())
        if not hit:
            raise HTTPException(404, f"No Mojang account found for '{username}'.")
        return {"ok": True, "username": hit[0], "uuid": hit[1], "verified": True}

    def sync_whitelist(self, usernames: list[str]):
        self.synced.append(list(usernames))
        return {"ok": True, "synced": True, "reloaded": self.running, "count": len(usernames)}

    def wake(self):
        self.wake_calls += 1
        self.running = True
        self.ready = True
        return {**self.status(), "started": True}


def test_minecraft_allowlist_link_uniqueness_wake_and_unlink():
    alice = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
    bob = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")

    app = FastAPI()
    app.include_router(mc_beta.router, prefix="/arcade")
    app.state.mcp_supabase = _FakeSupabase({alice.id: "Alice", bob.id: "Bob"})
    srv = FakeMcBetaServer()
    app.state.arcade_mc_beta_server = srv

    active = {"user": alice}
    app.dependency_overrides[current_user] = lambda: active["user"]
    api = TestClient(app)

    # Initial status: asleep, no linked account
    st = api.get("/arcade/minecraft/status")
    assert st.status_code == 200
    body = st.json()
    assert body["server"]["state"] == "asleep"
    assert body["me"]["linked"] is False
    assert body["allowlist"] == []

    # Invalid username rejected cleanly
    assert api.post("/arcade/minecraft/link", json={"username": "bad name!"}).status_code == 400
    # Unknown Mojang account rejected cleanly
    assert api.post("/arcade/minecraft/link", json={"username": "NoSuchAccount"}).status_code == 404

    # Alice links canonical Mojang username
    linked = api.post("/arcade/minecraft/link", json={"username": "notch"})
    assert linked.status_code == 200
    lbody = linked.json()
    assert lbody["me"]["username"] == "Notch"
    assert lbody["me"]["verified"] is True
    assert lbody["allowlist"][0]["display_name"] == "Alice"
    assert srv.synced[-1] == ["Notch"]

    # Bob cannot steal Alice's linked username
    active["user"] = bob
    assert api.post("/arcade/minecraft/link", json={"username": "NOTCH"}).status_code == 409

    # Bob links his own account -> both appear on synced whitelist
    bob_link = api.post("/arcade/minecraft/link", json={"username": "steve_cozy"})
    assert bob_link.status_code == 200
    assert srv.synced[-1] == ["Notch", "Steve_Cozy"]

    # Wake syncs whitelist and starts server
    woke = api.post("/arcade/minecraft/wake")
    assert woke.status_code == 200
    assert woke.json()["server"]["state"] == "online"
    assert srv.wake_calls == 1

    # Bob unlinks -> removed from allowlist and reloaded live
    unlinked = api.delete("/arcade/minecraft/link")
    assert unlinked.status_code == 200
    assert unlinked.json()["me"]["linked"] is False
    assert unlinked.json()["sync"]["reloaded"] is True
    assert srv.synced[-1] == ["Notch"]


def test_prism_pack_zip_contains_babric_mojangfix_and_valid_servers_dat():
    app = FastAPI()
    app.include_router(mc_beta.router, prefix="/arcade")
    app.state.arcade_mc_beta_server = mc_beta.McBetaServerClient(
        wake_url="",
        token="",
        address="mc.cozycommons.dev:25565",
    )
    api = TestClient(app)

    # Default QoL preset includes StationAPI, MojangFix StationAPI, HMI, FOV Slider, InventoryTweaks, Entity Culling, Zume, My Movement Fix
    resp = api.get("/arcade/minecraft/prism-pack.zip")
    assert resp.status_code == 200
    assert resp.headers["content-type"] == "application/zip"
    assert "cozy-beta-1.7.3-qol-prism.zip" in resp.headers["content-disposition"]

    with zipfile.ZipFile(io.BytesIO(resp.content)) as zf:
        names = set(zf.namelist())
        assert {
            "instance.cfg",
            "mmc-pack.json",
            "patches/org.lwjgl.json",
            "patches/net.minecraft.json",
            "patches/babric.json",
            "patches/net.fabricmc.intermediary.json",
            "patches/cozy.stationapi.json",
            "patches/cozy.glass-networking.json",
            "patches/cozy.glass-config-api.json",
            "patches/cozy.mojangfix-stationapi.json",
            "patches/cozy.howmanyitems.json",
            "patches/cozy.fov-slider.json",
            "patches/cozy.inventorytweaks.json",
            "patches/cozy.entityculling.json",
            "patches/cozy.zume.json",
            "patches/cozy.my-movement-fix.json",
            ".minecraft/servers.dat",
        }.issubset(names)
        assert not any(n.endswith((".jar", ".class")) for n in names)

        pack = json.loads(zf.read("mmc-pack.json"))
        uids = [c["uid"] for c in pack["components"]]
        assert "babric" in uids
        assert "cozy.mojangfix-stationapi" in uids
        assert "cozy.howmanyitems" in uids
        assert "cozy.fov-slider" in uids
        assert "cozy.inventorytweaks" in uids

        for mod_uid in ("cozy.mojangfix-stationapi", "cozy.howmanyitems", "cozy.fov-slider", "cozy.inventorytweaks"):
            mod_patch = json.loads(zf.read(f"patches/{mod_uid}.json"))
            artifact = mod_patch["libraries"][0]["downloads"]["artifact"]
            assert artifact["url"].startswith("https://cdn.modrinth.com/")
            assert len(artifact["sha1"]) == 40

        # Decode uncompressed NBT servers.dat and verify pre-saved server address
        raw = zf.read(".minecraft/servers.dat")
        assert raw[:3] == b"\x0a\x00\x00"  # root TAG_Compound with empty name
        assert b"servers" in raw
        assert b"Cozy Commons Beta 1.7.3" in raw
        assert b"mc.cozycommons.dev:25565" in raw
        assert raw[-1] == 0x00  # root TAG_End
        marker = b"\x09\x00\x07servers\x0a"
        idx = raw.index(marker) + len(marker)
        assert struct.unpack(">i", raw[idx : idx + 4])[0] == 1

    # Shaders preset adds Macula 1.1 + original CozyGoldenHour.zip GLSL shader pack + pre-selected config
    sh_resp = api.get("/arcade/minecraft/prism-pack.zip?preset=shaders")
    assert sh_resp.status_code == 200
    assert "cozy-beta-1.7.3-shaders-prism.zip" in sh_resp.headers["content-disposition"]
    with zipfile.ZipFile(io.BytesIO(sh_resp.content)) as zf:
        names = set(zf.namelist())
        assert "patches/cozy.macula.json" in names
        assert ".minecraft/shaderpacks/CozyGoldenHour.zip" in names
        assert ".minecraft/config/macula/shaders.properties" in names
        cfg = zf.read(".minecraft/config/macula/shaders.properties").decode("utf-8")
        assert "shaderPack=CozyGoldenHour.zip" in cfg
        with zipfile.ZipFile(io.BytesIO(zf.read(".minecraft/shaderpacks/CozyGoldenHour.zip"))) as szf:
            snames = set(szf.namelist())
            assert {"gbuffers_terrain.vsh", "gbuffers_water.fsh", "composite.fsh", "final.fsh"}.issubset(snames)

    # Minimal preset keeps just Babric + MojangFix 0.5.3 without StationAPI
    min_resp = api.get("/arcade/minecraft/prism-pack.zip?preset=minimal")
    assert min_resp.status_code == 200
    assert "cozy-beta-1.7.3-minimal-prism.zip" in min_resp.headers["content-disposition"]
    with zipfile.ZipFile(io.BytesIO(min_resp.content)) as zf:
        names = set(zf.namelist())
        assert "patches/cozy.mojangfix.json" in names
        assert "patches/cozy.stationapi.json" not in names

