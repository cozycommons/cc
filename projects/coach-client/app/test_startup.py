import os
from pathlib import Path
import pytest

import startup


class _FakeRegistry:
    def __init__(self) -> None:
        self.value: str | None = None

    def get(self) -> str | None:
        return self.value

    def set(self, command: str) -> None:
        self.value = command

    def delete(self) -> bool:
        existed = self.value is not None
        self.value = None
        return existed


def test_startup_command_prefers_sibling_pythonw(tmp_path):
    py = tmp_path / "python.exe"
    pyw = tmp_path / "pythonw.exe"
    script = tmp_path / "server.py"
    py.write_bytes(b"")
    pyw.write_bytes(b"")
    script.write_text("# server", encoding="utf-8")

    cmd = startup.startup_command(script, python_exe=py)
    assert cmd == f'"{pyw.resolve()}" "{script.resolve()}"'


def test_install_status_and_uninstall_roundtrip(tmp_path):
    script = tmp_path / "server.py"
    py = tmp_path / "pythonw.exe"
    script.write_text("# server", encoding="utf-8")
    py.write_bytes(b"")
    reg = _FakeRegistry()

    assert startup.startup_status(registry=reg) == {"enabled": False, "name": startup.RUN_VALUE_NAME, "command": None}

    installed = startup.install_startup(script, python_exe=py, registry=reg)
    assert installed["enabled"] is True
    assert str(script.resolve()) in installed["command"]
    assert startup.startup_status(registry=reg)["enabled"] is True

    removed = startup.uninstall_startup(registry=reg)
    assert removed == {"enabled": False, "name": startup.RUN_VALUE_NAME, "removed": True}
    assert startup.uninstall_startup(registry=reg)["removed"] is False
    assert startup.startup_status(registry=reg)["enabled"] is False


def test_startup_preserves_venv_path_without_resolving_symlinks(tmp_path, monkeypatch):
    venv_scripts = tmp_path / ".venv" / "Scripts"
    venv_scripts.mkdir(parents=True)
    py = venv_scripts / "python.exe"
    pyw = venv_scripts / "pythonw.exe"
    py.write_bytes(b"")
    pyw.write_bytes(b"")
    script = tmp_path / "app" / "server.py"
    script.parent.mkdir(parents=True)
    script.write_text("# server", encoding="utf-8")

    # Even if Path.resolve would dereference a .venv symlink to a global interpreter,
    # startup_command / resolve_pythonw must preserve the .venv path via os.path.abspath.
    def fail_resolve(self, *args, **kwargs):
        raise AssertionError("startup must use os.path.abspath, not Path.resolve")

    monkeypatch.setattr(Path, "resolve", fail_resolve)

    assert startup.resolve_pythonw(py) == Path(os.path.abspath(str(pyw)))
    cmd = startup.startup_command(script, python_exe=py)
    assert cmd == f'"{os.path.abspath(str(pyw))}" "{os.path.abspath(str(script))}"'


def test_startup_does_not_grab_path_pythonw_and_raises_on_missing(tmp_path):
    venv_scripts = tmp_path / ".venv" / "Scripts"
    venv_scripts.mkdir(parents=True)
    py = venv_scripts / "python.exe"
    py.write_bytes(b"")
    script = tmp_path / "server.py"
    script.write_text("# server", encoding="utf-8")

    # No sibling pythonw.exe -> must stay on venv python.exe, never grab WindowsApps pythonw from PATH.
    assert startup.resolve_pythonw(py) == Path(os.path.abspath(str(py)))

    with pytest.raises(FileNotFoundError):
        startup.startup_command(tmp_path / "missing_server.py", python_exe=py)

    with pytest.raises(FileNotFoundError):
        startup.resolve_pythonw(tmp_path / "missing" / "python.exe")

    with pytest.raises(FileNotFoundError):
        startup.resolve_pythonw(tmp_path / "missing" / "pythonw.exe")
