import asyncio
import logging
import json
import os
import re
import threading
from time import perf_counter
from contextlib import asynccontextmanager
from functools import partial

from dotenv import load_dotenv
from fastapi import FastAPI
from supabase import Client

from analytics import router as analytics_router
from admin.routes import router as admin_router
from admin.factory import router as factory_admin_router
from project_access import router as project_access_router
from ig_logger.routes import router as ig_logger_router
from ig_logger.sinks.beli.mcp_server import mcp as beli_mcp
from ig_logger.sinks.beli.routes import router as beli_router
from dice.routes import router as dice_router
from partiful.mcp_server import mcp as partiful_mcp
from partiful.routes import router as partiful_router
from resy.mcp_server import mcp as resy_mcp
from resy.routes import router as resy_router
from espn.mcp_server import mcp as espn_mcp
from espn.routes import router as espn_router
from maple.mcp_server import mcp as maple_mcp
from maple.routes import router as maple_router
from spotify.routes import router as spotify_router
from espn.public_compression import PublicPredictionsCompression
from floor_planner.routes import router as floor_planner_router
from floor_planner.scans import router as floor_planner_scans_router
from smart_home.bridge_routes import router as smart_home_bridge_router
from smart_home.routes import router as smart_home_router
from cc_mcp.server import create_agent_app
from cc_mcp.registry import PROVIDERS as cc_mcp_providers
from cc_mcp.mount import mount_agent_app
from commons_account.routes import router as account_router
from test_accounts.routes import (
    account_router as test_accounts_account_router,
    admin_router as test_accounts_admin_router,
    internal_router as test_accounts_internal_router,
)
from cli_auth.routes import router as cli_router
from arcade.routes import router as arcade_router
from arcade.vault_routes import manic_covers as manic_covers_router
from arcade.package_store import shared_store
from arcade.shares import shared_web_shares
from arcade.web_profiles import shared_web_profiles
from arcade.origin import PlayerOriginGuard, player_origin
from arcade.rooms import RoomHub, match_recorder, rooms_enabled
from arcade.coop import CoopHub
from arcade.rooms_worker import worker as arcade_rooms_worker
from cozy_perf.limiter import BackpressureMiddleware, LoadGauge, env_int
from cozy_perf.pager import router as pager_router
from cozy_perf.ring import PerfRing, ingest_url, record_thaw, run_perf_flusher
from runtime_policy import initialize_runtime_policy
from request_telemetry import dice_live_request_tags
from route_usage import RouteTemplates, RouteUsage, RouteUsageMiddleware, mcp_inventory, run_route_usage
from service_health import readiness_client, router as health_router
from trips.routes import router as trips_router
from bikes.routes import router as bikes_router
from sousvide.cors import ChefsComputeCors
from sousvide.routes import router as sousvide_router
from chefs.routes import router as chefs_router
from fridge.metrics import thaw_clock
from fridge.origin import ContentOriginGuard
from fridge.routes import STORE_TIMEOUT_SECONDS, env_cache_config, reconcile_cache, router as fridge_router
from coach.assets import shared_asset_store as shared_coach_assets
from coach.routes import router as coach_router
from supabase_cache import CachedSupabaseClient, SupabaseTTLCacheStore
from supabase_http import create_resilient_supabase_client
from supabase_jwt import SupabaseJwtVerifier
import mcp_validation
import request_validation
from unhandled_errors import UnhandledErrorMiddleware

RUNTIME_POLICY = initialize_runtime_policy(
    os.environ,
    lambda: load_dotenv(dotenv_path=".env.local", override=True),
)

SUPABASE_URL = os.getenv("SUPABASE_URL")
SUPABASE_SERVICE_KEY = os.getenv("SUPABASE_SERVICE_KEY")
RUNTIME_POLICY.require_safe_supabase_url(SUPABASE_URL)
if not SUPABASE_SERVICE_KEY:
    raise RuntimeError("SUPABASE_SERVICE_KEY is required")

logger = logging.getLogger(__name__)


def _is_scheduler_enabled() -> bool:
    return RUNTIME_POLICY.scheduler_enabled


def _cors_origins() -> list[str]:
    defaults = ["http://localhost:8080", "http://127.0.0.1:8080"]
    configured = [
        origin.strip()
        for origin in os.getenv("CORS_EXTRA_ORIGINS", "").split(",")
        if origin.strip()
    ]
    return list(dict.fromkeys([*defaults, *configured]))


@asynccontextmanager
async def lifespan(_app: FastAPI):
    logger.info("Dice API starting")
    # The first Arcade launch after a deploy would otherwise wait for the package download.
    threading.Thread(target=_app.state.arcade_packages.warm, name="arcade-warm", daemon=True).start()
    threading.Thread(target=_app.state.supabase_jwt.warm, name="supabase-jwt-warm", daemon=True).start()
    threading.Thread(target=reconcile_cache, args=(_app,), name="fridge-reconcile", daemon=True).start()
    usage_task = asyncio.create_task(run_route_usage(
        _app.state.route_usage, _app.state.analytics_supabase,
        lambda: route_templates.inventory() + mcp_inventory(cc_mcp_providers),
    ))
    perf_tasks = [asyncio.create_task(run_perf_flusher(_app.state.perf_ring, PERF_INGEST_URL, os.getenv("PERF_INGEST_SECRET", "")))]
    if MAX_LAG_MS:
        perf_tasks.append(asyncio.create_task(load_gauge.watch()))
    try:
        async with cc_mcp_app.router.lifespan_context(cc_mcp_app):
            yield
    finally:
        for task in (usage_task, *perf_tasks):
            task.cancel()
        await asyncio.gather(usage_task, *perf_tasks, return_exceptions=True)


app = FastAPI(title="Cozy Commons Dice API", lifespan=lifespan)
# Never echo submitted values (passwords, cookies, SMS codes) in 422 bodies.
request_validation.install(app)
# Nor in MCP tool-argument errors or FastMCP's invalid-argument log (legacy api_tokens).
mcp_validation.install_log_filter()
app.state.runtime_policy = RUNTIME_POLICY
app.state.route_usage = RouteUsage()
route_templates = RouteTemplates(app)
PERF_INGEST_URL = ingest_url()
app.state.perf_ring = PerfRing(enabled=PERF_INGEST_URL is not None)
thaw_clock.on_timed = partial(record_thaw, app.state.perf_ring)
app.add_middleware(RouteUsageMiddleware, usage=app.state.route_usage, templates=route_templates, perf_ring=app.state.perf_ring)
# Both limits are off until they are set. Inside CORS, so a browser can read the 503.
load_gauge = LoadGauge()
MAX_BULK = env_int("BACKPRESSURE_MAX_BULK", 0, 0, 10_000)
MAX_LAG_MS = env_int("BACKPRESSURE_MAX_LAG_MS", 0, 0, 60_000)
if MAX_BULK or MAX_LAG_MS:
    app.add_middleware(BackpressureMiddleware, gauge=load_gauge, max_bulk=MAX_BULK, max_lag_ms=MAX_LAG_MS, ring=app.state.perf_ring)
app.add_middleware(PublicPredictionsCompression)
# Directly inside CORS, so a browser can read an unexpected 500 too.
app.add_middleware(UnhandledErrorMiddleware)
app.add_middleware(ChefsComputeCors, commons_origins=_cors_origins())
# The Arcade player host answers only player routes, and carries no credentials.
app.add_middleware(PlayerOriginGuard, origin=player_origin())
app.add_middleware(ContentOriginGuard, origin=env_cache_config().content_origin)

# Share one underlying service-role Supabase client (and one HTTP/1.1 pool) across
# all uncached service handles; cached routes wrap it with SupabaseTTLCacheStore.
# HTTP/1.1 + read retry prevents concurrent Tape/API thread-pool reads from failing
# together when Supabase drops a shared HTTP/2 connection.
SERVICE_DB_TIMEOUT_SECONDS = float(os.getenv("SUPABASE_POSTGREST_TIMEOUT_SECONDS", "15"))
cache_store = SupabaseTTLCacheStore(ttl_seconds=120)
_service_supabase: Client = create_resilient_supabase_client(
    SUPABASE_URL,
    SUPABASE_SERVICE_KEY,
    postgrest_client_timeout=SERVICE_DB_TIMEOUT_SECONDS,
)
app.state.supabase_jwt = SupabaseJwtVerifier(SUPABASE_URL)
_cached_supabase: Client = CachedSupabaseClient(_service_supabase, cache_store=cache_store)
app.state.supabase: Client = _cached_supabase
app.state.supabase_admin: Client = _cached_supabase
app.state.analytics_supabase: Client = _service_supabase
app.state.readiness_supabase: Client = readiness_client(SUPABASE_URL, SUPABASE_SERVICE_KEY)
app.state.trips_supabase: Client = _service_supabase
app.state.floor_planner_supabase: Client = _service_supabase
# Partiful, Maple, Spotify, and Smart Home credential/token reads must never be
# cached so rotated/revoked tokens and deleted accounts take effect immediately.
app.state.partiful_supabase: Client = _service_supabase
app.state.maple_supabase: Client = _service_supabase
app.state.spotify_supabase: Client = _service_supabase
app.state.smart_home_supabase: Client = _service_supabase


_ARCADE_IMMUTABLE_ASSET_RE = re.compile(r"^/arcade/(?:b/|v/[0-9a-f]{64}/(?:assets/|player/|b/|cozy-kids-(?:boost\.js|voices\.json)$))")
_ARCADE_PUBLIC_PATHS = frozenset({"/arcade/guest/catalog"})


@app.middleware("http")
async def private_admin_responses(request, call_next):
    response = await call_next(request)
    if (request.url.path == '/admin' or request.url.path.startswith('/admin/')
            or request.url.path == '/floor-planner' or request.url.path.startswith('/floor-planner/')
            or request.url.path == '/smart-home' or request.url.path.startswith('/smart-home/')
            or (request.url.path.startswith('/arcade/') and not _ARCADE_IMMUTABLE_ASSET_RE.match(request.url.path)
                and request.url.path not in _ARCADE_PUBLIC_PATHS)
            or (request.url.path.startswith('/coach/') and not request.url.path.startswith('/coach/assets/v/'))
            or request.url.path.startswith('/cli/')
            or request.url.path == '/account' or request.url.path.startswith('/account/')
            or request.url.path in {'/mcp', '/authorize', '/token', '/register', '/revoke', '/consent', '/auth/callback'}):
        response.headers['Cache-Control'] = 'private, no-store'
    return response


@app.middleware("http")
async def log_dice_live_commands(request, call_next):
    tags = dice_live_request_tags(request.url.path, request.headers)
    if not tags:
        return await call_next(request)
    started = perf_counter()
    status = 500
    try:
        response = await call_next(request)
        status = response.status_code
        return response
    finally:
        logging.getLogger("uvicorn.error").info(json.dumps({
            "event": "dice_live_command", "status_code": status,
            "duration_ms": round((perf_counter() - started) * 1000, 2), **tags,
        }))


@app.get("/")
def root():
    return {"service": "cozy-commons-dice", "status": "ok"}


app.include_router(health_router)
app.include_router(cli_router, prefix="/cli")
app.include_router(pager_router)
app.include_router(arcade_router, prefix="/arcade")
app.include_router(manic_covers_router)
from venmo.routes import router as venmo_router
app.state.venmo_supabase = _service_supabase
app.include_router(venmo_router, prefix="/venmo")
app.include_router(trips_router, prefix="/trips")
app.include_router(bikes_router, prefix="/bikes")
app.include_router(sousvide_router, prefix="/sousvide")
app.include_router(chefs_router, prefix="/chefs")
app.state.fridge_supabase = create_resilient_supabase_client(
    SUPABASE_URL, SUPABASE_SERVICE_KEY, postgrest_client_timeout=STORE_TIMEOUT_SECONDS)
app.include_router(fridge_router, prefix="/fridge")
app.include_router(coach_router, prefix="/coach")
app.include_router(floor_planner_router, prefix="/floor-planner")
app.include_router(floor_planner_scans_router, prefix="/floor-planner")
app.include_router(smart_home_router, prefix="/smart-home")
app.include_router(smart_home_bridge_router, prefix="/smart-home")
app.include_router(dice_router, prefix="/dice")
app.include_router(analytics_router, prefix="/track")
app.include_router(admin_router, prefix="/admin")
app.include_router(test_accounts_admin_router, prefix="/admin")
app.include_router(test_accounts_internal_router, prefix="/admin/internal")
app.include_router(factory_admin_router, prefix="/admin")
app.include_router(project_access_router)
app.include_router(ig_logger_router, prefix="/ig-logger")
app.include_router(beli_router, prefix="/beli")
app.mount("/beli/mcp", beli_mcp.streamable_http_app())
app.include_router(partiful_router, prefix="/partiful")
app.mount("/partiful/mcp", partiful_mcp.streamable_http_app())
app.include_router(resy_router, prefix="/resy")
app.mount("/resy/mcp", resy_mcp.streamable_http_app())
app.include_router(espn_router, prefix="/espn")
app.mount("/espn/mcp", espn_mcp.streamable_http_app())
app.include_router(maple_router, prefix="/telemetry")
app.mount("/telemetry/mcp", maple_mcp.streamable_http_app())
app.include_router(spotify_router, prefix="/spotify")

app.state.mcp_supabase = _service_supabase
app.state.coach_supabase = _service_supabase
app.state.coach_assets = shared_coach_assets(app.state.coach_supabase)
app.state.arcade_packages = shared_store(app.state.mcp_supabase)
app.state.arcade_web_shares = shared_web_shares(app.state.mcp_supabase)
app.state.arcade_web_profiles = shared_web_profiles(app.state.mcp_supabase)
# Live rooms are on by default on this single API process; set ARCADE_ROOMS=off to disable.
app.state.arcade_rooms = RoomHub(on_result=match_recorder(_service_supabase)) if rooms_enabled() else None
app.state.arcade_coop = CoopHub()
arcade_rooms_worker()  # A wrong address or a weak secret must stop a deploy, not each launch.
cc_mcp_app = create_agent_app(app.state.mcp_supabase, providers=cc_mcp_providers, route_usage=app.state.route_usage)
# None when agent access is unconfigured; the account connection routes then return 503.
app.state.cc_mcp_oauth = getattr(cc_mcp_app.state, 'cc_mcp_oauth', None)
app.include_router(account_router, prefix="/account")
app.include_router(test_accounts_account_router, prefix="/account")
mount_agent_app(app, cc_mcp_app)
