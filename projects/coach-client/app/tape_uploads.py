from __future__ import annotations

from collections.abc import Callable
import ctypes
import gzip
import hashlib
from http.client import HTTPException
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import traceback
from urllib.error import HTTPError
import zlib

from client import UploadError, upload_to_presigned_url
from practice import queue_id
from tape_local import safe_child
from tape_device import TapeDevice, post, read_token


def _atomic_replace(tmp: Path, target: Path, *, attempts: int = 8, delay: float = 0.05) -> None:
    for attempt in range(attempts):
        try:
            tmp.replace(target)
            return
        except PermissionError:
            if attempt + 1 == attempts:
                raise
            time.sleep(delay * (attempt + 1))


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
        self.uploaded: dict[str, str] = self._load_history()
        self.pending: list[str] = []
        self.error: str | None = None
        self.checked: dict[str, int] = {}
        self.retry: dict[str, tuple[float, int]] = {}
        self._reparse_sig: dict[str, tuple[int, int]] = {}
        self.generation = -1

    def _load_history(self) -> dict[str, str]:
        if not self.history.exists():
            return {}
        try:
            loaded = json.loads(self.history.read_bytes())
        except (OSError, ValueError):
            return {}
        if not isinstance(loaded, dict):
            return {}
        return {k: v for k, v in loaded.items() if isinstance(k, str) and isinstance(v, str)}

    def _save_history(self, saved: dict[str, str]) -> None:
        self.history.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(prefix=f".{self.history.name}.", suffix=".tmp", dir=self.history.parent)
        tmp = Path(tmp_name)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                json.dump(saved, fh)
            _atomic_replace(tmp, self.history)
        finally:
            tmp.unlink(missing_ok=True)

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
            try:
                kernel = ctypes.WinDLL("kernel32", use_last_error=True)
                kernel.GetCurrentThread.restype = ctypes.c_void_p
                kernel.SetThreadPriority.argtypes = [ctypes.c_void_p, ctypes.c_int]
                kernel.SetThreadPriority.restype = ctypes.c_int
                kernel.SetThreadPriority(kernel.GetCurrentThread(), -1)
            except OSError:
                pass
        while True:
            try:
                if self.device.path.is_file() and not playing():
                    self.scan(demos(), submit, playing=playing)
            except (OSError, ValueError) as err:
                print(f"[tape-uploads] scan failed: {err}", file=sys.stderr, flush=True)
                self.error = "Could not read Tape files. Check the data folder."
            except StopIteration:
                raise
            except Exception as err:
                print(f"[tape-uploads] unexpected loop error: {err}", file=sys.stderr, flush=True)
                traceback.print_exc(file=sys.stderr)
                self.error = "Unexpected upload error. Retrying."
            time.sleep(15)

    def scan(
        self,
        demos: list[Path],
        submit: Callable,
        playing: Callable[[], bool] | None = None,
    ) -> None:
        with self.device.lock:
            if not self.device.path.is_file():
                return
            if self.generation != self.device.generation:
                self.uploaded = self._load_history()
                self.pending = []
                self.checked.clear()
                self.retry.clear()
                self._reparse_sig.clear()
                self.error = None
                self.generation = self.device.generation
            try:
                since = self.device.path.stat().st_mtime_ns
                token = read_token(self.device.path)
            except FileNotFoundError:
                return
            except (OSError, UnicodeError):
                self.device.error = "Cannot read this connection. Disconnect and try again."
                return
        sources = {path.stem: path for path in demos}
        replays_dir = self.data / "replays"
        if not replays_dir.is_dir():
            return
        for replay in replays_dir.glob("*.json.gz"):
            if self.generation != self.device.generation:
                return
            if playing is not None and playing():
                return
            mid = replay.name.removesuffix(".json.gz")
            try:
                st = replay.stat()
            except OSError:
                continue
            stamp = st.st_mtime_ns
            sig = (stamp, st.st_size)
            if stamp < since or self.checked.get(mid) == stamp:
                continue
            source = sources.get(mid)
            if source:
                try:
                    source_stamp = source.stat().st_mtime_ns
                except OSError:
                    source = None
                else:
                    if source_stamp < since:
                        continue
            if mid in self._reparse_sig and self._reparse_sig[mid] != sig:
                self._reparse_sig.pop(mid, None)
                self.retry.pop(mid, None)
            due, delay = self.retry.get(mid, (0, 15))
            if time.monotonic() < due:
                continue
            if mid not in self.pending:
                self.pending = [*self.pending, mid]
            try:
                complete = self.process(mid, replay, source, submit, token, stamp=stamp, sig=sig)
                if not complete:
                    continue
            except (OSError, RuntimeError, HTTPException, ValueError, KeyError, TypeError, EOFError, zlib.error) as err:
                if isinstance(err, HTTPError):
                    status = err.code
                    err.close()
                    if status == 401:
                        self.device.disconnect(self.generation)
                        return
                elif isinstance(err, UploadError):
                    status = err.status
                else:
                    status = None
                if status and 400 <= status < 500 and status not in (408, 429):
                    if isinstance(err, UploadError) and status in (401, 403):
                        self.error = f"Upload failed (HTTP {status}). Retrying in {delay}s."
                        self.retry[mid] = (time.monotonic() + delay, min(delay * 2, 300))
                        continue
                    self.error = f"Upload rejected (HTTP {status})."
                    self.checked[mid] = stamp
                    self.retry.pop(mid, None)
                    self._reparse_sig.pop(mid, None)
                    self.pending = [key for key in self.pending if key != mid]
                    continue
                self.error = f"Upload failed. Retrying in {delay}s."
                self.retry[mid] = (time.monotonic() + delay, min(delay * 2, 300))
                continue
            self.checked[mid] = stamp
            self.retry.pop(mid, None)
            self._reparse_sig.pop(mid, None)
            self.pending = [key for key in self.pending if key != mid]
            if not self.pending:
                self.error = None

    def process(
        self,
        mid: str,
        replay: Path,
        source: Path | None,
        submit: Callable,
        token: str,
        *,
        stamp: int | None = None,
        sig: tuple[int, int] | None = None,
    ) -> bool:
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
        doc = json.loads(gzip.decompress(raw))
        if not (doc.get("scoreboard") or {}).get("stats"):
            if source:
                submit([source])
                if sig is not None:
                    self._reparse_sig[mid] = sig
                _, delay = self.retry.get(mid, (0, 15))
                self.retry[mid] = (time.monotonic() + delay, min(delay * 2, 300))
            else:
                self.error = "Download the replay again to add its scoreboard."
                if stamp is not None:
                    self.checked[mid] = stamp
                self.retry.pop(mid, None)
                self._reparse_sig.pop(mid, None)
                self.pending = [key for key in self.pending if key != mid]
            return False
        if self.uploaded.get(mid) == digest:
            return True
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
        upload_to_presigned_url(replay, begin["upload_url"], expected_sha256=digest, raw_bytes=raw)
        if self.generation != self.device.generation:
            return False
        post(f"/device/uploads/{begin['upload_id']}/finalize", {
            "map_id": match["metadata"]["map"]["name"].lower(), "mode": mode, "agent": agent,
        }, token)
        saved = {**self.uploaded, mid: digest}
        self._save_history(saved)
        self.uploaded = saved
        return True
