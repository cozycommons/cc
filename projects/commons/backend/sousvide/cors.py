from starlette.datastructures import Headers
from starlette.middleware.cors import CORSMiddleware
from starlette.types import ASGIApp, Receive, Scope, Send

CHEFS_ORIGIN = 'https://chefs.cozycommons.dev'
PUBLIC_ROUTES = {
    '/sousvide/plan': 'GET',
    '/sousvide/forecast': 'POST',
    '/sousvide/calibrate': 'POST',
    '/sousvide/tune': 'POST',
    '/sousvide/alarm.ics': 'GET',
    '/track/events': 'POST',
}


class ChefsComputeCors:
    def __init__(self, app: ASGIApp, *, commons_origins: list[str]):
        self.app = CORSMiddleware(app, allow_origins=[origin for origin in commons_origins if origin != CHEFS_ORIGIN],
                                  allow_credentials=True,
                                  allow_methods=['*'], allow_headers=['*'],
                                  expose_headers=['ETag', 'X-Accel-Buffering', 'X-Request-ID', 'Server-Timing'])
        self.cors = {
            method: CORSMiddleware(app, allow_origins=[CHEFS_ORIGIN], allow_methods=[method],
                                   allow_headers=['Content-Type'])
            for method in set(PUBLIC_ROUTES.values())
        }

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope['type'] == 'http':
            method = PUBLIC_ROUTES.get(scope['path'])
            if (method and scope['method'] in ('OPTIONS', method)
                    and Headers(scope=scope).get('origin') == CHEFS_ORIGIN):
                await self.cors[method](scope, receive, send)
                return
        await self.app(scope, receive, send)
