import ctypes
import os
from pathlib import Path
from types import SimpleNamespace

import pytest

import server


@pytest.fixture
def replay_env(monkeypatch, tmp_path):
    demos = tmp_path / "Demos"
    demos.mkdir()
    cli = tmp_path / "cli"
    cli.mkdir()
    (cli / "CliReader.dll").touch()
    monkeypatch.setattr(server, "DATA", tmp_path)
    monkeypatch.setattr(server, "DEMOS_GLOB", str(demos / "*.vrf"))
    monkeypatch.setattr(server, "VRF_CLI", cli)
    monkeypatch.setattr(server, "WINDOWS", True)
    monkeypatch.setattr(server, "games_running", lambda: False)
    monkeypatch.setattr(server, "running_games", set)
    return demos


def join_worker(jobs: server.ReplayJobs) -> None:
    with jobs.lock:
        worker = jobs.worker
    if worker:
        worker.join(timeout=3)
        assert not worker.is_alive()


def test_stable_new_replay_syncs_all_accounts_before_import(monkeypatch, replay_env):
    jobs = server.ReplayJobs()
    watcher = server.ReplayWatcher(jobs)
    calls = []
    accounts = [{"name": "First", "tag": "1", "region": "na"},
                {"name": "Second", "tag": "2", "region": "eu"}]
    monkeypatch.setattr(server, "load_accounts", lambda: accounts)
    monkeypatch.setattr(server, "sync_account_matches", lambda *args: calls.append(args))
    monkeypatch.setattr(server.replay_ingest, "ingest", lambda vrf, *_: calls.append(vrf.stem))
    replay = replay_env / "new.vrf"
    replay.write_bytes(b"downloading")
    old = replay_env / "imported.vrf"
    old.write_bytes(b"old")
    (server.DATA / "replays").mkdir()
    (server.DATA / "replays" / "imported.json.gz").touch()
    watcher.poll()
    replay.write_bytes(b"finished downloading")
    watcher.poll()
    assert calls == []
    watcher.poll()
    join_worker(jobs)
    assert calls == [("First", "1", "na", "competitive", 1),
                     ("Second", "2", "eu", "competitive", 1), "new"]


def test_active_game_defers_work_and_queue_clears_old_error(monkeypatch, replay_env):
    jobs = server.ReplayJobs()
    vrf = replay_env / "new.vrf"
    vrf.write_bytes(b"replay")
    jobs.errors["new"] = "old error"
    playing = True
    calls = []
    monkeypatch.setattr(server, "games_running", lambda: playing)
    monkeypatch.setattr(server.replay_ingest, "ingest", lambda *_: calls.append("import"))

    def wait(seconds):
        nonlocal playing
        assert seconds == server.REPLAY_POLL_SECONDS
        assert calls == []
        assert "new" not in jobs.errors
        assert jobs.status.startswith("waiting")
        playing = False
        calls.append("game closed")

    monkeypatch.setattr(server, "time", SimpleNamespace(sleep=wait))
    jobs.submit([vrf])
    join_worker(jobs)
    assert calls == ["game closed", "import"]


def test_valorant_exit_syncs_deathmatch_for_both_accounts_without_a_replay(monkeypatch, replay_env):
    watcher = server.ReplayWatcher(server.ReplayJobs())
    calls = []
    accounts = [{"name": "First", "tag": "1", "region": "na"}, {"name": "Second", "tag": "2", "region": "na"}]
    monkeypatch.setattr(server, "load_accounts", lambda: accounts)
    monkeypatch.setattr(server, "sync_account_matches", lambda *args: calls.append(args))
    watcher.poll_post_game(set(), 90)
    watcher.poll_post_game({b"valorant-win64-shipping.exe"}, 100)
    watcher.poll_post_game(set(), 110)
    watcher.poll_post_game(set(), 139)
    watcher.poll_post_game({b"csgo.exe"}, 140)
    assert calls == []
    watcher.poll_post_game(set(), 141)
    watcher.post_game_worker.join(timeout=3)
    watcher.poll_post_game(set(), 190)
    assert calls == [
        ("First", "1", "na", "deathmatch", 1),
        ("First", "1", "na", "competitive", 1),
        ("Second", "2", "na", "deathmatch", 1),
        ("Second", "2", "na", "competitive", 1),
    ]


def _ranked(match_id: str, started_at: str, queue: str = "competitive") -> dict:
    return {"metadata": {"match_id": match_id, "started_at": started_at, "queue": {"id": queue}, "map": {"name": "Bind"}}}


def test_recent_ranked_games_without_a_replay_get_one_reminder(monkeypatch, replay_env):
    now = server.datetime.fromisoformat("2026-12-16T12:00:00+00:00").timestamp()
    for match in (
        _ranked("fresh", "2026-12-15T20:00:00Z"),
        _ranked("downloaded", "2026-12-15T21:00:00Z"),
        _ranked("imported", "2026-12-15T22:00:00Z"),
        _ranked("old", "2026-12-01T20:00:00Z"),
        _ranked("swift", "2026-12-15T23:00:00Z", "swiftplay"),
    ):
        server.write_json(server.DATA / "matches" / f"{match['metadata']['match_id']}.json", match)
    (replay_env / "downloaded.vrf").write_bytes(b"x")
    (server.DATA / "replays").mkdir()
    (server.DATA / "replays" / "imported.json.gz").write_bytes(b"x")
    toasts = []
    monkeypatch.setattr(server, "show_toast", lambda title, body: toasts.append((title, body)))

    assert [m["match_id"] for m in server.missing_replays(now)] == ["fresh"]
    assert [m["match_id"] for m in server.remind_missing_replays(now)] == ["fresh"]
    assert server.remind_missing_replays(now) == []
    assert toasts == [("1 ranked game without a replay", "Bind. In VALORANT: Career, open the match, Download replay.")]


def test_unsupported_branch_rebuilds_once_and_retries(monkeypatch, replay_env):
    jobs = server.ReplayJobs()
    calls = []

    def ingest(*_):
        calls.append("import")
        if len(calls) == 1:
            raise RuntimeError("Unsupported VALORANT replay version: no payload transform is registered "
                               "for replay branch '++Ares-Core+release-13.11'")

    monkeypatch.setattr(server.replay_ingest, "ingest", ingest)
    monkeypatch.setattr(server, "rebuild_replay_parser", lambda: calls.append("setup"))
    jobs.submit([replay_env / "new.vrf"])
    join_worker(jobs)
    assert calls == ["import", "setup", "import"]
    assert jobs.errors == jobs.unsupported == {}
    assert jobs.aim_pending.is_set()


def test_unsupported_branch_stays_visible_and_cools_down_across_restart(monkeypatch, replay_env):
    now = 100.0
    monkeypatch.setattr(server, "time", SimpleNamespace(time=lambda: now, monotonic=lambda: now))
    error = "Unsupported VALORANT replay version: no transform for replay branch 'future'"
    calls = []
    for name in ("a", "b"):
        (replay_env / f"{name}.vrf").write_bytes(b"replay")

    def ingest(vrf: Path, *_):
        calls.append(vrf.stem)
        raise RuntimeError(error)

    monkeypatch.setattr(server.replay_ingest, "ingest", ingest)
    monkeypatch.setattr(server, "rebuild_replay_parser", lambda: calls.append("setup"))
    jobs = server.ReplayJobs()
    jobs.submit([replay_env / "a.vrf", replay_env / "b.vrf"])
    join_worker(jobs)
    assert calls == ["a", "setup", "a", "b"]
    restarted = server.ReplayJobs()
    restarted.restore_recovery()
    watcher = server.ReplayWatcher(restarted)
    watcher.poll()
    watcher.poll()
    assert restarted.errors == {"a": error, "b": error}
    assert calls == ["a", "setup", "a", "b"]
    now += server.PARSER_RETRY_SECONDS
    watcher.poll()
    join_worker(restarted)
    watcher.poll()
    assert calls == ["a", "setup", "a", "b", "a", "setup", "a", "b"]


def test_running_games_uses_win32_toolhelp_and_handles_os_error(monkeypatch):
    monkeypatch.setattr(server, "WINDOWS", True)
    monkeypatch.setattr(server, "_windows_process_names", lambda: {b"python.exe", b"valorant-win64-shipping.exe"})
    assert server.running_games() == {b"valorant-win64-shipping.exe"}
    monkeypatch.setattr(server, "_windows_process_names", lambda: (_ for _ in ()).throw(OSError("boom")))
    assert server.running_games() is None and server.games_running()


@pytest.mark.skipif(os.name != "nt", reason="Win32 Toolhelp requires Windows")
def test_windows_process_names_reuses_ctypes_types():
    assert server._windows_process_names()
    pointer_types_before = len(ctypes._pointer_type_cache)
    struct_types_before = len(ctypes.Structure.__subclasses__())
    for _ in range(25):
        assert server._windows_process_names()
    assert len(ctypes._pointer_type_cache) == pointer_types_before
    assert len(ctypes.Structure.__subclasses__()) == struct_types_before


def test_import_passes_parser_command_without_external_capture(monkeypatch, replay_env):
    jobs = server.ReplayJobs()
    calls = []
    monkeypatch.setattr(server.replay_ingest, "ingest", lambda *args, **kwargs: calls.append((args, kwargs)))
    jobs.submit([replay_env / "new.vrf"])
    join_worker(jobs)
    (vrf, data, command, fetch, log), kwargs = calls[0]
    assert (vrf.stem, data, kwargs) == ("new", server.DATA, {})
    assert command == [server.DOTNET, str(server.VRF_CLI / "CliReader.dll")]


def test_parser_rebuild_is_disabled_without_setup_script(monkeypatch):
    monkeypatch.setattr(server, "PARSER_SETUP", None)
    with pytest.raises(RuntimeError, match="TAPE_PARSER_SETUP"):
        server.rebuild_replay_parser()
