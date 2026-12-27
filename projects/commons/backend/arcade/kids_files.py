"""Kids games' files at addresses named after their content, so a new arcade release never re-downloads an unchanged one."""
import hashlib
import json
import re
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path, PurePosixPath
from urllib.parse import urljoin

from .game_loading import IMPORTED, LINKED, MAX_SCRIPT, TAG, WEB, first_files, join_link
from .package import Package, is_kids

ROOT = "/arcade/b/"
BOOST = (WEB / "cozy-kids-boost.js").read_bytes()
BOOST_SHA = hashlib.sha256(BOOST).hexdigest()
BOOST_URL = f"{ROOT}{BOOST_SHA}.js"
SHARED_MAX = 8
KEEP_CHARS = 16
# A script that asks where it was loaded from, or imports by a name worked out later, only works at its own address.
STAYS = re.compile(r"\bimport\s*(?:\(|\.\s*meta\b)|\bcurrentScript\b")
STYLE_LINKS = re.compile(r"\burl\(|@import\b", re.IGNORECASE)
MODULE = re.compile(rb"""\btype=["']module["']""", re.IGNORECASE)


@dataclass(frozen=True)
class Page:
    html: bytes
    urls: dict[str, str]
    importmap: str | None


@lru_cache(maxsize=2048)
def _links(path: Path, style: bool) -> tuple[str, ...] | None:
    """What a script imports, or None when the script or stylesheet has to stay at its own address."""
    if path.stat().st_size > MAX_SCRIPT:
        return None
    text = path.read_text(encoding="utf-8", errors="replace")
    if (STYLE_LINKS if style else STAYS).search(text):
        return None
    return () if style else tuple(dict.fromkeys(IMPORTED.findall(text)))


def _tag_file(tag: bytes) -> str | None:
    found = LINKED.search(tag)
    return join_link(PurePosixPath(), found.group(1).decode("utf-8", "replace")) if found else None


def page(bundle: Package, web_root: str, html: bytes) -> Page:
    """A game's page with the files it starts with moved to their content addresses.

    A module's own imports are relative, so an import map sends each one on from the new address. The page's entry
    modules stay put: browsers without import maps then ignore the map and load everything from the package version.
    """
    if b"importmap" in html:
        return Page(html, {}, None)
    tags = [(tag, _tag_file(tag)) for tag in TAG.findall(html)]
    modules = [name for tag, name in tags if tag[:7].lower() == b"<script" and MODULE.search(tag)]
    names = dict.fromkeys([*first_files(bundle, web_root, html), *(name for _, name in tags if name)])
    urls: dict[str, str] = {}
    imports: dict[str, dict[str, str]] = {}
    for name in names:
        found, suffix = bundle.file(web_root + name), PurePosixPath(name).suffix
        if name in modules or suffix not in {".js", ".mjs", ".css"} or not found or (links := _links(found[0], suffix == ".css")) is None:
            continue
        targets = {link: join_link(PurePosixPath(name).parent, link) for link in links}
        url = f"{ROOT}{found[0].name}{suffix}"
        # Two names for one script are two modules, so only the first may share an address.
        if url in urls.values() or not all(target and bundle.file(web_root + target) for target in targets.values()):
            continue
        urls[name], imports[name] = url, targets

    base = f"/arcade/v/{bundle.digest}/assets/{web_root}"
    to = {base + name: url for name, url in urls.items() if not name.endswith(".css")}
    scopes = {urls[name]: {urljoin(ROOT, link): urls.get(target, base + target) for link, target in targets.items()}
              for name, targets in imports.items() if targets}

    def moved(match: re.Match) -> bytes:
        tag = match.group(0)
        name = _tag_file(tag)
        if name not in urls:
            return tag
        start, end = LINKED.search(tag).span(1)
        return tag[:start] + urls[name].encode("ascii") + tag[end:]

    importmap = json.dumps({"imports": to, "scopes": scopes}, separators=(",", ":")) if to and modules else None
    return Page(TAG.sub(moved, html), urls, importmap)


def voices(bundle: Package, web_root: str) -> dict[str, str]:
    prefix = web_root + "audio/"
    return {key[len(prefix):]: entry["file"] for key, entry in bundle.manifest.get("assets", {}).items()
            if key.startswith(prefix) and key.endswith(".mp3") and entry.get("file") in bundle.kids_blobs}


def kept(bundle: Package) -> list[str]:
    """The start of the content hash of every voice clip this version still plays, for clearing out the others."""
    return sorted({sha[:KEEP_CHARS] for game in bundle.games.values() if is_kids(game) and game.get("web_root")
                   for sha in voices(bundle, game["web_root"]).values()})


def shared(bundle: Package) -> list[str]:
    """What the shelf fetches before the first tap: the scripts most Kids games ask for, most common first."""
    counts: dict[str, int] = {}
    games = [game for game in bundle.games.values() if is_kids(game) and game.get("kind") == "web_bundle"]
    for game in games:
        web_root = game.get("web_root")
        found = bundle.file(web_root + "index.html") if isinstance(web_root, str) and web_root.startswith("web/") else None
        if found:
            for url in page(bundle, web_root, found[0].read_bytes()).urls.values():
                counts[url] = counts.get(url, 0) + 1
    scripts = [url for url, count in counts.items() if count > 1 and url.endswith(".js")]
    return [*sorted(scripts, key=lambda url: (-counts[url], url))[:SHARED_MAX], *([BOOST_URL] if games else [])]
