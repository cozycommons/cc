"""Local MCP forwards Steward requests without repeating a write."""

import pytest

from app_runtime import mcp_server


def test_steward_requests_keep_idempotency_key(monkeypatch):
    calls = []

    def call(*args):
        calls.append(args)
        return {"id": 3}

    monkeypatch.setattr(mcp_server, "call", call)
    assert mcp_server.ask_app("trip", "Set welcome message", "request-1") == {"id": 3}
    mcp_server.app_status("trip")
    assert calls == [
        ("POST", "/api/apps/trip/steward", {"instruction": "Set welcome message", "idempotency_key": "request-1"}),
        ("GET", "/api/apps/trip/status"),
    ]


@pytest.mark.parametrize("app,instruction,key", [("trip", " ", "once"), ("trip", "update", " "), ("..", "update", "once")])
def test_local_input_is_validated_before_http(monkeypatch, app, instruction, key):
    monkeypatch.setattr(mcp_server, "call", lambda *args: pytest.fail("HTTP must not be called"))
    with pytest.raises(ValueError):
        mcp_server.ask_app(app, instruction, key)
