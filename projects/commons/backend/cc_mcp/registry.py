"""Every provider served at /mcp. Add a project here; the safety tests cover it."""
from app_runtime.agent_tools import provider as apps_steward
from arcade.agent_tools import provider as arcade
from cc_mcp.chat_tools import provider as chat
from cc_mcp.commons_tools import provider as commons
from espn.agent_tools import provider as espn
from floor_planner.agent_tools import provider as floor_planner
from ig_logger.sinks.beli.agent_tools import provider as beli
from partiful.agent_tools import provider as partiful
from resy.agent_tools import provider as resy
from trips.agent_tools import provider as trips
from workout_mcp.agent_tools import provider as workout

PROVIDERS = (commons, apps_steward, chat, trips, floor_planner, arcade, beli, resy, partiful, espn, workout)
