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
# Non-Kids-group games that /arcade/kids also embeds in its iframe stage.
KIDS_EMBEDDED_GAMES = frozenset({"pokemon-gen1"})
OPENBF_ENGINE = ("pkg/game_bg.wasm", "pkg/game.js")


def is_kids(game: dict) -> bool:
    return str(game.get("group") or "").strip().lower() == "kids"


def is_kids_embeddable(game_id: str, game: dict) -> bool:
    return is_kids(game) or game_id in KIDS_EMBEDDED_GAMES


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

    @cached_property
    def web_blobs(self) -> dict[str, tuple[Path, str]]:
        """Content-addressed web-bundle blobs (sha256 -> (path, content_type)) for cross-game caching."""
        files_root = self.root / "files"
        blobs: dict[str, tuple[Path, str]] = {}
        for key, entry in self.manifest.get("assets", {}).items():
            if not isinstance(key, str) or not key.startswith("web/") or not isinstance(entry, dict):
                continue
            sha = entry.get("file", "")
            if not sha or sha in blobs:
                continue
            path = (files_root / sha).resolve()
            if path.is_relative_to(files_root) and path.is_file():
                blobs[sha] = (path, entry["content_type"])
        return blobs

    @cached_property
    def kids_blobs(self) -> dict[str, tuple[Path, str]]:
        """The Kids games' own files by content."""
        roots = tuple(game["web_root"] for game in self.games.values() if is_kids(game) and game.get("web_root"))
        shas = {entry["file"] for key, entry in self.manifest.get("assets", {}).items() if key.startswith(roots)} if roots else set()
        return {sha: found for sha, found in self.web_blobs.items() if sha in shas}

    @cached_property
    def openbf_scripts(self) -> tuple[str, dict[str, str]]:
        """Battlefront's own scripts (path -> sha256), and one name for them all that changes only when one of them does."""
        root = self._openbf_root
        scripts = {key.removeprefix(root): entry["file"] for key, entry in self.manifest.get("assets", {}).items()
                   if root and key.startswith(root) and key.endswith((".js", ".mjs"))}
        listing = "".join(f"{path}\n{sha}\n" for path, sha in sorted(scripts.items()))
        return hashlib.sha256(listing.encode("utf-8")).hexdigest(), scripts

    @cached_property
    def openbf_engine(self) -> dict[str, str]:
        """Battlefront's engine files (path -> sha256). They import nothing by a relative path, so any address will do."""
        assets, root = self.manifest.get("assets", {}), self._openbf_root
        return {path: assets[root + path]["file"] for path in OPENBF_ENGINE if root and root + path in assets}

    @property
    def _openbf_root(self) -> str:
        game = self.games.get("openbf") or {}
        return (game.get("web_root") or "") if game.get("kind") == "web_bundle" else ""

    @cached_property
    def shared_blobs(self) -> dict[str, tuple[Path, str]]:
        """All that an address without a package version may serve: the Kids games' files and the Battlefront engine."""
        engine = set(self.openbf_engine.values())
        return {**self.kids_blobs, **{sha: found for sha, found in self.web_blobs.items() if sha in engine}}

    @cached_property
    def kids_shared_blobs(self) -> list[str]:
        from .kids_files import shared
        return shared(self)

    def file(self, key: str) -> tuple[Path, str] | None:
        # Keys keep the archive's URL form (a space is %20); routes receive decoded paths.
        entry = self.manifest["assets"].get(key) or self.manifest["assets"].get(quote(key, safe="/"))
        if not entry:
            return None
        path = (self.root / "files" / entry["file"]).resolve()
        if not path.is_relative_to(self.root / "files") or not path.is_file():
            return None
        return path, entry["content_type"]
