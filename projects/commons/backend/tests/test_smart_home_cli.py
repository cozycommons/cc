"""Tests for Smart Home atomic operations, CLI-key profile routes, and scripts/smart-home-cli.py."""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import pytest

from smart_home import logic
from smart_home.agent_operations import apply_layout_operations, describe_layout_schema
from tests.test_smart_home import _make_app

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


def test_revocable_cch_key_authorizes_cli_state_profile_and_ops_but_not_token_management():
    client, _db = _make_app()
    alice_jwt = {"Authorization": "Bearer alice-jwt"}
    bob_jwt = {"Authorization": "Bearer bob-jwt"}

    key = client.post("/smart-home/token", headers=alice_jwt).json()["token"]
    cli_hdr = {"Authorization": f"Bearer {key}"}

    # CLI key can read state and apply atomic operations on Alice's home only
    assert client.get("/smart-home/state", headers=cli_hdr).status_code == 200

    ops_res = client.post(
        "/smart-home/profile/ops",
        headers=cli_hdr,
        json={
            "operations": [
                {"op": "upsert_room", "room": {"id": "living_room", "name": "Main Living", "windows": ["north"]}},
                {"op": "upsert_furniture", "furniture": {"id": "island-1", "type": "island", "x": 46, "y": 72}},
                {"op": "set_pin", "entity_id": "switch.office_light", "x_pct": 38, "y_pct": 42},
            ]
        },
    )
    assert ops_res.status_code == 200
    profile = ops_res.json()["profile"]
    assert profile["layout"]["furniture"][0]["id"] == "island-1"
    assert profile["device_pins"]["switch.office_light"] == {"x_pct": 38.0, "y_pct": 42.0}

    # Bob remains untouched
    bob_profile = client.get("/smart-home/state", headers=bob_jwt).json()["profile"]
    assert bob_profile["device_pins"] == {}

    # CLI key can never mint or revoke tokens
    assert client.post("/smart-home/token", headers=cli_hdr).status_code == 401
    assert client.delete("/smart-home/token", headers=cli_hdr).status_code == 401

    # Revoking the key immediately blocks CLI access
    assert client.delete("/smart-home/token", headers=alice_jwt).status_code == 200
    assert client.get("/smart-home/state", headers=cli_hdr).status_code == 401
    assert client.post("/smart-home/profile/ops", headers=cli_hdr, json={"operations": []}).status_code == 401


def test_smart_home_cli_local_and_remote_commands(tmp_path, capsys, monkeypatch):
    cli = _load_cli_module()
    layout_file = tmp_path / "apartment-layout.json"

    assert cli.main(["init", str(layout_file)]) == 0
    capsys.readouterr()

    assert cli.main(["validate", str(layout_file)]) == 0
    assert json.loads(capsys.readouterr().out)["valid"] is True

    assert cli.main(["set-furniture", str(layout_file), "--id", "sofa-1", "--type", "sofa", "--x", "50", "--y", "16", "--rotation", "90", "--json"]) == 0
    assert json.loads(capsys.readouterr().out)["furniture"] == 1

    assert cli.main(["set-pin", str(layout_file), "--entity-id", "switch.office_light", "--x", "48", "--y", "32", "--json"]) == 0
    assert json.loads(capsys.readouterr().out)["device_pins"] == 1

    # Invalid op fails cleanly without mutating the file
    bad_ops = json.dumps([{"op": "bogus"}])
    assert cli.main(["apply-ops", str(layout_file), "--ops", bad_ops]) == 1
    capsys.readouterr()

    valid_ops = json.dumps([
        {"op": "upsert_furniture", "furniture": {"id": "plant-1", "type": "plant", "x": 85, "y": 12}},
        {"op": "remove_furniture", "id": "sofa-1"},
    ])
    assert cli.main(["apply-ops", str(layout_file), "--ops", valid_ops, "--json"]) == 0
    assert json.loads(capsys.readouterr().out)["furniture"] == 1

    final_data = json.loads(layout_file.read_text(encoding="utf-8"))
    assert [f["id"] for f in final_data["furniture"]] == ["plant-1"]
    assert final_data["device_pins"]["switch.office_light"] == {"x_pct": 48.0, "y_pct": 32.0}

    # Test --remote, push, pull, and status against FastAPI TestClient
    app_client, _db = _make_app()
    cch_key = app_client.post("/smart-home/token", headers={"Authorization": "Bearer alice-jwt"}).json()["token"]
    monkeypatch.setenv("COZY_HOME_TOKEN", cch_key)

    def fake_api(method, path, body=None):
        resp = app_client.request(method, f"/smart-home{path}", headers={"Authorization": f"Bearer {cch_key}"}, json=body)
        assert resp.status_code == 200, resp.text
        return resp.json()

    monkeypatch.setattr(cli, "_api_request", fake_api)

    assert cli.main(["push", str(layout_file), "--name", "Brooklyn Loft"]) == 0
    assert json.loads(capsys.readouterr().out)["synced"] is True

    assert cli.main(["set-furniture", "--remote", "--id", "island-1", "--type", "island", "--x", "46", "--y", "72", "--json"]) == 0
    assert json.loads(capsys.readouterr().out)["furniture"] == 2

    pulled = tmp_path / "pulled.json"
    assert cli.main(["pull", "--out", str(pulled)]) == 0
    capsys.readouterr()
    pulled_data = json.loads(pulled.read_text(encoding="utf-8"))
    assert {f["id"] for f in pulled_data["furniture"]} == {"plant-1", "island-1"}

    assert cli.main(["status"]) == 0
    assert "Brooklyn Loft" in capsys.readouterr().out
