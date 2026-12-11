"""Read an offline asset package. No upstream fetch path exists.

Manifest version 3 lists several games that share one asset table:
``{"games": {"sprint": {"title", "entry", "frame_rates", "callbacks"}, ...}}``.
A version 2 manifest has one top-level ``entry`` and is read as Sprint alone.
"""
import hashlib
import json
from dataclasses import dataclass
from functools import cached_property
from pathlib import Path
from urllib.parse import quote

from . import practice

LEGACY_GAME = "sprint"
SHELL_MODES = frozenset({"sprint", "marathon", "battle"})


@dataclass(frozen=True)
class Shell:
    entry: str
    products: dict[str, str]


class Package:
    def __init__(self, root: Path, digest: str | None = None):
        self.root = root.resolve()
        raw = (self.root / "manifest.json").read_bytes()
        self.manifest = json.loads(raw)
        # A stored package is named by its archive digest; a local directory by its manifest.
        self.digest = digest or hashlib.sha256(raw).hexdigest()
        # Only admin-installed and local packages exist, so they are trusted unless
        # their manifest opts out. Owner uploads must be constructed untrusted.
        self.trusted = self.manifest.get("trusted", True) is not False

    @property
    def games(self) -> dict[str, dict]:
        games = self.manifest.get("games")
        if isinstance(games, dict):
            return games
        return {LEGACY_GAME: {"title": "Sprint", "entry": self.manifest.get("entry"),
                              "frame_rates": self.manifest.get("frame_rates", [0]),
                              "callbacks": self.manifest.get("callbacks", {})}}

    def game(self, game_id: str) -> dict | None:
        return self.games.get(game_id)

    @cached_property
    def shell(self) -> Shell | None:
        if "shell" not in self.manifest:
            return None
        spec = self.manifest["shell"]
        if not self.trusted or not isinstance(spec, dict):
            raise ValueError("A Blocks shell needs a trusted package")
        entry, products = spec.get("entry"), spec.get("products")
        if not isinstance(entry, str) or not (asset := self.file(entry)) or asset[1] != "application/x-shockwave-flash":
            raise ValueError("Missing Blocks shell movie")
        if (not isinstance(products, dict) or len(products) != len(SHELL_MODES)
                or any(not key.isascii() or not key.isdecimal() or len(key) > 10 or int(key) <= 0
                       or not isinstance(mode, str) for key, mode in products.items())
                or set(products.values()) != SHELL_MODES or not SHELL_MODES <= self.games.keys()):
            raise ValueError("Invalid Blocks shell mode mapping")
        if any(self.games[mode]["entry"] == entry for mode in SHELL_MODES):
            raise ValueError("The shell must be separate from its mode movies")
        return Shell(entry, products)

    @cached_property
    def practice_player(self) -> practice.PracticePlayer | None:
        return practice.player(self)

    def file(self, key: str) -> tuple[Path, str] | None:
        # Keys keep the archive's URL form (a space is %20); routes receive decoded paths.
        entry = self.manifest["assets"].get(key) or self.manifest["assets"].get(quote(key, safe="/"))
        if not entry:
            return None
        path = (self.root / "files" / entry["file"]).resolve()
        if not path.is_relative_to(self.root / "files") or not path.is_file():
            return None
        return path, entry["content_type"]
