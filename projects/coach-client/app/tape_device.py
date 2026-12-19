from __future__ import annotations

import ctypes
from ctypes import wintypes
from http.client import HTTPException
import json
import os
from pathlib import Path
import platform
import re
import tempfile
import threading
import time
import urllib.request
import webbrowser


API = "https://api.cozycommons.dev/coach"
CONNECT = "https://cozycommons.dev/tape/connect"


class Blob(ctypes.Structure):
    _fields_ = [("size", wintypes.DWORD), ("data", ctypes.c_void_p)]


def dpapi(value: bytes, *, protect: bool) -> bytes:
    buffer = ctypes.create_string_buffer(value)
    source = Blob(len(value), ctypes.addressof(buffer))
    output = Blob()
    crypt = ctypes.WinDLL("crypt32", use_last_error=True)
    transform = crypt.CryptProtectData if protect else crypt.CryptUnprotectData
    if not transform(ctypes.byref(source), None, None, None, None, 1, ctypes.byref(output)):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        return ctypes.string_at(output.data, output.size)
    finally:
        ctypes.windll.kernel32.LocalFree(ctypes.c_void_p(output.data))


def save_token(path: Path, token: str) -> None:
    data = token.encode("ascii")
    if os.name == "nt":
        data = dpapi(data, protect=True)
    path.parent.mkdir(parents=True, exist_ok=True)
    file = tempfile.NamedTemporaryFile(dir=path.parent, delete=False)
    tmp = Path(file.name)
    try:
        with file:
            file.write(data)
        tmp.replace(path)
    finally:
        tmp.unlink(missing_ok=True)


def read_token(path: Path) -> str:
    data = path.read_bytes()
    if os.name == "nt":
        data = dpapi(data, protect=False)
    return data.decode("ascii")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl) -> None:
        return None


def post(path: str, body: dict, token: str = "") -> dict:
    request = urllib.request.Request(
        API + path, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"},
    )
    if token:
        request.add_unredirected_header("Authorization", "Bearer " + token)
    with urllib.request.build_opener(NoRedirect()).open(request, timeout=30) as response:
        return json.load(response)


class TapeDevice:
    def __init__(self, data: Path):
        self.path = data / "meta" / "tape_device.bin"
        self.lock = threading.Lock()
        self.code: str | None = None
        self.error: str | None = None
        self.generation = 0

    def connect(self) -> None:
        with self.lock:
            if self.code is not None or self.path.exists():
                return
            self.error = None
            self.code = ""
            self.generation += 1
            threading.Thread(target=self.enroll, args=(self.generation,), daemon=True).start()

    def disconnect(self, generation: int | None = None) -> None:
        with self.lock:
            if generation is not None and self.generation != generation:
                return
            self.path.unlink(missing_ok=True)
            self.generation += 1
            self.code = None
            self.error = "Access expired. Connect again." if generation is not None else None

    def enroll(self, generation: int) -> None:
        error = "Could not connect. Try again."
        try:
            name = re.sub(r"[^a-zA-Z0-9_. -]", "", platform.node()).lstrip("_. -")[:64] or "Tape PC"
            info = post("/devices/enroll", {"name": name, "platform": platform.system().lower()})
            eid = info["enrollment_id"]
            if info["approve_url"] != f"{CONNECT}?enrollment={eid}":
                return
            with self.lock:
                if generation != self.generation:
                    return
                self.code = info["user_code"]
            if not webbrowser.open(info["approve_url"]):
                error = "Could not open your browser. Try again."
                return
            deadline = time.monotonic() + 600
            while time.monotonic() < deadline:
                time.sleep(3)
                if generation != self.generation:
                    return
                result = post(f"/devices/enroll/{eid}/poll", {"poll_secret": info["poll_secret"]})
                if result["state"] == "pending":
                    continue
                if result["state"] == "denied":
                    error = "Connection denied."
                    return
                if result["state"] == "approved":
                    with self.lock:
                        if generation == self.generation:
                            save_token(self.path, result["device_token"])
                            error = None
                    return
                break
            error = "Request expired. Connect again."
        except (OSError, HTTPException, ValueError, KeyError, TypeError, webbrowser.Error):
            return
        finally:
            with self.lock:
                if generation == self.generation:
                    self.code = None
                    self.error = error
