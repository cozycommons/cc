"""Tests for Smart Home atomic layout operations, MCP agent tools, and CLI."""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

from fastmcp import Client
from fastmcp.exceptions import ToolError
from fastmcp.server.auth import AccessToken
import pytest

from cc_mcp.registry import PROVIDERS
from cc_mcp.server import EDIT_SCOPE, READ_SCOPE, build_server
from smart_home import logic
from smart_home.agent_operations import apply_layout_operations, describe_layout_schema
from tests.test_commons_agent_tools import Database

CLI_PATH = Path(__file__).resolve().parents[4] / "scripts" / "smart-home-cli.py"


def _load_cli_module():
    spec = importlib.util.spec_from_file_location("smart_home_cli", CLI_PATH)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_atomic_layout_operations_apply_and_validate():
    schema = describe_layout_schema()
    assert schema["version"] == 2
    assert "island" in schema["furniture_types"]
    assert "upsert_furniture" in schema["operations"]

    next_layout, next_pins = apply_layout_operations(
        logic.DEFAULT_LAYOUT,
        {},
        [
            {"op": "upsert_room", "room": {"id": "living_room", "name": "Great Room", "windows": ["north", "west"]}},
            {"op": "upsert_furniture", "furniture": {"id": "sofa-1", "type": "sofa", "room": "living_room", "x": 14, "y": 16}},
            {"op": "upsert_furniture", "furniture": {"id": "sofa-1", "rotation": 90, "x": 18}},
            {"op": "set_pin", "entity_id": "switch.office_light", "x_pct": 22.5, "y_pct": 33.5},
        ],
    )
    living = next(r for r in next_layout["rooms"] if r["id"] == "living_room")
    assert living["name"] == "Great Room"
    assert living["windows"] == ["north", "west"]
    assert next_layout["furniture"] == [
        {"id": "sofa-1", "type": "sofa", "room": "living_room", "x": 18.0, "y": 16.0, "w": 22.0, "h": 11.0, "rotation": 90}
    ]
    assert next_pins == {"switch.office_light": {"x_pct": 22.5, "y_pct": 33.5}}

    with pytest.raises(logic.HomeError, match="Cannot remove the last room"):
        apply_layout_operations(
            {"rooms": [{"id": "only", "name": "Only", "x": 0, "y": 0, "w": 100, "h": 100}]},
            {},
            [{"op": "remove_room", "id": "only"}],
        )


@pytest.mark.asyncio
async def test_smart_home_mcp_tools_roundtrip_and_isolate_users(monkeypatch):
    db = Database()
    db.user.email_confirmed_at = "2026-01-01T00:00:00Z"
    db.settings[(db.user.id, "smart-home")] = {"user_id": db.user.id, "project_id": "smart-home", "enabled": True}

    holder = SimpleNamespace(
        token=AccessToken(token="tok", client_id="client", scopes=[READ_SCOPE, EDIT_SCOPE], claims={"sub": db.user.id})
    )
    monkeypatch.setattr("cc_mcp.server.get_access_token", lambda: holder.token)
    server = build_server(db, PROVIDERS)

    async with Client(server) as client:
        schema = (await client.call_tool("smart_home_describe_layout_schema", {})).data
        assert schema["version"] == 2

        replaced = (
            await client.call_tool(
                "smart_home_set_layout",
                {
                    "name": "Brooklyn 1-Bed",
                    "layout": {
                        "version": 2,
                        "rooms": [
                            {"id": "bedroom", "name": "Bedroom", "x": 0, "y": 0, "w": 35, "h": 68, "windows": ["north"]},
                            {"id": "living_room", "name": "Living Room", "x": 35, "y": 0, "w": 45, "h": 68, "windows": ["north"]},
                        ],
                    },
                    "device_pins": {"switch.office_light": {"x_pct": 42, "y_pct": 30}},
                },
            )
        ).data
        assert replaced["profile"]["name"] == "Brooklyn 1-Bed"
        assert len(replaced["profile"]["layout"]["rooms"]) == 2

        edited = (
            await client.call_tool(
                "smart_home_edit_layout",
                {
                    "operations": [
                        {"op": "upsert_furniture", "furniture": {"id": "island-1", "type": "island", "x": 48, "y": 50}},
                        {"op": "set_pin", "entity_id": "switch.living_room_corner_lamp", "x_pct": 70, "y_pct": 18},
                    ]
                },
            )
        ).data
        assert edited["applied_operations"] == 2
        assert edited["profile"]["layout"]["furniture"][0]["type"] == "island"
        assert edited["profile"]["device_pins"]["switch.living_room_corner_lamp"] == {"x_pct": 70.0, "y_pct": 18.0}

        state = (await client.call_tool("smart_home_get_state", {})).data
        assert state["profile"]["name"] == "Brooklyn 1-Bed"
        assert len(state["profile"]["layout"]["furniture"]) == 1

        with pytest.raises(ToolError):
            await client.call_tool("smart_home_edit_layout", {"operations": [{"op": "bogus"}]})

    # A second signed-in user sees only their own default profile, never the first user's layout.
    other = SimpleNamespace(id=str(uuid4()), email="other@example.test", email_confirmed_at="2026-01-01T00:00:00Z")
    db.user = other
    db.settings[(other.id, "smart-home")] = {"user_id": other.id, "project_id": "smart-home", "enabled": True}
    holder.token = AccessToken(token="tok2", client_id="client", scopes=[READ_SCOPE], claims={"sub": other.id})
    async with Client(server) as client2:
        other_state = (await client2.call_tool("smart_home_get_state", {})).data
        assert other_state["profile"]["name"] == "My Home"
        assert len(other_state["profile"]["layout"]["rooms"]) == 5


def test_smart_home_cli_edits_and_validates_local_file(tmp_path, capsys):
    cli = _load_cli_module()
    layout_file = tmp_path / "apartment-layout.json"
    layout_file.write_text(
        json.dumps(
            {
                "version": 2,
                "rooms": [
                    {"id": "bedroom", "name": "Bedroom", "x": 0, "y": 0, "w": 40, "h": 70, "windows": ["north"]},
                    {"id": "living_room", "name": "Living Room", "x": 40, "y": 0, "w": 60, "h": 70, "windows": ["north"]},
                ],
                "furniture": [],
            }
        ),
        encoding="utf-8",
    )

    assert cli.main(["validate", str(layout_file)]) == 0
    assert json.loads(capsys.readouterr().out)["valid"] is True

    assert cli.main(["set-furniture", str(layout_file), "--id", "sofa-1", "--type", "sofa", "--x", "50", "--y", "16", "--rotation", "90", "--json"]) == 0
    assert json.loads(capsys.readouterr().out)["furniture"] == 1

    assert cli.main(["set-pin", str(layout_file), "switch.office_light", "--x", "48", "--y", "32", "--json"]) == 0
    assert json.loads(capsys.readouterr().out)["device_pins"] == 1

    ops = json.dumps([
        {"op": "upsert_furniture", "furniture": {"id": "plant-1", "type": "plant", "x": 85, "y": 12}},
        {"op": "set_room", "room": {}},
    ])
    # Invalid op fails cleanly without mutating the file
    assert cli.main(["apply-ops", str(layout_file), "--ops", ops]) == 1
    capsys.readouterr()

    valid_ops = json.dumps([
        {"op": "upsert_furniture", "furniture": {"id": "plant-1", "type": "plant", "x": 85, "y": 12}},
        {"op": "remove_furniture", "id": "sofa-1"},
    ])
    assert cli.main(["apply-ops", str(layout_file), "--ops", valid_ops, "--json"]) == 0
    out = json.loads(capsys.readouterr().out)
    assert out["furniture"] == 1

    final_data = json.loads(layout_file.read_text(encoding="utf-8"))
    assert [f["id"] for f in final_data["furniture"]] == ["plant-1"]
    assert final_data["device_pins"]["switch.office_light"] == {"x_pct": 48.0, "y_pct": 32.0}
