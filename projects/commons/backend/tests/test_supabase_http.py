import ast
import threading

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from coach.routes import router as coach_router
from supabase_http import RetryingReadTransport, create_resilient_supabase_client, shared_service_client
from tests.backend_sources import production_modules


class _FlakyTransport(httpx.BaseTransport):
    def __init__(self, outcomes):
        self._outcomes = list(outcomes)
        self._lock = threading.Lock()
        self.calls: list[tuple[str, str]] = []

    def handle_request(self, request: httpx.Request) -> httpx.Response:
        with self._lock:
            self.calls.append((request.method, str(request.url)))
            outcome = self._outcomes.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome


def test_resilient_supabase_client_uses_http1_and_preserves_session_config():
    client = create_resilient_supabase_client(
        "http://127.0.0.1:54321",
        "sb_publishable_ci_placeholder",
        postgrest_client_timeout=15,
        storage_client_timeout=25,
    )
    try:
        postgrest_session = client.postgrest.session
        storage_session = client.storage.session
        assert storage_session is client.storage._client

        assert isinstance(postgrest_session._transport, RetryingReadTransport)
        assert postgrest_session._transport._inner._pool._http2 is False
        assert postgrest_session.timeout.read == 15
        assert str(postgrest_session.base_url) == "http://127.0.0.1:54321/rest/v1/"
        assert postgrest_session.headers["apikey"] == "sb_publishable_ci_placeholder"
        assert postgrest_session.headers["authorization"] == "Bearer sb_publishable_ci_placeholder"
        assert postgrest_session.follow_redirects is True

        assert isinstance(storage_session._transport, RetryingReadTransport)
        assert storage_session._transport._inner._pool._http2 is False
        assert storage_session.timeout.read == 25
        assert str(storage_session.base_url) == "http://127.0.0.1:54321/storage/v1/"
    finally:
        client.postgrest.session.close()
        client.storage.session.close()


def test_clients_share_one_tls_context_and_keep_their_own_headers(monkeypatch):
    contexts = []
    create = httpx._config.create_ssl_context
    monkeypatch.setattr("httpx._transports.default.create_ssl_context",
                        lambda *args, **kwargs: contexts.append(create(*args, **kwargs)) or contexts[-1])
    first, second = (create_resilient_supabase_client("https://example.supabase.co", "k") for _ in range(2))
    sessions = [session for client in (first, second)
                for session in (client.postgrest.session, client.storage.session, client.auth._http_client)]
    assert len({id(session) for session in sessions}) == 6
    assert len({id(session._transport._inner._pool._ssl_context) for session in sessions}) == 1
    assert "content-type" not in first.storage.session.headers
    assert first.functions._client not in sessions


def test_token_check_recovers_from_a_dropped_connection():
    client = create_resilient_supabase_client(
        "http://127.0.0.1:54321", "sb_publishable_ci_placeholder", postgrest_client_timeout=15)
    session = client.auth._http_client
    try:
        assert client.auth.admin._http_client is session
        assert session._transport._inner._pool._http2 is False
        session._transport._inner = _FlakyTransport([
            httpx.RemoteProtocolError("ConnectionTerminated"),
            httpx.Response(200, json={
                "id": "user-1", "aud": "authenticated", "app_metadata": {}, "user_metadata": {},
                "created_at": "2026-12-27T00:00:00Z"}),
        ])
        assert client.auth.get_user("token").user.id == "user-1"
    finally:
        session.close()
        client.postgrest.session.close()
        client.storage.session.close()


def test_resilient_supabase_client_keeps_env_proxy_mounts_on_http1(monkeypatch):
    monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:3128")
    client = create_resilient_supabase_client(
        "https://example.supabase.co",
        "sb_publishable_ci_placeholder",
        postgrest_client_timeout=15,
    )
    try:
        mounts = client.postgrest.session._mounts
        assert mounts
        proxy_transports = [t for t in mounts.values() if t is not None]
        assert proxy_transports
        for transport in proxy_transports:
            assert isinstance(transport, RetryingReadTransport)
            assert transport._inner._pool._http2 is False
    finally:
        client.postgrest.session.close()
        client.storage.session.close()


@pytest.mark.parametrize("method", ["GET", "HEAD"])
@pytest.mark.parametrize(
    "error",
    [
        httpx.RemoteProtocolError("Server disconnected"),
        httpx.ReadError("Connection reset by peer"),
    ],
)
def test_retrying_read_transport_retries_idempotent_reads_once(method, error):
    inner = _FlakyTransport([error, httpx.Response(200, json={"ok": True})])
    transport = RetryingReadTransport(inner, retries=1)
    with httpx.Client(transport=transport) as http:
        resp = http.request(method, "https://example.supabase.co/rest/v1/coach_map_packages")
    assert resp.status_code == 200
    assert len(inner.calls) == 2


def test_retrying_read_transport_raises_after_retry_exhausted():
    inner = _FlakyTransport(
        [
            httpx.RemoteProtocolError("Server disconnected"),
            httpx.RemoteProtocolError("Server disconnected"),
        ]
    )
    transport = RetryingReadTransport(inner, retries=1)
    with httpx.Client(transport=transport) as http:
        with pytest.raises(httpx.RemoteProtocolError):
            http.get("https://example.supabase.co/rest/v1/coach_map_packages")
    assert len(inner.calls) == 2


@pytest.mark.parametrize("method", ["POST", "PUT", "PATCH", "DELETE"])
def test_retrying_read_transport_never_retries_mutations(method):
    inner = _FlakyTransport(
        [
            httpx.RemoteProtocolError("Server disconnected"),
            httpx.Response(200, json={"ok": True}),
        ]
    )
    transport = RetryingReadTransport(inner, retries=1)
    with httpx.Client(transport=transport) as http:
        with pytest.raises(httpx.RemoteProtocolError):
            http.request(method, "https://example.supabase.co/rest/v1/coach_matches", json={})
    assert len(inner.calls) == 1


def test_tape_public_bootstrap_recovers_from_transient_postgrest_disconnect():
    client = create_resilient_supabase_client(
        "http://127.0.0.1:54321",
        "sb_publishable_ci_placeholder",
        postgrest_client_timeout=15,
    )
    lock = threading.Lock()
    failed_once = {"coach_map_packages": False}
    attempts = {"coach_map_packages": 0, "coach_matches": 0}

    class _CoachFlakyTransport(httpx.BaseTransport):
        def handle_request(self, request: httpx.Request) -> httpx.Response:
            path = request.url.path
            with lock:
                if path.endswith("/coach_map_packages"):
                    attempts["coach_map_packages"] += 1
                    if not failed_once["coach_map_packages"]:
                        failed_once["coach_map_packages"] = True
                        raise httpx.RemoteProtocolError("Server disconnected")
                elif path.endswith("/coach_matches"):
                    attempts["coach_matches"] += 1
            return httpx.Response(200, json=[], request=request)

    client.postgrest.session._transport = RetryingReadTransport(_CoachFlakyTransport(), retries=1)

    app = FastAPI()
    app.state.coach_supabase = client
    app.include_router(coach_router, prefix="/coach")

    try:
        with TestClient(app) as api:
            resp = api.get("/coach/public/bootstrap?game_id=valorant")
        assert resp.status_code == 200
        assert resp.json()["maps"] == []
        assert resp.json()["matches"] == []
        assert attempts["coach_map_packages"] == 2
        assert attempts["coach_matches"] == 1
    finally:
        client.postgrest.session.close()
        client.storage.session.close()


def test_shared_service_client_is_built_once_per_project(monkeypatch):
    monkeypatch.setenv("SUPABASE_URL", "http://127.0.0.1:54321")
    monkeypatch.setenv("SUPABASE_SERVICE_KEY", "sb_publishable_ci_placeholder")
    client = shared_service_client()
    assert shared_service_client() is client
    assert isinstance(client.postgrest.session._transport, RetryingReadTransport)
    monkeypatch.setenv("SUPABASE_URL", "http://127.0.0.1:55321")
    assert shared_service_client() is not client


RAW_FACTORIES = {"create_client", "create_async_client", "acreate_client"}
RAW_CLASSES = {"Client", "SyncClient", "AsyncClient", "AClient"}


def _raw_supabase_clients(tree):
    """Lines that import a raw factory, or build a client through the module or class."""
    modules, classes, lines = set(), set(), []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            modules |= {(alias.asname or alias.name).split(".")[0] for alias in node.names
                        if alias.name.split(".")[0] == "supabase"}
        elif isinstance(node, ast.ImportFrom) and not node.level and (node.module or "").split(".")[0] == "supabase":
            lines += [node.lineno for alias in node.names if alias.name in RAW_FACTORIES | {"*"}]
            classes |= {alias.asname or alias.name for alias in node.names if alias.name in RAW_CLASSES}
    for node in ast.walk(tree):
        if isinstance(node, ast.Attribute) and node.attr in RAW_FACTORIES:
            root = node.value
            while isinstance(root, ast.Attribute):
                root = root.value
            if isinstance(root, ast.Name) and root.id in modules:
                lines.append(node.lineno)
        elif isinstance(node, ast.Call):
            target = node.func.value if isinstance(node.func, ast.Attribute) and node.func.attr == "create" else node.func
            if isinstance(target, ast.Name) and target.id in classes:
                lines.append(node.lineno)
    return sorted(lines)


@pytest.mark.parametrize("source", [
    "from supabase import create_client",
    "from supabase import Client, create_client as make",
    "def main():\n    from supabase import create_client",
    "from supabase.client import create_client",
    "from supabase import acreate_client",
    "import supabase\nsupabase.create_client('u', 'k')",
    "import supabase as sb\nsb.client.create_client('u', 'k')",
    "from supabase import Client\nClient('u', 'k')",
    "from supabase import Client\nClient.create('u', 'k')",
])
def test_raw_client_check_catches_each_way_to_build_one(source):
    assert _raw_supabase_clients(ast.parse(source))


def test_raw_client_check_allows_type_hints_and_the_wrapper():
    assert not _raw_supabase_clients(ast.parse(
        "from supabase import Client\nfrom supabase_http import create_resilient_supabase_client\n"
        "client: Client = create_resilient_supabase_client('u', 'k')"))


def test_only_supabase_http_builds_raw_clients():
    modules = dict(production_modules("supabase"))
    assert {"main.py", "espn/scheduler.py", "spotify/poller.py", "jobs/espn_lineup.py"} <= set(modules)
    raw = {f"{name}:{line}" for name, tree in modules.items() if name != "supabase_http.py"
           for line in _raw_supabase_clients(tree)}
    assert not raw, f"Use create_resilient_supabase_client from supabase_http.py instead: {sorted(raw)}"
