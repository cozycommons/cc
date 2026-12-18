from pathlib import Path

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
