"""App manager with separate loopback and explicitly configured hosted modes."""

import asyncio
import base64
from contextlib import asynccontextmanager, contextmanager

import hmac
import hashlib
import html
import json
import logging
import os
import secrets
import threading
import time
import uuid
from pathlib import Path
from typing import Annotated, Literal
from urllib.parse import quote

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Path as RoutePath, Query, Request, WebSocket
from fastapi.responses import HTMLResponse, RedirectResponse, Response
from starlette.datastructures import Headers
from starlette.concurrency import run_in_threadpool
from starlette.requests import HTTPConnection
from pydantic import BaseModel, Field, ConfigDict, StrictBool, field_validator

from .backups import BackupRejected, Backups, INTERVAL
from .core import (CADDY_SOCKET, Store, allowed, canonical_role, digest, hostname, proxy_config,
                   reload_caddy, role_for, route_for_host, service_name, slug)
from . import text_files
from .tool_helpers import TRANSFER_LIMIT
from .changes_page import render_changes_page
from .portal_assets import router as portal_assets_router
from .portal_content import landing_page, router as portal_content_router
from .settings import Settings
from .edge_apps import reconcile_edge_apps
from request_validation import install as install_validation
from .hosted_auth import HostedAuth, BROWSER_HEADERS, form_fields
from .boat_client import BoatError, LocalMockBoatClient, RealBoatClient, PORT, wait_machine
from .proxy import PRIVATE_HEADERS, WakeProxy
from .steward import Steward, StewardConflict
from .steward_portal import dashboard
from uuid import UUID
from .supabase_backups import (
    RemoteBackupWorker,
    RemoteBackups,
    StorageBackupError,
    StorageBackupSettings,
    SupabaseStorage,
)

settings = Settings.load()

state = Path(os.environ.get("APPS_STATE", "/state"))
state.mkdir(parents=True, exist_ok=True)
store = Store(state / "registry.sqlite3")
job_changed = threading.Condition(store.lock)
users = {} if settings.hosted else json.loads(Path(os.environ.get("APPS_USERS", "/run/users.json")).read_text())
hosted_auth = HostedAuth(settings, store) if settings.hosted else None
config_path = Path(os.environ.get("APPS_PROXY_CONFIG", "/proxy/Caddyfile"))
creators = set(filter(None, os.environ.get("APPS_CREATORS", "" if settings.hosted else "owner").split(",")))
runtime = None
if settings.runtime == "docker":
    from .docker_runtime import Runtime

    runtime = Runtime()
boat = None
if not runtime:
    boat = RealBoatClient() if settings.runtime == "boat" else LocalMockBoatClient(state / "mock-workspaces")
wake_proxy = WakeProxy(store, boat, secure=settings.hosted) if boat else None
steward = Steward(store, boat, wake_proxy, state / "backups") if boat else None
backups = Backups(store, runtime, state) if runtime else None
offsite_settings = StorageBackupSettings.load() if runtime else None
offsite = RemoteBackups(SupabaseStorage(offsite_settings), state, store) if offsite_settings else None
remote_backup_worker = RemoteBackupWorker(offsite, store) if offsite else None
proxy_lock = threading.RLock()
transfer_slots = threading.BoundedSemaphore(2)
transfer_users = set()
inspection_slots = threading.BoundedSemaphore(2)
inspection_cache = {}
changes_slots = threading.BoundedSemaphore(2)
# Long polls hold a worker thread; keep most of the 40-thread pool free for
# forward-auth and other sync routes. Over the cap, a read returns immediately.
wait_slots = threading.BoundedSemaphore(8)
UPLOAD_BODY_TIMEOUT = 30


def write_proxy_config():
    config_path.parent.mkdir(parents=True, exist_ok=True)
    temp = config_path.with_suffix(".tmp")
    config = proxy_config(store.all(), settings)
    temp.write_text(config)
    temp.replace(config_path)
    return config


@asynccontextmanager
async def lifespan(app):
    if settings.edge_manifest is not None:
        reconcile_edge_apps(store, settings.edge_manifest)
    if steward:
        raw_bindings = os.getenv("APPS_BOAT_BINDINGS", "").strip()
        bindings = json.loads(raw_bindings) if raw_bindings else {}
        for record in store.all():
            if record.get("runtime") == "edge":
                continue
            changed = False
            status = record["status"]
            binding = bindings.get(record["name"]) if isinstance(bindings, dict) else None
            if not record.get("sandbox_id") and isinstance(binding, dict) and binding.get("sandbox_id"):
                record["sandbox_id"] = str(binding["sandbox_id"]).strip()
                if binding.get("service_command"):
                    record["service_command"] = str(binding["service_command"])
                record["status"] = "stopped"
                changed = True
            elif status == "creating" and record.get("allocation_key"):
                record["status"] = "error"
            elif not record.get("sandbox_id") and not record.get("allocation_key"):
                record["status"] = "maintenance"
            elif status in {"waking", "stopping"}:
                record["status"] = "stopped"
            if changed or record["status"] != status:
                store.put(record)
        config = write_proxy_config()
        if Path(CADDY_SOCKET).is_socket():
            try:
                await asyncio.to_thread(reload_caddy, config)
            except RuntimeError:
                logging.getLogger(__name__).warning("Caddy admin socket is unavailable at startup")
        steward.start()
    stop = threading.Event()
    workers = [threading.Thread(target=worker.run, args=(stop,), daemon=True)
               for worker in (backups, remote_backup_worker) if worker]
    for worker in workers:
        worker.start()
    try:
        yield
    finally:
        if steward:
            await steward.close()
            await wake_proxy.close()
            await boat.close()
        stop.set()
        for worker in workers:
            await asyncio.to_thread(worker.join)


app = FastAPI(title="Cozy Commons apps", lifespan=lifespan)
install_validation(app)
app.include_router(portal_assets_router)
app.include_router(portal_content_router)
if hosted_auth:
    hosted_auth.install(app)
# A restarted manager cannot reliably continue monitoring an old Docker exec.
if runtime:
    for old_job in store.all("jobs"):
        if old_job["status"] == "running":
            old_job.update(
                status="interrupted",
                error="Manager restarted; inspect the app before retrying",
            )
            store.put(old_job, "jobs")


async def authorize_app_request(request, host, *, edge=False):
    current, published = route_for_host(store, host, settings) or (None, None)
    if not current or (current.get("runtime") == "edge") != edge:
        raise HTTPException(404, "App not available")
    who = None
    public = published["public"]
    entry = hosted_auth.session(request) if hosted_auth and (edge or not public) else None
    if public and not entry:
        return current, published, who
    if hosted_auth:
        if not hosted_auth.same_app(request, current["name"]):
            raise HTTPException(403, "Origin denied" if public else "Open this app directly to use its sign-in")
        cached_entry, who = getattr(request.state, "verified_app_session", (None, None))
        if entry and entry is not cached_entry:
            who = await run_in_threadpool(hosted_auth.user, entry["token"])
            request.state.verified_app_session = entry, who
        if not entry or hosted_auth.session(request) is not entry:
            who = None
    else:
        who = _identify(request)

    # Re-read after the potentially slow upstream auth check.
    current, published = route_for_host(store, host, settings) or (None, None)
    if not current or (current.get("runtime") == "edge") != edge:
        raise HTTPException(404, "App not available")
    if hosted_auth and not who and (not public or not published["public"]):
        if request.scope["type"] == "http" and request.scope["method"] in {"GET", "HEAD"}:
            raise HTTPException(303, "", {**BROWSER_HEADERS, "Location": "/_commons/login"})
        raise HTTPException(401, "Sign in to Cozy Commons Apps")
    if not published["public"] and not allowed(current, who, "member" if edge or published.get("viewers") else "contributor"):
        raise HTTPException(403 if allowed(current, who) else 404, "App not available")
    return current, published, who


EDGE_AUTHORIZE_PATH = "/api/internal/edge/authorize"


class EdgeRequest(BaseModel):
    host: str = Field(max_length=253)
    method: str = Field(pattern=r"^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,32}$")
    path: str = Field(pattern=r"^/")
    origin: str | None = None
    cookie: str | None = None
    referer: str | None = None
    sec_fetch_site: str | None = None
    sec_fetch_mode: str | None = None
    sec_fetch_dest: str | None = None
    upgrade: str | None = None
    authorization: str | None = None
    apps_caller: str | None = None

    def browser_request(self) -> HTTPConnection:
        headers = {
            "host": self.host, "origin": self.origin, "cookie": self.cookie, "referer": self.referer,
            "sec-fetch-site": self.sec_fetch_site, "sec-fetch-mode": self.sec_fetch_mode,
            "sec-fetch-dest": self.sec_fetch_dest, "upgrade": self.upgrade,
        }
        try:
            raw_headers = [(name.encode(), value.encode("latin-1"))
                           for name, value in headers.items() if value is not None]
        except UnicodeEncodeError:
            raise HTTPException(400, "Invalid browser headers") from None
        return HTTPConnection({
            "type": "websocket" if self.upgrade else "http",
            "method": self.method, "path": self.path, "headers": raw_headers,
        })


@app.post(EDGE_AUTHORIZE_PATH, include_in_schema=False)
async def edge_authorize(browser: EdgeRequest):
    try:
        if browser.apps_caller is not None:
            secret = settings.caller_secret
            if not secret or not hmac.compare_digest(browser.apps_caller.encode(), secret.encode()):
                raise HTTPException(403, "Apps caller not recognized")
            authorization = browser.authorization or ""
            if not authorization.startswith("Bearer ") or not authorization[7:].strip():
                raise HTTPException(401, "Sign in to Cozy Commons Apps")
            who = await run_in_threadpool(hosted_auth.user, authorization[7:])
            if not who:
                raise HTTPException(401, "Sign in to Cozy Commons Apps")
            record, route = route_for_host(store, browser.host, settings) or (None, None)
            if (not record or record.get("runtime") != "edge"
                    or (not route["public"] and not allowed(record, who, "member"))):
                raise HTTPException(403, "App not available")
            if record["status"] == "maintenance":
                raise HTTPException(503, "App is under maintenance")
            return {"action": "allow", "role": role_for(record, who) or "member", "user_id": who,
                    "public_route": route["public"], "caller": "mcp"}
        record, route, who = await authorize_app_request(browser.browser_request(), browser.host, edge=True)
    except HTTPException as exc:
        if exc.status_code == 303:
            return {"action": "redirect", "location": exc.headers["Location"]}
        if exc.status_code in {401, 403, 404}:
            return {"action": "deny", "status": 401 if exc.status_code == 401 else 403, "detail": exc.detail}
        raise
    if record["status"] == "maintenance":
        raise HTTPException(503, "App is under maintenance")
    return {"action": "allow", "role": (role_for(record, who) or "member") if who else "public",
            "user_id": who, "public_route": route["public"]}


class AppHostIngress:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] not in {"http", "websocket"}:
            await self.app(scope, receive, send)
            return
        headers = Headers(scope=scope)
        hosts = headers.getlist("host")
        host = hosts[0] if len(hosts) == 1 else ""
        if not settings.hosted and host.endswith(":8090"):
            host = host.removesuffix(":8090")
        found = route_for_host(store, host, settings)
        ws = scope["type"] == "websocket"
        request = WebSocket(scope, receive, send) if ws else Request(scope, receive)
        if not found or found[0].get("runtime") == "edge":
            local_health = (
                not found and scope.get("path") == "/health" and request.client
                and request.client.host in {"127.0.0.1", "::1"}
            )
            local_portal = not settings.hosted and (
                host in {"testserver", "localhost", "localhost:8091", "127.0.0.1", "127.0.0.1:8091"}
            )
            if host == settings.portal or local_portal or local_health:
                await self.app(scope, receive, send)
            elif ws:
                await request.close(code=1008)
            else:
                await Response("Unknown app host", 404)(scope, receive, send)
            return
        record, route = found
        if scope["path"].startswith("/_commons/"):
            if not ws and hosted_auth:
                await self.app(scope, receive, send)
            elif ws:
                await request.close(code=1008)
            else:
                await Response(status_code=404)(scope, receive, send)
            return

        async def authorize():
            current, published, _ = await authorize_app_request(request, host)
            if current.get("sandbox_id") != record.get("sandbox_id") or published["port"] != route["port"]:
                raise HTTPException(404, "App route changed")
            return published

        try:
            route = await authorize()
            if ws:
                await wake_proxy.websocket(request, record, route, authorize)
                return
            response = await wake_proxy.forward(request, record, route, authorize)
        except HTTPException as exc:
            if ws:
                await request.close(code=1008)
                return
            response = Response(exc.detail, exc.status_code, {**PRIVATE_HEADERS, **(exc.headers or {})})
        await response(scope, receive, send)


# The Docker workspace API remains available only through the legacy local
# Compose profile. The Boat manager exposes the Steward surface.
legacy_api = app if runtime else APIRouter()


@app.middleware("http")
async def reject_cross_origin_mutations(request: Request, call_next):
    if request.url.path == EDGE_AUTHORIZE_PATH:
        if not hosted_auth or request.headers.get("host") != settings.portal:
            return Response(status_code=404, headers=PRIVATE_HEADERS)
        try:
            hosted_auth.require_edge(request)
        except HTTPException as exc:
            return Response(exc.detail, status_code=exc.status_code, headers=PRIVATE_HEADERS)
    origin = request.headers.get("origin")
    if settings.hosted:
        # Cookies only authorize browser reads. Even bearer-authenticated writes
        # from browsers must originate on the central portal, except per-host
        # session/logout endpoints with their own exact Origin check.
        allowed_origins = {settings.url(settings.portal)}
        auth_path = request.url.path in {"/_commons/session", "/_commons/logout"}
    else:
        allowed_origins = {"http://admin.localhost:8090", "http://127.0.0.1:8091"}
        auth_path = False
    if request.method not in {"GET", "HEAD", "OPTIONS"} and origin and origin not in allowed_origins and not auth_path:
        return Response("Cross-origin platform mutation denied", status_code=403)
    response = await call_next(request)
    if settings.hosted:
        response.headers['Cache-Control'] = 'no-store'
        response.headers.setdefault('Referrer-Policy', 'no-referrer')
        response.headers.setdefault('X-Content-Type-Options', 'nosniff')
        response.headers.setdefault('Content-Security-Policy', BROWSER_HEADERS['Content-Security-Policy'] + "; style-src 'unsafe-inline'")
    return response


if wake_proxy:
    app.add_middleware(AppHostIngress)

def identify(request: Request):
    # Only request-local memoization: browser routes consult Auth once while
    # every subsequent HTTP request still revalidates identity and membership.
    if not hasattr(request.state, 'apps_identity'):
        request.state.apps_identity = _identify(request)
    return request.state.apps_identity


def _identify(request: Request):
    header = request.headers.get("authorization", "")
    token = ""
    user = None
    if header.startswith("Bearer "):
        token = header[7:]
    elif header.startswith("Basic "):
        try:
            user, token = (
                base64.b64decode(header[6:], validate=True).decode().split(":", 1)
            )
        except (ValueError, UnicodeDecodeError):
            pass
    if token and not hosted_auth:
        if user is None and runtime:
            for record in store.all():
                if hmac.compare_digest(digest(token), record.get("app_token_hash", "")):
                    return "app:" + record["name"]
        for name, expected in users.items():
            if (user is None or user == name) and hmac.compare_digest(token, expected):
                return name
    if hosted_auth:
        return hosted_auth.identify(request)
    return None


def identity(request: Request):
    result = identify(request)
    if result is None:
        raise HTTPException(
            401,
            "Sign in to Cozy Commons Apps" if settings.hosted else "Sign in with a local username and its token",
            headers={"WWW-Authenticate": "Bearer" if settings.hosted else 'Basic realm="Cozy Commons local"'},
        )
    if result.startswith("app:"):
        expected = "/api/apps/" + result[4:] + "/routes/"
        if request.method not in {"PUT", "DELETE"} or not request.url.path.startswith(
            expected
        ):
            raise HTTPException(
                403, "Container capability only permits publishing this app's ports"
            )
    return result


def portal_identity(request: Request):
    if not hosted_auth:
        return identity(request)
    if request.headers.get("host") != settings.portal:
        raise HTTPException(404, "Changes are available only in the Apps portal")
    session = hosted_auth.session(request)
    if not session:
        raise HTTPException(401, "Sign in to Cozy Commons Apps")
    who = hosted_auth.user(session["token"])
    if not who:
        raise HTTPException(401, "Sign in to Cozy Commons Apps")
    return who

def authorized(name, who, required="viewer"):
    record = store.get(name)
    if not record or not allowed(record, who, "viewer"):
        raise HTTPException(404, "App not found")
    if not allowed(record, who, required):
        raise HTTPException(403, "Insufficient app permissions")
    return record


def ready(record):
    if record["status"] != "running" or runtime.status(record["name"]) != "running":
        raise HTTPException(409, "App is not running")


def public_record(record, who):
    status = record["status"]
    if record.get("runtime") != "edge":
        if runtime and status in {"running", "stopped"}:
            status = runtime.status(record["name"])
        elif steward and not record.get("sandbox_id"):
            status = "maintenance"
    return {
        "name": record["name"],
        "repository": record.get("repository"),
        "status": status,
        "role": role_for(record, who) or "contributor",
        "routes": {
            name: {**route, "url": settings.url(hostname(record["name"], name, settings))}
            for name, route in record["routes"].items()
        },
    }


def route_audience(route):
    # Private routes default to contributors: whatever the server returns may
    # include source, so viewers see a route only when it was published for them.
    if route["public"]:
        return "public"
    return "members" if route.get("viewers") else "contributors"


def sync_proxy():
    with proxy_lock:
        config = write_proxy_config()
        if runtime:
            runtime.reload_proxy()
        elif settings.hosted or Path(CADDY_SOCKET).is_socket():
            reload_caddy(config)


@app.exception_handler(ValueError)
async def invalid(request, exc):
    return Response(
        json.dumps({"detail": str(exc)}), status_code=422, media_type="application/json"
    )


@app.get("/health")
def health():
    return {"status": "ok", "mode": "hosted" if settings.hosted else "local-prototype"}


@app.get("/", response_class=HTMLResponse)
def index(request: Request):
    if hosted_auth and steward:
        session = hosted_auth.session(request)
        who = hosted_auth.user(session["token"]) if session else None
        if not who or hosted_auth.session(request) is not session:
            return HTMLResponse(landing_page())
        records = []
        for record in store.all():
            if allowed(record, who):
                view = public_record(record, who)
                if allowed(record, who, "owner"):
                    view["members"] = canonical_members(record)
                records.append(view)
        return HTMLResponse(dashboard(records, steward.history, session["csrf"], who))
    who = identity(request)
    rows = []
    for record in store.all():
        if not allowed(record, who):
            continue
        view = public_record(record, who)
        links = " · ".join(
            f'<a href="{html.escape(route["url"])}">{html.escape(name)}</a> ({route_audience(route)})'
            for name, route in view["routes"].items()
        )
        changes = (
            f'<a href="/apps/{quote(view["name"], safe="")}/changes">Changes</a>'
            if view["role"] in {"owner", "contributor"} else ""
        )
        rows.append(
            f"<tr><td>{html.escape(view['name'])}</td><td>{view['status']}</td><td>{view['role']}</td><td>{links or 'No published ports'}</td><td>{changes}</td></tr>"
        )
    return (
        '<!doctype html><html><head><meta name="viewport" content="width=device-width"><link rel="icon" type="image/svg+xml" href="/favicon.svg"><title>Apps</title><style>body{font:16px system-ui;max-width:900px;margin:48px auto;padding:0 24px;color:#292b26;background:#f7f6f1}table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:16px 8px;border-bottom:1px solid #ddd}a{color:#375c49}</style></head><body><h1>Apps</h1><table><tr><th>App</th><th>Status</th><th>Role</th><th>Services</th><th>Changes</th></tr>'
        + "".join(rows)
        + "</table>"
        + (f'<p>Your Commons user ID: <code>{html.escape(who)}</code></p><p>Synthetic-data pilot. Agent tools are on the Cozy Commons connector.</p><form action="/_commons/logout" method="post"><button>Sign out of Apps</button></form>' if settings.hosted else "")
        + "</body></html>"
    )


@legacy_api.get("/apps/{name}/changes", response_class=HTMLResponse)
def app_changes(name: str, who=Depends(portal_identity)):
    authorized(name, who, "contributor")
    lock = store.app_lock(name)
    if not lock.acquire(blocking=False):
        return render_changes_page(
            name, error="App is busy; retry after maintenance.", status_code=409
        )
    try:
        record = authorized(name, who, "contributor")
        try:
            ready(record)
        except HTTPException as exc:
            if exc.status_code != 409:
                raise
            return render_changes_page(
                name,
                error="App is stopped or unavailable. Start it to inspect Git changes.",
                status_code=409,
            )
        if not changes_slots.acquire(blocking=False):
            return render_changes_page(
                name, error="Git inspection is busy; retry shortly.", status_code=429
            )
        try:
            result = runtime.changes(name)
        except Exception:
            return render_changes_page(
                name, error="Git inspection is unavailable; retry shortly.", status_code=503
            )
        finally:
            changes_slots.release()
        return render_changes_page(name, result=result)
    finally:
        lock.release()


def runtime_details(name):
    with store.lock:
        cached = inspection_cache.get(name)
        if cached and time.monotonic() - cached[0] < 5:
            return cached[1]
    if not inspection_slots.acquire(blocking=False):
        return {"usage": None, "diagnostic": "Runtime inspection busy; retry shortly"}
    try:
        details = runtime.inspect(name)
        with store.lock:
            if len(inspection_cache) >= 128 and name not in inspection_cache:
                inspection_cache.pop(next(iter(inspection_cache)))
            inspection_cache[name] = (time.monotonic(), details)
        return details
    except Exception:
        return {"usage": None, "diagnostic": "Runtime inspection unavailable"}
    finally:
        inspection_slots.release()


@app.get("/api/apps")
def list_apps(details: bool = False, who=Depends(identity)):
    result = []
    for record in store.all():
        if allowed(record, who):
            view = public_record(record, who)
            if details and runtime:
                view["runtime"] = runtime_details(record["name"])
            result.append(view)
    return result


class Create(BaseModel):
    name: str = Field(max_length=30)


@legacy_api.post("/api/apps", status_code=201)
def create(body: Create, request: Request, who=Depends(identity)):
    if who.startswith("app:"):
        raise HTTPException(403, "An app cannot create other apps")
    can_create = hosted_auth.can_create(request.headers.get('authorization', '')[7:], who) if hosted_auth else who in creators
    if not can_create:
        raise HTTPException(403, "Only Commons admins may create hosted apps" if hosted_auth else "App creation is not enabled for this identity")
    name = slug(body.name)
    with store.app_lock(name):
        if store.get(name):
            raise HTTPException(409, "App name already allocated")
        token = secrets.token_urlsafe(32)
        record = {
            "name": name,
            "members": {who: "owner"},
            "routes": {},
            "status": "creating",
            "next_backup_at": time.time() + INTERVAL,
            "repository": {
                "kind": "local",
                "initial_path": "/workspace",
                "default_branch": "main",
            },
            "app_token_hash": digest(token),
        }
        store.put(record)
        try:
            runtime.create(record, token)
            record["status"] = "running"
            store.put(record)
            sync_proxy()
        except Exception:
            record["status"] = "error"
            store.put(record)
            raise
    return public_record(record, who)


class Member(BaseModel):
    role: str


class AdminAppMember(BaseModel):
    model_config = ConfigDict(extra="forbid")
    role: Literal["owner", "contributor", "member", "none"]


def canonical_members(record):
    return {user: canonical_role(role) for user, role in record["members"].items()}


def update_app_member(record, user, role):
    members = canonical_members(record)
    if role != "owner":
        if record.get("runtime") == "edge" and user == record.get("owner"):
            raise HTTPException(400, "The manifest owner must retain ownership.")
        if members.get(user) == "owner" and list(members.values()).count("owner") == 1:
            raise HTTPException(400, "The app must retain at least one owner.")
    if role == "none":
        members.pop(user, None)
    else:
        members[user] = role
    record["members"] = members
    store.put(record)
    return members


@app.put("/api/apps/{name}/members/{user}")
def member(name: str, user: str, body: Member, who=Depends(identity)):
    with store.app_lock(name):
        record = authorized(name, who, "owner")
        try:
            known = str(UUID(user)) == user if settings.hosted else user in users
        except ValueError:
            known = False
        if not known:
            raise HTTPException(422, "Choose a user UUID" if settings.hosted else "Choose a known local user")
        role = canonical_role(body.role)
        if role not in {"owner", "contributor", "member", "none"}:
            raise HTTPException(422, "Choose owner, contributor, member, or none")
        return {"members": update_app_member(record, user, role)}


def require_admin_app_caller(request: Request):
    secret = settings.caller_secret
    if not secret:
        raise HTTPException(404, "Not found")
    callers = request.headers.getlist("X-Commons-Apps-Caller")
    if len(callers) != 1 or not hmac.compare_digest(callers[0].encode(), secret.encode()):
        raise HTTPException(403, "Apps caller not recognized")
    scheme, _, token = request.headers.get("Authorization", "").partition(" ")
    if scheme != "Bearer" or not token.strip():
        raise HTTPException(401, "Sign in to Cozy Commons Apps")
    who = hosted_auth.user(token) if hosted_auth else _identify(request)
    if not who or who.startswith("app:"):
        raise HTTPException(401, "Sign in to Cozy Commons Apps")
    return who


@app.get("/api/internal/admin/apps", include_in_schema=False, dependencies=[Depends(require_admin_app_caller)])
def admin_edge_apps():
    return {"apps": [
        {
            "name": record["name"],
            "url": settings.url(hostname(record["name"], "default", settings)),
            "visibility": "public" if record["routes"]["default"]["public"] else "private",
            "status": record["status"],
            "owner": record["owner"],
            "members": canonical_members(record),
        }
        for record in store.all() if record.get("runtime") == "edge"
    ]}


@app.put("/api/internal/admin/apps/{name}/members/{user_id}", include_in_schema=False,
         dependencies=[Depends(require_admin_app_caller)])
def admin_edge_app_member(name: str, user_id: UUID, body: AdminAppMember):
    name = slug(name)
    with store.app_lock(name):
        record = store.get(name)
        if not record or record.get("runtime") != "edge":
            raise HTTPException(404, "App not found")
        members = update_app_member(record, str(user_id), body.role)
        return {"name": name, "owner": record["owner"], "members": members}


class Route(BaseModel):
    port: int = Field(ge=1024, le=65535)
    public: bool = False
    viewers: bool = False


@app.put("/api/apps/{name}/routes/{service}")
def expose(name: str, service: str, body: Route, who=Depends(identity)):
    service_name(service)
    with store.app_lock(name), proxy_lock:
        record = authorized(name, who, "contributor")
        previous = dict(record["routes"])
        record["routes"][service] = body.model_dump()
        store.put(record)
        try:
            sync_proxy()
        except Exception:
            record["routes"] = previous
            store.put(record)
            write_proxy_config()
            raise HTTPException(503, "Proxy reload failed; route change was not saved")
    return public_record(record, who)


@app.delete("/api/apps/{name}/routes/{service}")
def unexpose(name: str, service: str, who=Depends(identity)):
    with store.app_lock(name), proxy_lock:
        record = authorized(name, who, "contributor")
        record["routes"].pop(service, None)
        store.put(record)
        # Authorization also denies missing routes if the proxy cannot reload.
        sync_proxy()
    return public_record(record, who)


@legacy_api.get("/authorize/{name}/{service}")
def authorize_route(name: str, service: str, request: Request):
    record = store.get(name)
    route = record and record["routes"].get(service)
    if not route:
        raise HTTPException(404, "Route not found")
    if record["status"] != "running":
        raise HTTPException(503, "App is unavailable")
    if not route["public"]:
        authorized(name, identity(request), "viewer" if route.get("viewers") else "contributor")
    return Response(status_code=204)



class Command(BaseModel):
    command: str = Field(min_length=1, max_length=16000)
    timeout: int = Field(default=120, ge=1, le=300)
    idempotency_key: str | None = Field(default=None, min_length=1, max_length=128)
    cwd: str = Field(default="/workspace", min_length=1, max_length=2000)
    model_config = ConfigDict(extra="forbid")

    @field_validator("command", "idempotency_key", "cwd")
    @classmethod
    def valid_execution(cls, value, info):
        if value is not None and (not value.strip() or "\x00" in value):
            raise ValueError("Execution fields must be nonblank and contain no NUL")
        if info.field_name == "cwd" and not value.startswith("/"):
            raise ValueError("cwd must be absolute inside the app")
        return value


def execute_job(job, command, timeout, cwd="/workspace"):
    def output(chunk):
        with store.lock:
            current = store.get(job["id"], "jobs")
            size = len(chunk.encode())
            current["output"] = (current["output"] + chunk).encode()[-65536:].decode(errors="ignore")
            current["truncated"] = current["truncated"] or current["bytes_seen"] + size > 65536
            current["bytes_seen"] += size
            store.put(current, "jobs")
            job_changed.notify_all()
    try:
        options = {"job_id": job["id"]}
        if cwd != "/workspace":
            options["cwd"] = cwd
        code = runtime.run(job["app"], command, timeout, output, **options)
        changes = {"status": "finished", "exit_code": code}
    except Exception:
        changes = {"status": "failed", "error": "Command execution failed; inspect app state before retrying"}
    with store.lock:
        current = store.get(job["id"], "jobs")
        if current.get("cancel_requested") and changes.get("exit_code") == 130:
            changes["status"] = "cancelled"
        current.update(changes, finished_at=time.time())
        store.put(current, "jobs")
        job_changed.notify_all()


def job_view(job, after=None, max_output_bytes=None):
    result = {key: value for key, value in job.items()
              if key not in {"request_hash", "caller", "idempotency_key"}}
    end = job["bytes_seen"]
    raw = job["output"].encode()
    start = end - len(raw)
    offset = 0 if after is None else max(0, after - start)
    if after is not None and after > end:
        raise HTTPException(422, "Output cursor is ahead of this job")
    if offset < len(raw) and raw[offset] & 0xc0 == 0x80:
        raise HTTPException(422, "Output cursor must be a UTF-8 boundary")
    stop = len(raw) if max_output_bytes is None else min(len(raw), offset + max_output_bytes)
    while stop > offset and stop < len(raw) and raw[stop] & 0xc0 == 0x80:
        stop -= 1
    result["output"] = raw[offset:stop].decode()
    next_cursor = start + stop
    gap = after is not None and after < start
    if after is not None:
        result["truncated"] = gap
    status = job["status"]
    state = "completed" if status == "finished" else status
    if status == "running" and job.get("cancel_requested"):
        state = "cancel_requested"
    result.update(job_id=job["id"], state=state, output_start=start,
                  available_from=start, next_cursor=next_cursor,
                  output_gap=gap, more_output=next_cursor < end,
                  output_encoding="utf-8", bytes_seen=end)
    return result


@legacy_api.post("/api/apps/{name}/exec", status_code=202)
def execute(name: str, body: Command, who=Depends(identity)):
    with store.app_lock(name):
        record = authorized(name, who, "contributor")
        job_id = digest(json.dumps([name, who, body.idempotency_key]))[:32] if body.idempotency_key else uuid.uuid4().hex
        parameters = [body.command, body.timeout]
        if body.cwd != "/workspace":
            parameters.append(body.cwd)
        request_hash = digest(json.dumps(parameters))
        previous = store.get(job_id, "jobs")
        if previous:
            if previous.get("request_hash") != request_hash:
                raise HTTPException(409, "Idempotency key already used for a different command")
            return job_view(previous)
        ready(record)
        if sum(j["status"] == "running" and j["app"] == name for j in store.all("jobs")) >= 4:
            raise HTTPException(429, "Four commands are already running")
        job = {"id": job_id, "app": name, "status": "running", "output": "",
               "bytes_seen": 0, "truncated": False, "exit_code": None,
               "request_hash": request_hash, "caller": who, "created_at": time.time()}
        store.put(job, "jobs")
        threading.Thread(target=execute_job, args=(job, body.command, body.timeout, body.cwd), daemon=True).start()
    return job_view(job)


def owned_job(name, job_id, who):
    authorized(name, who, "contributor")
    job = store.get(job_id, "jobs")
    if not job or job["app"] != name:
        raise HTTPException(404, "Job not found")
    return job


@legacy_api.get("/api/apps/{name}/jobs/{job_id}")
def job_result(name: str, job_id: str, after: int | None = Query(default=None, ge=0),
               wait_ms: int = Query(default=0, ge=0, le=10000),
               max_output_bytes: int | None = Query(default=None, ge=4, le=65536),
               wait_for: Literal["output", "completion"] = "output",
               response: Response = None, who=Depends(identity)):
    waiting = wait_ms > 0 and wait_slots.acquire(blocking=False)
    if wait_ms > 0 and not waiting:
        # Tell looping clients the wait was skipped so they back off.
        response.headers["Retry-After"] = "1"
    deadline = time.monotonic() + (wait_ms / 1000 if waiting else 0)
    try:
        with job_changed:
            while True:
                # Recheck current membership on every wake, including revocation.
                job = owned_job(name, job_id, who)
                result = job_view(job, after, max_output_bytes)
                remaining = deadline - time.monotonic()
                if job["status"] != "running" or (wait_for == "output" and result["output"]) or remaining <= 0:
                    return result
                job_changed.wait(remaining)
    finally:
        if waiting:
            wait_slots.release()


@legacy_api.post("/api/apps/{name}/jobs/{job_id}/cancel")
def cancel_job(name: str, job_id: str, who=Depends(identity)):
    with store.app_lock(name):
        job = owned_job(name, job_id, who)
        if job["status"] in {"running", "interrupted"}:
            ready(authorized(name, who, "contributor"))
            with store.lock:
                job = owned_job(name, job_id, who)
                if job["status"] not in {"running", "interrupted"}:
                    return job_view(job)
                job["cancel_requested"] = True
                store.put(job, "jobs")
            runtime.cancel(name, job_id)
        return job_view(store.get(job_id, "jobs"))


@contextmanager
def transfer_slot(who):
    with store.lock:
        if who in transfer_users:
            raise HTTPException(429, "A file transfer is already active for this caller; retry shortly")
        transfer_users.add(who)
    acquired = transfer_slots.acquire(blocking=False)
    try:
        if not acquired:
            raise HTTPException(429, "Two file transfers are already active; retry shortly")
        yield
    finally:
        if acquired:
            transfer_slots.release()
        with store.lock:
            transfer_users.remove(who)


@contextmanager
def transfer_app(name, who):
    with transfer_slot(who):
        lock = store.app_lock(name)
        if not lock.acquire(blocking=False):
            raise HTTPException(409, "App is busy; retry this transfer after maintenance")
        try:
            yield
        finally:
            lock.release()


@legacy_api.get("/api/apps/{name}/transfer")
def download_file(name: str, path: str = Query(max_length=2000),
                  max_bytes: int = Query(default=TRANSFER_LIMIT, ge=1, le=TRANSFER_LIMIT), who=Depends(identity)):
    authorized(name, who, "contributor")
    with transfer_app(name, who):
        ready(authorized(name, who, "contributor"))
        result = runtime.transfer(name, path, max_bytes=max_bytes)
    return Response(result["content"], media_type="application/octet-stream",
                    headers={"X-Content-SHA256": result["sha256"], "Cache-Control": "no-store"})


@legacy_api.put("/api/apps/{name}/transfer")
async def upload_file(name: str, request: Request, path: str = Query(max_length=2000),
                      sha256: str = Query(pattern="^[a-f0-9]{64}$"), who=Depends(identity)):
    # Bound bytes before buffering a potentially untrusted request body.
    authorized(name, who, "contributor")
    with transfer_slot(who):
        content = bytearray()
        try:
            async with asyncio.timeout(UPLOAD_BODY_TIMEOUT):
                async for chunk in request.stream():
                    if len(content) + len(chunk) > TRANSFER_LIMIT:
                        raise HTTPException(413, "Transfer exceeds 16 MiB; split using shell")
                    content.extend(chunk)
        except TimeoutError:
            raise HTTPException(408, "Upload body timed out; file was not changed") from None
        if hashlib.sha256(content).hexdigest() != sha256:
            raise HTTPException(422, "SHA-256 mismatch; file was not changed")
        def write():
            lock = store.app_lock(name)
            if not lock.acquire(blocking=False):
                raise HTTPException(409, "App is busy; retry this transfer after maintenance")
            try:
                ready(authorized(name, who, "contributor"))
                return runtime.transfer(name, path, bytes(content))
            finally:
                lock.release()
        task = asyncio.create_task(asyncio.to_thread(write))
        cancelled = False
        while True:
            try:
                result = await asyncio.shield(task)
                break
            except asyncio.CancelledError:
                cancelled = True
                if task.cancelled():
                    raise
        if cancelled:
            raise asyncio.CancelledError
        return result



async def text_operation(name, operation, request, who):
    authorized(name, who, "contributor")
    # Reserve before consuming a body: bounded individual requests must also
    # obey the global and per-caller concurrent-buffer limits.
    with transfer_slot(who):
        return await buffered_text_operation(name, operation, request, who)


async def buffered_text_operation(name, operation, request, who):
    content = bytearray()
    try:
        async with asyncio.timeout(UPLOAD_BODY_TIMEOUT):
            async for chunk in request.stream():
                if len(content) + len(chunk) > text_files.REQUEST_LIMIT:
                    raise HTTPException(413, text_files.TextError('INPUT_TOO_LARGE').detail())
                content.extend(chunk)
    except TimeoutError:
        raise HTTPException(408, text_files.TextError('INPUT_TOO_LARGE').detail()) from None
    try:
        body = json.loads(content)
        text_files.validate_request(operation, body)
    except (ValueError, UnicodeError, RecursionError):
        raise HTTPException(422, text_files.TextError('INVALID_ARGUMENT').detail()) from None
    except text_files.TextError as error:
        raise HTTPException(413 if error.code == 'INPUT_TOO_LARGE' else 422, error.detail()) from None

    def run():
        lock = store.app_lock(name)
        if not lock.acquire(blocking=False):
            raise HTTPException(409, "App is busy; retry this transfer after maintenance")
        try:
            ready(authorized(name, who, "contributor"))
            try:
                return runtime.text(name, operation, body)
            except text_files.TextError as error:
                status = 409 if error.code in {'CONFLICT', 'ALREADY_EXISTS'} else 422
                if error.code in {'TEXT_RUNTIME_ERROR', 'TEXT_OUTPUT_LIMIT', 'PARTIAL_WRITE'}:
                    status = 502
                raise HTTPException(status, error.detail()) from None
        finally:
            lock.release()
    # Keep the per-app lock until the helper actually finishes, even when the
    # caller disconnects. Another structured writer must not overlap it.
    task = asyncio.create_task(asyncio.to_thread(run))
    cancelled = False
    while True:
        try:
            result = await asyncio.shield(task)
            break
        except asyncio.CancelledError:
            cancelled = True
            if task.cancelled():
                raise
    if cancelled:
        raise asyncio.CancelledError
    return result


@legacy_api.post("/api/apps/{name}/text/read")
async def read_text_files(name: str, request: Request, who=Depends(identity)):
    return await text_operation(name, 'read', request, who)


@legacy_api.post("/api/apps/{name}/text/edit")
async def edit_text_files(name: str, request: Request, who=Depends(identity)):
    return await text_operation(name, 'edit', request, who)


@legacy_api.post("/api/apps/{name}/text/write")
async def write_text_file(name: str, request: Request, who=Depends(identity)):
    return await text_operation(name, 'write', request, who)


class FileWrite(BaseModel):
    path: str = Field(max_length=2000)
    content: str = Field(max_length=65536)


@legacy_api.get("/api/apps/{name}/file")
def read_file(name: str, path: str, who=Depends(identity)):
    with store.app_lock(name):
        record = authorized(name, who, "contributor")
        ready(record)
        return {"content": runtime.file(name, path)}


@legacy_api.put("/api/apps/{name}/file")
def write_file(name: str, body: FileWrite, who=Depends(identity)):
    with store.app_lock(name):
        record = authorized(name, who, "contributor")
        ready(record)
        runtime.file(name, body.path, body.content)
        return {"written": body.path}


@legacy_api.post("/api/apps/{name}/lifecycle/{action}")
def lifecycle(name: str, action: str, who=Depends(identity)):
    if action not in {"start", "stop", "restart", "recreate"}:
        raise HTTPException(422, "Choose start, stop, restart or recreate")
    with store.app_lock(name):
        record = authorized(name, who, "owner")
        if action == "recreate":
            if "db_password" in record:
                raise HTTPException(409, "Export the legacy managed database into a new sandbox before recreation")
            record["status"] = "maintenance"
            store.put(record)
            token = secrets.token_urlsafe(32)
            try:
                runtime.container(name).stop(timeout=10)
                runtime.container(name).remove()
                runtime.create_container(record, token)
                record["app_token_hash"] = digest(token)
            except Exception:
                record["status"] = "error"
                store.put(record)
                raise
        else:
            getattr(runtime.container(name), action)()
        record["status"] = "stopped" if action == "stop" else "running"
        store.put(record)
    return public_record(record, who)


@legacy_api.get("/api/apps/{name}/backups")
def list_backups(name: str, who=Depends(identity)):
    with store.app_lock(name):
        record = authorized(name, who, "owner")
        local = backups.list(name)
        remote_error = None
        remote = []
        if offsite:
            try:
                remote = offsite.list(name)
            except StorageBackupError:
                remote_error = "Remote backup inventory is unavailable; local snapshots are still listed"
        remote_by_id = {item["id"]: item for item in remote}
        merged = []
        local_ids = set()
        for item in local:
            entry = dict(item)
            local_ids.add(item["id"])
            sidecar = state / "backups" / item["id"] / "remote.json"
            try:
                remote_state = json.loads(sidecar.read_text()) if sidecar.is_file() else {}
            except (OSError, ValueError):
                remote_state = {}
            if not offsite:
                entry["remote_status"] = "not_configured"
            elif item["id"] in remote_by_id:
                entry["remote_status"] = "complete"
            else:
                entry["remote_status"] = remote_state.get("status", "pending")
                if remote_state.get("status") == "error":
                    entry["remote_error"] = remote_state.get(
                        "error", "Off-host backup failed; local snapshot retained and retry scheduled"
                    )
            merged.append(entry)
        for item in remote:
            if item["id"] not in local_ids:
                merged.append({**item, "remote_status": "complete", "remote_only": True})
        merged.sort(key=lambda item: (item["created"], item["id"]), reverse=True)
        return {
            "backups": merged,
            "next_backup_at": record.get("next_backup_at"),
            "error": record.get("backup_error"),
            "remote_error": remote_error,
            "remote_retain": offsite_settings.remote_retain if offsite_settings else None,
            "remote_prune_enabled": offsite_settings.prune_enabled if offsite_settings else False,
        }


class SnapshotRequest(BaseModel):
    idempotency_key: str = Field(min_length=1, max_length=128)


def once(name, who, action, key, payload, perform):
    operation_id = digest(json.dumps([name, who, action, key]))
    signature = digest(json.dumps(payload, sort_keys=True))
    previous = store.get(operation_id, "operations")
    if previous:
        if previous["request_hash"] != signature:
            raise HTTPException(409, "Idempotency key already used for different parameters")
        if previous["status"] == "rejected":
            raise HTTPException(previous["error_status"], previous["error_detail"])
        if previous["status"] != "finished":
            raise HTTPException(409, "Operation outcome is unknown; inspect snapshots and app before a new request")
        return previous["result"]
    operation = {"id": operation_id, "request_hash": signature, "status": "started"}
    store.put(operation, "operations")
    try:
        result = perform()
    except (HTTPException, BackupRejected) as exc:
        status = exc.status_code if isinstance(exc, HTTPException) else 422
        detail = exc.detail if isinstance(exc, HTTPException) else str(exc)
        operation.update(status="rejected", error_status=status, error_detail=detail)
        store.put(operation, "operations")
        raise HTTPException(status, detail) from None
    operation.update(status="finished", result=result)
    store.put(operation, "operations")
    return result


@legacy_api.post("/api/apps/{name}/backups", status_code=201)
def backup(name: str, body: SnapshotRequest, who=Depends(identity)):
    with store.app_lock(name):
        record = authorized(name, who, "owner")
        return once(name, who, "backup", body.idempotency_key, {}, lambda: backups.create(record))


class Restore(SnapshotRequest):
    confirm_replace_data: bool = False


@legacy_api.post("/api/apps/{name}/backups/{backup_id}/restore")
def restore(name: str, backup_id: str, body: Restore, who=Depends(identity)):
    if not body.confirm_replace_data:
        raise HTTPException(
            422,
            "Restore replaces the current workspace, including app-managed data; confirm_replace_data is required",
        )
    if not len(backup_id) == 32 or any(c not in "0123456789abcdef" for c in backup_id):
        raise HTTPException(404, "Backup not found")
    with store.app_lock(name):
        record = authorized(name, who, "owner")
        return once(name, who, "restore", body.idempotency_key, {"backup_id": backup_id},
                    lambda: restore_workspace(name, backup_id, record, who))


def restore_workspace(name, backup_id, record, who):
    # Check the helper before any download or stop so a missing image
    # leaves both the live app and the backups directory untouched.
    try:
        helper_image = runtime.prepare_archive()
    except Exception:
        raise HTTPException(503, "Backup helper unavailable; app was not stopped") from None
    # Select a manager-owned directory rather than constructing a filesystem
    # path from request input. Never follow a substituted backup symlink.
    folder = next(
        (candidate for candidate in (state / "backups").iterdir()
         if candidate.name == backup_id and candidate.is_dir() and not candidate.is_symlink()),
        None,
    ) if (state / "backups").is_dir() else None
    downloaded = False
    if folder is None and offsite:
        try:
            folder = state / "backups" / backup_id
            offsite.download(name, backup_id, folder)
            downloaded = True
        except StorageBackupError:
            raise HTTPException(
                422,
                "Remote snapshot could not be verified; no workspace data was changed",
            ) from None
    if folder is None or not (folder / "manifest.json").is_file() or (folder / "manifest.json").is_symlink():
        raise HTTPException(404, "Backup not found")
    try:
        manifest = json.loads((folder / "manifest.json").read_text())
        if not isinstance(manifest, dict) or not isinstance(manifest.get("app"), str):
            raise ValueError("Invalid snapshot manifest")
    except (OSError, ValueError):
        raise HTTPException(422, "Snapshot manifest is invalid; no workspace data was changed") from None
    if manifest["app"] != name:
        raise HTTPException(404, "Backup not found")
    if "db_password" in record or manifest.get("format") != "workspace-v1":
        raise HTTPException(409, "Legacy database backups require explicit migration; no data was replaced")
    record["status"] = "maintenance"
    store.put(record)
    runtime.container(name).stop(timeout=10)
    try:
        runtime.archive(record["name"], folder.name, restore=True, image=helper_image)
        runtime.container(name).start()
        record["status"] = "running"
    except Exception:
        # Keep the app stopped when restore is incomplete.
        record["status"] = "error"
        raise
    finally:
        store.put(record)
    if downloaded:
        backups.prune(name)
    return public_record(record, who)


class StewardPrompt(BaseModel):
    model_config = ConfigDict(extra="forbid")
    instruction: str = Field(min_length=1, max_length=16000)
    idempotency_key: str = Field(min_length=1, max_length=128)


StewardID = Annotated[int, RoutePath(ge=1, le=2**63 - 1)]


class StewardRestore(BaseModel):
    model_config = ConfigDict(extra="forbid")
    confirm_replace_data: StrictBool
    idempotency_key: str = Field(min_length=1, max_length=128)


def submit_prompt(name, who, instruction, key):
    if not instruction.strip() or not key.strip():
        raise HTTPException(422, "Instruction and idempotency key are required")
    app_record = authorized(name, who, "contributor")
    return {"id": steward.submit(app_record, who, "prompt", key, instruction=instruction)}


if steward:
    @app.exception_handler(StewardConflict)
    async def steward_conflict(request, exc):
        return Response(json.dumps({"detail": str(exc)}), status_code=409, media_type="application/json")

    @app.exception_handler(BoatError)
    async def boat_error(request, exc):
        return Response('{"detail":"App runtime is unavailable"}', status_code=503, media_type="application/json")

    @app.post("/api/apps", status_code=201)
    async def create_boat_app(body: Create, request: Request, who=Depends(identity)):
        if hosted_auth:
            token = request.headers.get("authorization", "")[7:]
            can_create = await run_in_threadpool(hosted_auth.can_create, token, who)
        else:
            can_create = who in creators
        if not can_create:
            raise HTTPException(403, "App creation requires platform permission")
        name = slug(body.name)
        async with steward.mutations[name]:
            with store.lock:
                record = store.get(name)
                if record and (record["status"] != "error" or not record.get("allocation_key")
                               or not allowed(record, who, "owner")):
                    raise HTTPException(409, "App name already allocated")
                record = record or {
                    "name": name, "members": {who: "owner"},
                    "routes": {"default": {"port": PORT, "public": False, "viewers": False}},
                    "allocation_key": uuid.uuid4().hex, "allocated_at": time.time(),
                    "repository": {"kind": "local", "initial_path": "/workspace", "default_branch": "main"},
                }
                record.update(status="creating", next_backup_at=time.time() + 300)
                store.put(record)
            try:
                if not record.get("sandbox_id"):
                    if time.time() - record["allocated_at"] >= 86400:
                        raise BoatError("Allocation idempotency window expired")
                    sandbox_id = await boat.allocate(name, record["allocation_key"])
                    with store.lock:
                        record = store.get(name)
                        record["sandbox_id"] = sandbox_id
                        store.put(record)
                await wait_machine(boat, record)
                await boat.provision(record, seed_demo=True)
                await wake_proxy.start_service(record)
                await run_in_threadpool(sync_proxy)
                wake_proxy.set_status(record, "running")
            except (BoatError, OSError, TimeoutError, RuntimeError):
                wake_proxy.set_status(record, "error")
                raise HTTPException(503, "App creation could not finish. Retry with the same name.") from None
        return public_record(store.get(name), who)

    @app.get("/api/apps/{name}/status")
    async def app_status(name: str, who=Depends(identity)):
        record = authorized(name, who)
        view = public_record(record, who)
        if allowed(record, who, "contributor"):
            view["history"] = steward.history(name)
        return view

    @app.post("/api/apps/{name}/steward", status_code=202)
    async def ask_app(name: str, body: StewardPrompt, who=Depends(identity)):
        return submit_prompt(name, who, body.instruction, body.idempotency_key)

    @app.post("/api/apps/{name}/steward/{request_id}/cancel", status_code=202)
    async def cancel_steward(name: str, request_id: StewardID, who=Depends(identity)):
        authorized(name, who, "contributor")
        steward.cancel(name, request_id)
        return {"id": request_id}

    @app.post("/api/apps/{name}/undo-code/{checkpoint_id}", status_code=202)
    async def undo_code(name: str, checkpoint_id: StewardID, who=Depends(identity)):
        record = authorized(name, who, "contributor")
        return {"id": steward.submit(record, who, "undo-code", f"undo-code:{checkpoint_id}", checkpoint=checkpoint_id)}

    @app.post("/api/apps/{name}/restore-data/{checkpoint_id}", status_code=202)
    async def restore_data(name: str, checkpoint_id: StewardID, body: StewardRestore, who=Depends(identity)):
        record = authorized(name, who, "owner")
        if not body.confirm_replace_data or not body.idempotency_key.strip():
            raise HTTPException(422, "Confirmation and idempotency key are required")
        return {"id": steward.submit(record, who, "restore-data", body.idempotency_key, checkpoint=checkpoint_id)}

    @app.post("/api/apps/{name}/lifecycle/stop")
    async def stop_sandbox(name: str, who=Depends(identity)):
        await steward.stop(authorized(name, who, "contributor"), who)
        return public_record(store.get(name), who)


if hosted_auth and steward:
    @app.post("/apps/{name}/steward")
    async def portal_steward_action(name: str, request: Request):
        if request.headers.getlist("origin") != [settings.url(settings.portal)]:
            raise HTTPException(403, "Origin denied")
        session = hosted_auth.session(request)
        if not session:
            raise HTTPException(401, "Sign in to Cozy Commons Apps")
        fields = await form_fields(request)
        if not secrets.compare_digest(fields.get("csrf", "").encode(), session["csrf"].encode()):
            raise HTTPException(403, "Invalid form token")
        who = await run_in_threadpool(hosted_auth.user, session["token"])
        if not who or hosted_auth.session(request) is not session:
            raise HTTPException(401, "Sign in to Cozy Commons Apps")
        action = fields.get("action")
        if action == "ask":
            instruction, key = fields.get("instruction", ""), fields.get("key", "")
            if len(instruction) > 16000 or len(key) > 128:
                raise HTTPException(422, "Invalid instruction")
            submit_prompt(name, who, instruction, key)
        elif action == "stop":
            await stop_sandbox(name, who)
        elif action == "member":
            await run_in_threadpool(member, name, fields.get("user", ""), Member(role=fields.get("role", "")), who)
        elif action in {"cancel", "undo"}:
            value = fields.get("request_id" if action == "cancel" else "checkpoint_id", "")
            if not value.isascii() or not value.isdecimal() or len(value) > 18:
                raise HTTPException(422, "Invalid request ID")
            if action == "cancel":
                await cancel_steward(name, int(value), who)
            else:
                await undo_code(name, int(value), who)
        else:
            raise HTTPException(422, "Choose a portal action")
        return RedirectResponse("/", status_code=303)
