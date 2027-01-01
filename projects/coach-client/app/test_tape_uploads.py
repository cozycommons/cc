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


def test_presigned_upload_401_does_not_disconnect_device(connected, tmp_path, monkeypatch):
    uploads, calls = connected
    jobs = server.ReplayJobs()
    vrf = tmp_path / "presigned401.vrf"
    vrf.touch()
    server.write_json(tmp_path / "matches/presigned401.json", match("presigned401", "competitive"))
    jobs.import_one(vrf)

    def fail_presigned(request, timeout):
        raise HTTPError(request.full_url, 401, "Expired presigned URL", {}, None)

    monkeypatch.setattr(client, "urlopen", fail_presigned)
    uploads.scan([vrf], jobs.submit)

    assert uploads.status()["connected"] is True
    assert uploads.device.path.exists()
    assert "presigned401" in uploads.retry
    assert uploads.device.error is None


def test_single_read_raw_bytes_avoids_toctou_during_upload(connected, tmp_path, monkeypatch):
    uploads, calls = connected
    jobs = server.ReplayJobs()
    vrf = tmp_path / "toctou.vrf"
    vrf.touch()
    server.write_json(tmp_path / "matches/toctou.json", match("toctou", "competitive"))
    jobs.import_one(vrf)

    replay_path = tmp_path / "replays/toctou.json.gz"
    original_bytes = replay_path.read_bytes()
    original_sha = hashlib.sha256(original_bytes).hexdigest()

    orig_post = tape_uploads.post

    def mutating_post(path, body, token):
        res = orig_post(path, body, token)
        if path == "/device/uploads/begin":
            # Simulate concurrent rewrite on disk after begin() was hashed.
            replay_path.write_bytes(gzip.compress(b'{"mutated": true}'))
        return res

    monkeypatch.setattr(tape_uploads, "post", mutating_post)
    uploads.scan([vrf], jobs.submit)

    assert calls[0][0] == "/device/uploads/begin"
    assert calls[0][1]["expected_sha256"] == original_sha
    assert calls[1][0] == "PUT"
    assert calls[1][1]["match_id"] == "toctou"
    assert calls[2][0] == "/device/uploads/entry/finalize"


def test_scoreboard_upgrade_reparses_even_when_digest_already_uploaded(connected, tmp_path):
    uploads, calls = connected
    vrf = tmp_path / "upgrade.vrf"
    vrf.touch()
    jobs = server.ReplayJobs()
    replay_path = tmp_path / "replays/upgrade.json.gz"
    server.replay_ingest.write_compact({"match_id": "upgrade"}, replay_path)
    old_digest = hashlib.sha256(replay_path.read_bytes()).hexdigest()

    # Seed upload history as if this scoreboard-less replay was already uploaded earlier.
    uploads.history.parent.mkdir(parents=True, exist_ok=True)
    uploads.history.write_text(json.dumps({"upgrade": old_digest}), encoding="utf-8")

    # Now HenrikDev match stats arrive.
    server.write_json(tmp_path / "matches/upgrade.json", match("upgrade", "competitive"))
    uploads.scan([vrf], jobs.submit)
    join(jobs)
    assert not calls

    # Next scan picks up the newly re-parsed replay with scoreboard stats and uploads it.
    uploads.scan([vrf], jobs.submit)
    assert len(calls) == 3
    assert calls[1][1]["scoreboard"]["stats"]["player-a"]["score"] == 550
    assert json.loads(uploads.history.read_bytes())["upgrade"] != old_digest


def test_device_rejects_empty_token_and_retries_transient_poll_errors(monkeypatch, tmp_path):
    device = tape_device.TapeDevice(tmp_path)
    with pytest.raises(ValueError):
        tape_device.save_token(device.path, "")
    with pytest.raises(ValueError):
        tape_device.save_token(device.path, "   ")

    token = secrets.token_urlsafe()
    url = tape_device.CONNECT + "?enrollment=id2"
    poll_outcomes = [
        OSError("temporary reset"),
        HTTPError("https://api.test/poll", 503, "Service Unavailable", {}, None),
        {"state": "approved", "device_token": token},
    ]

    def post(path, body):
        if path == "/devices/enroll":
            return {"enrollment_id": "id2", "approve_url": url, "user_code": "5678", "poll_secret": "sec"}
        outcome = poll_outcomes.pop(0)
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome

    monkeypatch.setattr(tape_device, "post", post)
    monkeypatch.setattr(tape_device.webbrowser, "open", lambda _link: True)
    monkeypatch.setattr(tape_device.time, "sleep", lambda _: None)
    device.enroll(device.generation)
    assert tape_device.read_token(device.path) == token
    assert device.error is None
