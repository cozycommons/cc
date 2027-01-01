"""The only module that builds Supabase clients; `test_supabase_http.py` fails any other."""
from __future__ import annotations

from functools import lru_cache
import os
import ssl

import httpx
from postgrest.constants import DEFAULT_POSTGREST_CLIENT_TIMEOUT
from storage3.constants import DEFAULT_TIMEOUT as DEFAULT_STORAGE_CLIENT_TIMEOUT
from supabase import Client, ClientOptions, create_client

AUTH_TIMEOUT_SECONDS = 5  # What the auth library uses with a client of its own.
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


@lru_cache(maxsize=1)
def _tls_context() -> ssl.SSLContext:
    """One parsed CA bundle for every pool here. Safe to share: they all offer only HTTP/1.1."""
    return httpx.create_ssl_context()


def _http1_client(timeout: float | httpx.Timeout) -> httpx.Client:
    """The service library sets the address and headers on it."""
    return _Http1RetryingClient(verify=_tls_context(), timeout=timeout, follow_redirects=True, http2=False)


def create_resilient_supabase_client(
    url: str,
    key: str,
    *,
    postgrest_client_timeout: float = DEFAULT_POSTGREST_CLIENT_TIMEOUT,
    storage_client_timeout: float = DEFAULT_STORAGE_CLIENT_TIMEOUT,
) -> Client:
    # Every signed-in request checks its token here; the admin API shares the session.
    client = create_client(url, key, ClientOptions(
        postgrest_client_timeout=postgrest_client_timeout,
        storage_client_timeout=storage_client_timeout,
        httpx_client=_http1_client(AUTH_TIMEOUT_SECONDS),
    ))
    # Each service takes its session from the options when first used, and changes its address and headers.
    client.options.httpx_client = _http1_client(postgrest_client_timeout)
    client.postgrest
    client.options.httpx_client = _http1_client(storage_client_timeout)
    client.storage
    client.options.httpx_client = None
    return client


@lru_cache(maxsize=2)
def _shared_client(url: str, key: str) -> Client:
    return create_resilient_supabase_client(url, key)


def shared_service_client() -> Client:
    """One service-role client per process, for code that cannot reach `app.state`.

    Building one opens several connection pools, too slow to repeat on every tool call.
    """
    return _shared_client(os.environ["SUPABASE_URL"], os.environ["SUPABASE_SERVICE_KEY"])
