"""Smart Home tools registered on the shared Cozy Commons MCP server."""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from fastmcp.exceptions import ToolError
from fastmcp.server.auth import AccessToken
from starlette.concurrency import run_in_threadpool

from cc_mcp.server import EDIT_SCOPE, READ_SCOPE, ToolProvider
from . import logic
from .agent_operations import apply_layout_operations, describe_layout_schema
from .logic import HomeError


def _verified_email(user) -> str | None:
    value = getattr(user, "email", None)
    confirmed = getattr(user, "email_confirmed_at", None)
    return value.lower() if value and confirmed else None


def status(client, user):
    rows = (
        client.table("smart_home_profiles")
        .select("id")
        .eq("owner_user_id", str(user.id))
        .execute()
        .data
        or []
    )
    in_use = bool(rows)
    return {
        "in_use": in_use,
        "has_profile": in_use,
        "next_step": "Call smart_home_get_state or smart_home_edit_layout."
        if in_use
        else "Enable smart-home or open https://cozycommons.dev/smart-home to configure your apartment layout.",
    }


def _public_profile(profile: dict[str, Any]) -> dict[str, Any]:
    pins = profile.get("device_pins") if isinstance(profile.get("device_pins"), dict) else {}
    return {
        "id": profile["id"],
        "name": profile.get("name") or "My Home",
        "layout": profile.get("layout") or logic.DEFAULT_LAYOUT,
        "device_pins": pins,
        "has_ingest_token": bool(profile.get("ingest_token_prefix")),
        "ingest_token_prefix": profile.get("ingest_token_prefix"),
    }


def register_tools(mcp, context):
    service_client = context.service_client
    need_scope = context.need_scope

    async def signed_in_user(access: AccessToken):
        user = await context.signed_in_user(access)
        email = _verified_email(user)
        if not user or not email:
            raise ToolError("Use a verified Cozy Commons email address to access Smart Home.")
        return user

    @mcp.tool(annotations={"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False})
    async def smart_home_get_state() -> dict:
        """Read your Smart Home profile, v2 floor plan layout, device pins, and latest snapshot."""
        access = need_scope(READ_SCOPE)
        user = await signed_in_user(access)

        def load():
            profile = logic.get_or_create_profile(service_client, str(user.id))
            pins = profile.get("device_pins") if isinstance(profile.get("device_pins"), dict) else {}
            snapshot = logic.apply_pin_overrides(logic.get_latest_snapshot(service_client, profile["id"]), pins)
            return {
                "profile": _public_profile(profile),
                "snapshot": snapshot,
                "room_summary": logic.compute_room_summary(snapshot),
            }

        try:
            return await run_in_threadpool(load)
        except HomeError as error:
            raise ToolError(str(error)) from error

    @mcp.tool(annotations={"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False})
    async def smart_home_describe_layout_schema() -> dict:
        """Describe the Smart Home v2 layout JSON schema (rooms, windows, furniture, pins) and atomic edit operations."""
        need_scope(READ_SCOPE)
        return describe_layout_schema()

    @mcp.tool(annotations={"readOnlyHint": False, "destructiveHint": True, "openWorldHint": False})
    async def smart_home_set_layout(
        layout: dict[str, Any],
        device_pins: dict[str, dict[str, float]] | None = None,
        name: str | None = None,
    ) -> dict:
        """Replace your Smart Home v2 floor plan layout (and optionally device_pins or home name)."""
        access = need_scope(READ_SCOPE, EDIT_SCOPE)
        user = await signed_in_user(access)

        try:
            clean_layout = logic.normalize_layout(layout)
            clean_pins = logic.normalize_device_pins(device_pins) if device_pins is not None else None
            clean_name = None
            if name is not None:
                stripped = str(name).strip()
                if not (1 <= len(stripped) <= 80):
                    raise HomeError("Home name must be between 1 and 80 characters.")
                clean_name = stripped
        except HomeError as error:
            raise ToolError(str(error)) from error

        def save():
            profile = logic.get_or_create_profile(service_client, str(user.id))
            updates: dict[str, Any] = {
                "layout": clean_layout,
                "updated_at": datetime.now(timezone.utc).isoformat(),
            }
            if clean_pins is not None:
                updates["device_pins"] = clean_pins
            if clean_name is not None:
                updates["name"] = clean_name
            service_client.table("smart_home_profiles").update(updates).eq("id", profile["id"]).eq(
                "owner_user_id", str(user.id)
            ).execute()
            updated = logic.get_or_create_profile(service_client, str(user.id))
            return {"profile": _public_profile(updated)}

        try:
            return await run_in_threadpool(save)
        except HomeError as error:
            raise ToolError(str(error)) from error

    @mcp.tool(annotations={"readOnlyHint": False, "destructiveHint": True, "openWorldHint": False})
    async def smart_home_edit_layout(operations: list[dict[str, Any]]) -> dict:
        """Atomically edit rooms, windows, furniture, and smart device pins on your Smart Home layout.

        Call smart_home_describe_layout_schema first for supported operations
        (upsert_room, remove_room, upsert_furniture, remove_furniture, set_pin, remove_pin).
        """
        access = need_scope(READ_SCOPE, EDIT_SCOPE)
        user = await signed_in_user(access)

        def apply_and_save():
            profile = logic.get_or_create_profile(service_client, str(user.id))
            current_layout = profile.get("layout") or logic.DEFAULT_LAYOUT
            current_pins = profile.get("device_pins") if isinstance(profile.get("device_pins"), dict) else {}
            next_layout, next_pins = apply_layout_operations(current_layout, current_pins, operations)
            service_client.table("smart_home_profiles").update(
                {
                    "layout": next_layout,
                    "device_pins": next_pins,
                    "updated_at": datetime.now(timezone.utc).isoformat(),
                }
            ).eq("id", profile["id"]).eq("owner_user_id", str(user.id)).execute()
            updated = logic.get_or_create_profile(service_client, str(user.id))
            return {
                "applied_operations": len(operations),
                "profile": _public_profile(updated),
            }

        try:
            return await run_in_threadpool(apply_and_save)
        except HomeError as error:
            raise ToolError(str(error)) from error


provider = ToolProvider(
    name="smart-home",
    register=register_tools,
    tools={
        "smart_home_get_state": "read",
        "smart_home_describe_layout_schema": "read",
        "smart_home_set_layout": "edit",
        "smart_home_edit_layout": "edit",
    },
    title="Smart Home",
    description="Your apartment floor plan, furniture layout, smart device pins, and live home status.",
    url="https://cozycommons.dev/smart-home",
    status=status,
)
