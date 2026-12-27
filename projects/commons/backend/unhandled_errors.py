"""Answers an unhandled exception from inside CORS, so a browser can read the 500.

Starlette's own 500 is sent outside every added middleware. Without CORS headers
the browser reports it as a network failure, and the page tells people to check
their connection.
"""
import logging

from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

logger = logging.getLogger(__name__)
UNHANDLED_ERROR = 'Something went wrong on our side. Try again.'


class UnhandledErrorMiddleware:
    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope['type'] != 'http':
            await self.app(scope, receive, send)
            return
        started = False

        async def tracked_send(message: Message) -> None:
            nonlocal started
            started = started or message['type'] == 'http.response.start'
            await send(message)

        try:
            await self.app(scope, receive, tracked_send)
        except Exception:
            if started:
                raise
            logger.exception('Unhandled error in %s %s', scope['method'], scope['path'])
            await JSONResponse({'detail': UNHANDLED_ERROR}, status_code=500)(scope, receive, send)
