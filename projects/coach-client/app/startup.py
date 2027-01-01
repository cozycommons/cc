"""Windows login auto-start helper for Tape Client (HKCU Run registry, no admin required)."""
from __future__ import annotations

import os
from pathlib import Path
import sys
from typing import Any

RUN_KEY_PATH = r"Software\Microsoft\Windows\CurrentVersion\Run"
RUN_VALUE_NAME = "TapeClient"


def resolve_pythonw(python_exe: str | Path | None = None) -> Path:
    """Prefer pythonw.exe beside the active interpreter so login launch has no console window."""
    base = Path(os.path.abspath(str(python_exe or sys.executable)))
    if base.name.lower() == "pythonw.exe":
        if not base.is_file():
            raise FileNotFoundError(f"Python launcher not found: {base}")
        return base
    sibling = base.with_name("pythonw.exe")
    if sibling.is_file():
        return sibling
    if not base.is_file():
        raise FileNotFoundError(f"Python launcher not found: {base}")
    return base


def startup_command(server_script: str | Path, python_exe: str | Path | None = None) -> str:
    script = Path(os.path.abspath(str(server_script)))
    if not script.is_file():
        raise FileNotFoundError(f"Server script not found: {script}")
    launcher = resolve_pythonw(python_exe)
    return f'"{launcher}" "{script}"'


class _WinRegistryBackend:
    """Thin wrapper around winreg HKCU Run key for dependency-injected testing."""

    def __init__(self) -> None:
        if os.name != "nt":
            raise RuntimeError("Windows login auto-start is only supported on Windows.")
        import winreg  # type: ignore[import-not-found]

        self._winreg = winreg

    def get(self) -> str | None:
        w = self._winreg
        try:
            with w.OpenKey(w.HKEY_CURRENT_USER, RUN_KEY_PATH, 0, w.KEY_READ) as key:
                value, _ = w.QueryValueEx(key, RUN_VALUE_NAME)
                return str(value)
        except FileNotFoundError:
            return None

    def set(self, command: str) -> None:
        w = self._winreg
        with w.CreateKeyEx(w.HKEY_CURRENT_USER, RUN_KEY_PATH, 0, w.KEY_SET_VALUE) as key:
            w.SetValueEx(key, RUN_VALUE_NAME, 0, w.REG_SZ, command)

    def delete(self) -> bool:
        w = self._winreg
        try:
            with w.OpenKey(w.HKEY_CURRENT_USER, RUN_KEY_PATH, 0, w.KEY_SET_VALUE) as key:
                w.DeleteValue(key, RUN_VALUE_NAME)
                return True
        except FileNotFoundError:
            return False


def install_startup(
    server_script: str | Path,
    python_exe: str | Path | None = None,
    *,
    registry: Any | None = None,
) -> dict[str, Any]:
    reg = registry if registry is not None else _WinRegistryBackend()
    cmd = startup_command(server_script, python_exe)
    reg.set(cmd)
    return {"enabled": True, "name": RUN_VALUE_NAME, "command": cmd}


def uninstall_startup(*, registry: Any | None = None) -> dict[str, Any]:
    reg = registry if registry is not None else _WinRegistryBackend()
    removed = bool(reg.delete())
    return {"enabled": False, "name": RUN_VALUE_NAME, "removed": removed}


def startup_status(*, registry: Any | None = None) -> dict[str, Any]:
    reg = registry if registry is not None else _WinRegistryBackend()
    cmd = reg.get()
    return {"enabled": bool(cmd), "name": RUN_VALUE_NAME, "command": cmd}
