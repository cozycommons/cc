import json

from starlette.responses import Response
from starlette.testclient import TestClient

from request_telemetry import DiceLiveCommandLog, dice_live_request_tags


def test_tags_live_command_attempts_for_log_correlation():
    tags = dice_live_request_tags(
        "/dice/live/games/match-1/commands",
        {
            "x-dice-live-attempt": "hedge",
            "x-dice-live-operation": "live-command.1",
        },
    )
    assert tags == {
        "dice_live_attempt": "hedge",
        "dice_live_operation_id": "live-command.1",
    }


def test_ignores_untrusted_or_unrelated_request_tags():
    assert dice_live_request_tags(
        "/dice/live/games/match-1/commands",
        {"x-dice-live-attempt": "many", "x-dice-live-operation": "bad value"},
    ) == {}
    assert dice_live_request_tags(
        "/dice/live/games/match-1",
        {"x-dice-live-attempt": "original", "x-dice-live-operation": "command-1"},
    ) == {}


def _logged(app, caplog, path="/dice/live/games/match-1/commands"):
    caplog.set_level("INFO", logger="uvicorn.error")
    TestClient(DiceLiveCommandLog(app), raise_server_exceptions=False).post(path, headers={"x-dice-live-attempt": "hedge"})
    return [json.loads(record.message) for record in caplog.records if record.name == "uvicorn.error"]


def test_logs_one_line_per_live_command(caplog):
    entry, = _logged(Response(status_code=409), caplog)
    assert entry.pop("duration_ms") >= 0
    assert entry == {"event": "dice_live_command", "status_code": 409, "dice_live_attempt": "hedge"}


def test_logs_a_live_command_that_crashed(caplog):
    async def crash(scope, receive, send):
        raise RuntimeError("boom")

    entry, = _logged(crash, caplog)
    assert entry["status_code"] == 500


def test_does_not_log_other_requests(caplog):
    assert _logged(Response(), caplog, "/dice/live/games/match-1") == []
