"""OS Keychain + 0600 file credential storage for the Cozy CLI.

Never echoes secrets to stdout or accepts tokens via argv.
- macOS: stores tokens in the login Keychain via `/usr/bin/security` (service `cozy-cli`).
- Linux / headless fallback: `~/.config/cozy/credentials.json` with mode `0600` (dir `0700`).
- Environment override: `COZY_HOME_TOKEN` (or `COZY_HOME_INGEST_TOKEN`) for ephemeral CI/headless runs.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import platform
import subprocess
from typing import Any

KEYCHAIN_SERVICE = "cozy-cli"
DEFAULT_API_URL = "https://api.cozycommons.dev"


def config_dir() -> Path:
    override = os.environ.get("COZY_CONFIG_DIR", "").strip()
    if override:
        return Path(override).expanduser()
    xdg = os.environ.get("XDG_CONFIG_HOME", "").strip()
    if xdg:
        return Path(xdg).expanduser() / "cozy"
    return Path.home() / ".config" / "cozy"


def _config_file() -> Path:
    return config_dir() / "config.json"


def _credentials_file() -> Path:
    return config_dir() / "credentials.json"


def _ensure_private_dir() -> Path:
    directory = config_dir()
    directory.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(directory, 0o700)
    except OSError:
        pass
    return directory


def load_config() -> dict[str, Any]:
    path = _config_file()
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def save_config(updates: dict[str, Any]) -> dict[str, Any]:
    _ensure_private_dir()
    current = load_config()
    current.update(updates)
    path = _config_file()
    path.write_text(json.dumps(current, indent=2) + "\n", encoding="utf-8")
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass
    return current


def get_api_url() -> str:
    env_url = os.environ.get("COZY_API_URL") or os.environ.get("COZY_COMMONS_API_URL")
    if env_url and env_url.strip():
        return env_url.strip().rstrip("/")
    configured = str(load_config().get("api_url") or "").strip()
    return (configured or DEFAULT_API_URL).rstrip("/")


def _use_macos_keychain() -> bool:
    if os.environ.get("COZY_KEYSTORE", "").strip().lower() == "file":
        return False
    return platform.system() == "Darwin" and Path("/usr/bin/security").exists()


def _keychain_get(account: str) -> str | None:
    proc = subprocess.run(
        ["/usr/bin/security", "find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-w"],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        return None
    value = proc.stdout.strip()
    return value or None


def _keychain_set(account: str, secret: str) -> bool:
    proc = subprocess.run(
        ["/usr/bin/security", "add-generic-password", "-U", "-s", KEYCHAIN_SERVICE, "-a", account, "-w", secret],
        capture_output=True,
        text=True,
        check=False,
    )
    return proc.returncode == 0


def _keychain_delete(account: str) -> bool:
    proc = subprocess.run(
        ["/usr/bin/security", "delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account],
        capture_output=True,
        text=True,
        check=False,
    )
    return proc.returncode == 0


def _file_read_all() -> dict[str, str]:
    path = _credentials_file()
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return {str(k): str(v) for k, v in data.items()} if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _file_write_all(data: dict[str, str]) -> None:
    _ensure_private_dir()
    path = _credentials_file()
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(json.dumps(data, indent=2) + "\n")
    finally:
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass


def get_secret(account: str, env_vars: tuple[str, ...] = ()) -> tuple[str | None, str]:
    """Return `(secret, source)` where source is `env`, `macos-keychain`, `file`, or `none`."""
    for name in env_vars:
        val = os.environ.get(name, "").strip()
        if val:
            return val, f"env:{name}"

    if _use_macos_keychain():
        val = _keychain_get(account)
        if val:
            return val, "macos-keychain"

    file_val = _file_read_all().get(account, "").strip()
    if file_val:
        return file_val, f"file:{_credentials_file()}"

    return None, "none"


def set_secret(account: str, secret: str) -> str:
    """Persist secret to OS Keychain (macOS) or 0600 credentials file; return storage backend."""
    clean = secret.strip()
    if not clean:
        raise ValueError("Secret cannot be empty.")

    if _use_macos_keychain() and _keychain_set(account, clean):
        # Clean out any stale plaintext file copy if present.
        stored = _file_read_all()
        if account in stored:
            stored.pop(account, None)
            _file_write_all(stored)
        return "macos-keychain"

    stored = _file_read_all()
    stored[account] = clean
    _file_write_all(stored)
    return f"file:{_credentials_file()}"


def delete_secret(account: str) -> bool:
    """Remove secret from all local backends; return True if anything was removed."""
    removed = False
    if _use_macos_keychain() and _keychain_delete(account):
        removed = True
    stored = _file_read_all()
    if account in stored:
        stored.pop(account, None)
        _file_write_all(stored)
        removed = True
    return removed
