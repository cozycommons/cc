from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from gotrue.errors import AuthApiError, AuthRetryableError

from floor_planner.routes import router as floor_planner_router
from smart_home.routes import router as smart_home_router
from sousvide.cors import ChefsComputeCors
from supabase_jwt import InvalidToken, VerificationUnavailable
from trips.routes import router as trips_router
from unhandled_errors import UNHANDLED_ERROR, UnhandledErrorMiddleware
from venmo.routes import router as venmo_router

ORIGIN = "https://cozycommons.dev"
HEADERS = {"Origin": ORIGIN, "Authorization": "Bearer token"}


class _Raises:
    def __init__(self, error):
        self.auth, self._error = self, error

    def get_user(self, _token):
        raise self._error

    verify = get_user


def _api(*, local=None, live=None):
    app = FastAPI()
    app.add_middleware(UnhandledErrorMiddleware)
    app.add_middleware(ChefsComputeCors, commons_origins=[ORIGIN])
    app.state.supabase_jwt = _Raises(local)
    app.state.trips_supabase = app.state.venmo_supabase = _Raises(live)
    app.state.floor_planner_supabase = app.state.smart_home_supabase = _Raises(live)
    app.include_router(trips_router, prefix="/trips")
    app.include_router(venmo_router, prefix="/venmo")
    app.include_router(floor_planner_router, prefix="/floor-planner")
    app.include_router(smart_home_router, prefix="/smart-home")
    return TestClient(app)


PATHS = ["/trips/me", "/trips/groups", "/venmo/profile?handle=someone", "/floor-planner/plans", "/smart-home/state"]


@pytest.mark.parametrize("path", PATHS)
@pytest.mark.parametrize(("local", "live", "status"), [
    (VerificationUnavailable("no keys"), AuthRetryableError("ConnectionTerminated", 0), 503),
    (InvalidToken("bad signature"), AuthApiError("invalid JWT", 401, None), 401),
])
def test_only_a_rejected_token_reads_as_signed_out(path, local, live, status):
    response = _api(local=local, live=live).get(path, headers=HEADERS)
    assert response.status_code == status
    assert response.headers["access-control-allow-origin"] == ORIGIN


def test_browser_can_read_an_unhandled_error_without_its_details(caplog):
    response = _api(local=RuntimeError("secret detail")).get("/trips/me", headers=HEADERS)
    assert response.status_code == 500
    assert response.headers["access-control-allow-origin"] == ORIGIN
    assert response.json() == {"detail": UNHANDLED_ERROR}
    assert "Unhandled error in GET /trips/me" in caplog.text


def test_shared_app_answers_unhandled_errors_inside_cors():
    source = (Path(__file__).resolve().parents[1] / "main.py").read_text(encoding="utf-8")
    inner = source.index("add_middleware(UnhandledErrorMiddleware)")
    assert source.index("add_middleware(RouteUsageMiddleware") < inner < source.index("add_middleware(ChefsComputeCors")
