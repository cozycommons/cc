"""Commons profile APIs plus an isolated legacy movie protocol."""
import base64
import hashlib
import hmac
import json
import mimetypes
import os
import re
import tarfile
import time
import unicodedata
from functools import lru_cache
from pathlib import Path, PurePosixPath
from urllib.parse import unquote, urlencode, urlsplit
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Security
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse, Response
from starlette.concurrency import run_in_threadpool
from pydantic import BaseModel, ConfigDict, Field, field_validator

from commons_account.routes import current_user, current_user_live, current_user_live_arcade, require_live_user
from commons_roles import user_role
from cli_auth.auth import CliIdentity
from test_accounts.routes import commons_origin
from fridge import routes as fridge_routes
from fridge.cache import etag_matches
from .game_loading import first_files, page_ingest, theme as loading_theme, with_screen
from fridge.routes import Reply, replies_after_thaw
from .package import OPENBF_ENGINE, Package, SHELL_MODES, is_kids, is_kids_embeddable
from .store import DEFAULTS, DEFAULT_XML, KIDS_DEFAULTS, NameTaken, Store
from .package_store import PackageStore, MAX_UPLOAD, DIGEST, summary
from .origin import frame_parents, player_origin, public_origin, public_websocket_origin
from .shares import (
    DEFAULT_TTL_HOURS,
    MAX_TTL_HOURS,
    MIN_TTL_HOURS,
    SHARE_CODE_RE,
    SHARE_ID_RE,
    WebShareStore,
    shared_web_shares,
)
from .ephemeral_cache import EphemeralAssetCache, is_allowed_asset_name, shared_ephemeral_cache
from .fridge_maps import (
    MAX_WARM_MAPS,
    _fridge_store,
    fridge_files_listing,
    list_fridge_maps,
    serve_fridge_file,
    serve_fridge_map,
    warm_fridge_maps,
)
from .web_profiles import (
    LAUNCH_TICKET_RE,
    MAX_RAW_JSON_BYTES,
    PRELOAD_SCOPE,
    PRELOAD_TICKET_TTL_SECONDS,
    ProfileConflict,
    TooManySaves,
    WebProfileStore,
    issue_launch_ticket,
    issue_profile_token,
    shared_web_profiles,
    user_key,
    verify_launch_ticket,
    verify_profile_token,
)
from . import controls, external_services, github_releases, guest, kids_files, practice, rooms_worker, wire
from .bo1_fridge import router as bo1_fridge_router
from .bo1_relay import router as bo1_relay_router
from .bo1_rooms import router as bo1_rooms_router
from .coop import router as coop_router
from .h1_rooms import router as h1_rooms_router
from .halo_rooms import router as halo_rooms_router
from .handheld import router as handheld_router
from .openbf_daily import router as openbf_daily_router
from .openbf_relay import router as openbf_relay_router
from .openbf_rooms import router as openbf_rooms_router
from .pokemon_saves import router as pokemon_saves_router
from .performance import router as performance_router
from .matches import router as matches_router
from .mc_beta import router as mc_beta_router
from .mw2_fridge import router as mw2_fridge_router
from .mw2_rooms import relay_router as mw2_relay_router, router as mw2_rooms_router
from .mw3_rooms import router as mw3_rooms_router
from .recipes import router as recipes_router
from .rooms import router as rooms_router
from .vault_routes import router as vault_router

router = APIRouter()
router.include_router(rooms_router)
router.include_router(rooms_worker.router)
router.include_router(matches_router)
router.include_router(performance_router)
router.include_router(recipes_router)
router.include_router(coop_router)
router.include_router(halo_rooms_router)
router.include_router(h1_rooms_router)
router.include_router(openbf_rooms_router)
router.include_router(openbf_daily_router)
router.include_router(mw3_rooms_router)
router.include_router(openbf_relay_router)
router.include_router(bo1_rooms_router)
router.include_router(bo1_relay_router)
router.include_router(bo1_fridge_router)
router.include_router(mw2_rooms_router)
router.include_router(mw2_relay_router)
router.include_router(mw2_fridge_router)
router.include_router(mc_beta_router)
router.include_router(vault_router)
router.include_router(handheld_router)
router.include_router(pokemon_saves_router)

def store(request: Request) -> Store:
    # Use the existing uncached Commons client, including its normal server credentials.
    return Store(request.app.state.mcp_supabase)

def package_store(request: Request) -> PackageStore:
    return request.app.state.arcade_packages

def web_share_store(request: Request) -> WebShareStore:
    existing = getattr(request.app.state, "arcade_web_shares", None)
    if existing is not None:
        return existing
    return shared_web_shares(getattr(request.app.state, "mcp_supabase", None))

def web_profile_store(request: Request) -> WebProfileStore:
    existing = getattr(request.app.state, "arcade_web_profiles", None)
    if existing is not None:
        return existing
    return shared_web_profiles(getattr(request.app.state, "mcp_supabase", None))


def ephemeral_cache(request: Request) -> EphemeralAssetCache:
    existing = getattr(request.app.state, "arcade_ephemeral_cache", None)
    if existing is not None:
        return existing
    return shared_ephemeral_cache()

def package(request: Request) -> Package:
    # A local package is still supported for offline development.
    local = local_package()
    if local:
        return local
    bundle = package_store(request).current()
    if bundle is None:
        raise HTTPException(503, "A Commons admin needs to install the game package")
    return bundle

@lru_cache(maxsize=4)
def load_package(path: str) -> Package:
    return Package(Path(path))

def local_package() -> Package | None:
    path = os.environ.get("ARCADE_PACKAGE_PATH")
    return load_package(path) if path and (Path(path) / "manifest.json").is_file() else None

def pinned(digest: str, request: Request) -> Package:
    """The exact package version named in a versioned URL, active or not.

    Assets and game calls under /arcade/v/{digest}/ come only from that version,
    so a session launched on A keeps playing A after B is activated.
    """
    local = local_package()
    bundle = local if local and local.digest == digest else package_store(request).version(digest)
    if bundle is None:
        raise HTTPException(404, "Unknown game package version")
    return bundle

class LaunchRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    game: str = Field(default=controls.SPRINT, pattern=controls.GAME_ID.pattern)
    # A join code ("room.invite") from a challenge link; the shell opens on it.
    room: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_-]{1,64}\.[A-Za-z0-9_-]{1,64}$")
    # Optional pinned package digest (for launching a warmed friend mod / PR preview recipe).
    version: str | None = Field(default=None, pattern=DIGEST.pattern)
    rejoin: bool = False

class KidsSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    hidden_ids: list[str] = Field(default_factory=list, max_length=128)
    hold_to_exit: bool = True
    muted: bool = False
    preset: Literal["all", "toddler", "older"] = "all"

    @field_validator("hidden_ids")
    @classmethod
    def clean_hidden_ids(cls, value: list[str]) -> list[str]:
        cleaned: list[str] = []
        seen: set[str] = set()
        for raw in value:
            if not isinstance(raw, str) or not controls.GAME_ID.match(raw):
                raise ValueError("Invalid game id in kids.hidden_ids")
            if raw not in seen:
                seen.add(raw)
                cleaned.append(raw)
        return cleaned


class Settings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    das_ms: Literal[280, 200, 150, 133, 120] = 200
    arr_ms: Literal[50, 35, 17, 7, 0] = 35
    # Per game id: {"keys": {action: code}, "pad": {action: button}}; checked by controls.validate.
    controls: dict[str, dict] = Field(default_factory=dict)
    sound: bool = True
    frame_rate: Literal[0, 60, 100, 144, 240] = 60
    opponent_level: int = Field(default=0, ge=0, le=21)
    # Ignored: names change through PUT /profile/name. Tabs opened before that still send it.
    nickname: str = Field(default="", max_length=16)
    avatar: str | None = Field(default=None, pattern=r"^([1-9][0-9]{0,2}\.gif)?$")
    kids: KidsSettings | None = None


# Characters that count as letters or marks but show nothing.
INVISIBLE_LETTERS = re.compile("[\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2800\ufe00-\ufe0f\U000e0100-\U000e01ef]")


def mixes_alphabets(name: str) -> bool:
    """A Cyrillic or Greek letter among Latin ones makes a copy of someone else's name."""
    alphabets = {unicodedata.name(letter, "").split(" ")[0] for letter in name if letter.isalpha()}
    return len(alphabets & {"LATIN", "CYRILLIC", "GREEK"}) > 1


class ArcadeName(BaseModel):
    model_config = ConfigDict(extra="forbid")
    nickname: str = Field(max_length=64)

@router.get("/profile")
def get_profile(user=Depends(current_user), state=Depends(store)):
    profile = state.profile(str(user.id))
    settings = {key: profile["settings"][key] for key in DEFAULTS if key in profile["settings"]}
    return {**settings, "avatar": profile.get("avatar") or wire.DEFAULT_AVATAR}

@router.get("/handling")
def get_handling(user=Depends(current_user), state=Depends(store)):
    """Read-only: the handling the shell's movies play, which their own Settings edit."""
    profile = state.profile(str(user.id))
    return wire.handling(profile["settings"], profile["legacy_settings"])

@router.put("/profile")
def save_profile(payload: Settings, user=Depends(current_user), state=Depends(store)):
    problem = controls.validate(payload.controls)
    if problem:
        raise HTTPException(400, problem)
    data = payload.model_dump()
    avatar = data.pop("avatar", None)
    user_id = str(user.id)
    if hasattr(state, "merge_profile_settings"):
        def _patch(saved: dict) -> dict:
            patch = dict(data)
            patch["nickname"] = saved.get("nickname", "")
            if patch.get("kids") is None:
                existing_kids = saved.get("kids")
                patch["kids"] = existing_kids if isinstance(existing_kids, dict) else dict(KIDS_DEFAULTS)
            return patch
        updated = state.merge_profile_settings(user_id, _patch, avatar=avatar)
        result_settings = {key: updated["settings"][key] for key in data}
        return {**result_settings, "avatar": updated.get("avatar") or wire.DEFAULT_AVATAR}
    profile = state.profile(user_id)
    saved = profile["settings"]
    data["nickname"] = saved.get("nickname", "")
    if data.get("kids") is None:
        existing_kids = saved.get("kids")
        data["kids"] = existing_kids if isinstance(existing_kids, dict) else dict(KIDS_DEFAULTS)
    merged = {**saved, **data}
    state.save_profile(user_id, merged, avatar=avatar)
    effective_avatar = profile.get("avatar") if avatar is None else (avatar or None)
    return {**data, "avatar": effective_avatar or wire.DEFAULT_AVATAR}

@router.put("/profile/name")
def save_arcade_name(payload: ArcadeName, user=Depends(current_user), state=Depends(store)):
    """One name per player; an empty one goes back to the Commons name."""
    nickname = " ".join(unicodedata.normalize("NFKC", payload.nickname).split())
    if INVISIBLE_LETTERS.search(nickname) or mixes_alphabets(nickname):
        raise HTTPException(400, "Use plain letters from one alphabet.")
    if nickname and not (2 <= len(nickname) <= 16 and nickname.isprintable() and any(map(str.isalnum, nickname))):
        raise HTTPException(400, "Use 2 to 16 characters with at least one letter or number.")
    try:
        nickname = state.set_nickname(str(user.id), nickname)
    except NameTaken:
        raise HTTPException(409, "Someone else already goes by that name. Try another one.") from None
    return {"nickname": nickname, "name": state.display_name(str(user.id))}

@router.put("/profile/kids")
def save_kids_profile(payload: KidsSettings, user=Depends(current_user), state=Depends(store)):
    """Update only profile-level Kids shelf preferences without disturbing desktop bindings."""
    user_id = str(user.id)
    kids_data = payload.model_dump()
    if hasattr(state, "merge_profile_settings"):
        state.merge_profile_settings(user_id, {"kids": kids_data})
        return kids_data
    profile = state.profile(user_id)
    merged = {**profile["settings"], "kids": kids_data}
    state.save_profile(user_id, merged)
    return kids_data


@router.get("/external")
def list_external_services(user=Depends(current_user)):
    """Return config-driven self-hosted external Arcade services for signed-in members."""
    return {"services": external_services.list_public_services()}


@router.post("/external/{service_id}/launch")
def launch_external_service(service_id: str, request: Request, user=Depends(current_user), state=Depends(store)):
    """Mint a short-lived HMAC-SHA256 SSO launch URL for an external Arcade service."""
    if not external_services.SERVICE_ID_RE.match(service_id):
        raise HTTPException(400, "Invalid service id")
    profile = state.profile(str(user.id))
    meta = getattr(user, "user_metadata", None) or {}
    full_name = str(meta.get("full_name") or meta.get("name") or "").strip()
    # Some servers still key accounts on `username`, so it never follows a name another player could take.
    username = profile.get("legacy_launch_name") or f"cozy_{str(user.id)[:8]}"
    member = state.member(user)
    parts = (full_name or member["displayName"] or username).split(None, 1)
    first_name = parts[0] if parts else username
    last_name = parts[1] if len(parts) > 1 else "Cozy"
    supa = getattr(request.app.state, "mcp_supabase", None)
    is_admin = bool(supa is not None and user_role(supa, user.id) == "admin")
    try:
        payload = external_services.build_launch_payload(
            service_id,
            sub=str(user.id),
            username=username,
            first_name=first_name,
            last_name=last_name,
            is_admin=is_admin,
            member=member,
        )
    except KeyError:
        raise HTTPException(404, "External service not found")
    except RuntimeError:
        raise HTTPException(503, "External service SSO is not configured")
    return JSONResponse(payload, headers={"Cache-Control": "no-store"})


class ServiceRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ticket: str = Field(min_length=1, max_length=2048)


@router.post("/external/{service_id}/fridge-ticket")
def external_service_fridge_ticket(service_id: str, body: ServiceRequest, request: Request):
    try:
        library_id = external_services.verify_fridge_request(service_id, body.ticket)
    except (KeyError, PermissionError, RuntimeError):
        raise HTTPException(403, "Invalid service ticket") from None
    fridge = _fridge_store(request)
    config = fridge_routes.cache_config(request)
    if fridge is None or config.ticket_secret is None:
        raise HTTPException(503, "Cozy Fridge is unavailable", headers={"Retry-After": "5"})
    library = fridge.app_library(library_id, service_id)
    if library is None:
        raise HTTPException(404, "No Cozy Fridge library is published for this game")
    ticket = fridge_routes.library_ticket(request, config, library["owner_user_id"], library_id)
    return JSONResponse(ticket, headers={"Cache-Control": "no-store"})


@router.post("/external/{service_id}/members")
def external_service_members(service_id: str, body: ServiceRequest, state=Depends(store)):
    """Everyone with a Commons profile, for a hosted game that casts members as characters."""
    try:
        external_services.verify_service_request(service_id, body.ticket, external_services.MEMBERS_REQUEST_PURPOSE)
    except (KeyError, PermissionError, RuntimeError):
        raise HTTPException(403, "Invalid service ticket") from None
    return JSONResponse({"members": state.members()}, headers={"Cache-Control": "no-store"})


@router.get("/controls")
def get_controls(game: str = controls.SPRINT, user=Depends(current_user), state=Depends(store)):
    if not controls.GAME_ID.match(game):
        raise HTTPException(400, "Invalid game")
    profile = state.profile(str(user.id))
    return controls.describe(game, controls.game_keys_for(game, controls_for(profile["legacy_settings"])),
                             controls.binding_for(profile["settings"], game))

@router.get("/runs")
def get_runs(game: str | None = None, user=Depends(current_user), state=Depends(store)):
    if game is not None and not controls.GAME_ID.match(game):
        raise HTTPException(400, "Invalid game")
    # A run that was started but never recorded (quit, reload, Retry) is not history.
    return state.runs(str(user.id), game, finished_only=True)

BOARD_GAMES = ("sprint", "marathon", "battle")
BOARD_SIZE = 10
RIVALS_SHOWN = 20


def board_row(row: dict) -> dict:
    user_id = row.pop("user_id", None)
    return {**row, "avatar": row.get("avatar") or wire.DEFAULT_AVATAR,
            "character_url": external_services.character_url(user_id) if user_id else None}


@router.get("/leaderboards")
def get_leaderboards(scope: Literal["everyone", "friends"] = "everyone", user=Depends(current_user),
                     state=Depends(store)):
    friends = scope == "friends"
    return {"scope": scope, "size": BOARD_SIZE, "boards": {
        game: [board_row(row) for row in state.leaderboard(game, str(user.id), friends, BOARD_SIZE)]
        for game in BOARD_GAMES}}


@router.get("/head-to-head")
def get_head_to_head(user=Depends(current_user), state=Depends(store)):
    return {"rivals": [board_row(row) for row in state.rivals(str(user.id), RIVALS_SHOWN)]}

def controls_for(xml: str) -> dict[str, int]:
    root = wire.parse_xml(xml)
    actions = ["left", "right", "hard", "soft", "cw", "ccw", "hold"]
    defaults = [37, 39, 32, 40, 88, 90, 67]
    if root.findtext("IsCustomControls") == "true":
        saved = root.findtext("Controls", "").split(",")
        if len(saved) >= 8 and all(value.strip().isdigit() for value in saved):
            defaults = [int(value) for value in saved[:7]]
    return dict(zip(actions, defaults))

def launch_game(bundle: Package, game_id: str) -> dict:
    game = bundle.game(game_id)
    if game is None:
        raise HTTPException(404, "That game is not in the installed package")
    return game


def playback(bundle: Package) -> tuple[bool, str | None]:
    trusted = getattr(bundle, "trusted", False)
    origin = player_origin()
    if not trusted and not origin:
        raise HTTPException(503, "Untrusted games need the separate player origin")
    return trusted, origin


def launch_sizes(bundle: Package, entry: str) -> dict[str, int]:
    """How much the frame has to fetch before the movie starts, so that its progress is real."""
    movie = bundle.file(entry)
    engines = [path.stat().st_size for path in (bundle.root / "player").glob("*.wasm")]
    return {"engine": max(engines, default=0), "movie": movie[0].stat().st_size if movie else 0}


def launch_payload(bundle: Package, game_id: str, game: dict, frame_rate: int,
                   session: dict, profile: dict, trusted: bool, origin: str | None) -> dict:
    extra = {k: game[k] for k in ("kind", "aspect", "coop", "controls_hint") if k in game}
    return {"id": session["id"], "game": game_id, "title": game["title"], "version": bundle.digest,
            # Everything the movie loads or calls comes from this pinned version.
            "root": "/arcade/v/" + bundle.digest, "frame_rate": frame_rate, "trusted": trusted,
            **({"frame": origin + "/arcade/frame"} if origin else {}), "session": wire.encrypt(session["token"], bundle.manifest["wire_key"].encode()),
            "entry": game["entry"], "origins": bundle.manifest["origins"],
            "sizes": launch_sizes(bundle, game["entry"]), "loading": loading_theme(game_id, game),
            "api_hosts": bundle.manifest.get("api_hosts", []),
            "callbacks": game["callbacks"],
            "input": controls.resolve(controls.game_keys_for(game_id, controls_for(profile["legacy_settings"])),
                                      controls.binding_for(profile["settings"], game_id)),
            **extra}


SHELL_PRACTICE = "shell-practice"
SHELL_HUB = "rstris"
# The address a movie's flash.net.Socket connects to for live rooms. It never
# resolves: the frame maps it to /arcade/rooms/stream, or to the rooms Worker, through Ruffle's socketProxy.
ROOMS_SOCKET = {"host": "arcade-rooms.invalid", "port": 443}


def battle_standing(state, user_id: str) -> dict:
    standing = state.standing(user_id, "battle") or {}
    if standing.get("rank") is None or standing.get("half_stars") is None:
        return dict(wire.FIRST_BATTLE)
    return {"rank": standing["rank"], "half_stars": standing["half_stars"]}


def with_player(payload: dict, state, user_id: str, profile: dict) -> dict:
    player = {"avatar": profile.get("avatar") or wire.DEFAULT_AVATAR, **battle_standing(state, user_id)}
    if name := state.display_name(user_id):
        player["name"] = name
    return {**payload, "player": player}


def with_reports(payload: dict, user_id: str) -> dict:
    """Signed-in launches of a trusted movie may report slow frames: the frame loads cozy-perf-auto.mjs from here."""
    if not payload["trusted"]:
        return payload
    game = payload["game"]
    return {**payload, "reports": {"root": f"/arcade/w/{issue_launch_ticket(user_id, game, payload['version'])['ticket']}/",
                                   "token": issue_profile_token(user_id, game)["token"]}}


def with_rooms(request: Request, payload: dict, state, user_id: str, profile: dict,
               choice: LaunchRequest) -> dict:
    """Signed-in launches learn the rooms address while the relay is on, and the
    cabinet a challenge link reopens. The frame turns these into flashvars."""
    payload = with_reports(with_player(payload, state, user_id, profile), user_id)
    if request is None or not getattr(request.app.state, "arcade_rooms", None):
        return payload
    rooms = {**ROOMS_SOCKET, "game": choice.game}
    if choice.room:
        rooms["room"] = choice.room
        if choice.rejoin:
            rooms["rejoin"] = True
    live = rooms_worker.live_worker(request.app)
    return {**payload, "rooms": rooms, **(rooms_worker.launch_fields(live, payload, user_id) if live else {})}


def shell_mode(bundle: Package, game_id: str) -> str | None:
    if game_id not in SHELL_MODES and game_id not in {SHELL_PRACTICE, SHELL_HUB}:
        return None
    if getattr(bundle, "shell", None) is None:
        return None
    if game_id == SHELL_HUB:
        return ""
    return "practice" if game_id == SHELL_PRACTICE else game_id


def shell_payload(bundle: Package, mode: str, session: dict, profile: dict) -> dict:
    trusted, origin = playback(bundle)
    game = {"entry": bundle.shell.entry, "title": "Blocks and Friends", "callbacks": {}}
    # Keep the existing pad bindings, but the shell owns physical keys and FPS.
    payload = launch_payload(bundle, mode, game, 0, session, profile, trusted, origin)
    return {**payload, "game": wire.SHELL, "shell_mode": mode, "bridge": bundle.practice_player is not None,
            "input": {**payload["input"], "keys": {}}}


@router.post("/sessions")
def launch(choice: LaunchRequest | None = None, user=Depends(current_user), state=Depends(store),
           bundle=Depends(package), request: Request = None):
    choice = choice or LaunchRequest()
    game_id = choice.game
    if choice.version:
        if choice.version != bundle.digest and user_role(request.app.state.mcp_supabase, user.id) != "admin":
            from .recipes import RecipeStore
            recipes = RecipeStore(request.app.state.mcp_supabase).list(game_id=game_id, include_expired=False)
            if not any(recipe["package_digest"] == choice.version for recipe in recipes):
                raise HTTPException(403, "Only a Commons admin can preview a package")
        bundle = pinned(choice.version, request)
        if game_id in practice.MODES:
            return launch_guest(choice, request, bundle)
    if game_id in practice.MODES:
        raise HTTPException(400, "Practice runs are not recorded")
    if (mode := shell_mode(bundle, game_id)) is not None:
        profile = state.profile(str(user.id))
        session = state.launch(str(user.id), wire.SHELL, bundle.digest)
        return with_rooms(request, {**shell_payload(bundle, mode, session, profile), "state_sync": True},
                          state, str(user.id), profile, choice)
    if game_id in {wire.SHELL, SHELL_PRACTICE, SHELL_HUB}:
        raise HTTPException(404, "That game is not available")
    game = launch_game(bundle, game_id)
    if game.get("kind") == "web_bundle":
        display_name = None if is_kids(game) else state.display_name(str(user.id))
        ticket = issue_launch_ticket(str(user.id), game_id, bundle.digest)
        profile_tok = issue_profile_token(str(user.id), game_id, display_name=display_name)
        base = public_origin(request)
        return {
            "kind": "web_bundle",
            "game": game_id,
            "title": game.get("title") or game_id,
            "launch_url": f"{base}/arcade/w/{ticket['ticket']}/",
            "profile_token": profile_tok["token"],
            "expires_at": ticket["expires_at"],
        }
    profile = state.profile(str(user.id))
    frame_rate = profile["settings"]["frame_rate"]
    if frame_rate not in game.get("frame_rates", [0]):
        if game.get("kind") in ("flash", "wasm"):
            frame_rate = 0
        else:
            raise HTTPException(409, "Install the timing-corrected game package for this frame rate")
    trusted, origin = playback(bundle)
    session = state.launch(str(user.id), game_id, bundle.digest)
    return with_rooms(request, {**launch_payload(bundle, game_id, game, frame_rate, session, profile, trusted, origin),
                                "state_sync": True},
                      state, str(user.id), profile, choice)


def hosted_practice(request: Request, bundle: Package, mode: str) -> tuple[Package, dict] | None:
    game_id, title = practice.MODES[mode]
    if bundle.practice_player and (game := practice.movie(bundle, game_id)):
        return bundle, {**game, "title": title}
    # A shell activation replaces the ranked movies, not the verified hosted labs.
    # On a local server with no archive store, only the supplied package is available.
    packages = getattr(request.app.state, "arcade_packages", None)
    if bundle.shell and packages:
        archived = packages.version(practice.STANDALONE_VERSION)
        if archived and archived.practice_player and (game := practice.movie(archived, game_id)):
            return archived, {**game, "title": title}
    return None


def catalog_games(request: Request, bundle: Package, guests: bool = False) -> list[dict]:
    games = [game for game in summary(bundle) if game["id"] not in {*practice.MODES, wire.SHELL, SHELL_PRACTICE}
             and (not guests or game["id"] in wire.INITS or game.get("kind") in ("flash", "wasm"))]
    digest = getattr(bundle, "digest", None)
    if digest:
        games = [
            {**game, "thumb_url": f"/arcade/v/{digest}/assets/{game['thumb']}"}
            if game.get("thumb") else game
            for game in games
        ]
    if getattr(bundle, "shell", None) is not None:
        mode_cards = {
            "sprint": "main/assets/images/modes/sprint_btn.png",
            "marathon": "main/assets/images/modes/marathon_btn.png",
            "battle": "main/assets/images/modes/battle2p_btn.png",
            SHELL_PRACTICE: "main/assets/images/modes/practice_btn.png",
        }
        def with_card(game: dict) -> dict:
            asset = mode_cards.get(game["id"])
            if digest and asset and bundle.file(asset):
                return {**game, "card_url": f"/arcade/v/{digest}/assets/{asset}"}
            return game
        games = [with_card({**game, "shell": True}) if game["id"] in SHELL_MODES else game for game in games]
        games.append(with_card({"id": SHELL_PRACTICE, "title": "Practice in Blocks", "frame_rates": [0], "shell": True}))
    for mode in practice.MODES:
        if entry := hosted_practice(request, bundle, mode):
            _, game = entry
            games.append({"id": mode, "title": game["title"], "frame_rates": game["frame_rates"]})
    return [{**game, "loading": loading_theme(game["id"], game)} for game in games]


def catalog_covers(bundle: Package | None) -> dict:
    """Cover art for games the catalog leaves out: launcher games, and web bundles for guests."""
    digest = getattr(bundle, "digest", None)
    if not digest:
        return {}
    keys = {game_id: game["thumb"] for game_id, game in bundle.games.items()
            if game.get("kind") == "web_bundle" and game.get("thumb")}
    keys.update(bundle.manifest.get("covers", {}))
    return {"covers": {game_id: f"/arcade/v/{digest}/assets/{key}" for game_id, key in keys.items()}} if keys else {}


def _portal_extras(request: Request) -> dict:
    """Include active recipes and open co-op rooms when present (omitted when empty)."""
    extras: dict = {}
    client = getattr(request.app.state, "mcp_supabase", None)
    if client is not None:
        try:
            from .recipes import portal_recipes
            items = portal_recipes(client)
            if items:
                extras["recipes"] = items
        except Exception:
            pass
    hub = getattr(request.app.state, "arcade_coop", None)
    if hub is not None:
        rooms = hub.list_rooms()
        if rooms:
            extras["coop_rooms"] = rooms
    return extras


GUEST_CATALOG_CACHE = "public, max-age=30, stale-while-revalidate=300"


@router.get("/guest/catalog")
def guest_catalog(request: Request):
    bundle = local_package() or package_store(request).current()
    games = catalog_games(request, bundle, guests=True) if bundle and bundle.trusted else []
    covers = catalog_covers(bundle) if bundle and bundle.trusted else {}
    response = JSONResponse({"installed": bool(games), "games": games, **covers, **_portal_extras(request)})
    etag = '"' + hashlib.sha256(response.body).hexdigest()[:32] + '"'
    headers = {"Cache-Control": GUEST_CATALOG_CACHE, "ETag": etag}
    if etag_matches(request.headers.get("if-none-match", ""), etag):
        return Response(status_code=304, headers=headers)
    response.headers.update(headers)
    return response


@router.post("/guest/sessions")
def launch_guest(choice: LaunchRequest, request: Request, bundle=Depends(package)):
    game_id = choice.game
    if (mode := shell_mode(bundle, game_id)) is not None:
        session = guest.launch(wire.SHELL, bundle.digest)
        return guest_session(shell_payload(bundle, mode, session,
                                           {"settings": DEFAULTS, "legacy_settings": DEFAULT_XML}), session)
    if game_id in practice.MODES:
        entry = hosted_practice(request, bundle, game_id)
        if entry is None:
            raise HTTPException(404, "That practice mode is not available")
        bundle, game = entry
    elif bundle.trusted and (game_id in wire.INITS or (bundle.game(game_id) or {}).get("kind") in ("flash", "wasm")):
        game = launch_game(bundle, game_id)
    elif (bundle.game(game_id) or {}).get("kind") == "web_bundle":
        raise HTTPException(400, "Web bundle games launch via a secret share link (/arcade/s/{code}/)")
    else:
        raise HTTPException(404, "That game is not available to guests")
    trusted, origin = playback(bundle)
    frame_rate = 60 if 60 in game["frame_rates"] else 0
    session = guest.launch(game_id, bundle.digest)
    profile = {"settings": DEFAULTS, "legacy_settings": DEFAULT_XML}
    return guest_session(launch_payload(bundle, game_id, game, frame_rate, session, profile, trusted, origin), session)


def guest_session(payload: dict, session: dict) -> dict:
    """A guest movie holds its capability as issued, not encrypted: the movie treats a
    session id starting with guest.PREFIX as a guest and makes no account writes. The
    compat API takes either form."""
    return {**payload, "session": session["token"]}


# Bytes under a version digest never change, so browsers keep them between launches.
# `private` keeps shared caches out: these are private packages, and access grants
# (arcade-1nv.20) will scope the URLs per player. Six hours matches a game session.
IMMUTABLE = {"Cache-Control": "private, max-age=21600, immutable"}
IMMUTABLE_ASSET = {"Cache-Control": "private, max-age=31536000, immutable"}
# Open-source WebGL/WASM engine binaries (content-addressed by package digest)
# are redirected from per-launch tickets to `/arcade/v/{digest}/assets/web/...`
# so repeat launches and new tickets hit browser disk cache (0 B over the wire).
IMMUTABLE_WEB_ENGINE = {
    **IMMUTABLE_ASSET,
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Referrer-Policy": "no-referrer",
}
CACHEABLE_WEB_ENGINE_FILES = {
    "halo.wasm": "halo.wasm",
    "halo.data": "halo.data",
    "pkg/game_bg.wasm": "pkg/game_bg.wasm",
    "cores/mgba/core.wasm": "cores/mgba/core.wasm",
    "cores/melonds/melonds.wasm": "cores/melonds/melonds.wasm",
    "cores/melonds/melonds-mt.wasm": "cores/melonds/melonds-mt.wasm",
    "engine/love.wasm": "engine/love.wasm",
    "engine/love.js": "engine/love.js",
    "g1r.love": "g1r.love",
    "vendor/three.js": "vendor/three.js",
}
WEB_SCRIPT_MEDIA_TYPES = {
    ".wasm": "application/wasm",
    ".js": "text/javascript",
    ".mjs": "text/javascript",
}


def web_media_type(name: str, manifest_type: str) -> str:
    return WEB_SCRIPT_MEDIA_TYPES.get(PurePosixPath(name).suffix.lower(), manifest_type)

def send_file(path: Path, media_type: str | None, accept_encoding: str, cache: dict) -> FileResponse:
    """A package file, served zstd-, Brotli-, or gzip-compressed when a sidecar exists and the browser accepts it."""
    from compression import accepted_encodings
    headers = {"X-Content-Type-Options": "nosniff", **cache}
    zst_path = path.with_name(path.name + ".zst")
    br_path = path.with_name(path.name + ".br")
    gz_path = path.with_name(path.name + ".gz")
    if zst_path.is_file() or br_path.is_file() or gz_path.is_file():
        headers["Vary"] = "Accept-Encoding"
        resolved_type = media_type or mimetypes.guess_type(path.name)[0]
        accepted = accepted_encodings(accept_encoding)
        if zst_path.is_file() and "zstd" in accepted:
            return FileResponse(zst_path, media_type=resolved_type,
                                headers={**headers, "Content-Encoding": "zstd"})
        if br_path.is_file() and "br" in accepted:
            return FileResponse(br_path, media_type=resolved_type,
                                headers={**headers, "Content-Encoding": "br"})
        if gz_path.is_file() and "gzip" in accepted:
            return FileResponse(gz_path, media_type=resolved_type,
                                headers={**headers, "Content-Encoding": "gzip"})
    return FileResponse(path, media_type=media_type, headers=headers)

def serve_player(bundle: Package, name: str, accept_encoding: str, cache: dict) -> FileResponse:
    path = (bundle.root / "player" / name).resolve()
    if not path.is_relative_to(bundle.root / "player") or not path.is_file() or path.suffix in {".gz", ".br", ".zst"}:
        raise HTTPException(404)
    return send_file(path, None, accept_encoding, cache)

def serve_asset(bundle: Package, key: str, cache: dict, accept_encoding: str = "") -> FileResponse:
    found = bundle.file(key)
    if not found:
        raise HTTPException(404, "Asset absent from the installed package")
    path, content_type = found
    return send_file(path, content_type, accept_encoding, cache)

@router.get("/v/{digest}/player/{name}")
def pinned_player_file(name: str, request: Request, bundle=Depends(pinned)):
    encoding = request.headers.get("accept-encoding", "")
    if name == practice.PLAYER:
        player = bundle.practice_player
        if not player:
            raise HTTPException(404)
        headers = {**IMMUTABLE, "X-Content-Type-Options": "nosniff", "Vary": "Accept-Encoding"}
        if "gzip" in encoding:
            return Response(player.compressed, media_type="text/javascript", headers={**headers, "Content-Encoding": "gzip"})
        return Response(player.script, media_type="text/javascript", headers=headers)
    return serve_player(bundle, name, encoding, IMMUTABLE)

async def _fast_pinned(digest: str, request: Request) -> Package:
    """Resolve a digest-pinned package without touching the threadpool when already loaded in memory."""
    override = request.app.dependency_overrides.get(pinned)
    if override is not None:
        return override()
    local = local_package()
    if local and local.digest == digest:
        return local
    packages = getattr(request.app.state, "arcade_packages", None)
    if packages is not None and DIGEST.fullmatch(digest or ""):
        loaded = getattr(packages, "loaded", None)
        if isinstance(loaded, dict) and digest in loaded:
            return loaded[digest]
    return await run_in_threadpool(pinned, digest, request)


_BLOB_EXT_MEDIA = {
    "js": "text/javascript",
    "mjs": "text/javascript",
    "css": "text/css; charset=utf-8",
    "wasm": "application/wasm",
    "mp3": "audio/mpeg",
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "webp": "image/webp",
    "svg": "image/svg+xml",
    "json": "application/json",
}
_BOOST_SCRIPT_VARIANTS: dict[str, bytes] | None = None


def _boost_payload() -> dict[str, bytes]:
    global _BOOST_SCRIPT_VARIANTS
    if _BOOST_SCRIPT_VARIANTS is None:
        from compression import precompress_memory
        _BOOST_SCRIPT_VARIANTS = precompress_memory(kids_files.BOOST)
    return _BOOST_SCRIPT_VARIANTS


def _boost_response(request: Request) -> Response:
    from compression import negotiate_memory
    encoding, body = negotiate_memory(request.headers.get("accept-encoding", ""), _boost_payload())
    headers = {**IMMUTABLE_WEB_ENGINE, "X-Content-Type-Options": "nosniff", "Vary": "Accept-Encoding"}
    if encoding:
        headers["Content-Encoding"] = encoding
    return Response(body, media_type="text/javascript; charset=utf-8", headers=headers)


# Pages opened before Kids files moved to /arcade/b/ still ask for these two.
@router.get("/v/{digest}/cozy-kids-boost.js", include_in_schema=False)
async def pinned_kids_boost(digest: str, request: Request):
    await _fast_pinned(digest, request)
    return _boost_response(request)


@router.get("/v/{digest}/b/{blob_sha}.{ext}", include_in_schema=False)
async def pinned_web_blob(digest: str, blob_sha: str, ext: str, request: Request):
    if not DIGEST.fullmatch(blob_sha) or ext not in _BLOB_EXT_MEDIA:
        raise HTTPException(404)
    bundle = await _fast_pinned(digest, request)
    found = bundle.web_blobs.get(blob_sha)
    if not found:
        raise HTTPException(404)
    path, content_type = found
    media = _BLOB_EXT_MEDIA.get(ext, content_type)
    return send_file(path, media, request.headers.get("accept-encoding", ""), IMMUTABLE_WEB_ENGINE)


@router.get("/v/{digest}/cozy-kids-voices.json", include_in_schema=False)
async def pinned_kids_voices(digest: str, request: Request):
    bundle = await _fast_pinned(digest, request)
    return JSONResponse(await run_in_threadpool(kids_files.kept, bundle), headers=IMMUTABLE_WEB_ENGINE)


@router.get("/v/{digest}/cozy-kids-active", include_in_schema=False)
def kids_version_active(digest: str, request: Request):
    """Whether this version may still clear out clips. Never names the active one: a digest opens its private files."""
    local, packages = local_package(), getattr(request.app.state, "arcade_packages", None)
    if local:
        active = local.digest == digest
    else:
        # A version this server never loaded needs no database query, and its page asks again next time.
        active = packages is not None and digest in packages.loaded and packages.confirm_active(digest)
    return JSONResponse({"active": active}, headers={"Cache-Control": "no-store"})


@router.get("/b/{blob_sha}.{ext}", include_in_schema=False)
async def shared_blob(blob_sha: str, ext: str, request: Request):
    """A Kids or Battlefront engine file named after its content alone, so it stays in the browser when a new release still has it."""
    if blob_sha == kids_files.BOOST_SHA and ext == "js":
        return _boost_response(request)
    found = None
    if DIGEST.fullmatch(blob_sha) and ext in _BLOB_EXT_MEDIA:
        local, packages = local_package(), getattr(request.app.state, "arcade_packages", None)
        ready = [local] if local else list(packages.loaded.values()) if packages is not None else []
        found = next((bundle.shared_blobs[blob_sha] for bundle in reversed(ready) if blob_sha in bundle.shared_blobs), None)
        if not found and not local and packages is not None and (active := await run_in_threadpool(packages.current)):
            found = active.shared_blobs.get(blob_sha)
    if not found:
        raise HTTPException(404, headers={"Cache-Control": "no-store"})
    return send_file(found[0], _BLOB_EXT_MEDIA[ext], request.headers.get("accept-encoding", ""), IMMUTABLE_WEB_ENGINE)


def _openbf_address(bundle: Package, path: str) -> str | None:
    """Where a Battlefront engine file stays put between releases, so a release that leaves it alone costs no download.

    Never `cozy-openbf.js`: it imports scripts that only its launch address serves (`matches.PAGE_FILES`).
    """
    sha = bundle.openbf_engine.get(path)
    return f"/arcade/b/{sha}{PurePosixPath(path).suffix}" if sha else None


OPENBF_PRELOAD_PAGE = Path(__file__).with_name("openbf_web") / "cozy_openbf_preload.html"


@lru_cache(maxsize=1)
def _openbf_preload_page() -> tuple[str, str]:
    # As text, so that the hash matches whatever line endings the checkout has.
    page = OPENBF_PRELOAD_PAGE.read_text(encoding="utf-8")
    return page, _script_hash(page.split("<script>", 1)[1].split("</script>", 1)[0])


@router.post("/openbf/preload")
def openbf_preload_link(response: Response, request: Request, user=Depends(current_user_live_arcade),
                        bundle=Depends(package)):
    """A short-lived address for the hidden page that downloads a map from the lobby. Its ticket only reads map files."""
    require_live_user(user, allow_test_accounts=True)
    launch_game(bundle, "openbf")
    ticket = issue_launch_ticket(str(user.id), "openbf", bundle.digest, ttl_seconds=PRELOAD_TICKET_TTL_SECONDS, scope=PRELOAD_SCOPE)
    files = [address for path in OPENBF_ENGINE if (address := _openbf_address(bundle, path))]
    fragment = urlencode({"ticket": ticket["ticket"], "user": str(user.id), "engine": ",".join(files)})
    response.headers["Cache-Control"] = "private, no-store"
    return {"preload_url": f"{public_origin(request)}/arcade/openbf/web/preload#{fragment}", "expires_at": ticket["expires_at"]}


@router.get("/openbf/web/preload", include_in_schema=False)
def openbf_preload_page(request: Request):
    """The page the lobby embeds hidden, to put a map's files in the game page's own file store."""
    page, script = _openbf_preload_page()
    policy = (f"default-src 'none'; script-src {script}; connect-src 'self'; base-uri 'none'; form-action 'none'; object-src 'none'; "
              f"sandbox allow-scripts allow-same-origin; frame-ancestors {' '.join(frame_parents(request))}")
    return HTMLResponse(page, headers={
        "Cache-Control": "private, no-store", "Content-Security-Policy": policy, "Cross-Origin-Resource-Policy": "same-site",
        "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
    })


@router.get("/v/{digest}/assets/{key:path}")
async def pinned_asset(key: str, request: Request, digest: str):
    bundle = await _fast_pinned(digest, request)
    if not key.startswith("web/"):
        return serve_asset(bundle, key, IMMUTABLE_ASSET, request.headers.get("accept-encoding", ""))
    found = bundle.file(key)
    if not found:
        raise HTTPException(404, "Asset absent from the installed package")
    path, content_type = found
    return send_file(path, web_media_type(key, content_type), request.headers.get("accept-encoding", ""), IMMUTABLE_WEB_ENGINE)

@router.post("/v/{digest}/compat/api")
async def pinned_game_api(request: Request, state=Depends(store), bundle=Depends(pinned)):
    return await game_api(request, state, bundle)

@router.post("/v/{digest}/compat/state")
async def pinned_game_state(request: Request, state=Depends(store), bundle=Depends(pinned)):
    return await game_state(request, state, bundle)

# Unversioned routes serve the active version for frames launched before versioning.
@router.get("/player/{name}")
def player_file(name: str, request: Request, bundle=Depends(package)):
    return serve_player(bundle, name, request.headers.get("accept-encoding", ""), {})

@router.get("/assets/{key:path}")
def asset(key: str, request: Request, bundle=Depends(package)):
    return serve_asset(bundle, key, {}, request.headers.get("accept-encoding", ""))

MAX_PLAYER_STATE = 128 * 1024

@router.post("/compat/state")
async def game_state(request: Request, state=Depends(store), bundle=Depends(package)):
    # Bound before buffering. Bodies carry per-launch game capabilities and are never logged.
    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > MAX_PLAYER_STATE:
            raise HTTPException(413, "Player state exceeds size limit")
    return await run_in_threadpool(player_state_reply, bytes(body), state, bundle)

def player_state_reply(body: bytes, state: Store, bundle: Package) -> Response:
    key = bundle.manifest["wire_key"].encode()
    try:
        payload = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise HTTPException(400, "Invalid state request") from None
    if not isinstance(payload, dict):
        raise HTTPException(400, "Invalid state request")
    carried = payload.get("sessionId")
    if not isinstance(carried, str) or not carried:
        raise HTTPException(401, "Missing game session")
    try:
        token = wire.decrypt(carried, key)
    except (ValueError, UnicodeError):
        token = carried
    if token.startswith(guest.PREFIX):
        raise HTTPException(403, "Guest sessions do not sync player state")
    session = state.session(token)
    if not session:
        raise HTTPException(401, "Game session expired")
    if session.get("package_digest") and session["package_digest"] != getattr(bundle, "digest", None):
        raise HTTPException(409, "Game session belongs to another package version")
    user_id = session["user_id"]
    owner = hashlib.sha256(f"blocks-state-owner:{user_id}".encode()).hexdigest()[:32]
    headers = {"Cache-Control": "no-store"}
    op = payload.get("op")
    if op == "get":
        saved = state.player_state(user_id)
        return JSONResponse({"state": saved["state"], "owner": owner, "updatedAt": saved["updated_at"]},
                            headers=headers)
    if op == "put":
        doc = payload.get("state")
        if not isinstance(doc, dict) or doc.get("v") != 1:
            raise HTTPException(400, "Invalid player state payload")
        updated_at = doc.get("updatedAt")
        stamp = int(updated_at) if isinstance(updated_at, (int, float)) and updated_at >= 0 else int(time.time() * 1000)
        saved_at = state.save_player_state(user_id, doc, stamp)
        return JSONResponse({"ok": True, "owner": owner, "updatedAt": saved_at}, headers=headers)
    raise HTTPException(400, "Unknown state operation")

@router.post("/compat/api")
async def game_api(request: Request, state=Depends(store), bundle=Depends(package)):
    # Bound before buffering. Bodies contain game-session capabilities and are never logged.
    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > 4 * 1024 * 1024:
            raise HTTPException(413)
    return await run_in_threadpool(game_reply, bytes(body), state, bundle)

def game_reply(body: bytes, state: Store, bundle: Package) -> Response:
    key = bundle.manifest["wire_key"].encode()
    try:
        root = wire.decode(bytes(body), key)
        carried = unquote(root.findtext("SessionId", ""))
        try:
            token = wire.decrypt(carried, key)
        except (ValueError, UnicodeError):
            token = carried
        is_guest = token.startswith(guest.PREFIX)
        session = guest.session(token) if is_guest else state.session(token)
        if not session:
            raise HTTPException(401, "Game session expired")
        if session.get("package_digest") and session["package_digest"] != getattr(bundle, "digest", None):
            raise HTTPException(409, "Game session belongs to another package version")
        if is_guest and session["game"] in practice.MODES:
            # An unranked launch speaks its movie's protocol, with no account writes.
            session = {**session, "game": practice.MODES[session["game"]][0]}
        shell_run = None
        if session.get("game") == wire.SHELL:
            if bundle.shell is None:
                raise ValueError("Shell mode is not available in this package")
            if root.tag in wire.RECORDS.values():
                shell_run = root.findtext("GameToken")
            reply = wire.handle_shell(root, session, None if is_guest else state, key, bundle.shell.products)
        else:
            reply = wire.handle(root, session, None if is_guest else state, key)
    except (ValueError, UnicodeError, IndexError, wire.ET.ParseError):
        raise HTTPException(400, "Invalid game request") from None
    headers = {"Cache-Control": "no-store"}
    if root.tag in wire.RECORDS.values():
        headers["X-Arcade-Run"] = "finished"
        if shell_run:
            headers["X-Arcade-Run-Id"] = shell_run
    return Response(reply, media_type="text/xml", headers=headers)

def rooms_stream_url(request: Request) -> str:
    """The rooms byte stream on the frame's own host (wss, or ws on loopback)."""
    host = request.headers.get("host", "")
    loopback = request.url.hostname in {"localhost", "127.0.0.1", "::1"}
    return ("ws" if loopback else "wss") + "://" + host + "/arcade/rooms/stream"

@router.get("/frame")
def frame(request: Request):
    origins = frame_parents(request)
    # 'self' covers a same-origin WebSocket in current browsers; naming the stream
    # keeps the socket proxy working where 'self' does not match ws(s) schemes.
    rooms = " " + rooms_stream_url(request) if getattr(request.app.state, "arcade_rooms", None) else ""
    if live := rooms_worker.live_worker(request.app):
        rooms += " " + live.stream_url
    policy = ("default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; "
              f"connect-src 'self'{rooms}; img-src 'self' data: blob:; media-src 'self' blob: data:; "
              "object-src 'none'; base-uri 'none'; form-action 'none'; "
              "frame-ancestors " + " ".join(origins))
    return FileResponse(Path(__file__).with_name("frame.html"), headers={
        "Content-Security-Policy": policy, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer"})

@router.get("/frame.js")
def frame_script(request: Request):
    import json
    script = Path(__file__).with_name("frame.js").read_text().replace("__PARENT_ORIGINS__", json.dumps(frame_parents(request)))
    return Response(script, media_type="text/javascript", headers={"Cache-Control": "no-store"})

@router.get("/frame.css")
def frame_style():
    return FileResponse(Path(__file__).with_name("frame.css"), media_type="text/css")

def require_package_admin(request: Request, user=Depends(current_user_live)):
    require_live_user(user)
    if not getattr(user, "email_confirmed_at", None) or user_role(request.app.state.mcp_supabase, user.id) != "admin":
        raise HTTPException(403, "Only a Commons admin can install game packages")
    return user


def release_admin(request: Request, user=Security(current_user_live, scopes=["arcade:release"])):
    return user if isinstance(user, CliIdentity) else require_package_admin(request, user)


def stage_admin(request: Request, user=Security(current_user_live, scopes=["arcade:stage"])):
    return user if isinstance(user, CliIdentity) else require_package_admin(request, user)


AVATAR_PREFIX = "main/assets/images/avatars/"


def package_avatars(bundle: Package) -> dict:
    digest = getattr(bundle, "digest", None)
    assets = getattr(bundle, "manifest", {}).get("assets", {}) if digest else {}
    tiles = []
    for key in assets:
        if key.startswith(AVATAR_PREFIX) and key.endswith(".gif"):
            name = key[len(AVATAR_PREFIX):]
            stem = name[:-4]
            if stem.isdigit() and int(stem) >= 1:
                tiles.append((int(stem), name))
    if not tiles:
        return {}
    tiles.sort()
    return {
        "avatar_base": f"/arcade/v/{digest}/assets/{AVATAR_PREFIX}",
        "avatars": [name for _, name in tiles],
    }


@router.get("/package")
def package_status(request: Request, user=Depends(current_user), v: str | None = None):
    """Return the live catalog or an administrator's digest-pinned preview."""
    try:
        can_install = user_role(request.app.state.mcp_supabase, user.id) == "admin"
    except HTTPException as exc:
        if exc.status_code != 503 or v is not None:
            raise
        can_install = False
    extras = _portal_extras(request)
    if v is None:
        bundle = local_package() or package_store(request).current()
    else:
        if not can_install:
            raise HTTPException(403, "Only a Commons admin can preview a package")
        if not DIGEST.fullmatch(v):
            raise HTTPException(400, "Invalid package digest")
        packages = package_store(request)
        bundle = packages.version(v)
        if bundle is None:
            raise HTTPException(404, "Unknown game package version")
        extras.update(staged=v != packages.active_digest(), preview_digest=v)
    if bundle is None:
        return {"installed": False, "can_install": can_install, "version": None, "games": [], **extras}
    return {"installed": True, "can_install": can_install, "version": bundle.digest,
            "games": catalog_games(request, bundle),
            "kids_preload": getattr(bundle, "kids_shared_blobs", []),
            **catalog_covers(bundle), **package_avatars(bundle), **extras}

@router.post("/package")
async def install_package(request: Request, user=Depends(require_package_admin)):
    content = bytearray()
    async for chunk in request.stream():
        content.extend(chunk)
        if len(content) > MAX_UPLOAD:
            raise HTTPException(413, "Game package exceeds size limit")
    try:
        published = await run_in_threadpool(package_store(request).publish, bytes(content), str(user.id))
    except (ValueError, tarfile.TarError, KeyError, TypeError) as error:
        # Validation messages name the problem, never package contents.
        detail = str(error) if type(error) is ValueError else "Invalid or damaged game package"
        raise HTTPException(400, detail) from None
    return {"installed": True, **published}


@router.get("/package/versions")
def package_versions(request: Request, user=Depends(stage_admin)):
    packages = package_store(request)
    versions = packages.versions()
    return {"active": packages.live_digest(), "versions": versions}


class ActivateRequest(BaseModel, extra="forbid"):
    digest: str = Field(pattern=DIGEST.pattern)
    dry_run: bool = False


@router.post("/package/activate")
def activate_package(payload: ActivateRequest, request: Request, user=Depends(release_admin)):
    packages = package_store(request)
    if payload.dry_run:
        bundle = packages.stored_version(payload.digest)
        if bundle is None:
            raise HTTPException(404, "Unknown game package version")
        return {"dry_run": True, "digest": payload.digest, "games": summary(bundle)}
    try:
        result = packages.activate(payload.digest, str(user.id))
    except ValueError:
        raise HTTPException(404, "Unknown game package version") from None
    return {**result, "digest": payload.digest, "active": True, "dry_run": False}


@router.post("/package/prune")
async def prune_packages(keep_recent: int = 2, dry_run: bool = True, request: Request = None,
                         user=Depends(release_admin)):
    try:
        return await run_in_threadpool(package_store(request).prune, keep_recent=keep_recent, dry_run=dry_run)
    except ValueError as error:
        raise HTTPException(400, str(error)) from None


class GitHubPublishRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    repo: str = Field(default="cozycommons/arcade-games", pattern=github_releases.REPO_RE.pattern)
    tag: str = Field(pattern=github_releases.TAG_RE.pattern)
    sha256: str = Field(pattern=DIGEST.pattern)
    asset_name: str | None = Field(default=None, pattern=github_releases.ASSET_NAME_RE.pattern)
    dry_run: bool = False
    activate: bool = True
    allow_prerelease: bool = False


@router.post("/package/github")
def install_github_package(payload: GitHubPublishRequest, request: Request, user=Depends(stage_admin)):
    if payload.activate and not payload.dry_run and isinstance(user, CliIdentity) and "arcade:release" not in user.scopes:
        raise HTTPException(403, "Activation requires arcade:release")
    store_obj = package_store(request)
    options = payload.model_dump(exclude={"dry_run"})
    try:
        if payload.dry_run:
            result = store_obj.check_github(**options)
            return {"dry_run": True, "installed": False, "staged": False, "preview_url": None, **result}
        published = store_obj.publish_github(user_id=str(user.id), **options)
    except github_releases.MissingAssetError as error:
        raise HTTPException(404, str(error)) from None
    except (ValueError, tarfile.TarError, KeyError, TypeError) as error:
        detail = str(error) if type(error) is ValueError else "Invalid or damaged game package"
        raise HTTPException(400, detail) from None
    return {"installed": True, "preview_url": f"{commons_origin()}/arcade?v={published['digest']}", **published}


# Secret shareable short links for unlisted WebGL / WASM web bundles (/arcade/s/{code}/).
# Served on the credential-free player origin with COOP/COEP isolation so SharedArrayBuffer,
# Emscripten pthreads, WebGL 2, and local OPFS storage work on first load.
WEB_BUNDLE_CSP = (
    "default-src 'none'; "
    "script-src 'self' 'wasm-unsafe-eval' blob:; "
    "worker-src 'self' blob:; "
    "style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data: blob:; "
    "font-src 'self'; "
    "media-src 'self' blob: data:; "
    "manifest-src 'self'; "
    "connect-src 'self' blob: data: wss://broker.emqx.io:8084 wss://broker.hivemq.com:8884 wss://test.mosquitto.org:8081{relay}; "
    "object-src 'none'; "
    "base-uri 'self'; "
    "form-action 'none'; "
    "frame-ancestors 'none'"
)
_CSP_HOST_RE = re.compile(r"^[A-Za-z0-9.-]+(:[0-9]{1,5})?$")


from .room_base import wt_relay_csp_origins, wt_relay_note_join


def web_bundle_csp(request: Request, *, frame_ancestors: list[str] | None = None, reports: bool = False) -> str:
    origin = public_websocket_origin(request)
    extras: list[str] = []
    if _CSP_HOST_RE.fullmatch(urlsplit(origin).netloc or ""):
        extras.append(origin)
    for wt_origin in wt_relay_csp_origins():
        if wt_origin not in extras:
            extras.append(wt_origin)
    if reports and (ingest := page_ingest()):
        extras.append(ingest)
    relay = (" " + " ".join(extras)) if extras else ""
    policy = WEB_BUNDLE_CSP.format(relay=relay)
    if frame_ancestors:
        policy = policy.replace("frame-ancestors 'none'", "frame-ancestors " + " ".join(frame_ancestors))
    return policy


WEB_BUNDLE_HEADERS = {
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "private, no-store",
}


class CreateWebShareRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    game: str = Field(pattern=controls.GAME_ID.pattern)
    version: str | None = Field(default=None, pattern=DIGEST.pattern)
    ttl_hours: int = Field(default=DEFAULT_TTL_HOURS, ge=MIN_TTL_HOURS, le=MAX_TTL_HOURS)
    label: str | None = Field(default=None, max_length=80)


def _share_base_url(request: Request) -> str:
    return public_origin(request)


def _resolve_share_bundle(request: Request, digest: str) -> Package | None:
    local = local_package()
    if local and local.digest == digest:
        return local
    packages = getattr(request.app.state, "arcade_packages", None)
    if packages is None:
        return None
    return packages.version(digest)


@router.post("/web-shares")
def create_web_share(
    payload: CreateWebShareRequest,
    request: Request,
    user=Depends(require_package_admin),
    shares: WebShareStore = Depends(web_share_store),
):
    bundle = pinned(payload.version, request) if payload.version else package(request)
    game = bundle.game(payload.game)
    if game is None:
        raise HTTPException(404, "That game is not in the installed package")
    if game.get("kind") != "web_bundle":
        raise HTTPException(400, "Secret short links are only supported for web_bundle games")
    try:
        created = shares.create(
            game=payload.game,
            digest=bundle.digest,
            created_by=str(user.id),
            ttl_hours=payload.ttl_hours,
            label=payload.label,
        )
    except ValueError as error:
        raise HTTPException(400, str(error)) from None
    url = f"{_share_base_url(request)}/arcade/s/{created['code']}/"
    return JSONResponse(
        {**created, "title": game["title"], "url": url},
        headers={"Cache-Control": "no-store"},
    )


@router.get("/web-shares")
def list_web_shares(
    include_inactive: bool = False,
    user=Depends(require_package_admin),
    shares: WebShareStore = Depends(web_share_store),
):
    return JSONResponse(
        {"shares": shares.list(include_inactive=include_inactive)},
        headers={"Cache-Control": "no-store"},
    )


@router.delete("/web-shares/{share_id}")
def revoke_web_share(
    share_id: str,
    user=Depends(require_package_admin),
    shares: WebShareStore = Depends(web_share_store),
):
    if not SHARE_ID_RE.fullmatch(share_id):
        raise HTTPException(404, "Share not found")
    revoked = shares.revoke(share_id)
    if revoked is None:
        raise HTTPException(404, "Share not found")
    return JSONResponse(revoked, headers={"Cache-Control": "no-store"})


_SAFE_SHARE_CHARS = {c: c for c in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-"}
_SAFE_TICKET_CHARS = {c: c for c in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-."}
_HALO_CORE_MAPS = frozenset({"ui.map", "loading.tga"})
_HALO_MP_MAPS = frozenset({
    "beavercreek.map", "bloodgulch.map", "boardingaction.map", "carousel.map",
    "chillout.map", "damnation.map", "hangemhigh.map", "longest.map",
    "prisoner.map", "putput.map", "ratrace.map", "sidewinder.map", "wizard.map",
})
_HALO_CAMPAIGN_MAPS = frozenset({
    "a10.map", "a30.map", "a50.map", "b30.map", "b40.map",
    "c10.map", "c20.map", "c40.map", "d20.map", "d40.map",
})


def _classify_map(name: str, game_id: str | None = None) -> str:
    lower = name.lower()
    if (game_id or "").strip().lower() == "openbf":
        if lower in {"paks.json", "catalog.json"}:
            return "manifest"
        if lower.startswith(("core-", "load-screens-")):
            return "core"
        return "chunk"
    if lower in _HALO_CORE_MAPS:
        return "core"
    if lower in _HALO_MP_MAPS:
        return "multiplayer"
    if lower in _HALO_CAMPAIGN_MAPS:
        return "campaign"
    return "custom"


@router.get("/web-profiles/{game_id}")
def get_web_profile(
    game_id: str,
    user=Depends(current_user),
    profiles: WebProfileStore = Depends(web_profile_store),
):
    if not controls.GAME_ID.match(game_id):
        raise HTTPException(400, "Invalid game")
    saved = profiles.get(str(user.id), game_id)
    if saved is None:
        return JSONResponse(
            {"synced": False, "game": game_id, "rev": 0, "user_key": user_key(str(user.id)), "files": {}, "slots": []},
            headers={"Cache-Control": "no-store"},
        )
    return JSONResponse({"synced": True, **saved}, headers={"Cache-Control": "no-store"})


async def _save_profile(
    profiles: WebProfileStore, user_id: str, game_id: str, request: Request, display_name: str | None, headers: dict[str, str],
) -> JSONResponse:
    try:
        with profiles.saving(user_id):
            body = bytearray()
            async for chunk in request.stream():
                body.extend(chunk)
                if len(body) > MAX_RAW_JSON_BYTES:
                    raise HTTPException(413, "Profile save state exceeds size limit")
            try:
                payload = json.loads(bytes(body).decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                raise HTTPException(400, "Invalid JSON payload") from None
            saved = await run_in_threadpool(profiles.put, user_id, game_id, payload, display_name=display_name)
    except TooManySaves:
        raise HTTPException(429, "Too many saves at once. Try again in a minute.") from None
    except ProfileConflict as conflict:
        return JSONResponse(conflict.body(), status_code=409, headers=headers)
    except ValueError as error:
        raise HTTPException(400, str(error)) from None
    return JSONResponse(saved, headers=headers)


@router.put("/web-profiles/{game_id}")
async def put_web_profile(
    game_id: str,
    request: Request,
    user=Depends(current_user),
    state: Store = Depends(store),
    profiles: WebProfileStore = Depends(web_profile_store),
):
    if not controls.GAME_ID.match(game_id):
        raise HTTPException(400, "Invalid game")
    display_name = await run_in_threadpool(state.display_name, str(user.id))
    return await _save_profile(profiles, str(user.id), game_id, request, display_name, {"Cache-Control": "no-store"})


@router.post("/web-profiles/{game_id}/token")
def create_web_profile_token(
    game_id: str,
    user=Depends(current_user_live_arcade),
    state: Store = Depends(store),
):
    require_live_user(user, allow_test_accounts=True)
    if not controls.GAME_ID.match(game_id):
        raise HTTPException(400, "Invalid game")
    display_name = state.display_name(str(user.id))
    issued = issue_profile_token(str(user.id), game_id, display_name=display_name)
    return JSONResponse(issued, headers={"Cache-Control": "no-store"})


@router.get("/web-profiles/{game_id}/backups")
def list_web_profile_backups(
    game_id: str,
    user=Depends(current_user),
    profiles: WebProfileStore = Depends(web_profile_store),
):
    if not controls.GAME_ID.match(game_id):
        raise HTTPException(400, "Invalid game")
    backups = profiles.list_earlier(str(user.id), game_id)
    return JSONResponse({"game": game_id, "backups": backups}, headers={"Cache-Control": "no-store"})


@router.post("/web-profiles/{game_id}/backups/{slot}/restore")
async def restore_web_profile_backup(
    game_id: str,
    slot: str,
    request: Request,
    user=Depends(current_user),
    state: Store = Depends(store),
    profiles: WebProfileStore = Depends(web_profile_store),
):
    if not controls.GAME_ID.match(game_id):
        raise HTTPException(400, "Invalid game")
    raw_body = await request.body()
    base_rev = None
    if raw_body.strip():
        try:
            body = json.loads(raw_body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise HTTPException(400, "Invalid JSON payload") from None
        if not isinstance(body, dict):
            raise HTTPException(400, "Restore payload must be a JSON object")
        base_rev = body.get("base_rev")
    display_name = await run_in_threadpool(state.display_name, str(user.id))
    headers = {"Cache-Control": "no-store"}
    try:
        with profiles.saving(str(user.id)):
            restored = await run_in_threadpool(
                profiles.restore_earlier,
                str(user.id),
                game_id,
                slot,
                base_rev=base_rev,
                display_name=display_name,
            )
    except TooManySaves:
        raise HTTPException(429, "Too many saves at once. Try again in a minute.") from None
    except ProfileConflict as conflict:
        return JSONResponse(conflict.body(), status_code=409, headers=headers)
    except LookupError as missing:
        raise HTTPException(404, str(missing)) from None
    except ValueError as error:
        raise HTTPException(400, str(error)) from None
    return JSONResponse(restored, headers=headers)


@router.get("", include_in_schema=False)
def arcade_home():
    return RedirectResponse("https://cozycommons.dev/arcade", status_code=307)


@router.post("/web-shares/{code}/profile-token")
def create_web_share_profile_token(
    code: str,
    user=Depends(current_user_live),
    state: Store = Depends(store),
    shares: WebShareStore = Depends(web_share_store),
):
    share = shares.resolve(code)
    if share is None:
        raise HTTPException(404)
    return create_web_profile_token(share["game"], user, state)


def _with_query(path: str, request: Request) -> str:
    query = urlencode(request.query_params.multi_items())
    return f"{path}?{query}" if query else path


@router.get("/s/{code}")
def web_share_redirect(code: str, request: Request, shares: WebShareStore = Depends(web_share_store)):
    if not SHARE_CODE_RE.fullmatch(code) or shares.resolve(code) is None:
        raise HTTPException(404)
    # Reconstruct from a static allowlist so the relative Location header cannot carry untrusted characters.
    safe_code = "".join(_SAFE_SHARE_CHARS[ch] for ch in code)
    return RedirectResponse(
        url=_with_query(f"/arcade/s/{safe_code}/", request),
        status_code=307,
        headers={"Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer"},
    )


class EphemeralCacheSweepRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    dry_run: bool = False
    evict_game: str | None = Field(default=None, pattern=controls.GAME_ID.pattern)


class WarmMapsRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    files: list[str] = Field(min_length=1, max_length=MAX_WARM_MAPS)

    @field_validator("files")
    @classmethod
    def valid_map_names(cls, value: list[str]) -> list[str]:
        for name in value:
            if not isinstance(name, str) or not name:
                raise ValueError("Invalid map filename")
        return value


@router.get("/ephemeral-cache")
def get_ephemeral_cache_status(
    _user=Depends(require_package_admin),
    cache: EphemeralAssetCache = Depends(ephemeral_cache),
):
    return JSONResponse(cache.status(), headers={"Cache-Control": "no-store"})


@router.post("/ephemeral-cache/sweep")
def sweep_ephemeral_cache(
    payload: EphemeralCacheSweepRequest | None = None,
    _user=Depends(require_package_admin),
    cache: EphemeralAssetCache = Depends(ephemeral_cache),
):
    req = payload or EphemeralCacheSweepRequest()
    try:
        report = cache.sweep(force=True, dry_run=req.dry_run, evict_game=req.evict_game)
    except ValueError as error:
        raise HTTPException(400, str(error)) from None
    return JSONResponse(report, headers={"Cache-Control": "no-store"})


def _serve_web_bundle_maps_manifest(
    game_id: str,
    cache: EphemeralAssetCache,
    *,
    request: Request | None = None,
    owner_user_id: str | None = None,
) -> JSONResponse:
    files_map = cache.game_maps(game_id)
    fridge_assets = list_fridge_maps(request, owner_user_id, game_id)
    items = []
    mp_files: list[str] = []
    mp_bytes = 0
    camp_files: list[str] = []
    camp_bytes = 0
    total_bytes = 0
    seen_names: set[str] = set()
    for name, path in files_map.items():
        size = path.stat().st_size
        total_bytes += size
        seen_names.add(name)
        category = _classify_map(name, game_id)
        items.append({"name": name, "size": size, "category": category, "url": f"data/maps/{name}"})
        if category in {"core", "multiplayer"}:
            mp_files.append(name)
            mp_bytes += size
        elif category == "campaign":
            camp_files.append(name)
            camp_bytes += size
    for name, asset in sorted(fridge_assets.items(), key=lambda kv: kv[0].lower()):
        if name in seen_names:
            continue
        size = asset.size
        category = _classify_map(name, game_id)
        items.append({
            "name": name,
            "size": size,
            "category": category,
            "url": f"data/maps/{name}",
            "source": "fridge",
            "state": asset.state,
            "bytes_ready": asset.bytes_ready,
            "sha256": asset.sha256,
        })
        if category in {"core", "multiplayer"}:
            mp_files.append(name)
            mp_bytes += size
        elif category == "campaign":
            camp_files.append(name)
            camp_bytes += size
    return JSONResponse(
        {
            "available": bool(items),
            "ephemeral": True,
            "fridge_available": bool(fridge_assets),
            "game": game_id,
            "cache": {
                "ttl_seconds": cache.ttl_seconds,
                "max_bytes": cache.max_bytes,
                "game_bytes": total_bytes,
            },
            "files": items,
            "packs": {
                "multiplayer": {"available": any(i["category"] == "multiplayer" for i in items), "files": mp_files, "bytes": mp_bytes},
                "campaign": {"available": bool(camp_files), "files": camp_files, "bytes": camp_bytes},
            },
        },
        headers=dict(WEB_BUNDLE_HEADERS),
    )


def _serve_web_bundle_map_file(
    game_id: str,
    filename: str,
    cache: EphemeralAssetCache,
    *,
    request: Request | None = None,
    owner_user_id: str | None = None,
) -> Reply:
    if not is_allowed_asset_name(filename, game_id):
        raise HTTPException(404)
    path = cache.game_maps(game_id).get(filename)
    if path is not None:
        cache.touch(game_id, filename)
        return FileResponse(path, media_type="application/octet-stream", headers={**WEB_BUNDLE_HEADERS, "X-Content-Type-Options": "nosniff"})
    if request is not None and owner_user_id:
        fridge_resp = serve_fridge_map(request, owner_user_id, game_id, filename, dict(WEB_BUNDLE_HEADERS))
        if fridge_resp is not None:
            return fridge_resp
    raise HTTPException(404)


def _serve_web_bundle_get_profile(
    game_id: str,
    request: Request,
    profiles: WebProfileStore,
    *,
    expected_user: str | None = None,
) -> JSONResponse:
    claims = verify_profile_token(request.headers.get("x-profile-token", ""), expected_game=game_id)
    if claims is None:
        raise HTTPException(401, "Missing or expired profile sync token")
    if expected_user is not None and claims["user_id"] != expected_user:
        raise HTTPException(403, "Profile token does not match launch ticket user")
    saved = profiles.get(claims["user_id"], game_id)
    if saved is None:
        return JSONResponse(
            {
                "synced": False,
                "game": game_id,
                "user_id": claims["user_id"],
                "user_key": user_key(claims["user_id"]),
                "rev": 0,
                "display_name": claims.get("display_name"),
                "preset": "smooth",
                "config_toml": None,
                "files": {},
                "slots": [],
            },
            headers=dict(WEB_BUNDLE_HEADERS),
        )
    return JSONResponse(
        {"synced": True, **saved, "display_name": claims.get("display_name") or saved.get("display_name")},
        headers=dict(WEB_BUNDLE_HEADERS),
    )


async def _serve_web_bundle_put_profile(
    game_id: str,
    request: Request,
    profiles: WebProfileStore,
    *,
    expected_user: str | None = None,
) -> JSONResponse:
    claims = verify_profile_token(request.headers.get("x-profile-token", ""), expected_game=game_id)
    if claims is None:
        raise HTTPException(401, "Missing or expired profile sync token")
    if expected_user is not None and claims["user_id"] != expected_user:
        raise HTTPException(403, "Profile token does not match launch ticket user")
    return await _save_profile(profiles, claims["user_id"], game_id, request, claims.get("display_name"), dict(WEB_BUNDLE_HEADERS))


_HEAD_TAG_RE = re.compile(rb"<head\b[^>]*>", re.IGNORECASE)
_DOCTYPE_TAG_RE = re.compile(rb"<!doctype\b[^>]*>", re.IGNORECASE)


def _inject_head_snippet(html_bytes: bytes, snippet: bytes) -> bytes:
    if match := _HEAD_TAG_RE.search(html_bytes):
        return html_bytes[:match.end()] + snippet + html_bytes[match.end():]
    if match := _DOCTYPE_TAG_RE.search(html_bytes):
        return html_bytes[:match.end()] + snippet + html_bytes[match.end():]
    return snippet + html_bytes


def _kids_head_boost(bundle: Package, web_root: str, html_bytes: bytes, active: bool) -> tuple[bytes, str | None]:
    """A Kids page with its files at content addresses, plus the script that keeps its voice clips on the device."""
    page = kids_files.page(bundle, web_root, html_bytes)
    head = f'<base href="/arcade/v/{bundle.digest}/assets/{web_root}">'
    importmap_hash: str | None = None
    if page.importmap:
        importmap_hash = _script_hash(page.importmap)
        head += f'<script type="importmap">{page.importmap}</script>'
    if voices := kids_files.voices(bundle, web_root):
        # Only a page of the active version may clear out old clips: an older one does not know the newer ones.
        config = json.dumps({"digest": bundle.digest, "active": active, "audio": voices}, separators=(",", ":"))
        head += (f'<script type="application/json" id="cozy-kids-blobs">{config}</script>'
                 f'<script src="{kids_files.BOOST_URL}"></script>')
    return _inject_head_snippet(page.html, head.encode("utf-8")), importmap_hash


def _script_hash(script: str) -> str:
    return f"'sha256-{base64.b64encode(hashlib.sha256(script.encode('utf-8')).digest()).decode('ascii')}'"


def _is_active(bundle: Package, request: Request) -> bool:
    packages = getattr(request.app.state, "arcade_packages", None)
    return bundle is local_package() or (packages is not None and packages.active == bundle.digest)


# Safari has no `rel=prefetch`, and the shelf is on another origin, so a hidden frame preloads the scripts where games look.
# Not `fetch()`: WebKit does not always hand what it fetched to a later script.
_KIDS_WARM_SCRIPT = (
    "for(const path of location.hash.slice(1).split(',').slice(0,16))"
    "if(/^\\/arcade\\/b\\/[0-9a-f]{64}\\.js$/.test(path))"
    "document.head.append(Object.assign(document.createElement('link'),"
    "{rel:'preload',as:'script',crossOrigin:'anonymous',fetchPriority:'low',href:path}))"
)


@router.get("/w/kids-warm", include_in_schema=False)
def kids_warm(request: Request):
    policy = (f"default-src 'none'; script-src 'self' {_script_hash(_KIDS_WARM_SCRIPT)}; base-uri 'none'; "
              f"form-action 'none'; frame-ancestors {' '.join(frame_parents(request))}")
    return HTMLResponse(f"<!doctype html><head><title>Cozy Kids</title><script>{_KIDS_WARM_SCRIPT}</script>",
                        headers={**WEB_BUNDLE_HEADERS, "X-Content-Type-Options": "nosniff", "Content-Security-Policy": policy})


def _serve_web_bundle_asset(
    game_id: str,
    digest: str,
    asset_path: str,
    request: Request,
    *,
    allow_kids_frame: bool = False,
    monitor_prefix: str = "",
) -> Response:
    bundle = _resolve_share_bundle(request, digest)
    if bundle is None:
        raise HTTPException(404)
    game = bundle.game(game_id)
    if game is None or game.get("kind") != "web_bundle":
        raise HTTPException(404)
    web_root = game.get("web_root")
    if not isinstance(web_root, str) or not web_root.startswith("web/") or not web_root.endswith("/"):
        raise HTTPException(404)

    raw_rel = asset_path.lstrip("/")
    if not raw_rel:
        rel = "index.html"
    else:
        if "\\" in raw_rel or "\x00" in raw_rel:
            raise HTTPException(404)
        parsed = PurePosixPath(raw_rel)
        if parsed.is_absolute() or ".." in parsed.parts or any(part in {"", "."} for part in parsed.parts):
            raise HTTPException(404)
        rel = parsed.as_posix()

    found = bundle.file(web_root + rel)
    if not found:
        raise HTTPException(404)
    if game_id == "openbf" and (address := _openbf_address(bundle, rel)):
        return RedirectResponse(address, status_code=307, headers=dict(WEB_BUNDLE_HEADERS))
    safe_rel = CACHEABLE_WEB_ENGINE_FILES.get(rel)
    if safe_rel is not None:
        return RedirectResponse(
            url=f"/arcade/v/{bundle.digest}/assets/{web_root}{safe_rel}",
            status_code=307,
            headers=dict(WEB_BUNDLE_HEADERS),
        )
    path, content_type = found
    headers = dict(WEB_BUNDLE_HEADERS)
    if content_type.startswith("text/html"):
        kids_game = allow_kids_frame and is_kids(game)
        frameable = allow_kids_frame and is_kids_embeddable(game_id, game)
        csp = web_bundle_csp(
            request,
            frame_ancestors=frame_parents(request) if frameable else None,
            # Only the first page has the loading screen, which reports its own failures to this one address.
            reports=rel == "index.html",
        )
        if rel == "index.html":
            body = page = path.read_bytes()
            if kids_game:
                body, importmap_hash = _kids_head_boost(bundle, web_root, body, _is_active(bundle, request))
                if importmap_hash:
                    csp = csp.replace("script-src 'self'", f"script-src 'self' {importmap_hash}", 1)
            headers["Content-Security-Policy"] = csp
            monitor_src = f"{monitor_prefix}cozy-perf-auto.mjs?game={game_id}" if kids_game and monitor_prefix else f"cozy-perf-auto.mjs?game={game_id}"
            # Last, so that it comes after a game's import map and never delays the game.
            monitor = f'<script type="module" async src="{monitor_src}"></script>'
            body = with_screen(bundle, game_id, game, body, first_files(bundle, web_root, page), monitor_prefix if kids_game else "")
            return HTMLResponse(body + monitor.encode("ascii"), headers={"X-Content-Type-Options": "nosniff", **headers})
        headers["Content-Security-Policy"] = csp
    return send_file(path, web_media_type(rel, content_type), request.headers.get("accept-encoding", ""), headers)


@router.get("/s/{code}/data/maps.json")
def web_share_maps_manifest(
    code: str,
    shares: WebShareStore = Depends(web_share_store),
    cache: EphemeralAssetCache = Depends(ephemeral_cache),
):
    share = shares.resolve(code)
    if share is None:
        raise HTTPException(404)
    return _serve_web_bundle_maps_manifest(share["game"], cache)


@router.post("/s/{code}/data/maps/warm")
def web_share_warm_maps(code: str):
    raise HTTPException(404)


@router.get("/s/{code}/data/maps/{filename}")
def web_share_map_file(
    code: str,
    filename: str,
    shares: WebShareStore = Depends(web_share_store),
    cache: EphemeralAssetCache = Depends(ephemeral_cache),
):
    share = shares.resolve(code)
    if share is None:
        raise HTTPException(404)
    return _serve_web_bundle_map_file(share["game"], filename, cache)


@router.get("/s/{code}/profile")
def web_share_get_profile(
    code: str,
    request: Request,
    shares: WebShareStore = Depends(web_share_store),
    profiles: WebProfileStore = Depends(web_profile_store),
):
    share = shares.resolve(code)
    if share is None:
        raise HTTPException(404)
    return _serve_web_bundle_get_profile(share["game"], request, profiles)


@router.put("/s/{code}/profile")
async def web_share_put_profile(
    code: str,
    request: Request,
    shares: WebShareStore = Depends(web_share_store),
    profiles: WebProfileStore = Depends(web_profile_store),
):
    share = shares.resolve(code)
    if share is None:
        raise HTTPException(404)
    return await _serve_web_bundle_put_profile(share["game"], request, profiles)


@router.get("/s/{code}/{asset_path:path}")
def web_share_asset(
    code: str,
    asset_path: str,
    request: Request,
    shares: WebShareStore = Depends(web_share_store),
):
    share = shares.resolve(code)
    if share is None:
        raise HTTPException(404)
    return _serve_web_bundle_asset(share["game"], share["digest"], asset_path, request)


@router.get("/w/{ticket}")
def member_web_launch_redirect(ticket: str, request: Request):
    if not LAUNCH_TICKET_RE.fullmatch(ticket) or verify_launch_ticket(ticket) is None:
        raise HTTPException(404)
    safe_ticket = "".join(_SAFE_TICKET_CHARS[ch] for ch in ticket)
    return RedirectResponse(
        url=_with_query(f"/arcade/w/{safe_ticket}/", request),
        status_code=307,
        headers={"Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer"},
    )


@router.get("/w/{ticket}/data/maps.json")
def member_web_launch_maps_manifest(
    ticket: str,
    request: Request,
    cache: EphemeralAssetCache = Depends(ephemeral_cache),
):
    claims = verify_launch_ticket(ticket, allow_scope=PRELOAD_SCOPE)
    if claims is None:
        raise HTTPException(404)
    return _serve_web_bundle_maps_manifest(claims["game"], cache, request=request, owner_user_id=claims["user_id"])


@router.post("/w/{ticket}/data/maps/warm")
def member_web_launch_warm_maps(
    ticket: str,
    payload: WarmMapsRequest,
    request: Request,
    cache: EphemeralAssetCache = Depends(ephemeral_cache),
):
    claims = verify_launch_ticket(ticket, allow_scope=PRELOAD_SCOPE)
    if claims is None:
        raise HTTPException(404)
    game_id = claims["game"]
    requested = list(dict.fromkeys(payload.files))
    base_headers = dict(WEB_BUNDLE_HEADERS)
    if any(not is_allowed_asset_name(name, game_id) for name in requested):
        return JSONResponse(
            {"error": {"code": "invalid_request"}},
            status_code=422,
            headers={**base_headers, "X-Content-Type-Options": "nosniff"},
        )
    local_maps = cache.game_maps(game_id)
    local_hits: dict[str, dict] = {}
    fridge_needed: list[str] = []
    for name in requested:
        local_path = local_maps.get(name)
        if local_path is not None:
            local_hits[name] = {
                "name": name,
                "state": "hot",
                "size": local_path.stat().st_size,
                "source": "ephemeral",
            }
        else:
            fridge_needed.append(name)
    if not fridge_needed:
        return JSONResponse(
            {"items": [local_hits[name] for name in requested], "missing": []},
            headers={**base_headers, "X-Content-Type-Options": "nosniff"},
        )
    resp = warm_fridge_maps(request, claims["user_id"], game_id, fridge_needed, base_headers)
    if resp.status_code != 200 or not local_hits:
        return resp
    body = json.loads(resp.body)
    fridge_by_name = {item["name"]: item for item in body.get("items", [])}
    merged_items = [
        local_hits[name] if name in local_hits else fridge_by_name[name]
        for name in requested
        if name in local_hits or name in fridge_by_name
    ]
    return JSONResponse(
        {"items": merged_items, "missing": body.get("missing", [])},
        headers={**base_headers, "X-Content-Type-Options": "nosniff"},
    )


@router.get("/w/{ticket}/data/maps/{filename}")
@replies_after_thaw
def member_web_launch_map_file(
    ticket: str,
    filename: str,
    request: Request,
    cache: EphemeralAssetCache = Depends(ephemeral_cache),
):
    claims = verify_launch_ticket(ticket, allow_scope=PRELOAD_SCOPE)
    if claims is None:
        raise HTTPException(404)
    return _serve_web_bundle_map_file(claims["game"], filename, cache, request=request, owner_user_id=claims["user_id"])


def _launch_claims_for(ticket: str, game_id: str) -> dict:
    claims = verify_launch_ticket(ticket)
    if claims is None or claims["game"] != game_id:
        raise HTTPException(404)
    return claims


@router.get("/w/{ticket}/arcade/{game_id}/fridge/files")
def member_web_launch_fridge_files(ticket: str, game_id: str, request: Request):
    claims = _launch_claims_for(ticket, game_id)
    return fridge_files_listing(request, claims["user_id"], game_id, dict(WEB_BUNDLE_HEADERS))


@router.get("/w/{ticket}/arcade/{game_id}/fridge/file/{member_path:path}")
@replies_after_thaw
def member_web_launch_fridge_file(ticket: str, game_id: str, member_path: str, request: Request):
    claims = _launch_claims_for(ticket, game_id)
    resp = serve_fridge_file(request, claims["user_id"], game_id, member_path, dict(WEB_BUNDLE_HEADERS))
    if resp is None:
        raise HTTPException(404)
    return resp


@router.get("/bo1/profile")
def bo1_get_profile(request: Request, profiles: WebProfileStore = Depends(web_profile_store)):
    return _serve_web_bundle_get_profile("bo1", request, profiles)


@router.put("/bo1/profile")
async def bo1_put_profile(request: Request, profiles: WebProfileStore = Depends(web_profile_store)):
    return await _serve_web_bundle_put_profile("bo1", request, profiles)


@router.get("/bo1/profile/ranked")
def bo1_get_ranked_profile(request: Request, profiles: WebProfileStore = Depends(web_profile_store)):
    return _serve_web_bundle_get_profile("bo1-ranked", request, profiles)


@router.put("/bo1/profile/ranked")
async def bo1_put_ranked_profile(request: Request, profiles: WebProfileStore = Depends(web_profile_store)):
    return await _serve_web_bundle_put_profile("bo1-ranked", request, profiles)


@router.get("/w/{ticket}/profile")
def member_web_launch_get_profile(
    ticket: str,
    request: Request,
    profiles: WebProfileStore = Depends(web_profile_store),
):
    claims = verify_launch_ticket(ticket)
    if claims is None:
        raise HTTPException(404)
    return _serve_web_bundle_get_profile(claims["game"], request, profiles, expected_user=claims.get("user_id"))


@router.put("/w/{ticket}/profile")
async def member_web_launch_put_profile(
    ticket: str,
    request: Request,
    profiles: WebProfileStore = Depends(web_profile_store),
):
    claims = verify_launch_ticket(ticket)
    if claims is None:
        raise HTTPException(404)
    return await _serve_web_bundle_put_profile(claims["game"], request, profiles, expected_user=claims.get("user_id"))


@router.get("/w/{ticket}/{asset_path:path}")
def member_web_launch_asset(
    ticket: str,
    asset_path: str,
    request: Request,
):
    claims = verify_launch_ticket(ticket)
    if claims is None:
        raise HTTPException(404)
    safe_ticket = "".join(_SAFE_TICKET_CHARS[ch] for ch in ticket)
    return _serve_web_bundle_asset(
        claims["game"],
        claims["digest"],
        asset_path,
        request,
        allow_kids_frame=True,
        monitor_prefix=f"/arcade/w/{safe_ticket}/",
    )


class RelayAuthorizeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    room: str = Field(min_length=4, max_length=32)
    user_id: str = Field(min_length=1, max_length=64)
    profile: str = Field(min_length=1, max_length=16)
    seat_id: int = Field(ge=0, le=65535)
    membership_seq: int = Field(default=0, ge=0)


@router.post("/internal/relay/authorize", include_in_schema=False)
def internal_relay_authorize(payload: RelayAuthorizeRequest, request: Request):
    """Authoritative membership & ban check for projects/arcade-relay/ on peer join (survives relay restarts)."""
    secret = os.environ.get("ARCADE_RELAY_ADMIN_SECRET", "").strip()
    auth = request.headers.get("authorization", "")
    token = auth.removeprefix("Bearer ")
    if len(secret) < 16 or auth == token or not hmac.compare_digest(token, secret):
        raise HTTPException(403, "forbidden")

    from . import bo1_rooms, mw3_rooms, openbf_rooms

    if payload.profile == "ipv4_12":
        hub = bo1_rooms.bo1_hub(request)
    elif payload.room.startswith(mw3_rooms.CODE_PREFIX):
        hub = mw3_rooms.mw3_hub(request)
    else:
        hub = openbf_rooms.openbf_hub(request)

    room = hub.rooms.get(payload.room)
    if room is None:
        return {"allow": False, "code": 4410, "reason": "room is closed"}
    if payload.user_id in room.banned:
        return {"allow": False, "code": 4403, "reason": "banned from room"}
    member = room.members.get(payload.user_id)
    if member is None:
        return {"allow": False, "code": 4404, "reason": "not a member of this room"}
    if payload.membership_seq and getattr(member, "membership_seq", 0) > payload.membership_seq:
        return {"allow": False, "code": 4403, "reason": "stale membership ticket"}
    if not hub.on_wt_relay(room):
        return {"allow": False, "code": 4401, "reason": "this room is on the other relay"}
    hub.wt_joined(member)
    wt_relay_note_join(payload.room, payload.user_id)
    return {"allow": True, "code": 0, "reason": ""}
