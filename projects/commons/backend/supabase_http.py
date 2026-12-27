"""The only module that builds Supabase clients; `test_supabase_http.py` fails any other."""
from __future__ import annotations

from functools import lru_cache
import os

import httpx
from postgrest.constants import DEFAULT_POSTGREST_CLIENT_TIMEOUT
from supabase import Client, ClientOptions, create_client

_IDEMPOTENT_METHODS = frozenset({"GET", "HEAD"})
_TRANSIENT_READ_ERRORS = (httpx.RemoteProtocolError, httpx.ReadError)


class RetryingReadTransport(httpx.BaseTransport):
    def __init__(self, inner: httpx.BaseTransport, *, retries: int = 1):
        self._inner = inner
        self._retries = max(0, retries)

    def handle_request(self, request: httpx.Request) -> httpx.Response:
        attempts = (self._retries + 1) if request.method.upper() in _IDEMPOTENT_METHODS else 1
        for attempt in range(attempts):
            try:
                return self._inner.handle_request(request)
            except _TRANSIENT_READ_ERRORS:
                if attempt + 1 >= attempts:
                    raise
        raise AssertionError("unreachable")

    def close(self) -> None:
        self._inner.close()


class _Http1RetryingClient(httpx.Client):
    def _init_transport(self, *args, **kwargs):
        return RetryingReadTransport(super()._init_transport(*args, **kwargs))

    def _init_proxy_transport(self, *args, **kwargs):
        return RetryingReadTransport(super()._init_proxy_transport(*args, **kwargs))


def _replace_with_http1_client(session: httpx.Client) -> httpx.Client:
    replacement = _Http1RetryingClient(
        base_url=session.base_url,
        headers=session.headers,
        timeout=session.timeout,
        follow_redirects=session.follow_redirects,
        http2=False,
    )
    session.close()
    return replacement


def create_resilient_supabase_client(
    url: str,
    key: str,
    *,
    postgrest_client_timeout: float = DEFAULT_POSTGREST_CLIENT_TIMEOUT,
    storage_client_timeout: float | None = None,
) -> Client:
    options_kwargs: dict[str, float] = {"postgrest_client_timeout": postgrest_client_timeout}
    if storage_client_timeout is not None:
        options_kwargs["storage_client_timeout"] = storage_client_timeout
    client = create_client(url, key, ClientOptions(**options_kwargs))
    client.postgrest.session = _replace_with_http1_client(client.postgrest.session)
    storage_session = _replace_with_http1_client(client.storage.session)
    client.storage.session = storage_session
    client.storage._client = storage_session
    # Every signed-in request checks its token here; the admin API shares the session.
    auth_session = _replace_with_http1_client(client.auth._http_client)
    client.auth._http_client = auth_session
    client.auth.admin._http_client = auth_session
    return client


@lru_cache(maxsize=2)
def _shared_client(url: str, key: str) -> Client:
    return create_resilient_supabase_client(url, key)


def shared_service_client() -> Client:
    """One service-role client per process, for code that cannot reach `app.state`.

    Building one opens several connection pools, too slow to repeat on every tool call.
    """
    return _shared_client(os.environ["SUPABASE_URL"], os.environ["SUPABASE_SERVICE_KEY"])
