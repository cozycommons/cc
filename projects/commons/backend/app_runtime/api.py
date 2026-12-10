"""Registry APIs and authorization decisions for the Apps edge worker."""

import base64
import hmac
import json
import os
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal
from uuid import UUID

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse, Response
from pydantic import BaseModel, ConfigDict, Field, StrictBool
from starlette.concurrency import run_in_threadpool
from starlette.requests import HTTPConnection

from request_validation import install as install_validation

from . import portal
from .core import Store, allowed, canonical_role, hostname, in_maintenance, role_for, route_for_host, service_name, slug
from .edge_apps import reconcile_edge_apps
from .hosted_auth import BROWSER_HEADERS, PRIVATE_HEADERS, HostedAuth
from .portal_assets import router as portal_assets_router
from .portal_content import landing_page, router as portal_content_router
from .settings import Settings

settings = Settings.load()
state = Path(os.environ.get("APPS_STATE", "/state"))
state.mkdir(parents=True, exist_ok=True)
store = Store(state / "registry.sqlite3")
hosted_auth = HostedAuth(settings, store) if settings.hosted else None

users_path = os.environ.get("APPS_USERS")
users = json.loads(Path(users_path).read_text()) if not settings.hosted and users_path else {}
creators = set(os.environ.get("APPS_CREATORS", "owner").split(","))


@asynccontextmanager
async def lifespan(app):
    yield {"manifest_sha256": reconcile_edge_apps(store, settings.edge_apps_manifest)}


app = FastAPI(title="Cozy Commons Apps", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
install_validation(app)
app.include_router(portal_assets_router)
app.include_router(portal_content_router)
if hosted_auth:
    hosted_auth.install(app)


async def authorize_app_request(request, host):
    current, published = route_for_host(store, host, settings) or (None, None)
    if not current:
        raise HTTPException(404, "App not available")
    public = published.get("public", False)
    entry = hosted_auth.session(request)
    if public and not entry:
        return current, published, None
    if not public and not hosted_auth.same_app(request, current["name"]):
        raise HTTPException(403, "Open this app directly to use its sign-in")
    who = await run_in_threadpool(hosted_auth.browser_user, request, entry)
    current, published = route_for_host(store, host, settings) or (None, None)
    if not current:
        raise HTTPException(404, "App not available")
    if public and who and not hosted_auth.same_app(request, current["name"]):
        raise HTTPException(403, "Origin denied")
    if not published.get("public"):
        if not who:
            if request.scope["type"] == "http" and request.scope["method"] in {"GET", "HEAD"}:
                raise HTTPException(303)
            raise HTTPException(401, "Sign in to Cozy Commons Apps")
        if not allowed(current, who):
            raise HTTPException(404, "App not available")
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
            if not record or (not route.get("public") and not allowed(record, who)):
                raise HTTPException(403, "App not available")
            if in_maintenance(record):
                raise HTTPException(503, "App is under maintenance")
            return {"action": "allow", "role": role_for(record, who) or "member", "user_id": who,
                    "public_route": route.get("public", False), "caller": "mcp"}
        record, route, who = await authorize_app_request(browser.browser_request(), browser.host)
    except HTTPException as exc:
        if exc.status_code == 303:
            return {"action": "redirect", "location": "/_commons/login"}
        if exc.status_code in {401, 403, 404}:
            return {"action": "deny", "status": 401 if exc.status_code == 401 else 403, "detail": exc.detail}
        raise
    if in_maintenance(record):
        raise HTTPException(503, "App is under maintenance")
    return {"action": "allow", "role": (role_for(record, who) or "member") if who else "public",
            "user_id": who, "public_route": route.get("public", False)}


@app.middleware("http")
async def restrict_portal_requests(request: Request, call_next):
    hosts = request.headers.getlist("host")
    if settings.hosted:
        loopback_health = (
            request.url.path == "/health" and request.client
            and request.client.host in {"127.0.0.1", "::1"}
        )
        if hosts != [settings.portal] and not loopback_health:
            return Response(status_code=404, headers=PRIVATE_HEADERS)
    if request.url.path == EDGE_AUTHORIZE_PATH:
        if not hosted_auth:
            return Response(status_code=404, headers=PRIVATE_HEADERS)
        try:
            hosted_auth.require_edge(request)
        except HTTPException as exc:
            return Response(exc.detail, status_code=exc.status_code, headers=PRIVATE_HEADERS)
    if request.method not in {"GET", "HEAD", "OPTIONS"} and request.url.path != "/_commons/logout":
        origins = request.headers.getlist("origin")
        allowed_origins = {settings.url(settings.portal)} if settings.hosted else {
            "http://admin.localhost:8090", "http://127.0.0.1:8091",
        }
        if origins and (len(origins) != 1 or origins[0] not in allowed_origins):
            return Response("Cross-origin platform mutation denied", status_code=403, headers=PRIVATE_HEADERS)
    response = await call_next(request)
    if settings.hosted:
        response.headers["Cache-Control"] = "no-store"
        for key in ("Referrer-Policy", "X-Content-Type-Options"):
            response.headers.setdefault(key, BROWSER_HEADERS[key])
        response.headers.setdefault(
            "Content-Security-Policy", BROWSER_HEADERS["Content-Security-Policy"] + "; style-src 'unsafe-inline'"
        )
    return response


def identity(request: Request):
    if hosted_auth:
        who = hosted_auth.identify(request)
        if who:
            return who
        raise HTTPException(401, "Sign in to Cozy Commons Apps", headers={"WWW-Authenticate": "Bearer"})

    header = request.headers.get("authorization", "")
    token = ""
    user = None
    if header.startswith("Bearer "):
        token = header[7:]
    elif header.startswith("Basic "):
        try:
            user, token = base64.b64decode(header[6:], validate=True).decode().split(":", 1)
        except (ValueError, UnicodeDecodeError):
            pass
    if token:
        for name, expected in users.items():
            if (user is None or user == name) and hmac.compare_digest(token.encode(), expected.encode()):
                return name
    raise HTTPException(401, "Sign in with a local username and its token",
                        headers={"WWW-Authenticate": 'Basic realm="Cozy Commons local"'})


def is_admin(request, who):
    if hosted_auth:
        return hosted_auth.is_admin(request.headers["authorization"][7:], who)
    return who in creators


def authorized(name, who, required="member"):
    record = store.get(name)
    if not record or not allowed(record, who):
        raise HTTPException(404, "App not found")
    if not allowed(record, who, required):
        raise HTTPException(403, "Insufficient app permissions")
    return record


def public_record(record, who):
    return {
        "name": record["name"],
        "repository": record.get("repository"),
        "runtime": record.get("runtime", "cloudflare"),
        "status": "maintenance" if in_maintenance(record) else record.get("status", "active"),
        "maintenance": in_maintenance(record),
        "role": role_for(record, who),
        "routes": {
            name: {
                **{key: route[key] for key in ("port", "public", "viewers") if key in route},
                "url": settings.url(hostname(record["name"], name, settings)),
            }
            for name, route in record.get("routes", {}).items()
        },
    }


def accessible_apps(who):
    return [public_record(record, who) for record in store.all() if allowed(record, who)]


@app.exception_handler(ValueError)
async def invalid(request, exc):
    return JSONResponse({"detail": str(exc)}, status_code=422)


@app.get("/health")
def health(request: Request, response: Response):
    response.headers["Cache-Control"] = "no-store"
    payload = {"ok": True, "status": "ok", "mode": "hosted" if settings.hosted else "local-prototype"}
    manifest_sha256 = getattr(request.state, "manifest_sha256", None)
    if manifest_sha256 is not None:
        payload["manifest_sha256"] = manifest_sha256
    return payload


@app.get("/api/apps")
def list_apps(who=Depends(identity)):
    return accessible_apps(who)


class RouteFlags(BaseModel):
    model_config = ConfigDict(extra="forbid")

    public: StrictBool = False
    viewers: StrictBool = False


class Create(RouteFlags):
    name: str = Field(max_length=30)
    maintenance: StrictBool = False


class Maintenance(BaseModel):
    model_config = ConfigDict(extra="forbid")

    maintenance: StrictBool


@app.post("/api/apps", status_code=201)
def create(body: Create, request: Request, who=Depends(identity)):
    if not is_admin(request, who):
        raise HTTPException(403, "Only Commons admins may register apps")
    name = slug(body.name)
    with store.write_transaction():
        if store.get(name):
            raise HTTPException(409, "App name already allocated")
        record = {
            "name": name,
            "members": {who: "owner"},
            "routes": {"default": {"public": body.public, "viewers": body.viewers}},
            "runtime": "cloudflare",
            "status": "active",
            "maintenance": body.maintenance,
        }
        store.put(record)
    return public_record(record, who)


@app.patch("/api/apps/{name}")
def set_maintenance(name: str, body: Maintenance, request: Request, who=Depends(identity)):
    record = store.get(name)
    admin = False
    if not record or not allowed(record, who, "owner"):
        admin = is_admin(request, who)
    with store.write_transaction():
        record = store.get(name) if admin else authorized(name, who, "owner")
        if not record:
            raise HTTPException(404, "App not found")
        record["maintenance"] = body.maintenance
        if not body.maintenance and record.get("status") == "maintenance":
            record["status"] = "active"
        store.put(record)
    return public_record(record, who)


class Member(BaseModel):
    model_config = ConfigDict(extra="forbid")

    role: Literal["owner", "contributor", "member", "none"]


def change_member(name, user_id, role, who):
    with store.write_transaction():
        record = authorized(name, who, "owner")
        try:
            known = str(UUID(user_id)) == user_id if settings.hosted else user_id in users
        except ValueError:
            known = False
        if not known:
            raise HTTPException(422, "Choose a canonical user UUID" if settings.hosted else "Choose a known local user")
        return {"members": update_app_member(record, user_id, role)}


@app.put("/api/apps/{name}/members/{user_id}")
def member(name: str, user_id: str, body: Member, who=Depends(identity)):
    return change_member(name, user_id, body.role, who)


@app.delete("/api/apps/{name}/members/{user_id}")
def remove_member(name: str, user_id: str, who=Depends(identity)):
    return change_member(name, user_id, "none", who)


def canonical_members(record):
    return {user: canonical_role(role) for user, role in record.get("members", {}).items()}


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


def require_admin_app_caller(request: Request):
    secret = settings.caller_secret
    if not secret:
        raise HTTPException(404, "Not found")
    callers = request.headers.getlist("X-Commons-Apps-Caller")
    if len(callers) != 1 or not hmac.compare_digest(callers[0].encode(), secret.encode()):
        raise HTTPException(403, "Apps caller not recognized")
    credentials = request.headers.getlist("Authorization")
    if len(credentials) != 1 or not credentials[0].startswith("Bearer ") or not credentials[0][7:].strip():
        raise HTTPException(401, "Sign in to Cozy Commons Apps")
    token = credentials[0][7:]
    who = hosted_auth.user(token) if hosted_auth else None
    if not who:
        raise HTTPException(401, "Sign in to Cozy Commons Apps")
    if not hosted_auth.is_admin(token, who):
        raise HTTPException(403, "Only Commons admins may manage app roles")


@app.get("/api/internal/admin/apps", include_in_schema=False, dependencies=[Depends(require_admin_app_caller)])
def admin_edge_apps():
    apps = []
    for record in store.all():
        if record.get("runtime") != "edge":
            continue
        route = record.get("routes", {}).get("default") or {}
        apps.append({
            "name": record["name"],
            "url": settings.url(hostname(record["name"], "default", settings)),
            "visibility": "public" if route.get("public") else "private",
            "status": "maintenance" if in_maintenance(record) else record.get("status", "active"),
            "owner": record["owner"],
            "members": canonical_members(record),
        })
    return {"apps": apps}


class AdminMemberUpdate(Member):
    name: str
    user_id: UUID


@app.put("/api/internal/admin/apps/member", include_in_schema=False,
         dependencies=[Depends(require_admin_app_caller)])
def admin_edge_app_member(body: AdminMemberUpdate):
    name = slug(body.name)
    with store.write_transaction():
        record = store.get(name)
        if not record or record.get("runtime") != "edge":
            raise HTTPException(404, "App not found")
        members = update_app_member(record, str(body.user_id), body.role)
        return {"name": name, "owner": record["owner"], "members": members}


class Route(RouteFlags):
    port: int | None = Field(default=None, ge=1024, le=65535, strict=True)


@app.put("/api/apps/{name}/routes/{service}")
def expose(name: str, service: str, body: Route, who=Depends(identity)):
    service_name(service)
    with store.write_transaction():
        record = authorized(name, who, "owner")
        route = record.setdefault("routes", {}).setdefault(service, {})
        route.update(body.model_dump(exclude={"port"}))
        if body.port is not None:
            route["port"] = body.port
        store.put(record)
    return public_record(record, who)


@app.delete("/api/apps/{name}/routes/{service}")
def unexpose(name: str, service: str, who=Depends(identity)):
    service_name(service)
    with store.write_transaction():
        record = authorized(name, who, "owner")
        record.get("routes", {}).pop(service, None)
        store.put(record)
    return public_record(record, who)


def browser_apps(who):
    views = []
    for record in store.all():
        if allowed(record, who):
            view = public_record(record, who)
            if allowed(record, who, "owner"):
                view["members"] = canonical_members(record)
            views.append(view)
    return views


@app.get("/", response_class=HTMLResponse)
def index(request: Request):
    if not hosted_auth:
        return portal.dashboard(browser_apps(identity(request)))
    session = hosted_auth.session(request)
    who = hosted_auth.browser_user(request, session)
    return portal.dashboard(browser_apps(who), session["csrf"], who) if who else landing_page()


async def portal_form(request: Request):
    if not hosted_auth:
        raise HTTPException(404, "Not found")
    return await hosted_auth.portal_form(request)


@app.post("/apps/{name}/members", include_in_schema=False)
async def portal_member(name: str, form=Depends(portal_form)):
    who, fields = form
    role = fields.get("role")
    if role not in {"owner", "contributor", "member", "none"}:
        raise HTTPException(422, "Choose owner, contributor, member, or none")
    await run_in_threadpool(change_member, name, fields.get("user_id", ""), role, who)
    return RedirectResponse("/", status_code=303)


@app.post("/apps/{name}/routes", include_in_schema=False)
async def portal_route(name: str, form=Depends(portal_form)):
    who, fields = form
    service = fields.get("service", "")
    action = fields.get("action")
    if action == "save":
        route = Route(public=fields.get("public") == "on")
        await run_in_threadpool(expose, name, service, route, who)
    elif action == "remove":
        await run_in_threadpool(unexpose, name, service, who)
    else:
        raise HTTPException(422, "Choose a route action")
    return RedirectResponse("/", status_code=303)
