"""Workout tools backed by the signed-in user's Workout app."""
import asyncio
import inspect
import os
from datetime import datetime
from zoneinfo import ZoneInfo
from typing import Annotated, Literal

import httpx
from fastmcp.exceptions import ToolError
from fastmcp.server.middleware import Middleware
from fastmcp.tools import Tool
from mcp.types import ToolAnnotations
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictFloat, StrictInt, StrictStr

from app_runtime.agent_tools import caller_secret
from cc_mcp.server import ToolProvider, check_access

WORKOUT_URL = "https://workout.cozycommons.dev"
ActivityType = Literal["lift", "muay_thai", "run", "rest"]
Day = Annotated[str, Field(pattern=r"^\d{4}-\d{2}-\d{2}$")]
Identifier = Annotated[str, Field(pattern=r"^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$")]
Minutes = Annotated[float, Field(gt=0, allow_inf_nan=False)]
SessionType = Literal["technical", "sparring", "conditioning"]


class Payload(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class CompletedSet(Payload):
    exercise_id: str
    set_number: int
    weight: float | None = None
    weight_unit: str = "lb"
    reps: int = 0
    target_weight: float | None = None
    target_reps: int = 0


class Lift(Payload):
    session_id: Identifier
    completed_sets: list[CompletedSet]
    started_at: str
    finished_at: str
    date: Day
    note: str = ""
    time_budget: Literal["low", "medium", "high"] = "low"
    exercise_notes: dict[str, str] = Field(default_factory=dict)


class Movement(Payload):
    date: Day
    start_time: str | None = None
    note: str = ""


class MuayThai(Movement):
    duration_minutes: Annotated[int, Field(gt=0)]
    session_type: SessionType | None = None


class Run(Movement):
    duration_minutes: Minutes
    distance: Annotated[float, Field(gt=0, allow_inf_nan=False)]
    distance_unit: Literal["miles", "km"] = "miles"


class ActivityEdit(Movement):
    activity_type: ActivityType
    duration_minutes: float | None = None
    session_id: Identifier | None = None
    distance: float | None = None
    distance_unit: Literal["miles", "km"] | None = None
    session_type: SessionType | None = None
    started_at: str | None = None
    finished_at: str | None = None
    completed_sets: list[CompletedSet] | None = None


class ExerciseCreate(Payload):
    name: Annotated[str, Field(min_length=1)]
    equipment: str = ""
    pattern: str = ""
    primary: list[str] = Field(default_factory=list)
    secondary: list[str] = Field(default_factory=list)
    sets: int = 3
    rep_range: list[int] = Field(default_factory=lambda: [8, 12], min_length=2, max_length=2)
    working_weight: float | None = None
    rest_seconds: int = 90
    recovery_hours: int = 48
    notes: str = ""
    cue: str = ""


class ExerciseUpdate(Payload):
    favorite: bool | None = None
    default_sets: int | None = None
    rep_range: list[int] | None = Field(default=None, min_length=2, max_length=2)
    working_weight: float | None = None
    weight_unit: str | None = None
    rest_seconds: int | None = None
    notes: str | None = None


class ActiveSession(Payload):
    session_id: Identifier
    session: dict
    progress: dict = Field(default_factory=dict)


def workout_url():
    if os.environ.get("WORKOUT_APP_URL", WORKOUT_URL) not in {WORKOUT_URL, WORKOUT_URL + "/"}:
        raise ToolError("Workout is not configured. Set WORKOUT_APP_URL to the Workout HTTPS origin.")
    return WORKOUT_URL


def _make_client():
    return httpx.AsyncClient(timeout=20, follow_redirects=False)


async def request(token, method, path, *, data=None, params=None):
    try:
        async with _make_client() as client:
            response = await client.request(
                method, workout_url() + "/api/workout" + path, json=data, params=params,
                headers={"Authorization": "Bearer " + token, "X-Commons-Apps-Caller": caller_secret()},
            )
        if response.status_code >= 300:
            messages = {
                400: "Invalid Workout request. Check the supplied fields.",
                401: "Sign-in expired. Reconnect your agent.",
                403: "Your account does not have access to Workout.",
                404: "The Workout resource is unavailable.",
                409: "The Workout entry conflicts with an existing session.",
                422: "Workout rejected the input. Check the tool parameters.",
                429: "Workout is busy. Try again shortly.",
                503: "Workout is temporarily unavailable.",
            }
            raise ToolError(messages.get(response.status_code, "Workout could not complete the request."))
        return response.json()
    except (httpx.HTTPError, ValueError):
        raise ToolError("Workout could not complete the request. Check current data before retrying edits.") from None


def register_tools(mcp, context):
    arguments = {}

    class StrictWorkoutArguments(Middleware):
        async def on_call_tool(self, ctx, call_next):
            allowed = arguments.get(ctx.message.name)
            if allowed is not None and set(ctx.message.arguments or {}) - allowed:
                raise ToolError("Unexpected Workout tool arguments. Use the published schema.")
            return await call_next(ctx)

    mcp.add_middleware(StrictWorkoutArguments())

    def workout_tool(function):
        name = function.__name__
        arguments[name] = set(inspect.signature(function).parameters)
        read_only = provider.tools[name] == "read"
        tool = Tool.from_function(function, annotations=ToolAnnotations(
            readOnlyHint=read_only, openWorldHint=False,
            destructiveHint=name in {"workout_update_activity", "workout_active_session", "workout_sql"},
        ))
        tool.parameters["additionalProperties"] = False
        mcp.add_tool(tool)
        return function

    async def access(level):
        from cc_mcp import server
        token = check_access(server.get_access_token(), provider, level)
        await context.signed_in_user(token)
        return token.token

    @workout_tool
    async def workout_overview(reference_date: Day | None = None) -> dict:
        """Read your profile, active session, 10 recent activities, and weekly summary. Defaults to Workout’s current Eastern date."""
        token = await access("read")
        reference = reference_date or datetime.now(ZoneInfo("America/New_York")).date().isoformat()
        profile, active, activity, week = await asyncio.gather(
            request(token, "GET", "/profile"),
            request(token, "GET", "/session/active"),
            request(token, "GET", "/activity/log", params={"limit": 10}),
            request(token, "POST", "/calendar/weekly-summary", data={"reference_date": reference}),
        )
        return {"profile": profile, "active_session": active, "recent_activity": activity, "weekly_summary": week}

    @workout_tool
    async def workout_exercises(query: str = "", include_overrides: StrictBool = True) -> dict:
        """List exercises and preferences. Match the query against exercise names and IDs."""
        token = await access("read")
        exercises, preferences = await asyncio.gather(
            request(token, "GET", "/exercises/detail" if include_overrides else "/exercises"),
            request(token, "GET", "/exercises/preferences"),
        )
        term = query.strip().casefold()
        matches = [item for item in exercises if term in item["name"].casefold() or term in item["id"].casefold()]
        ids = {item["id"] for item in matches}
        return {"exercises": matches, "preferences": [item for item in preferences if item["exercise_id"] in ids]}

    @workout_tool
    async def workout_activity_log(
        start_date: Day | None = None, end_date: Day | None = None, activity_type: ActivityType | None = None,
        limit: Annotated[int, Field(strict=True, ge=1, le=200)] = 50,
    ) -> list:
        """Read your activity log. Supply both dates to restrict the date range."""
        token = await access("read")
        if (start_date is None) != (end_date is None):
            raise ToolError("Provide both start_date and end_date.")
        params = {"limit": limit}
        if start_date is not None:
            params.update(start_date=start_date, end_date=end_date)
        if activity_type is not None:
            params["activity_type"] = activity_type
        return await request(token, "GET", "/activity/log", params=params)

    @workout_tool
    async def workout_log_activity(activity_type: Literal["lift", "muay_thai", "run"], entry: Lift | MuayThai | Run) -> dict:
        """Complete a lift or log a Muay Thai session or run. Use the entry shape for your activity type."""
        token = await access("edit")
        model, path = {"lift": (Lift, "/session/complete"), "muay_thai": (MuayThai, "/activity/muay-thai"),
                       "run": (Run, "/activity/run")}[activity_type]
        if not isinstance(entry, model):
            raise ToolError("Use the entry fields for the selected activity_type.")
        return await request(token, "POST", path, data=entry.model_dump(exclude_unset=True))

    @workout_tool
    async def workout_update_activity(action: Literal["update", "delete"], activity_id: Identifier,
                                      patch: ActivityEdit | None = None) -> dict:
        """Update or delete an activity from your log. For updates, include the activity type, date, and fields to retain."""
        token = await access("edit")
        path = "/activity/" + activity_id
        if action == "delete" and patch is None:
            return await request(token, "DELETE", path)
        if action == "update" and patch is not None:
            return await request(token, "PATCH", path, data=patch.model_dump(exclude_unset=True))
        raise ToolError("Supply patch only for the update action.")

    @workout_tool
    async def workout_manage_exercise(action: Literal["create", "update", "preference"],
                                      exercise_id: Identifier | None = None,
                                      exercise: ExerciseCreate | ExerciseUpdate | None = None,
                                      is_enabled: StrictBool | None = None) -> dict:
        """Create an exercise, update your exercise metadata, or set whether an exercise is enabled."""
        token = await access("edit")
        if action == "create" and isinstance(exercise, ExerciseCreate) and exercise_id is None and is_enabled is None:
            return await request(token, "POST", "/exercises", data=exercise.model_dump(exclude_unset=True))
        if action == "update" and isinstance(exercise, ExerciseUpdate) and exercise_id and is_enabled is None:
            return await request(token, "PATCH", "/exercises/" + exercise_id, data=exercise.model_dump(exclude_unset=True))
        if action == "preference" and exercise is None and exercise_id and is_enabled is not None:
            return await request(token, "PUT", "/exercises/preferences",
                                 data={"exercise_id": exercise_id, "is_enabled": is_enabled})
        raise ToolError("Create requires exercise. Update requires exercise_id and exercise. Preference requires exercise_id and is_enabled.")

    @workout_tool
    async def workout_active_session(action: Literal["get", "save", "clear"], session: ActiveSession | None = None,
                                     session_id: Identifier | None = None) -> dict | None:
        """Read, save, or clear your active session. Optionally supply session_id when clearing to target a specific session."""
        token = await access("edit")
        if action == "get" and session is None and session_id is None:
            return await request(token, "GET", "/session/active")
        if action == "save" and session is not None and session_id is None:
            return await request(token, "PUT", "/session/active", data=session.model_dump())
        if action == "clear" and session is None:
            return await request(token, "DELETE", "/session/active",
                                 params={"session_id": session_id} if session_id else None)
        raise ToolError("Supply session only for save and session_id only for clear.")

    @workout_tool
    async def workout_sql(sql: Annotated[str, Field(min_length=1, max_length=8000)],
                          params: list[StrictStr | StrictInt | StrictFloat | None] | None = None,
                          mode: Literal["read", "write"] = "read", dry_run: StrictBool = True) -> dict:
        """Run one SQL statement on your Workout database. Ask for confirmation before setting dry_run=false for writes. Successful writes include a pre-write recovery bookmark."""
        token = await access("edit")
        data = {"sql": sql, "params": params or [], "mode": mode}
        if not sql.strip():
            raise ToolError("Provide a SQL statement.")
        if mode == "write" and dry_run:
            return {**data, "dry_run": True, "message": "Preview only. Confirm with the user before rerunning with dry_run=false."}
        return await request(token, "POST", "/sql", data=data)


provider = ToolProvider(
    "workout", register_tools,
    {"workout_overview": "read", "workout_exercises": "read", "workout_activity_log": "read",
     "workout_log_activity": "edit", "workout_update_activity": "edit", "workout_manage_exercise": "edit",
     "workout_active_session": "edit", "workout_sql": "edit"},
    title="Workout",
    description="Personal workout tracker, exercise library, activity logs, and direct per-user DO SQL access.",
    url=WORKOUT_URL,
)
