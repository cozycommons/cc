"""Ready-routed FastAPI apps, reused between tests.

FastAPI works out every route again for each app that includes a router, on that app's first request.
For the arcade router that costs more than most of the requests a test then makes.
"""
from collections import defaultdict

from fastapi import FastAPI
from starlette.datastructures import State

_idle: dict[tuple, list[FastAPI]] = defaultdict(list)
_leased: list[tuple[tuple, FastAPI, int, dict]] = []
_routers = {}  # Holds every router of a key, so that no other object can take over its id.


def routed_app(*mounts) -> FastAPI:
    """An app serving each ``(router, prefix)``, with no state, overrides or middleware.

    It belongs to the running test, which may change anything but its routes. Two calls in one test
    never return the same app. Fixtures wider than one test need their own ``FastAPI()``.
    """
    key = tuple((id(router), prefix) for router, prefix in mounts)
    _routers[key] = mounts
    if _idle[key]:
        app = _idle[key].pop()
    else:
        app = FastAPI()
        for router, prefix in mounts:
            app.include_router(router, prefix=prefix)
    _leased.append((key, app, len(app.router.routes), dict(app.exception_handlers)))
    return app


def take_back_apps() -> None:
    """Empty the finished test's apps for the next one. An app that gained routes is dropped."""
    while _leased:
        key, app, routes, handlers = _leased.pop()
        if len(app.router.routes) != routes:
            continue
        app.state = State()
        app.dependency_overrides = {}
        app.user_middleware = []
        app.middleware_stack = None
        app.exception_handlers = handlers
        app.openapi_schema = None
        app._openapi_routes_version = None
        app.debug = False
        _idle[key].append(app)
