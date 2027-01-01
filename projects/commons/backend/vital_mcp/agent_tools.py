from datetime import date

import httpx
from fastmcp.exceptions import ToolError
from fastmcp.server.middleware import Middleware
from fastmcp.tools import Tool
from mcp.types import ToolAnnotations
from pydantic import AwareDatetime, BaseModel, Field, NonNegativeInt

from cc_mcp.apps_auth import caller_secret
from cc_mcp.server import ToolProvider, check_access

VITAL_URL = "https://vital.cozycommons.dev"
MAX_RESPONSE_BYTES = 16 * 1024
REQUEST_FAILED = "VITAL could not complete the request. Try again shortly."


class Headcount(BaseModel):
    people: NonNegativeInt
    at: AwareDatetime
    typical: NonNegativeInt | None


class WeeklyBaseline(BaseModel):
    start: date = Field(alias="from")
    to: date
    samples: NonNegativeInt
    hours: list[list[NonNegativeInt | None]]


def _make_client(*, transport=None):
    return httpx.AsyncClient(timeout=20, follow_redirects=False, transport=transport)


async def _read(token, path, schema):
    headers = {
        "Authorization": "Bearer " + token,
        "X-Commons-Apps-Caller": caller_secret(),
        "Accept-Encoding": "identity",
    }
    try:
        async with _make_client() as client:
            async with client.stream("GET", VITAL_URL + "/api/vital/" + path, headers=headers) as response:
                if response.status_code == 503:
                    raise ToolError("VITAL is temporarily unavailable.")
                if response.status_code != 200 or response.headers.get("Content-Encoding", "identity") != "identity":
                    raise ToolError(REQUEST_FAILED)
                body = bytearray()
                async for chunk in response.aiter_bytes(chunk_size=4096):
                    if len(body) + len(chunk) > MAX_RESPONSE_BYTES:
                        raise ToolError(REQUEST_FAILED)
                    body.extend(chunk)
        return schema.model_validate_json(body, strict=True).model_dump(mode="json", by_alias=True)
    except (httpx.HTTPError, ValueError):
        raise ToolError(REQUEST_FAILED) from None


def register_tools(mcp, context):
    class StrictVitalArguments(Middleware):
        async def on_call_tool(self, ctx, call_next):
            if ctx.message.name in provider.tools and ctx.message.arguments:
                raise ToolError("Unexpected VITAL tool arguments. Use the published schema.")
            return await call_next(ctx)

    mcp.add_middleware(StrictVitalArguments())

    def vital_tool(function):
        tool = Tool.from_function(function, annotations=ToolAnnotations(
            readOnlyHint=True, destructiveHint=False, openWorldHint=False,
        ))
        tool.parameters["additionalProperties"] = False
        mcp.add_tool(tool)
        return function

    async def read(path, schema):
        from cc_mcp import server
        access = check_access(server.get_access_token(), provider, "read")
        await context.signed_in_user(access)
        return await _read(access.token, path, schema)

    @vital_tool
    async def vital_now() -> dict:
        """Read VITAL Brooklyn's current headcount, New York timestamp, and typical count for that hour."""
        return await read("now", Headcount)

    @vital_tool
    async def vital_week() -> dict:
        """Read VITAL Brooklyn's typical hourly headcounts for the full week, Monday first, in New York time."""
        return await read("week", WeeklyBaseline)


provider = ToolProvider(
    "vital", register_tools,
    {"vital_now": "read", "vital_week": "read"},
    title="VITAL Brooklyn",
    description="Live and typical hourly occupancy at VITAL Brooklyn.",
    url=VITAL_URL,
)
