"""Byte-stream and header contracts at the app/Boat boundary."""
import asyncio

from fastapi import Request
import httpx

from app_runtime.proxy import WakeProxy


def test_streaming_and_credentials_are_scoped_to_upstream():
    class Body(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b"event: first\n\n"
            await allow_second.wait()
            yield b"event: second\n\n"

        async def aclose(self):
            closed.set()

    class Upstream(httpx.AsyncBaseTransport):
        async def handle_async_request(self, request):
            assert request.url.raw_path == b"/api/ingest?signature=a%20b&x=%2f"
            assert request.headers["cookie"] == "app=state; _port_auth=server-only"
            assert request.headers["origin"] == "https://demo-8080.on.boat.dev"
            assert request.headers["x-forwarded-host"] == "trip.example.test"
            assert request.headers["x-forwarded-for"] == "127.0.0.1"
            assert "authorization" not in request.headers and "x-commons-apps-caller" not in request.headers
            assert request.extensions["timeout"]["read"] is None
            chunks = request.stream.__aiter__()
            assert await anext(chunks) == b"first"
            allow_upload.set()
            assert await anext(chunks) == b"second"
            return httpx.Response(200, stream=Body(), headers=[
                ("Content-Type", "text/event-stream"),
                ("Location", "https://demo-8080.on.boat.dev/login?_token=server-only&next=home"),
                ("Set-Cookie", "pref=blue; Path=/; Secure"),
                ("Set-Cookie", "same=host; Domain=trip.example.test; Secure"),
                ("Set-Cookie", "bad=evil; Domain=.example.test"),
                ("Set-Cookie", "_port_auth=secret"),
                ("Set-Cookie", "__Host-commons-session=spoof; Path=/; Secure"),
                ("Set-Cookie", "leaked=server-only"),
                ("Access-Control-Allow-Origin", "*"),
                ("X-Private-Endpoint", "demo-8080.on.boat.dev"),
            ])

    async def run():
        proxy = WakeProxy(None, None, secure=True)
        await proxy.transport.aclose()
        proxy.transport = Upstream()

        route = {"port": 8080, "public": False}

        async def authorize():
            return route

        async def endpoint(app, authorize):
            return httpx.URL("https://demo-8080.on.boat.dev/?_token=server-only"), await authorize()

        proxy.endpoint = endpoint
        uploads = iter([b"first", b"second"])

        async def receive():
            chunk = next(uploads)
            if chunk == b"second":
                await asyncio.wait_for(allow_upload.wait(), 1)
            return {"type": "http.request", "body": chunk, "more_body": chunk == b"first"}

        scope = {
            "type": "http", "method": "POST", "raw_path": b"/api/ingest", "client": ("127.0.0.1", 1),
            "query_string": b"signature=a%20b&%5ftoken=spoof&x=%2f", "headers": [
                (b"host", b"trip.example.test"), (b"origin", b"https://trip.example.test"),
                (b"authorization", b"Bearer client-secret"), (b"x-commons-apps-caller", b"caller-secret"),
                (b"x-forwarded-for", b"spoof"), (b"cookie", b"app=state; _port_auth=spoof; __Host-commons-session=secret"),
            ], "asgi": {"spec_version": "2.4"},
        }
        request = Request(scope, receive)
        response = await proxy.forward(request, {"name": "trip", "sandbox_id": "box"}, route, authorize)
        assert response.headers["location"] == "/login?next=home"
        assert response.headers.getlist("set-cookie") == ["pref=blue; Path=/; Secure", "same=host; Secure"]
        assert "access-control-allow-origin" not in response.headers and "x-private-endpoint" not in response.headers
        sent = []

        async def send(message):
            sent.append(message)
            if message.get("body") == b"event: first\n\n":
                allow_second.set()

        await asyncio.wait_for(response(scope, receive, send), 1)
        assert [message["body"] for message in sent[1:]] == [b"event: first\n\n", b"event: second\n\n", b""]
        assert closed.is_set()
        await proxy.close()

    allow_upload, allow_second, closed = asyncio.Event(), asyncio.Event(), asyncio.Event()
    asyncio.run(run())
