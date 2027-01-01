"""Registry APIs and authorization decisions for the Apps edge worker."""

import base64
import hashlib
import hmac
import json
import os
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal
from urllib.parse import quote, urlencode
from uuid import UUID

import httpx
from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse, Response
from pydantic import BaseModel, ConfigDict, Field, StrictBool
from starlette.concurrency import run_in_threadpool
from starlette.requests import HTTPConnection

from request_validation import install as install_validation

from . import portal
from .core import Store, allowed, canonical_role, hostname, in_maintenance, role_for, route_for_host, service_name, slug
from .edge_apps import reconcile_edge_apps
from .hosted_auth import ANSWER_S, BROWSER_HEADERS, PRIVATE_HEADERS, UPSTREAM_TIMEOUT, HostedAuth, VerifiedUser, answer_within
from .portal_assets import router as portal_assets_router
from .portal_content import router as portal_content_router
from .sessions import Sessions
from .settings import Settings

settings = Settings.load()
state = Path(os.environ.get("APPS_STATE", "/state"))
state.mkdir(parents=True, exist_ok=True)
store = Store(state / "registry.sqlite3")
hosted_auth = HostedAuth(settings, store, Sessions(state / "sessions.sqlite3", settings.caller_secret)) if settings.hosted else None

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


def confirmed_members(record):
    confirmed = set(record.get("confirmed_members", []))
    if owner := record.get("owner"):
        confirmed.add(owner)
    return confirmed


async def confirm_authorized_member(record, who):
    if not who or not allowed(record, who) or who in confirmed_members(record):
        return

    def confirm():
        with store.write_transaction():
            current = store.get(record["name"])
            if current and allowed(current, who) and who not in confirmed_members(current):
                current["confirmed_members"] = sorted(confirmed_members(current) | {who})
                store.put(current)

    await run_in_threadpool(confirm)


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
    who = await hosted_auth.shared_browser_user(request, entry)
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
    if not in_maintenance(current):
        await confirm_authorized_member(current, who)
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
            who = await answer_within(ANSWER_S, hosted_auth.user, authorization[7:])
            if not who:
                raise HTTPException(401, "Sign in to Cozy Commons Apps")
            record, route = route_for_host(store, browser.host, settings) or (None, None)
            if not record or (not route.get("public") and not allowed(record, who)):
                raise HTTPException(403, "App not available")
            if in_maintenance(record):
                raise HTTPException(503, "App is under maintenance")
            await confirm_authorized_member(record, who)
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
            "user_id": who, "public_route": route.get("public", False),
            **({"test_account": True} if isinstance(who, VerifiedUser) and who.test_account else {})}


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
    if (request.method not in {"GET", "HEAD", "OPTIONS"}
            and request.url.path not in {"/_commons/logout", "/_commons/tester-login"}
            and not request.url.path.startswith("/_commons/fridge/")):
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
    for record in store.all():
        if allowed(record, who):
            yield public_record(record, who)
        elif record.get("runtime") == "edge" and record["routes"].get("default", {}).get("public"):
            public = {key: route for key, route in record["routes"].items() if route.get("public")}
            view = public_record({**record, "routes": public}, who)
            view["role"] = "member"
            view.pop("repository", None)
            yield view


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
    return list(accessible_apps(who))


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
        if store.get(name, include_archived=True):
            raise HTTPException(409, "App name already allocated")
        record = {
            "name": name,
            "members": {who: "owner"},
            "confirmed_members": [who],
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


def change_member(name, user_id, role, who, token=None):
    known_admin = False
    if hosted_auth and token and role != "none":
        record = authorized(name, who, "owner")
        if user_id not in confirmed_members(record):
            known_admin = hosted_auth.is_admin(token, who)
    with store.write_transaction():
        record = authorized(name, who, "owner")
        try:
            known = str(UUID(user_id)) == user_id if settings.hosted else user_id in users
        except ValueError:
            known = False
        if not known:
            raise HTTPException(422, "Choose a canonical user UUID" if settings.hosted else "Choose a known local user")
        return {"members": update_app_member(record, user_id, role, confirmed=known_admin)}


@app.put("/api/apps/{name}/members/{user_id}")
def member(name: str, user_id: str, body: Member, request: Request, who=Depends(identity)):
    token = request.headers.get("authorization", "")[7:]
    return change_member(name, user_id, body.role, who, token)


@app.delete("/api/apps/{name}/members/{user_id}")
def remove_member(name: str, user_id: str, who=Depends(identity)):
    return change_member(name, user_id, "none", who)


def canonical_members(record):
    return {user: canonical_role(role) for user, role in record.get("members", {}).items()}


def update_app_member(record, user, role, *, confirmed=False):
    members = canonical_members(record)
    if role != "owner":
        if record.get("runtime") == "edge" and user == record.get("owner"):
            raise HTTPException(400, "The manifest owner must retain ownership.")
        if members.get(user) == "owner" and list(members.values()).count("owner") == 1:
            raise HTTPException(400, "The app must retain at least one owner.")
    confirmed_ids = confirmed_members(record)
    if role == "none":
        members.pop(user, None)
        confirmed_ids.discard(user)
    else:
        members[user] = role
        if confirmed:
            confirmed_ids.add(user)
    record["confirmed_members"] = sorted(confirmed_ids)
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
        members = update_app_member(record, str(body.user_id), body.role, confirmed=True)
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
    records = []
    for record in store.all():
        if allowed(record, who, "owner"):
            view = public_record(record, who)
            view["members"] = canonical_members(record)
            view["owner"] = record.get("owner")
            view["confirmed_members"] = sorted(confirmed_members(record) & view["members"].keys())
            records.append(view)
    return records


def directory_revision(records, session):
    payload = json.dumps(records, sort_keys=True).encode()
    return hmac.new(session["csrf"].encode(), payload, hashlib.sha256).hexdigest()


@app.get("/api/directory/revision", include_in_schema=False)
def directory_version(request: Request):
    if not hosted_auth:
        raise HTTPException(404)
    session = hosted_auth.session(request)
    if not session or session["host"] != settings.portal:
        raise HTTPException(401)
    who = hosted_auth.browser_user(request, session)
    if not who:
        raise HTTPException(401)
    return {"revision": directory_revision(browser_apps(who), session)}


@app.api_route("/", methods=["GET", "HEAD"], include_in_schema=False)
def index(request: Request):
    if not hosted_auth:
        return manage(request)
    return RedirectResponse(portal.COMMONS_URL + "/", status_code=302)


@app.get("/manage", response_class=HTMLResponse, include_in_schema=False)
def manage(request: Request):
    if not hosted_auth:
        return portal.dashboard(browser_apps(identity(request)))
    session = hosted_auth.session(request)
    who = hosted_auth.browser_user(request, session)
    if not who:
        return portal.page("Manage Cozy Apps", '<a class="button" href="/_commons/login">Sign in with Google</a>')
    records = browser_apps(who)
    ids = {who} | {uid for record in records for uid in record.get("members", {})}
    confirmed = {who} | {uid for record in records for uid in record.get("confirmed_members", ())}
    profile_data = hosted_auth.member_profiles(session["token"], confirmed, ids - confirmed)
    return portal.dashboard(
        records, session["csrf"], who, **profile_data, revision=directory_revision(records, session),
        open_app=request.query_params.get("app"), notice=request.query_params.get("notice"),
        error=request.query_params.get("error"),
    )


async def portal_form(request: Request):
    if not hosted_auth:
        raise HTTPException(404, "Not found")
    return await hosted_auth.portal_form(request)


def portal_redirect(name, key, value):
    safe_name = next((record["name"] for record in store.all() if record.get("name") == name), None)
    allowed_values = portal.NOTICES if key == "notice" else portal.ERRORS if key == "error" else ()
    if not safe_name or value not in allowed_values:
        return RedirectResponse("/manage", status_code=303)
    safe_key = "notice" if key == "notice" else "error"
    safe_value = next(code for code in allowed_values if code == value)
    encoded = quote(safe_name, safe="")
    return RedirectResponse(f"/manage?app={encoded}&{safe_key}={safe_value}#app-{encoded}", status_code=303)


@app.post("/apps/{name}/members", include_in_schema=False)
async def portal_member(name: str, request: Request, form=Depends(portal_form)):
    who, fields = form
    role = fields.get("role")
    if role not in {"owner", "contributor", "member", "none"}:
        return portal_redirect(name, "error", "invalid_role")
    identifier = (fields.get("identifier") or fields.get("user_id") or "").strip()
    session = hosted_auth.session(request)
    if not session:
        raise HTTPException(401, "Sign in to Cozy Commons Apps")
    if "@" in identifier:
        await run_in_threadpool(authorized, name, who, "owner")
        if len(identifier) > 320:
            return portal_redirect(name, "error", "member_not_found")
        try:
            identifier = await run_in_threadpool(hosted_auth.resolve_member_email, session["token"], identifier)
        except HTTPException as exc:
            code = {403: "email_admin_only", 404: "member_not_found"}.get(exc.status_code, "lookup_unavailable")
            return portal_redirect(name, "error", code)
    try:
        await run_in_threadpool(change_member, name, identifier, role, who, session["token"])
    except HTTPException as exc:
        if exc.status_code not in {400, 422}:
            raise
        return portal_redirect(name, "error", "owner_locked" if exc.status_code == 400 else "invalid_user_id")
    return portal_redirect(name, "notice", "member_removed" if role == "none" else "member_saved")


@app.post("/apps/{name}/routes", include_in_schema=False)
async def portal_route(name: str, form=Depends(portal_form)):
    who, fields = form
    service = fields.get("service", "")
    action = fields.get("action")
    if action == "save":
        await run_in_threadpool(save_portal_visibility, name, service, fields.get("public") == "on", who)
    elif action == "remove":
        await run_in_threadpool(unexpose, name, service, who)
    else:
        raise HTTPException(422, "Choose a route action")
    return portal_redirect(name, "notice", "route_removed" if action == "remove" else "route_saved")


def save_portal_visibility(name, service, public, who):
    with store.write_transaction():
        record = authorized(name, who, "owner")
        viewers = record.get("routes", {}).get(service, {}).get("viewers", False)
        expose(name, service, Route(public=public, viewers=viewers), who)


FRIDGE_RELAY_MAX_BODY = 65536


def _fridge_upstream(method: str, url: str, headers: dict[str, str], payload: bytes | None) -> tuple[int, bytes]:
    try:
        with httpx.Client(timeout=UPSTREAM_TIMEOUT, follow_redirects=False) as client:
            upstream = client.request(method, url, headers=headers, content=payload)
        return upstream.status_code, upstream.content
    except httpx.HTTPError:
        raise HTTPException(502, "Fridge upstream unavailable") from None


async def relay_fridge(request: Request, method: str, target_path: str, *, with_body: bool = False) -> Response:
    started = time.monotonic()
    if not hosted_auth or not settings.api_url:
        raise HTTPException(404, "Not found")
    host = hosted_auth.host(request)
    if host == settings.portal:
        raise HTTPException(400, "Use an app host")
    record, route = route_for_host(store, host, settings) or (None, None)
    if not record or not route:
        raise HTTPException(404, "App not available")
    app_slug = record["name"]
    if not hosted_auth.same_app(request, app_slug):
        raise HTTPException(403, "Origin denied")
    if method != "GET" and request.headers.getlist("origin") != [settings.url(host)]:
        raise HTTPException(403, "Origin denied")
    entry = hosted_auth.session(request)
    if not entry:
        raise HTTPException(401, "Sign in to Cozy Commons Apps")
    who = await hosted_auth.shared_browser_user(request, entry)
    if not who:
        raise HTTPException(401, "Sign in to Cozy Commons Apps")
    if not route.get("public") and not allowed(record, who):
        raise HTTPException(403, "App not available")
    payload = None
    headers = {
        "Authorization": "Bearer " + entry["token"],
        "X-Commons-Apps-Caller": settings.caller_secret,
        "X-Commons-App-Slug": app_slug,
        "X-Commons-App-Origin": settings.url(host),
    }
    if with_body:
        raw = bytearray()
        async for chunk in request.stream():
            if len(raw) + len(chunk) > FRIDGE_RELAY_MAX_BODY:
                raise HTTPException(413, "Request body too large")
            raw.extend(chunk)
        payload = bytes(raw) if raw else b"{}"
        headers["Content-Type"] = "application/json"
    status_code, content = await answer_within(
        ANSWER_S - (time.monotonic() - started), _fridge_upstream, method, settings.api_url + target_path, headers, payload
    )
    return Response(content=content, status_code=status_code, media_type="application/json", headers=PRIVATE_HEADERS)


@app.get("/_commons/fridge/library", include_in_schema=False)
async def commons_fridge_library(request: Request):
    return await relay_fridge(request, "GET", "/fridge/library")


@app.get("/_commons/fridge/library/{library_id}/members", include_in_schema=False)
async def commons_fridge_members(library_id: UUID, request: Request, cursor: str | None = None):
    qs = "?" + urlencode({"cursor": cursor}) if cursor else ""
    return await relay_fridge(request, "GET", f"/fridge/library/{library_id}/members{qs}")


@app.post("/_commons/fridge/library/{library_id}/warm", include_in_schema=False)
async def commons_fridge_warm(library_id: UUID, request: Request):
    return await relay_fridge(request, "POST", f"/fridge/library/{library_id}/warm", with_body=True)


@app.post("/_commons/fridge/library/{library_id}/ticket", include_in_schema=False)
async def commons_fridge_ticket(library_id: UUID, request: Request):
    return await relay_fridge(request, "POST", f"/fridge/library/{library_id}/ticket", with_body=True)
