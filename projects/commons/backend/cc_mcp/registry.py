"""Every provider served at /mcp. Add a project here; the safety tests cover it."""
from arcade.agent_tools import provider as arcade
from cc_mcp.chat_tools import provider as chat
from cc_mcp.commons_tools import provider as commons
from cc_mcp.cozy_apps import CATALOG, app_provider
from cc_mcp.factory_admin import provider as factory_admin
from coach.agent_tools import provider as coach
from espn.agent_tools import provider as espn
from floor_planner.agent_tools import provider as floor_planner
from fridge.agent_tools import provider as fridge
from ig_logger.sinks.beli.agent_tools import provider as beli
from partiful.agent_tools import provider as partiful
from perf_mcp.agent_tools import provider as perf
from resy.agent_tools import provider as resy
from smart_home.agent_tools import provider as smart_home
from spotify.agent_tools import provider as spotify
from sprout_mcp.agent_tools import provider as sprout
from trips.agent_tools import provider as trips
from vital_mcp.agent_tools import provider as vital
from workout_mcp.agent_tools import provider as workout

APP_PROVIDERS = tuple(app_provider(app, actions) for app, actions in CATALOG.items())
PROVIDERS = (commons, chat, trips, floor_planner, smart_home, arcade, coach, fridge, beli, resy, partiful, espn, spotify, workout, vital, sprout, perf, factory_admin, *APP_PROVIDERS)
