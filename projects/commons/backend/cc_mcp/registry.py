"""Every provider served at /mcp. Add a project here; the safety tests cover it."""
from arcade.agent_tools import provider as arcade
from cc_mcp.chat_tools import provider as chat
from cc_mcp.commons_tools import provider as commons
from espn.agent_tools import provider as espn
from floor_planner.agent_tools import provider as floor_planner
from ig_logger.sinks.beli.agent_tools import provider as beli
from partiful.agent_tools import provider as partiful
from resy.agent_tools import provider as resy
from spotify.agent_tools import provider as spotify
from trips.agent_tools import provider as trips
from vital_mcp.agent_tools import provider as vital
from workout_mcp.agent_tools import provider as workout

PROVIDERS = (commons, chat, trips, floor_planner, arcade, beli, resy, partiful, espn, spotify, workout, vital)
