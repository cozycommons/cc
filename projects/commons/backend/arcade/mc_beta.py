"""Cozy Commons Beta Minecraft (Project Poseidon) allowlist & hibernate controller.

Mirrors the scale-to-zero pattern used by Cozy Halo (`halo_rooms.py`):
- Signed-in Commons members link their Mojang Minecraft Java username once
  (persisted in `arcade_profiles.settings` with no extra schema migration).
- Cozy Commons validates usernames via Mojang's profile API (through the zero-RAM
  host wake socket so the Commons API container needs no extra egress proxy rules)
  and keeps the dedicated server's `white-list.txt` synced in real time.
- Clicking Wake starts the stopped `cozy-mcbeta-server` container (~3.5s cold wake);
  the VPS idle-stop timer returns it to 0 MiB RAM / 0% CPU after 10 minutes empty.
"""
from __future__ import annotations

import os
import re
import time
from typing import Any

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import Response
from pydantic import BaseModel, ConfigDict, Field
from starlette.concurrency import run_in_threadpool

from commons_account.routes import current_user
from .mc_beta_pack import PackPreset, build_prism_pack_zip, pack_filename
from .store import Store

MC_USERNAME_RE = re.compile(r"^[A-Za-z0-9_]{3,16}$")
DEFAULT_SERVER_ADDRESS = "cozycommons.dev:25565"
DEFAULT_VERSION = "Beta 1.7.3"
DEFAULT_IDLE_LIMIT_SECONDS = 600

router = APIRouter(prefix="/minecraft", tags=["arcade-minecraft"])


class McBetaServerClient:
    """HTTP client for the zero-RAM `cozy-mcbeta-wake.socket` helper on cozy-vps."""

    def __init__(
        self,
        wake_url: str | None = None,
        token: str | None = None,
        address: str | None = None,
        timeout: float = 10.0,
    ):
        raw_url = wake_url if wake_url is not None else os.environ.get("MCBETA_WAKE_URL", "")
        raw_token = token if token is not None else os.environ.get("MCBETA_WAKE_TOKEN", "")
        raw_addr = address if address is not None else os.environ.get("MCBETA_SERVER_ADDRESS", DEFAULT_SERVER_ADDRESS)
        self.base_url = raw_url.strip().rstrip("/")
        self.token = raw_token.strip()
        self.address = raw_addr.strip() or DEFAULT_SERVER_ADDRESS
        self.timeout = timeout

    @property
    def configured(self) -> bool:
        return bool(self.base_url and self.token)

    def _headers(self) -> dict[str, str]:
        return {"X-Wake-Token": self.token}

    def _client(self) -> httpx.Client:
        # Talk directly to the local/Coolify bridge socket without egress proxy interference.
        return httpx.Client(base_url=self.base_url, timeout=self.timeout, trust_env=False)

    def status(self) -> dict[str, Any]:
        if not self.configured:
            return {
                "configured": False,
                "running": False,
                "ready": False,
                "state": "unconfigured",
                "players_online": 0,
                "whitelist_count": 0,
                "idle_seconds": 0,
                "idle_limit_seconds": DEFAULT_IDLE_LIMIT_SECONDS,
                "version": DEFAULT_VERSION,
                "address": self.address,
            }
        try:
            with self._client() as client:
                resp = client.get("/status", headers=self._headers())
                resp.raise_for_status()
                data = resp.json()
            return {
                "configured": True,
                "running": bool(data.get("running")),
                "ready": bool(data.get("ready")),
                "state": str(data.get("state") or ("online" if data.get("ready") else "asleep")),
                "players_online": int(data.get("players_online") or 0),
                "whitelist_count": int(data.get("whitelist_count") or 0),
                "idle_seconds": int(data.get("idle_seconds") or 0),
                "idle_limit_seconds": int(data.get("idle_limit_seconds") or DEFAULT_IDLE_LIMIT_SECONDS),
                "version": str(data.get("version") or DEFAULT_VERSION),
                "address": str(data.get("address") or self.address),
            }
        except Exception as err:
            return {
                "configured": True,
                "running": False,
                "ready": False,
                "state": "unreachable",
                "players_online": 0,
                "whitelist_count": 0,
                "idle_seconds": 0,
                "idle_limit_seconds": DEFAULT_IDLE_LIMIT_SECONDS,
                "version": DEFAULT_VERSION,
                "address": self.address,
                "error": str(err),
            }

    def lookup_mojang(self, username: str) -> dict[str, Any]:
        if not self.configured:
            return {"ok": True, "username": username, "uuid": None, "verified": False}
        with self._client() as client:
            resp = client.post("/lookup", json={"username": username}, headers=self._headers())
            data = resp.json()
            if resp.status_code == 200 and data.get("ok"):
                return {
                    "ok": True,
                    "username": str(data["username"]),
                    "uuid": str(data.get("uuid") or "") or None,
                    "verified": True,
                }
            if resp.status_code == 404 or data.get("not_found"):
                raise HTTPException(
                    404,
                    str(data.get("error") or f"No Mojang Java account found for '{username}'. Check spelling in Minecraft Launcher."),
                )
            raise HTTPException(502, str(data.get("error") or "Mojang profile verification is temporarily unavailable."))

    def sync_whitelist(self, usernames: list[str]) -> dict[str, Any]:
        if not self.configured:
            return {"ok": False, "synced": False, "reloaded": False}
        with self._client() as client:
            resp = client.post("/whitelist", json={"usernames": usernames}, headers=self._headers())
            resp.raise_for_status()
            data = resp.json()
        return {
            "ok": bool(data.get("ok", True)),
            "synced": True,
            "reloaded": bool(data.get("reloaded", False)),
            "count": int(data.get("count", len(usernames))),
        }

    def wake(self) -> dict[str, Any]:
        if not self.configured:
            raise HTTPException(503, "Beta Minecraft server wake hook is not configured.")
        with self._client() as client:
            resp = client.post("/wake", headers=self._headers())
            resp.raise_for_status()
            data = resp.json()
        return {
            "configured": True,
            "running": bool(data.get("running", True)),
            "ready": bool(data.get("ready", False)),
            "state": str(data.get("state") or ("online" if data.get("ready") else "starting")),
            "players_online": int(data.get("players_online") or 0),
            "whitelist_count": int(data.get("whitelist_count") or 0),
            "idle_seconds": int(data.get("idle_seconds") or 0),
            "idle_limit_seconds": int(data.get("idle_limit_seconds") or DEFAULT_IDLE_LIMIT_SECONDS),
            "version": str(data.get("version") or DEFAULT_VERSION),
            "address": str(data.get("address") or self.address),
            "started": bool(data.get("started", True)),
        }


_SHARED_SERVER: McBetaServerClient | None = None


def mc_server(request: Request) -> McBetaServerClient:
    existing = getattr(request.app.state, "arcade_mc_beta_server", None)
    if existing is not None:
        return existing
    global _SHARED_SERVER
    if _SHARED_SERVER is None:
        _SHARED_SERVER = McBetaServerClient()
    return _SHARED_SERVER


def _store(request: Request) -> Store:
    return Store(request.app.state.mcp_supabase)


def list_allowlist_entries(store: Store) -> list[dict[str, Any]]:
    """Read all Cozy Commons members who linked a Minecraft username in `arcade_profiles.settings`."""
    rows = store.client.table("arcade_profiles").select("user_id,settings").execute().data or []
    linked_rows: list[tuple[str, dict[str, Any]]] = []
    for row in rows:
        settings = row.get("settings")
        if not isinstance(settings, dict):
            continue
        username = str(settings.get("minecraft_username") or "").strip()
        if not username or not MC_USERNAME_RE.fullmatch(username):
            continue
        uid = str(row.get("user_id") or "")
        if uid:
            linked_rows.append((uid, settings))

    display_names: dict[str, str] = {}
    if linked_rows:
        try:
            profile_rows = store.client.table("commons_profiles").select("user_id,display_name").execute().data or []
            for prow in profile_rows:
                uid = str(prow.get("user_id") or "")
                dname = str(prow.get("display_name") or "").strip()
                if uid and dname:
                    display_names[uid] = dname
        except Exception:
            pass

    entries: list[dict[str, Any]] = []
    for uid, settings in linked_rows:
        nick = str(settings.get("nickname") or "").strip()
        entries.append({
            "user_id": uid,
            "display_name": display_names.get(uid) or nick or "Cozy Member",
            "username": str(settings["minecraft_username"]).strip(),
            "uuid": settings.get("minecraft_uuid") or None,
            "verified": bool(settings.get("minecraft_verified", False)),
            "linked_at": int(settings.get("minecraft_linked_at") or 0),
        })
    entries.sort(key=lambda item: (item["username"].lower(), item["user_id"]))
    return entries


class LinkMinecraftRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    username: str = Field(..., min_length=3, max_length=16)


@router.get("/prism-pack.zip")
async def download_prism_pack(
    request: Request,
    preset: PackPreset = Query(default="qol"),
):
    """Return a zero-binary Prism Launcher instance zip (`qol` default or `minimal`)."""
    srv = mc_server(request)
    payload = build_prism_pack_zip(srv.address, preset=preset)
    filename = pack_filename(preset)
    return Response(
        content=payload,
        media_type="application/zip",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            "Cache-Control": "public, max-age=300",
        },
    )


@router.get("/status")
async def minecraft_status(request: Request, user=Depends(current_user)):
    store = _store(request)
    srv = mc_server(request)

    def _load():
        entries = list_allowlist_entries(store)
        server_state = srv.status()
        me = next((entry for entry in entries if entry["user_id"] == user.id), None)
        return {
            "server": server_state,
            "me": {
                "linked": me is not None,
                "username": me["username"] if me else None,
                "uuid": me["uuid"] if me else None,
                "verified": me["verified"] if me else False,
            },
            "allowlist": [
                {
                    "display_name": e["display_name"],
                    "username": e["username"],
                    "verified": e["verified"],
                    "is_me": e["user_id"] == user.id,
                }
                for e in entries
            ],
        }

    return await run_in_threadpool(_load)


@router.post("/link")
async def link_minecraft_account(body: LinkMinecraftRequest, request: Request, user=Depends(current_user)):
    raw_name = body.username.strip()
    if not MC_USERNAME_RE.fullmatch(raw_name):
        raise HTTPException(400, "Minecraft usernames must be 3–16 letters, numbers, or underscores.")

    store = _store(request)
    srv = mc_server(request)

    def _link():
        lookup = srv.lookup_mojang(raw_name)
        canonical = lookup["username"]
        uuid = lookup.get("uuid")
        verified = bool(lookup.get("verified", False))

        entries = list_allowlist_entries(store)
        for existing in entries:
            if existing["user_id"] != user.id and existing["username"].lower() == canonical.lower():
                raise HTTPException(409, f"'{canonical}' is already linked to another Cozy Commons member.")

        profile = store.profile(user.id)
        settings = dict(profile["settings"])
        settings["minecraft_username"] = canonical
        settings["minecraft_uuid"] = uuid
        settings["minecraft_verified"] = verified
        settings["minecraft_linked_at"] = int(time.time())
        store.save_profile(user.id, settings)

        updated_entries = list_allowlist_entries(store)
        usernames = [e["username"] for e in updated_entries]
        sync = {"ok": False, "synced": False, "reloaded": False}
        if srv.configured:
            try:
                sync = srv.sync_whitelist(usernames)
            except Exception as err:
                sync = {"ok": False, "synced": False, "reloaded": False, "error": str(err)}

        return {
            "ok": True,
            "me": {
                "linked": True,
                "username": canonical,
                "uuid": uuid,
                "verified": verified,
            },
            "sync": sync,
            "allowlist": [
                {
                    "display_name": e["display_name"],
                    "username": e["username"],
                    "verified": e["verified"],
                    "is_me": e["user_id"] == user.id,
                }
                for e in updated_entries
            ],
        }

    return await run_in_threadpool(_link)


@router.delete("/link")
async def unlink_minecraft_account(request: Request, user=Depends(current_user)):
    store = _store(request)
    srv = mc_server(request)

    def _unlink():
        profile = store.profile(user.id)
        settings = dict(profile["settings"])
        for key in ("minecraft_username", "minecraft_uuid", "minecraft_verified", "minecraft_linked_at"):
            settings.pop(key, None)
        store.save_profile(user.id, settings)

        updated_entries = list_allowlist_entries(store)
        usernames = [e["username"] for e in updated_entries]
        sync = {"ok": False, "synced": False, "reloaded": False}
        if srv.configured:
            try:
                sync = srv.sync_whitelist(usernames)
            except Exception as err:
                sync = {"ok": False, "synced": False, "reloaded": False, "error": str(err)}

        return {
            "ok": True,
            "me": {"linked": False, "username": None, "uuid": None, "verified": False},
            "sync": sync,
            "allowlist": [
                {
                    "display_name": e["display_name"],
                    "username": e["username"],
                    "verified": e["verified"],
                    "is_me": e["user_id"] == user.id,
                }
                for e in updated_entries
            ],
        }

    return await run_in_threadpool(_unlink)


@router.post("/wake")
async def wake_minecraft_server(request: Request, user=Depends(current_user)):
    store = _store(request)
    srv = mc_server(request)

    def _wake():
        entries = list_allowlist_entries(store)
        usernames = [e["username"] for e in entries]
        if srv.configured and usernames:
            try:
                srv.sync_whitelist(usernames)
            except Exception:
                pass
        server_state = srv.wake()
        return {"ok": True, "server": server_state}

    return await run_in_threadpool(_wake)
