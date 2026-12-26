"""Tests for the Cozy Click CLI, keystore, v2 layout engine, and remote sync."""
from __future__ import annotations

import json
import stat

from click.testing import CliRunner

from cozy_cli import cli, keystore
from cozy_cli.layout import DEFAULT_LAYOUT, apply_operations, diff_layouts


def test_keystore_file_backend_permissions_and_env_override(tmp_path, monkeypatch):
    monkeypatch.setenv("COZY_CONFIG_DIR", str(tmp_path / "cozy"))
    monkeypatch.setenv("COZY_KEYSTORE", "file")
    monkeypatch.delenv("COZY_HOME_TOKEN", raising=False)
    monkeypatch.delenv("COZY_HOME_INGEST_TOKEN", raising=False)

    backend = keystore.set_secret("smart-home-token", "cch_example_secret_123")
    assert backend.startswith("file:")
    cred_path = tmp_path / "cozy" / "credentials.json"
    assert stat.S_IMODE(cred_path.stat().st_mode) == 0o600

    secret, source = keystore.get_secret("smart-home-token", ("COZY_HOME_TOKEN",))
    assert secret == "cch_example_secret_123"
    assert source.startswith("file:")

    monkeypatch.setenv("COZY_HOME_TOKEN", "cch_from_env")
    secret2, source2 = keystore.get_secret("smart-home-token", ("COZY_HOME_TOKEN",))
    assert secret2 == "cch_from_env"
    assert source2 == "env:COZY_HOME_TOKEN"

    monkeypatch.delenv("COZY_HOME_TOKEN")
    assert keystore.delete_secret("smart-home-token") is True
    assert keystore.get_secret("smart-home-token", ("COZY_HOME_TOKEN",)) == (None, "none")


def test_layout_ops_and_diff():
    next_layout, next_pins = apply_operations(
        DEFAULT_LAYOUT,
        {},
        [
            {"op": "upsert_room", "room": {"id": "living_room", "name": "Great Room", "windows": ["north", "west"]}},
            {"op": "upsert_furniture", "furniture": {"id": "sofa-1", "type": "sofa", "x": 14, "y": 16}},
            {"op": "set_pin", "entity_id": "switch.office_light", "x_pct": 22.5, "y_pct": 33.5},
        ],
    )
    delta = diff_layouts(DEFAULT_LAYOUT, {}, next_layout, next_pins)
    assert delta["has_changes"] is True
    assert delta["rooms"]["changed"] == ["living_room"]
    assert delta["furniture"]["added"] == ["sofa-1"]
    assert delta["device_pins"]["added"] == ["switch.office_light"]


def test_cli_local_file_commands(tmp_path):
    runner = CliRunner()
    layout_file = tmp_path / "apartment-layout.json"

    res = runner.invoke(cli.main, ["home", "layout", "init", str(layout_file)])
    assert res.exit_code == 0, res.output

    res = runner.invoke(cli.main, ["home", "layout", "validate", str(layout_file)])
    assert res.exit_code == 0
    assert json.loads(res.output)["valid"] is True

    res = runner.invoke(
        cli.main,
        ["home", "furniture", "add", "sofa", "sofa-1", "--x", "18", "--y", "16", "--rot", "90", "--file", str(layout_file), "--json"],
    )
    assert res.exit_code == 0, res.output
    assert json.loads(res.output)["furniture"] == 1

    res = runner.invoke(
        cli.main,
        ["home", "furniture", "move", "sofa-1", "24", "20", "--rot", "180", "--file", str(layout_file), "--json"],
    )
    assert res.exit_code == 0, res.output

    res = runner.invoke(
        cli.main,
        ["home", "pin", "set", "switch.office_light", "40", "44", "--file", str(layout_file), "--json"],
    )
    assert res.exit_code == 0, res.output
    assert json.loads(res.output)["device_pins"] == 1

    batch = json.dumps([
        {"op": "upsert_furniture", "furniture": {"id": "plant-1", "type": "plant", "x": 80, "y": 12}},
        {"op": "remove_furniture", "id": "sofa-1"},
    ])
    res = runner.invoke(cli.main, ["home", "apply", "-", "--file", str(layout_file), "--json"], input=batch)
    assert res.exit_code == 0, res.output

    saved = json.loads(layout_file.read_text(encoding="utf-8"))
    assert [f["id"] for f in saved["furniture"]] == ["plant-1"]
    assert saved["device_pins"]["switch.office_light"] == {"x_pct": 40.0, "y_pct": 44.0}


def test_cli_login_remote_sync_diff_and_logout(tmp_path, monkeypatch):
    monkeypatch.setenv("COZY_CONFIG_DIR", str(tmp_path / "cozy"))
    monkeypatch.setenv("COZY_KEYSTORE", "file")
    monkeypatch.delenv("COZY_HOME_TOKEN", raising=False)
    monkeypatch.delenv("COZY_HOME_INGEST_TOKEN", raising=False)

    remote_state = {
        "profile": {
            "id": "home-1",
            "name": "Brooklyn 1-Bed",
            "layout": DEFAULT_LAYOUT,
            "device_pins": {},
            "has_ingest_token": True,
        },
        "snapshot": {
            "source_mode": "live",
            "received_at": "2026-12-26T00:00:00Z",
            "summary": {"home_mode": "Home"},
        },
        "room_summary": {
            "living_room": {"lights_on": 2, "temp_f": 70.0, "active_leaks": 0},
        },
    }

    def fake_request(method, path, body=None, *, token=None, api_url=None):
        assert token in (None, "cch_test_key_12345")
        if method == "GET" and path == "/state":
            return remote_state
        if method == "PUT" and path == "/profile":
            if body.get("name"):
                remote_state["profile"]["name"] = body["name"]
            if body.get("layout"):
                remote_state["profile"]["layout"] = body["layout"]
            if body.get("device_pins"):
                remote_state["profile"]["device_pins"] = body["device_pins"]
            return remote_state
        if method == "POST" and path == "/profile/ops":
            nxt_layout, nxt_pins = apply_operations(
                remote_state["profile"]["layout"],
                remote_state["profile"]["device_pins"],
                body["operations"],
            )
            remote_state["profile"]["layout"] = nxt_layout
            remote_state["profile"]["device_pins"] = nxt_pins
            return remote_state
        raise AssertionError(f"Unexpected call {method} {path}")

    monkeypatch.setattr(cli, "home_request", fake_request)

    runner = CliRunner()
    res = runner.invoke(cli.main, ["home", "login", "--with-token"], input="cch_test_key_12345\n")
    assert res.exit_code == 0, res.output
    assert "Brooklyn 1-Bed" in res.output
    assert "cch_test_key_12345" not in res.output

    res = runner.invoke(cli.main, ["home", "auth", "--json"])
    assert res.exit_code == 0
    auth_info = json.loads(res.output)
    assert auth_info["authenticated"] is True
    assert auth_info["reachable"] is True

    res = runner.invoke(cli.main, ["home", "status"])
    assert res.exit_code == 0
    assert "Brooklyn 1-Bed" in res.output
    assert "2 lights on" in res.output

    local_file = tmp_path / "local.json"
    res = runner.invoke(cli.main, ["home", "layout", "pull", str(local_file)])
    assert res.exit_code == 0

    res = runner.invoke(
        cli.main,
        ["home", "furniture", "add", "island", "kitchen-island", "--x", "10", "--y", "70", "--file", str(local_file)],
    )
    assert res.exit_code == 0

    res = runner.invoke(cli.main, ["home", "layout", "diff", str(local_file), "--json"])
    assert res.exit_code == 0
    assert json.loads(res.output)["furniture"]["added"] == ["kitchen-island"]

    res = runner.invoke(cli.main, ["home", "layout", "push", str(local_file), "--json"])
    assert res.exit_code == 0
    assert json.loads(res.output)["furniture"] == 1

    res = runner.invoke(cli.main, ["home", "furniture", "move", "kitchen-island", "14", "72", "--rot", "90", "--json"])
    assert res.exit_code == 0
    assert remote_state["profile"]["layout"]["furniture"][0]["rotation"] == 90

    res = runner.invoke(cli.main, ["home", "logout"])
    assert res.exit_code == 0
