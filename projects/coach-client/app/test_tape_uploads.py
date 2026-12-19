import gzip
import hashlib
import json
import os
import secrets
import stat
from urllib.error import HTTPError

import pytest

import client
import server
import tape_device
import tape_uploads
from test_replay_ingest import FakeExportRunner, fixture_match


@pytest.fixture
def connected(tmp_path, monkeypatch):
    monkeypatch.setattr(server, "DATA", tmp_path)
    monkeypatch.setattr(server, "DEMOS_GLOB", str(tmp_path / "*.vrf"))
    monkeypatch.setattr(server, "VRF_CLI", tmp_path)
    monkeypatch.setattr(server, "WINDOWS", True)
    monkeypatch.setattr(server, "games_running", lambda: False)
    monkeypatch.setattr(server, "running_games", set)
    (tmp_path / "CliReader.dll").touch()
    server.write_json(tmp_path / "accounts.json", [{"puuid": "player-a", "name": "Alpha", "tag": "A1", "region": "na"}])
    device = tape_device.TapeDevice(tmp_path)
    tape_device.save_token(device.path, secrets.token_urlsafe())
    uploads = tape_uploads.TapeUploads(tmp_path, device)
    monkeypatch.setattr(server, "TAPE", device)
    monkeypatch.setattr(server, "UPLOADS", uploads)
    calls = []

    def post(path, body, token):
        assert token == tape_device.read_token(device.path)
        calls.append((path, body))
        return {"upload_id": "entry", "upload_url": "https://storage.test/entry"}

    class Put:
        status = 200

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return None

    def put(request, timeout):
        assert not request.has_header("Authorization")
        calls.append((request.method, json.loads(gzip.decompress(request.data))))
        return Put()

    monkeypatch.setattr(tape_uploads, "post", post)
    monkeypatch.setattr(client, "urlopen", put)
    original = server.replay_ingest.ingest
    monkeypatch.setattr(server.replay_ingest, "ingest", lambda *args: original(*args, runner=FakeExportRunner()))
    return uploads, calls


def match(mid, mode):
    data = fixture_match(mid)
    data["metadata"]["queue"] = {"id": mode}
    data["players"][0]["stats"] = {"kills": 3, "score": 550}
    return data


def join(jobs):
    worker = jobs.worker
    if worker:
        worker.join(timeout=3)
        assert not worker.is_alive()
    assert not jobs.errors


def test_enroll_protect_and_disconnect(monkeypatch, tmp_path):
    device = tape_device.TapeDevice(tmp_path)
    token = secrets.token_urlsafe()
    url = tape_device.CONNECT + "?enrollment=id"
    opened = []

    def post(path, body):
        if path == "/devices/enroll":
            return {"enrollment_id": "id", "approve_url": url, "user_code": "1234", "poll_secret": secrets.token_urlsafe()}
        assert path == "/devices/enroll/id/poll"
        assert device.code == "1234"
        return {"state": "approved", "device_token": token}

    monkeypatch.setattr(tape_device, "post", post)
    monkeypatch.setattr(tape_device.webbrowser, "open", lambda link: opened.append(link) or True)
    monkeypatch.setattr(tape_device.time, "sleep", lambda _: None)
    device.enroll(device.generation)
    assert opened == [url]
    assert tape_device.read_token(device.path) == token
    if os.name == "nt":
        assert token.encode() not in device.path.read_bytes()
    else:
        assert stat.S_IMODE(device.path.stat().st_mode) == 0o600
    device.disconnect()
    assert not device.path.exists()


@pytest.mark.parametrize("mode", ["competitive", "premier", "deathmatch", "unrated"])
def test_auto_upload_on_import_and_restart(connected, tmp_path, mode):
    uploads, calls = connected
    vrf = tmp_path / "new.vrf"
    vrf.touch()
    folder = "deathmatch" if mode == "deathmatch" else "matches"
    server.write_json(tmp_path / folder / "new.json", match("new", mode))
    jobs = server.ReplayJobs()
    jobs.import_one(vrf)
    uploads.scan([vrf], jobs.submit)
    if mode == "unrated":
        assert not calls
        return
    raw = (tmp_path / "replays/new.json.gz").read_bytes()
    sha = hashlib.sha256(raw).hexdigest()
    assert calls[0] == ("/device/uploads/begin", {"match_id": "new", "expected_sha256": sha, "expected_bytes": len(raw)})
    assert calls[1][0] == "PUT"
    assert calls[1][1]["scoreboard"]["stats"]["player-a"]["kills"] == 3
    assert calls[2] == ("/device/uploads/entry/finalize", {"mode": mode, "map_id": "ascent", "agent": "Jett"})
    assert json.loads(uploads.history.read_bytes()) == {"new": sha}
    restarted = tape_uploads.TapeUploads(tmp_path, uploads.device)
    restarted.scan([vrf], jobs.submit)
    assert len(calls) == 3 and restarted.status()["uploaded"] == 1


def test_replay_rewritten_mid_upload_sends_the_hashed_bytes(connected, tmp_path, monkeypatch):
    uploads, calls = connected
    vrf = tmp_path / "busy.vrf"
    vrf.touch()
    server.write_json(tmp_path / "matches" / "busy.json", match("busy", "competitive"))
    jobs = server.ReplayJobs()
    jobs.import_one(vrf)
    replay = tmp_path / "replays/busy.json.gz"
    first = replay.read_bytes()
    doc = json.loads(gzip.decompress(first))
    begin = tape_uploads.post

    def rewrite_during_begin(path, body, token):
        result = begin(path, body, token)
        if path.endswith("/begin") and body["expected_sha256"] == hashlib.sha256(first).hexdigest():
            server.replay_ingest.write_compact({**doc, "rewritten": True}, replay)
            os.utime(replay, ns=(replay.stat().st_mtime_ns + 10**9,) * 2)
        return result

    monkeypatch.setattr(tape_uploads, "post", rewrite_during_begin)
    uploads.scan([vrf], jobs.submit)
    assert uploads.error is None
    assert [c[0] for c in calls] == ["/device/uploads/begin", "PUT", "/device/uploads/entry/finalize"]
    assert "rewritten" not in calls[1][1]
    uploads.scan([vrf], jobs.submit)
    assert calls[4][0] == "PUT" and calls[4][1]["rewritten"] is True
    assert json.loads(uploads.history.read_bytes()) == {"busy": hashlib.sha256(replay.read_bytes()).hexdigest()}


def test_wait_for_scoreboard_then_reparse(connected, tmp_path):
    uploads, calls = connected
    vrf = tmp_path / "late.vrf"
    vrf.touch()
    jobs = server.ReplayJobs()
    server.replay_ingest.write_compact({"match_id": "late"}, tmp_path / "replays/late.json.gz")
    uploads.scan([vrf], jobs.submit)
    assert server.replays_status()["tape"]["pending"] == ["late"]
    server.write_json(tmp_path / "matches/late.json", match("late", "competitive"))
    uploads.scan([vrf], jobs.submit)
    join(jobs)
    assert not calls
    uploads.scan([vrf], jobs.submit)
    assert calls[1][1]["scoreboard"]["stats"]["player-a"]["score"] == 550
    assert not server.replays_status()["tape"]["pending"]


def test_missing_henrik_match_recovers_when_synced(connected, tmp_path, monkeypatch):
    uploads, calls = connected
    vrf = tmp_path / "late.vrf"
    vrf.write_bytes(b"download")
    jobs = server.ReplayJobs()
    watcher = server.ReplayWatcher(jobs)
    monkeypatch.setattr(server, "sync_account_matches", lambda *args: None)
    def missing(path):
        raise server.ApiError(404, "No match yet")

    monkeypatch.setattr(server, "henrik", missing)
    watcher.poll()
    watcher.poll()
    worker = jobs.worker
    if worker:
        worker.join(timeout=3)
    assert "late" in jobs.waiting_for_match
    server.write_json(tmp_path / "matches/late.json", match("late", "premier"))
    watcher.poll()
    join(jobs)
    uploads.scan([vrf], jobs.submit)
    assert len(calls) == 3


def test_old_download_is_not_published_on_first_import(connected, tmp_path):
    uploads, calls = connected
    jobs = server.ReplayJobs()
    vrf = tmp_path / "old.vrf"
    vrf.touch()
    os.utime(vrf, (1, 1))
    server.write_json(tmp_path / "matches/old.json", match("old", "competitive"))
    jobs.import_one(vrf)
    uploads.scan([vrf], jobs.submit)
    assert not calls and not uploads.status()["pending"]


def test_transient_failure_waits_and_revoked_device_stops(connected, tmp_path, monkeypatch):
    uploads, calls = connected
    jobs = server.ReplayJobs()
    vrf = tmp_path / "new.vrf"
    vrf.touch()
    server.write_json(tmp_path / "matches/new.json", match("new", "competitive"))
    jobs.import_one(vrf)
    errors = [503, 401]

    def fail(path, body, token):
        raise HTTPError(path, errors.pop(0), token, {}, None)

    monkeypatch.setattr(tape_uploads, "post", fail)
    uploads.scan([vrf], jobs.submit)
    uploads.scan([vrf], jobs.submit)
    assert errors == [401]
    assert uploads.status()["connected"]
    assert tape_device.read_token(uploads.device.path) not in str(uploads.status())
    uploads.retry["new"] = (0, 30)
    uploads.scan([vrf], jobs.submit)
    assert not server.replays_status()["tape"]["connected"]
    assert not uploads.device.path.exists()
    assert not calls
