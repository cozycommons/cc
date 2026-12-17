from __future__ import annotations

from collections.abc import Callable
import ctypes
import gzip
import hashlib
from http.client import HTTPException
import json
import os
from pathlib import Path
import time
from urllib.error import HTTPError

from client import UploadError, upload_to_presigned_url
from practice import queue_id
from tape_local import safe_child
from tape_device import TapeDevice, post, read_token


def match_file(data: Path, mid: str) -> Path:
    for folder in ("matches", "deathmatch"):
        path = safe_child(data / folder, f"{mid}.json")
        if path is None:
            raise ValueError("Invalid match filename")
        if path.is_file():
            return path
    return path


class TapeUploads:
    def __init__(self, data: Path, device: TapeDevice):
        self.data = data
        self.device = device
        self.history = data / "meta" / "uploads.json"
        self.uploaded: dict[str, str] = {}
        self.pending: list[str] = []
        self.error: str | None = None
        self.checked: dict[str, int] = {}
        self.retry: dict[str, tuple[float, int]] = {}
        self.generation = -1

    def status(self) -> dict:
        connected = self.device.path.is_file()
        return {
            "connected": connected, "uploaded": len(self.uploaded),
            "pending": self.pending if connected else [],
            "last_error": self.device.error or (self.error if connected else None),
            "user_code": self.device.code,
        }

    def run(self, demos: Callable[[], list[Path]], submit: Callable, playing: Callable[[], bool]) -> None:
        if os.name == "nt":
            kernel = ctypes.WinDLL("kernel32")
            kernel.GetCurrentThread.restype = ctypes.c_void_p
            kernel.SetThreadPriority.argtypes = [ctypes.c_void_p, ctypes.c_int]
            kernel.SetThreadPriority(kernel.GetCurrentThread(), -1)
        while True:
            try:
                if self.device.path.is_file() and not playing():
                    self.scan(demos(), submit)
            except (OSError, ValueError):
                self.error = "Could not read Tape files. Check the data folder."
            time.sleep(15)

    def scan(self, demos: list[Path], submit: Callable) -> None:
        with self.device.lock:
            if not self.device.path.is_file():
                return
            if self.generation != self.device.generation:
                self.uploaded = json.loads(self.history.read_bytes()) if self.history.exists() else {}
                self.pending = []
                self.checked.clear()
                self.retry.clear()
                self.error = None
                self.generation = self.device.generation
            since = self.device.path.stat().st_mtime_ns
            try:
                token = read_token(self.device.path)
            except (OSError, UnicodeError):
                self.device.error = "Cannot read this connection. Disconnect and try again."
                return
        sources = {path.stem: path for path in demos}
        for replay in (self.data / "replays").glob("*.json.gz"):
            if self.generation != self.device.generation:
                return
            mid = replay.name.removesuffix(".json.gz")
            stamp = replay.stat().st_mtime_ns
            if stamp < since or self.checked.get(mid) == stamp:
                continue
            source = sources.get(mid)
            if source and source.stat().st_mtime_ns < since:
                continue
            due, delay = self.retry.get(mid, (0, 15))
            if time.monotonic() < due:
                continue
            if mid not in self.pending:
                self.pending = [*self.pending, mid]
            try:
                complete = self.process(mid, replay, source, submit, token)
                if not complete:
                    continue
            except (OSError, RuntimeError, HTTPException, ValueError, KeyError, TypeError, EOFError) as err:
                status = None
                if isinstance(err, HTTPError):
                    status = err.code
                    err.close()
                elif isinstance(err, UploadError):
                    status = err.status
                if status == 401:
                    self.device.disconnect(self.generation)
                    return
                if status and 400 <= status < 500 and status not in (408, 429):
                    self.error = f"Upload rejected (HTTP {status})."
                    self.checked[mid] = stamp
                    continue
                self.error = f"Upload failed. Retrying in {delay}s."
                self.retry[mid] = (time.monotonic() + delay, min(delay * 2, 300))
                continue
            self.checked[mid] = stamp
            self.retry.pop(mid, None)
            self.pending = [key for key in self.pending if key != mid]
            if not self.pending:
                self.error = None

    def process(self, mid: str, replay: Path, source: Path | None, submit: Callable, token: str) -> bool:
        path = match_file(self.data, mid)
        if not path.is_file():
            return False
        match = json.loads(path.read_bytes())
        mode = queue_id(match)
        if mode not in {"competitive", "premier", "deathmatch"}:
            return True
        if not any(p.get("stats") for p in match["players"]):
            return False
        raw = replay.read_bytes()
        digest = hashlib.sha256(raw).hexdigest()
        if self.uploaded.get(mid) == digest:
            return True
        doc = json.loads(gzip.decompress(raw))
        if not (doc.get("scoreboard") or {}).get("stats"):
            if source:
                self.checked[mid] = replay.stat().st_mtime_ns
                submit([source])
            else:
                self.error = "Download the replay again to add its scoreboard."
            return False
        accounts = self.data / "accounts.json"
        mine = {a["puuid"] for a in json.loads(accounts.read_bytes())} if accounts.exists() else set()
        agent = next((p["agent"]["name"] for p in match["players"] if p["puuid"] in mine), None)
        if self.generation != self.device.generation:
            return False
        begin = post("/device/uploads/begin", {
            "match_id": mid, "expected_sha256": digest, "expected_bytes": len(raw),
        }, token)
        if self.generation != self.device.generation:
            return False
        upload_to_presigned_url(replay, begin["upload_url"], expected_sha256=digest)
        if self.generation != self.device.generation:
            return False
        post(f"/device/uploads/{begin['upload_id']}/finalize", {
            "map_id": match["metadata"]["map"]["name"].lower(), "mode": mode, "agent": agent,
        }, token)
        saved = {**self.uploaded, mid: digest}
        tmp = self.history.with_suffix(".tmp")
        tmp.write_text(json.dumps(saved), encoding="utf-8")
        tmp.replace(self.history)
        self.uploaded = saved
        return True
