"""Which routes check a session locally, which ask Supabase Auth, and how each one fails."""
import ast
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient
from gotrue.errors import AuthApiError, AuthRetryableError

from admin.routes import router as admin_router
from analytics import _buckets, router as tracking_router
from commons_account.routes import router as account_router
from dice import routes as dice_routes
from espn import team_claims
from espn.routes import router as espn_router
from floor_planner.routes import router as floor_planner_router
from project_access import router as project_access_router
from session_auth import AUTH_UNAVAILABLE
from smart_home.routes import router as smart_home_router
from supabase_jwt import SupabaseJwtVerifier
from tests.backend_sources import production_modules
from tests.jwt_helpers import TEST_SUPABASE_URL, JwtTestIssuer
from trips import routes as trips_routes
from venmo import routes as venmo_routes

ISSUER = JwtTestIssuer()
USER_ID = str(uuid4())
OTHER_ID = "00000000-0000-4000-8000-000000000001"  # Fixed: test ids must match across xdist workers.
AUTH = ISSUER.auth_header(USER_ID)


class Database:
    """Empty tables, an admin role, and a Supabase Auth whose answer each test chooses."""

    def __init__(self, answer):
        self.auth = SimpleNamespace(get_user=self._get_user)
        self._answer = answer
        self.live_checks = 0

    def _get_user(self, _token):
        self.live_checks += 1
        if isinstance(self._answer, Exception):
            raise self._answer
        return SimpleNamespace(user=self._answer)

    def rpc(self, name, _params=None):
        return SimpleNamespace(execute=lambda: SimpleNamespace(data="admin" if name == "commons_get_role" else None))

    def table(self, _name):
        return EmptyQuery()


class EmptyQuery:
    def __getattr__(self, _name):
        return lambda *_args, **_kwargs: self

    def execute(self):
        return SimpleNamespace(data=[])


def build(answer, verifier=None):
    db = Database(answer)
    app = FastAPI()
    app.state.supabase_jwt = verifier or ISSUER.verifier()
    for name in ("supabase", "supabase_admin", "analytics_supabase", "trips_supabase", "venmo_supabase",
                 "floor_planner_supabase", "smart_home_supabase", "mcp_supabase"):
        setattr(app.state, name, db)
    app.include_router(trips_routes.router, prefix="/trips")
    app.include_router(venmo_routes.router, prefix="/venmo")
    app.include_router(dice_routes.router, prefix="/dice")
    app.include_router(espn_router, prefix="/espn")
    app.include_router(tracking_router, prefix="/track")
    app.include_router(floor_planner_router, prefix="/floor-planner")
    app.include_router(smart_home_router, prefix="/smart-home")
    app.include_router(admin_router, prefix="/admin")
    app.include_router(project_access_router)
    app.include_router(account_router, prefix="/account")
    return TestClient(app), db


@pytest.fixture(autouse=True)
def _offline(monkeypatch):
    _buckets.clear()
    monkeypatch.setattr(venmo_routes.lookup, "lookup", lambda *_args: {"found": False})
    monkeypatch.setattr(team_claims, "_fallback_snapshot", lambda: None)


def event():
    return {"event_id": str(uuid4()), "project": "dice", "event_type": "pageview", "event_name": "dice.page_viewed",
            "session_id": str(uuid4()), "path": "/dice"}


# (method, path, body, status once signed in against an empty database)
LOCAL_ROUTES = [
    ("GET", "/trips/groups", None, 200),
    ("GET", f"/trips/groups/{OTHER_ID}", None, 404),
    ("GET", "/venmo/profile?handle=someone", None, 200),
    ("GET", "/dice/me/features", None, 404),
    ("GET", "/dice/live/games", None, 403),
    ("GET", "/espn/claims/suggestions", None, 200),
    ("POST", "/track/events", event(), 204),
]


@pytest.mark.parametrize(("method", "path", "body", "status"), LOCAL_ROUTES)
def test_local_routes_never_ask_supabase_auth(method, path, body, status):
    client, db = build(AssertionError("auth.get_user must not be called on local routes"))
    assert client.request(method, path, json=body, headers=AUTH).status_code == status
    refused = client.request(method, path, json=body, headers={"Authorization": "Bearer forged"})
    assert refused.status_code == 401
    assert db.live_checks == 0


@pytest.mark.parametrize(("method", "path", "body", "_status"), LOCAL_ROUTES)
def test_local_routes_answer_503_when_no_keys_are_available(method, path, body, _status):
    def unreachable(_url):
        raise httpx.ConnectError("down")

    client, db = build(None, SupabaseJwtVerifier(TEST_SUPABASE_URL, fetch_jwks=unreachable))
    response = client.request(method, path, json=body, headers=AUTH)
    assert (response.status_code, response.json()["detail"]) == (503, AUTH_UNAVAILABLE)
    assert db.live_checks == 0


def test_public_dice_pages_show_the_signed_out_view_when_no_keys_are_available():
    client, db = build(None)
    del client.app.state.supabase_jwt
    signed_out = client.get("/dice/tournaments")
    response = client.get("/dice/tournaments", headers=AUTH)
    assert (response.status_code, response.json()) == (signed_out.status_code, signed_out.json()) == (200, [])
    assert db.live_checks == 0


LIVE_ROUTES = [
    ("GET", "/admin/session", None),
    ("GET", "/projects/chat/access", None),
    ("GET", "/floor-planner/plans", None),
    ("GET", "/smart-home/state", None),
    ("PUT", "/trips/me", {"venmo_username": "sam"}),
    ("GET", f"/trips/admin/groups/{OTHER_ID}/link-suggestions", None),
    ("PUT", "/dice/me", {"user_id": OTHER_ID, "display_name": "Someone else"}),
    ("GET", "/espn/admin", None),
    ("DELETE", f"/account/connections/{OTHER_ID}", None),
]


@pytest.mark.parametrize(("method", "path", "body"), LIVE_ROUTES)
@pytest.mark.parametrize(("answer", "status"), [
    (AuthApiError("session not found", 403, "session_not_found"), 401),
    (AuthApiError("invalid JWT", 401, None), 401),
    (None, 401),
    (AuthApiError("rate limited", 429, "over_request_rate_limit"), 503),
    (AuthApiError("unexpected failure", 500, "unexpected_failure"), 503),
    (AuthRetryableError("ConnectionTerminated", 0), 503),
    (httpx.ReadError("Connection reset"), 503),
])
def test_live_routes_tell_a_refused_session_from_an_outage(method, path, body, answer, status):
    client, db = build(answer)
    response = client.request(method, path, json=body, headers=AUTH)
    assert response.status_code == status, response.text
    assert db.live_checks == 1
    assert "Connection" not in response.text and "JWT" not in response.text


def test_live_check_must_name_the_same_person_as_the_token():
    client, _ = build(SimpleNamespace(id=str(uuid4()), email="other@example.test"))
    assert client.put("/trips/me", json={"venmo_username": "sam"}, headers=AUTH).status_code == 401
    client, _ = build(SimpleNamespace(id=USER_ID, email="sam@example.test"))
    assert client.get("/espn/admin", headers=AUTH).status_code == 200


def _routes_using(router, target):
    def uses(dependant):
        return dependant.call is target or any(uses(child) for child in dependant.dependencies)

    return {(method, route.path) for route in router.routes if isinstance(route, APIRoute)
            for method in route.methods if uses(route.dependant)}


def test_trips_asks_supabase_auth_only_where_a_revoked_session_must_stop():
    assert _routes_using(trips_routes.router, trips_routes.current_user_live) == {
        ("PUT", "/me"),
        ("POST", "/groups/{trip_id}/members/{member_id}/link"),
        ("POST", "/groups/{trip_id}/members/{member_id}/unlink"),
        ("GET", "/admin/groups/{trip_id}/link-suggestions"),
    }


def test_only_session_auth_calls_supabase_auth_for_a_token():
    callers = {
        module for module, tree in production_modules("get_user") for node in ast.walk(tree)
        if isinstance(node, ast.Attribute) and node.attr == "get_user"
        and isinstance(node.value, ast.Attribute) and node.value.attr == "auth"
    }
    assert callers == {"session_auth.py"}, "Use local_user, live_user or confirm_live from session_auth.py"
