"""One loading screen for every browser game: its own picture, colours and words, and progress from its real files."""
import json
import re
from functools import lru_cache
from html import escape
from pathlib import Path, PurePosixPath

from .package import Package

WEB = Path(__file__).with_name("game_web")
THEMES = json.loads((WEB / "cozy-load-themes.json").read_text(encoding="utf-8"))
STYLE = (WEB / "cozy-load.css").read_text(encoding="utf-8")
PLAIN = {"from": "#1B2333", "to": "#3A4A66", "accent": "#F2B84B", "says": ["Getting the game", "Setting it up", "Nearly there"]}
KIDS_PLAIN = {"from": "#8FD3F0", "to": "#D9F1F4", "accent": "#EFA63A", "says": ["Getting the toys", "Setting them out", "Nearly there"]}
# These draw their own loading screen until their page asks for this one (`<meta name="cozy-load">`).
OWN_SCREEN = {"halo-ce", "openbf", "mw2"}
# How much a page still does once its own files are here, against 1 for those files.
ASKS = re.compile(rb'<meta\s+name="cozy-load"\s+content="(\d{1,3})"')
BODY = re.compile(rb"<body[^>]*>", re.IGNORECASE)
TAG = re.compile(rb"<(?:script|link)\b[^>]*>", re.IGNORECASE)
LINKED = re.compile(rb'\s(?:src|href)="([^":?#]+)"')
IMPORTED = re.compile(r"""(?:\bfrom|\bimport)\s*["'](\.{1,2}/[^"']+)["']""")
MAX_SCRIPT = 4_000_000


def _light(colour: str) -> bool:
    red, green, blue = (int(colour[at:at + 2], 16) for at in (1, 3, 5))
    return red * 0.299 + green * 0.587 + blue * 0.114 > 140


def theme(game_id: str, game: dict) -> dict:
    kids = str(game.get("group") or "").strip().lower() == "kids"
    look = THEMES.get(game_id) or (KIDS_PLAIN if kids else PLAIN)
    light = _light(look["from"])
    return {
        **look,
        "ink": "#3B322B" if light else "#FFFFFF",
        "ring": "#FFFDF7" if light else "#0000004D",
        "on": "#2B211B" if _light(look["accent"]) else "#FFFFFF",
    }


def _join(folder: PurePosixPath, link: str) -> str | None:
    parts: list[str] = list(folder.parts)
    for part in PurePosixPath(link).parts:
        if part == "..":
            if not parts:
                return None
            parts.pop()
        elif part != ".":
            parts.append(part)
    return "/".join(parts) or None


@lru_cache(maxsize=256)
def _imports(path: Path) -> tuple[str, ...]:
    if path.stat().st_size > MAX_SCRIPT:
        return ()
    return tuple(dict.fromkeys(IMPORTED.findall(path.read_text(encoding="utf-8", errors="replace"))))


def first_files(bundle: Package, web_root: str, html: bytes) -> dict[str, int]:
    """Each file the page needs before it can start, with its size: its tags, then every module those import."""
    waiting = [_join(PurePosixPath(), found.group(1).decode("utf-8", "replace"))
               for tag in TAG.findall(html) if (found := LINKED.search(tag))]
    sizes: dict[str, int] = {}
    while waiting:
        name = waiting.pop()
        if not name or name in sizes or not (found := bundle.file(web_root + name)):
            continue
        path = found[0]
        sizes[name] = path.stat().st_size
        if name.endswith((".js", ".mjs")):
            waiting += [_join(PurePosixPath(name).parent, link) for link in _imports(path)]
    return sizes


def _blobs(bundle: Package, web_root: str, files: dict[str, int]) -> dict[str, str]:
    """Kids pages fetch some files from an address games share, named after their content."""
    assets = bundle.manifest.get("assets", {})
    return {sha: name for name in files if (sha := (assets.get(web_root + name) or {}).get("file"))}


def screen(game_id: str, game: dict, digest: str, files: dict[str, int], blobs: dict[str, str], root: str,
           later: int = 0, prefix: str = "") -> bytes:
    look = theme(game_id, game)
    title = escape(str(game.get("title") or "Game"))
    colours = ";".join(f"--load-{name}:{look[name]}" for name in ("from", "to", "accent", "ink", "ring", "on"))
    picture = f"/arcade/v/{digest}/assets/{escape(game['thumb'])}" if game.get("thumb") else ""
    art = (f'<div class="cozy-load-art"><img class="cozy-load-grey" src="{picture}" alt="">'
           f'<img class="cozy-load-lit" src="{picture}" alt=""></div>') if picture else ""
    back = f'<img class="cozy-load-back" src="{picture}" alt="">' if picture and not _light(look["from"]) else ""
    return (
        f'<div id="cozy-load" style="position:fixed;inset:0;z-index:2147483647;display:block">'
        f'<template shadowrootmode="open"><style>{STYLE}</style>'
        f'<div class="cozy-load" style="{colours}">{back}{art}<p class="cozy-load-title">{title}</p>'
        f'<div class="cozy-load-bar" role="progressbar" aria-label="{title}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><i></i></div>'
        f'<p class="cozy-load-step"><span>{escape(look["says"][0])}</span><b>0%</b></p>'
        '<p class="cozy-load-more" role="status"></p><button class="cozy-load-again" type="button" hidden>Try again</button>'
        "</div></template></div>"
        f'<script src="{escape(prefix)}cozy-load.js" data-game="{escape(game_id)}" data-root="{escape(root)}" data-later="{later}" '
        f'data-blobs="{escape(json.dumps(blobs, separators=(",", ":")))}" '
        f'data-files="{escape(json.dumps(files, separators=(",", ":")))}" data-says="{escape(json.dumps(look["says"]))}"></script>'
    ).encode("utf-8")


def with_screen(bundle: Package, game_id: str, game: dict, html: bytes, files: dict[str, int], prefix: str = "") -> bytes:
    """The game's page with its loading screen first, so it shows before anything of the game has arrived.

    `files` is what `first_files` found. `prefix` is where the screen's own script is when the page has another base."""
    body = BODY.search(html)
    asks = ASKS.search(html)
    if not body or (game_id in OWN_SCREEN and not asks):
        return html
    web_root = game["web_root"]
    cover = screen(game_id, game, bundle.digest, files, _blobs(bundle, web_root, files),
                   f"/arcade/v/{bundle.digest}/assets/{web_root}", int(asks.group(1)) if asks else 0, prefix)
    return html[:body.end()] + cover + html[body.end():]
