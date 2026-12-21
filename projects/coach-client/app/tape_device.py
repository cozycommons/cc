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
from urllib.error import HTTPError
import urllib.request
import webbrowser


API = "https://api.cozycommons.dev/coach"
CONNECT = "https://cozycommons.dev/tape/connect"


class Blob(ctypes.Structure):
    _fields_ = [("size", wintypes.DWORD), ("data", ctypes.c_void_p)]


def _atomic_replace(tmp: Path, path: Path, *, attempts: int = 8, delay: float = 0.05) -> None:
    for attempt in range(attempts):
        try:
            tmp.replace(path)
            return
        except PermissionError:
            if attempt + 1 == attempts:
                raise
            time.sleep(delay * (attempt + 1))


def dpapi(value: bytes, *, protect: bool) -> bytes:
    buffer = ctypes.create_string_buffer(value)
    source = Blob(len(value), ctypes.addressof(buffer))
    output = Blob()
    crypt = ctypes.WinDLL("crypt32", use_last_error=True)
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    transform = crypt.CryptProtectData if protect else crypt.CryptUnprotectData
    transform.argtypes = [
        ctypes.POINTER(Blob),
        ctypes.c_void_p,
        ctypes.c_void_p,
        ctypes.c_void_p,
        ctypes.c_void_p,
        wintypes.DWORD,
        ctypes.POINTER(Blob),
    ]
    transform.restype = wintypes.BOOL
    kernel.LocalFree.argtypes = [ctypes.c_void_p]
    kernel.LocalFree.restype = ctypes.c_void_p
    if not transform(ctypes.byref(source), None, None, None, None, 1, ctypes.byref(output)):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        return ctypes.string_at(output.data, output.size)
    finally:
        if output.data:
            kernel.LocalFree(ctypes.c_void_p(output.data))


def save_token(path: Path, token: str) -> None:
    if not isinstance(token, str) or not token.strip():
        raise ValueError("Device token cannot be empty")
    data = token.encode("ascii")
    if os.name == "nt":
        data = dpapi(data, protect=True)
    path.parent.mkdir(parents=True, exist_ok=True)
    file = tempfile.NamedTemporaryFile(dir=path.parent, delete=False)
    tmp = Path(file.name)
    try:
        with file:
            file.write(data)
        _atomic_replace(tmp, path)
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
                try:
                    result = post(f"/devices/enroll/{eid}/poll", {"poll_secret": info["poll_secret"]})
                except HTTPError as err:
                    code = err.code
                    err.close()
                    if 400 <= code < 500 and code not in (408, 429):
                        return
                    continue
                except (OSError, HTTPException):
                    continue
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
        except HTTPError as err:
            err.close()
            return
        except (OSError, HTTPException, ValueError, KeyError, TypeError, webbrowser.Error):
            return
        finally:
            with self.lock:
                if generation == self.generation:
                    self.code = None
                    self.error = error
