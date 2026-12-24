"""Sprout tools backed by the signed-in user's Sprout Cozy App."""
import inspect
import os
from typing import Annotated, Literal

import httpx
from fastmcp.exceptions import ToolError
from fastmcp.server.middleware import Middleware
from fastmcp.tools import Tool
from mcp.types import ToolAnnotations
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictFloat, StrictInt, StrictStr

from cc_mcp.apps_auth import caller_secret
from cc_mcp.server import ToolProvider, check_access

SPROUT_URL = "https://sprout.cozycommons.dev"
Lane = Literal["cantonese", "mandarin"]
LevelFilter = Literal["ALL", "L1", "L2", "L3", "L4"]


class Payload(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class CorpusItem(Payload):
    language: Lane = "cantonese"
    text: Annotated[str, Field(min_length=1, max_length=300)]
    reading: Annotated[str, Field(max_length=400)] = ""
    english: Annotated[str, Field(max_length=300)] = ""
    source_label: Annotated[str, Field(max_length=80)] = "mcp"
    notes: Annotated[str, Field(max_length=500)] = ""
    tags: list[Annotated[str, Field(min_length=1, max_length=40)]] = Field(default_factory=list, max_length=12)


def sprout_url():
    if os.environ.get("SPROUT_APP_URL", SPROUT_URL) not in {SPROUT_URL, SPROUT_URL + "/"}:
        raise ToolError("Sprout is not configured. Set SPROUT_APP_URL to the Sprout HTTPS origin.")
    return SPROUT_URL


def _make_client(**kwargs):
    return httpx.AsyncClient(timeout=20, follow_redirects=False, **kwargs)


async def request(token, method, path, *, data=None, params=None):
    try:
        async with _make_client() as client:
            response = await client.request(
                method,
                sprout_url() + "/api/sprout" + path,
                json=data,
                params=params,
                headers={"Authorization": "Bearer " + token, "X-Commons-Apps-Caller": caller_secret()},
            )
        if response.status_code >= 300:
            messages = {
                400: "Invalid Sprout request. Check the supplied fields.",
                401: "Sign-in expired. Reconnect your agent.",
                403: "Your account does not have access to Sprout.",
                404: "The Sprout resource is unavailable.",
                422: "Sprout rejected the input. Check the tool parameters.",
                429: "Sprout is busy. Try again shortly.",
                503: "Sprout is temporarily unavailable.",
            }
            raise ToolError(messages.get(response.status_code, "Sprout could not complete the request."))
        return response.json()
    except (httpx.HTTPError, ValueError):
        raise ToolError("Sprout could not complete the request. Check current data before retrying edits.") from None


def register_tools(mcp, context):
    arguments = {}

    class StrictSproutArguments(Middleware):
        async def on_call_tool(self, ctx, call_next):
            allowed = arguments.get(ctx.message.name)
            if allowed is not None and set(ctx.message.arguments or {}) - allowed:
                raise ToolError("Unexpected Sprout tool arguments. Use the published schema.")
            return await call_next(ctx)

    mcp.add_middleware(StrictSproutArguments())

    def sprout_tool(function):
        name = function.__name__
        arguments[name] = set(inspect.signature(function).parameters)
        read_only = provider.tools[name] == "read"
        tool = Tool.from_function(
            function,
            annotations=ToolAnnotations(
                readOnlyHint=read_only,
                openWorldHint=False,
                destructiveHint=name == "sprout_sql",
            ),
        )
        tool.parameters["additionalProperties"] = False
        mcp.add_tool(tool)
        return function

    async def access(level):
        from cc_mcp import server
        token = check_access(server.get_access_token(), provider, level)
        await context.signed_in_user(token)
        return token.token

    @sprout_tool
    async def sprout_overview() -> dict:
        """Read your active Sprout lane, 4-axis level profiles, review counts, and recent tutor sessions."""
        token = await access("read")
        return await request(token, "GET", "/state")

    @sprout_tool
    async def sprout_phrase_packs(level: LevelFilter = "ALL") -> dict:
        """List open CC-BY Hong Kong Cantonese and Taiwan Mandarin phrase packs with your saved progress."""
        token = await access("read")
        params = None if level == "ALL" else {"level": level}
        return await request(token, "GET", "/phrase-packs", params=params)

    @sprout_tool
    async def sprout_search_corpus(
        query: Annotated[str, Field(max_length=120)] = "",
        language: Lane | None = None,
        include_open: StrictBool = True,
        limit: Annotated[int, Field(strict=True, ge=1, le=100)] = 30,
    ) -> dict:
        """Search your personal Sprout corpus lake and optionally open CC-BY Cantonese/Mandarin bridge pairs."""
        token = await access("read")
        params = {"q": query, "limit": limit, "include_open": "1" if include_open else "0"}
        if language is not None:
            params["language"] = language
        return await request(token, "GET", "/corpus", params=params)

    @sprout_tool
    async def sprout_tutor_brief() -> dict:
        """Generate a live pre-class brief summarizing your 4-axis level, due cards, trouble spots, and recent corpus phrases."""
        token = await access("read")
        return await request(token, "GET", "/brief")

    @sprout_tool
    async def sprout_ingest_corpus(
        items: Annotated[list[CorpusItem], Field(min_length=1, max_length=50)],
        add_to_review: StrictBool = False,
    ) -> dict:
        """Save real phrases from voice conversations or tutor sessions into your personal Sprout corpus lake."""
        token = await access("edit")
        payload = {
            "items": [item.model_dump() for item in items],
            "add_to_review": add_to_review,
        }
        return await request(token, "POST", "/corpus/ingest", data=payload)

    @sprout_tool
    async def sprout_review_card(
        card_id: Annotated[str, Field(min_length=1, max_length=128)],
        rating: Literal[1, 2, 3, 4],
    ) -> dict:
        """Log an FSRS Ear Review grade for a card (1=Again, 2=Hard, 3=Good, 4=Easy)."""
        token = await access("edit")
        return await request(token, "POST", "/review", data={"card_id": card_id, "rating": rating})

    @sprout_tool
    async def sprout_sql(
        sql: Annotated[str, Field(min_length=1, max_length=8000)],
        params: list[StrictStr | StrictInt | StrictFloat | None] | None = None,
        mode: Literal["read", "write"] = "read",
        dry_run: StrictBool = True,
    ) -> dict:
        """Run one SQL statement on your Sprout database. Ask for confirmation before setting dry_run=false for writes."""
        token = await access("edit")
        if not sql.strip():
            raise ToolError("Provide a SQL statement.")
        data = {"sql": sql, "params": params or [], "mode": mode}
        if mode == "write" and dry_run:
            return {
                **data,
                "dry_run": True,
                "message": "Preview only. Confirm with the user before rerunning with dry_run=false.",
            }
        return await request(token, "POST", "/sql", data=data)


provider = ToolProvider(
    "sprout",
    register_tools,
    {
        "sprout_overview": "read",
        "sprout_phrase_packs": "read",
        "sprout_search_corpus": "read",
        "sprout_tutor_brief": "read",
        "sprout_ingest_corpus": "edit",
        "sprout_review_card": "edit",
        "sprout_sql": "edit",
    },
    title="Sprout",
    description="Hong Kong Cantonese and Taiwan Mandarin ear-first practice, phrase packs, personal corpus lake, and pre-class tutor briefs.",
    url=SPROUT_URL,
)
