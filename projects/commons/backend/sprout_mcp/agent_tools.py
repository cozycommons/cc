"""Sprout tools backed by the signed-in user's Sprout Cozy App."""
import inspect
import os
from typing import Annotated, Literal
from urllib.parse import quote

import httpx
from fastmcp.exceptions import ToolError
from fastmcp.server.middleware import Middleware
from fastmcp.tools import Tool
from mcp.types import ToolAnnotations
from pydantic import BaseModel, ConfigDict, Field, StrictBool

from cc_mcp.apps_auth import caller_secret
from cc_mcp.server import ToolProvider, check_access

SPROUT_URL = "https://sprout.cozycommons.dev"
Lane = Literal["cantonese", "mandarin"]
LevelFilter = Literal["ALL", "L1", "L2", "L3", "L4"]
Band = Annotated[int, Field(strict=True, ge=1, le=4)]
PhraseText = Annotated[str, Field(max_length=300)]
ReadingText = Annotated[str, Field(max_length=400)]
RecordId = Annotated[str, Field(min_length=1, max_length=128)]
CourseKey = Annotated[str, Field(min_length=1, max_length=128, pattern=r"^[^\x00-\x1f\x7f]+$")]
DESTRUCTIVE = {"sprout_delete_card", "sprout_delete_corpus_item", "sprout_save_level_set", "sprout_set_course_progress"}
# Sprout finds the cards it makes itself by these kinds, so an agent's card must not look like one of them.
RESERVED_SOURCE_KINDS = {"phrase-pack", "watch", "corpus", "tutor"}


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


async def request(token, method, path, *, data=None, params=None, not_found="The Sprout resource is unavailable."):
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
                404: not_found,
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
                destructiveHint=name in DESTRUCTIVE,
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

    async def delete(collection, record_id, dry_run):
        token = await access("edit")
        if record_id in {".", ".."}:  # URL parsers drop these segments even when they are escaped.
            raise ToolError("Use an exact ID from Sprout.")
        if dry_run:
            return {
                "id": record_id,
                "dry_run": True,
                "message": "Preview only. This ID has not been checked against Sprout yet. "
                           "Confirm with the user before rerunning with dry_run=false.",
            }
        return await request(token, "DELETE", collection + quote(record_id, safe=""),
                             not_found="No item with that ID; it may already be deleted.")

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
    async def sprout_list_cards(after: Annotated[str, Field(max_length=128)] = "") -> dict:
        """List every Ear Review card with its schedule, up to 200 a page in ID order. While `next` is not null, pass it as `after`."""
        token = await access("read")
        return await request(token, "GET", "/cards", params={"after": after} if after else None)

    @sprout_tool
    async def sprout_create_card(
        english: Annotated[str, Field(min_length=1, max_length=300)],
        canto_trad: PhraseText = "",
        canto_jyutping: ReadingText = "",
        mando_trad: PhraseText = "",
        mando_pinyin: ReadingText = "",
        bridge_note: Annotated[str, Field(max_length=500)] = "",
        source_kind: Annotated[str, Field(min_length=1, max_length=40)] = "custom",
        source_id: Annotated[str, Field(max_length=128)] = "",
        pack_id: Annotated[str, Field(max_length=80)] = "",
    ) -> dict:
        """Add one Ear Review card, due now. Provide canto_trad, mando_trad or both. Set source_id to make retries safe: a repeated source_kind and source_id returns the existing card. The source kinds phrase-pack, watch, corpus and tutor are reserved."""
        token = await access("edit")
        if not canto_trad.strip() and not mando_trad.strip():
            raise ToolError("Provide canto_trad, mando_trad or both.")
        if source_kind.strip() in RESERVED_SOURCE_KINDS:  # Sprout trims it too.
            raise ToolError("That source_kind is reserved for cards Sprout makes itself. Use another, such as custom.")
        return await request(token, "POST", "/cards", data={
            "english": english,
            "canto_trad": canto_trad,
            "canto_jyutping": canto_jyutping,
            "mando_trad": mando_trad,
            "mando_pinyin": mando_pinyin,
            "bridge_note": bridge_note,
            "source_kind": source_kind,
            "source_id": source_id,
            "pack_id": pack_id,
        })

    @sprout_tool
    async def sprout_delete_card(card_id: RecordId, dry_run: StrictBool = True) -> dict:
        """Permanently delete one Ear Review card with its review history and saved word. Ask for confirmation before setting dry_run=false."""
        return await delete("/cards/", card_id, dry_run)

    @sprout_tool
    async def sprout_delete_corpus_item(item_id: RecordId, dry_run: StrictBool = True) -> dict:
        """Permanently delete one phrase from your personal corpus. Review cards made from it stay. Ask for confirmation before setting dry_run=false."""
        return await delete("/corpus/", item_id, dry_run)

    @sprout_tool
    async def sprout_save_level_set(
        lane: Lane,
        ear_band: Band,
        tone_score: Annotated[float, Field(strict=True, ge=0, le=100)],
        read_band: Band,
        speak_band: Band,
        summary: Annotated[str, Field(max_length=400)] = "",
    ) -> dict:
        """Save a 4-axis Level-Set result for one lane, replacing that lane's previous result. Bands run from 1 to 4; tone_score is a percentage."""
        token = await access("edit")
        return await request(token, "POST", "/level-set", data={
            "lane": lane,
            "ear_band": ear_band,
            "tone_score": tone_score,
            "read_band": read_band,
            "speak_band": speak_band,
            "summary": summary,
        })

    @sprout_tool
    async def sprout_save_tutor_session(
        lane: Lane,
        title: Annotated[str, Field(min_length=1, max_length=140)],
        raw_notes: Annotated[str, Field(min_length=1, max_length=12000)],
        ingest_lines: StrictBool = True,
        add_to_review: StrictBool = False,
    ) -> dict:
        """Save notes from a tutor session. By default lines in the lane's script also join your corpus: the first 60 unique ones of 2 to 220 characters. add_to_review makes cards from the new ones. Every call saves another session."""
        token = await access("edit")
        return await request(token, "POST", "/tutor", data={
            "lane": lane,
            "title": title,
            "raw_notes": raw_notes,
            "ingest_lines": ingest_lines,
            "add_to_review": add_to_review,
        })

    @sprout_tool
    async def sprout_set_course_progress(lesson_id: CourseKey, course_id: CourseKey, completed: StrictBool) -> dict:
        """Mark one course lesson complete, or set completed=false to clear it. Returns every completed lesson ID."""
        token = await access("edit")
        return await request(token, "POST", "/course-progress", data={
            "lesson_id": lesson_id,
            "course_id": course_id,
            "completed": completed,
        })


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
        "sprout_list_cards": "read",
        "sprout_create_card": "edit",
        "sprout_delete_card": "edit",
        "sprout_delete_corpus_item": "edit",
        "sprout_save_level_set": "edit",
        "sprout_save_tutor_session": "edit",
        "sprout_set_course_progress": "edit",
    },
    title="Sprout",
    description="Hong Kong Cantonese and Taiwan Mandarin ear-first practice, phrase packs, personal corpus lake, and pre-class tutor briefs.",
    url=SPROUT_URL,
)
