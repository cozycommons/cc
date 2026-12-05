"""Authenticated streaming ingress for registered app hosts."""
import asyncio
import re
import time
from collections import defaultdict
from urllib.parse import unquote_to_bytes

from fastapi.responses import HTMLResponse, Response, StreamingResponse
import anyio
import httpx
from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosedError, WebSocketException
from starlette.requests import ClientDisconnect

from .boat_client import BoatError, PORT, wait_machine

HOP_HEADERS = {
    b"connection", b"keep-alive", b"proxy-authenticate", b"proxy-authorization",
    b"te", b"trailer", b"transfer-encoding", b"upgrade",
}
PRIVATE_HEADERS = {
    "Cache-Control": "private, no-store",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "frame-ancestors 'self'",
}
UNAVAILABLE = {"maintenance", "creating", "error", "stopping"}


def clean_headers(headers, excluded):
    connection = {
        item.strip().lower()
        for key, value in headers if key.lower() == b"connection"
        for item in value.split(b",")
    }
    return [
        (key.lower(), value) for key, value in headers
        if key.lower() not in HOP_HEADERS | connection | excluded
        and not key.lower().startswith((b"x-commons-", b"x-forwarded-"))
    ]


def allowed_cookie(name):
    name = name.strip().lower()
    return not name.startswith("__host-commons-") and name not in {"_port_auth", "_token"}


def app_cookies(raw):
    return "; ".join(part.strip() for part in raw.split(";")
                     if "=" in part and allowed_cookie(part.split("=", 1)[0]))


def app_set_cookie(value, public_host):
    pair, *attributes = value.split(b";")
    name = pair.partition(b"=")[0].strip()
    if b"=" not in pair or not re.fullmatch(rb"[!#$%&'*+.^_`|~0-9A-Za-z-]+", name):
        return None
    if not allowed_cookie(name.decode("ascii")):
        return None
    kept = [pair]
    for attr in attributes:
        key, _, domain = attr.strip().partition(b"=")
        if key.strip().lower() == b"domain":
            if domain.strip().lstrip(b".").lower() != public_host:
                return None
        else:
            kept.append(attr)
    return b";".join(kept)


def target_for(url, scope):
    path = scope.get("raw_path") or scope["path"].encode()
    parts = [part for part in scope["query_string"].split(b"&")
             if unquote_to_bytes(part.partition(b"=")[0]) != b"_token"]
    query = b"&".join(parts)
    return url.copy_with(raw_path=path + (b"?" + query if query else b""))


class AppWebSocketConnect(connect):
    def process_redirect(self, exc):
        # A redirect must never replay Boat's transport cookie at another host.
        return exc


class AppStream(StreamingResponse):
    def __init__(self, upstream):
        self.upstream = upstream
        super().__init__(self.chunks(), status_code=upstream.status_code)

    async def chunks(self):
        try:
            async for chunk in self.upstream.aiter_raw():
                yield chunk
        except httpx.HTTPError:
            # Close truncated streams without logging provider exception text.
            return

    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        finally:
            with anyio.CancelScope(shield=True):
                await self.upstream.aclose()


def outgoing_headers(request, target, token, *, secure, same_app_origin=False, websocket=False):
    headers = clean_headers(request.headers.raw, {b"host", b"authorization", b"cookie", b"forwarded", b"origin"})
    if websocket:
        headers = [(key, value) for key, value in headers if not key.startswith(b"sec-websocket-")]
    host = request.headers["host"]
    scheme = "https" if secure else "http"
    origin = request.headers.get("origin")
    if origin:
        # Boat checks Origin on authenticated writes and WebSockets.
        # Only the already authorized app origin is mapped to Boat.
        trusted_origin = same_app_origin or origin == f"{scheme}://{host}"
        mapped = f"{target.scheme}://{target.host}" if token and trusted_origin else origin
        headers.append((b"origin", mapped.encode("latin-1")))
    headers.extend([(b"x-forwarded-host", host.encode()), (b"x-forwarded-proto", scheme.encode())])
    if request.client:
        headers.append((b"x-forwarded-for", request.client.host.encode()))
    incoming = app_cookies("; ".join(request.headers.getlist("cookie")))
    combined = "; ".join(part for part in (incoming, "_port_auth=" + token if token else "") if part)
    if combined:
        headers.append((b"cookie", combined.encode("latin-1")))
    return headers


def incoming_headers(upstream, target, token, private, public_host):
    excluded = {b"server", b"refresh", b"alt-svc"}
    if private:
        excluded.update({b"cache-control", b"cross-origin-resource-policy", b"referrer-policy",
                         b"access-control-allow-origin", b"access-control-allow-credentials"})
    secret = token.encode()
    host = target.host.encode()
    result = []
    for key, value in clean_headers(upstream.headers.raw, excluded):
        if key == b"location":
            try:
                location = target.join(value.decode("latin-1"))
                if location.scheme not in {"http", "https"} or location.userinfo:
                    continue
                location = location.copy_remove_param("_token")
                if location.host == target.host:
                    value = location.raw_path
                    # A network-path reference would redirect outside Commons.
                    if value.startswith((b"//", b"/\\")):
                        continue
                    if location.fragment:
                        value += b"#" + location.fragment.encode()
                else:
                    value = str(location).encode("ascii")
            except (httpx.InvalidURL, ValueError, UnicodeError):
                continue
        if key == b"set-cookie":
            value = app_set_cookie(value, public_host.encode())
            if value is None:
                continue
        if token and (secret in value or host in value):
            continue
        result.append((key, value))
    if private:
        result.extend((key.lower().encode(), value.encode()) for key, value in PRIVATE_HEADERS.items())
    return result


class WakeProxy:
    def __init__(self, store, boat, *, secure, deadline=6):
        self.store, self.boat = store, boat
        self.secure, self.deadline = secure, deadline
        self.locks = defaultdict(asyncio.Lock)
        self.wakes = {}
        self.ready_until = {}
        self.transport = httpx.AsyncHTTPTransport(trust_env=False)

    def set_status(self, app, status, *, force=False, **updates):
        with self.store.lock:
            current = self.store.get(app["name"])
            if (current and current.get("sandbox_id") == app.get("sandbox_id")
                    and (force or current["status"] != "maintenance")):
                current.update(updates, status=status)
                self.store.put(current)
        if status != "running":
            self.ready_until.pop(app.get("sandbox_id"), None)

    async def start_service(self, app):
        port = app["routes"].get("default", {}).get("port", PORT)
        await self.boat.start_service(app, port)
        await self.boat.wait_service(app, port)

    async def _wake(self, app):
        async with self.locks[app["name"]]:
            current = self.store.get(app["name"])
            if (not current or current.get("sandbox_id") != app["sandbox_id"]
                    or current["status"] in UNAVAILABLE or current.get("wake_after", 0) > time.time()):
                raise BoatError("App unavailable")
            loop = asyncio.get_running_loop()
            sandbox_id = current["sandbox_id"]
            if self.ready_until.get(sandbox_id, 0) > loop.time():
                return
            self.set_status(current, "waking")
            try:
                await wait_machine(self.boat, current)
                await self.start_service(current)
            except Exception:
                self.set_status(current, "stopped")
                raise
            self.ready_until[sandbox_id] = loop.time() + 10
            self.set_status(current, "running", stopped_workspace_saved=False)

    async def ensure(self, app, *, browser_deadline=False):
        if (not app.get("sandbox_id") or app["status"] in UNAVAILABLE
                or app.get("wake_after", 0) > time.time()):
            raise BoatError("App unavailable")
        key = app["name"], app["sandbox_id"]
        task = self.wakes.get(key)
        if task is None:
            task = asyncio.create_task(self._wake(app))
            self.wakes[key] = task

            def done(completed):
                self.wakes.pop(key, None)
                if not completed.cancelled():
                    completed.exception()

            task.add_done_callback(done)
        await asyncio.wait_for(asyncio.shield(task), timeout=self.deadline if browser_deadline else None)

    async def endpoint(self, app, authorize):
        await self.ensure(app, browser_deadline=True)
        async with self.locks[app["name"]]:
            route = await authorize()
            current = self.store.get(app["name"])
            if (not current or current.get("sandbox_id") != app["sandbox_id"]
                    or current["status"] != "running"):
                raise BoatError("App unavailable")
            return await self.boat.url(current, route["port"]), route

    def failed(self, app, port):
        self.ready_until.pop(app["sandbox_id"], None)
        self.boat.invalidate(app, port)

    def unavailable(self, request, app, private, *, waking=False):
        headers = {"Retry-After": "2", "Cache-Control": "no-store"}
        if private:
            headers.update(PRIVATE_HEADERS)
        if app["status"] == "maintenance" or not app.get("sandbox_id"):
            return Response("App is under maintenance", 503, headers)
        if app.get("wake_after", 0) > time.time():
            return Response("App is recovering a Steward turn", 503, headers)
        if waking and request.method == "GET" and "text/html" in request.headers.get("accept", ""):
            return HTMLResponse(
                '<!doctype html><meta charset=utf-8><meta http-equiv=refresh content=2>'
                '<title>App is waking</title><h1>App is waking</h1><p>Retrying in two seconds.</p>',
                status_code=503, headers=headers,
            )
        return Response("App is waking" if waking else "App is temporarily unavailable", 503, headers)

    async def forward(self, request, app, route, authorize):
        private = not route["public"]
        port = route["port"]
        try:
            async with asyncio.timeout(self.deadline):
                url, route = await self.endpoint(app, authorize)
        except TimeoutError:
            return self.unavailable(request, self.store.get(app["name"]) or app, private, waking=True)
        except BoatError:
            return self.unavailable(request, self.store.get(app["name"]) or app, private)

        private = not route["public"]
        token = url.params.get("_token", "")
        target = target_for(url, request.scope)
        headers = outgoing_headers(request, target, token, secure=self.secure, same_app_origin=self.secure and private)
        upstream_request = httpx.Request(
            request.method, target, headers=headers, content=request.stream(),
            extensions={"timeout": {"connect": 8, "read": None, "write": 30, "pool": 8}},
        )
        try:
            upstream = await self.transport.handle_async_request(upstream_request)
        except ClientDisconnect:
            return Response(status_code=499)
        except (httpx.HTTPError, OSError):
            self.failed(app, port)
            return self.unavailable(request, app, private)
        if upstream.status_code in {401, 403, 502, 503, 504}:
            self.failed(app, port)

        response = AppStream(upstream)
        response.raw_headers = incoming_headers(upstream, target, token, private, request.headers["host"])
        return response

    async def websocket(self, socket, app, route, authorize):
        try:
            async with asyncio.timeout(self.deadline):
                url, route = await self.endpoint(app, authorize)
            token = url.params.get("_token", "")
            target = target_for(url, socket.scope)
            headers = outgoing_headers(socket, target, token, secure=self.secure,
                                       same_app_origin=self.secure and not route["public"], websocket=True)
            async with AppWebSocketConnect(
                str(target.copy_with(scheme="wss" if target.scheme == "https" else "ws")),
                additional_headers=[(k.decode("ascii"), v.decode("latin-1")) for k, v in headers],
                subprotocols=socket.scope.get("subprotocols") or None, proxy=None, open_timeout=8,
            ) as upstream:
                await socket.accept(subprotocol=upstream.subprotocol)

                async def upload():
                    while True:
                        message = await socket.receive()
                        if message["type"] == "websocket.disconnect":
                            return
                        await upstream.send(message.get("text") if message.get("text") is not None else message["bytes"])

                async def download():
                    try:
                        async for message in upstream:
                            if isinstance(message, str):
                                await socket.send_text(message)
                            else:
                                await socket.send_bytes(message)
                    except ConnectionClosedError:
                        await socket.close(code=1011)
                    else:
                        await socket.close(code=1000)

                tasks = [asyncio.create_task(fn()) for fn in (upload, download)]
                try:
                    await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                finally:
                    for task in tasks:
                        task.cancel()
                    await asyncio.gather(*tasks, return_exceptions=True)
        except (BoatError, TimeoutError, OSError, WebSocketException, ValueError):
            self.failed(app, route["port"])
            await socket.close(code=1013)

    async def close(self):
        tasks = list(self.wakes.values())
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await self.transport.aclose()
