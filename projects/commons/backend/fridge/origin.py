import re
from urllib.parse import urlsplit

CONTENT_PATH = re.compile(r'^/fridge/c/[A-Za-z0-9_-]+(/.*)?\Z')
CONTENT_HEADERS = [(b'content-type', b'application/json'), (b'cache-control', b'private, no-store'),
                   (b'x-content-type-options', b'nosniff'), (b'referrer-policy', b'no-referrer')]


class ContentOriginGuard:
    def __init__(self, app, origin: str | None):
        self.app = app
        self.host = urlsplit(origin).netloc.lower() if origin else None

    async def __call__(self, scope, receive, send):
        if self.host is None or scope['type'] not in {'http', 'websocket'}:
            return await self.app(scope, receive, send)
        headers = scope.get('headers', [])
        hosts = [value.decode('latin-1').lower() for name, value in headers if name.lower() == b'host']
        host = hosts[0] if len(hosts) == 1 else ''
        on_content = host == self.host
        if on_content != bool(CONTENT_PATH.match(scope.get('path', ''))):
            if scope['type'] == 'websocket':
                return await send({'type': 'websocket.close', 'code': 1008})
            await send({'type': 'http.response.start', 'status': 404, 'headers': CONTENT_HEADERS})
            return await send({'type': 'http.response.body', 'body': b'{"error":{"code":"not_found"}}'})
        if not on_content:
            return await self.app(scope, receive, send)
        scope = {
            **scope,
            'headers': [(name, value) for name, value in headers if name.lower() not in {b'cookie', b'authorization'}],
        }

        async def without_cookies(message):
            if message['type'] == 'http.response.start':
                message = {**message, 'headers': [(name, value) for name, value in message.get('headers', [])
                                                  if name.lower() != b'set-cookie']}
            await send(message)
        return await self.app(scope, receive, without_cookies)
