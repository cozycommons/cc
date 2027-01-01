"""One loading screen for every browser game: its own picture, colours and words, and progress from its real files."""
import json
import os
import re
from functools import lru_cache
from html import escape
from pathlib import Path, PurePosixPath

from cozy_perf.ring import build_sha, ingest_url

from .package import Package, is_kids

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
    look = THEMES.get(game_id) or (KIDS_PLAIN if is_kids(game) else PLAIN)
    light = _light(look["from"])
    return {
        **look,
        "ink": "#3B322B" if light else "#FFFFFF",
        "ring": "#FFFDF7" if light else "#0000004D",
        "on": "#2B211B" if _light(look["accent"]) else "#FFFFFF",
    }


def join_link(folder: PurePosixPath, link: str) -> str | None:
    parts: list[str] = list(folder.parts)
    for part in PurePosixPath(link).parts:
        if part == "..":
            if not parts:
                return None
            parts.pop()
        elif part != ".":
            parts.append(part)
    return "/".join(parts) or None


@lru_cache(maxsize=2048)
def _imports(path: Path) -> tuple[str, ...]:
    if path.stat().st_size > MAX_SCRIPT:
        return ()
    return tuple(dict.fromkeys(IMPORTED.findall(path.read_text(encoding="utf-8", errors="replace"))))


def first_files(bundle: Package, web_root: str, html: bytes) -> dict[str, int]:
    """Each file the page needs before it can start, with its size: its tags, then every module those import."""
    waiting = [join_link(PurePosixPath(), found.group(1).decode("utf-8", "replace"))
               for tag in TAG.findall(html) if (found := LINKED.search(tag))]
    sizes: dict[str, int] = {}
    while waiting:
        name = waiting.pop()
        if not name or name in sizes or not (found := bundle.file(web_root + name)):
            continue
        path = found[0]
        sizes[name] = path.stat().st_size
        if name.endswith((".js", ".mjs")):
            waiting += [join_link(PurePosixPath(name).parent, link) for link in _imports(path)]
    return sizes


def _blobs(bundle: Package, web_root: str, files: dict[str, int]) -> dict[str, str]:
    """Kids pages fetch some files from an address games share, named after their content."""
    assets = bundle.manifest.get("assets", {})
    return {sha: name for name in files if (sha := (assets.get(web_root + name) or {}).get("file"))}


SKY = (
    '<div class="cozy-load-sky" aria-hidden="true">'
    '<i style="--x:10%;--s:26px;--d:10s;--o:-2s"></i>'
    '<i style="--x:24%;--s:16px;--d:8s;--o:-5s"></i>'
    '<i style="--x:42%;--s:30px;--d:12s;--o:-1s"></i>'
    '<i style="--x:64%;--s:18px;--d:9s;--o:-6s"></i>'
    '<i style="--x:80%;--s:28px;--d:11s;--o:-3s"></i>'
    '<i style="--x:91%;--s:14px;--d:7.5s;--o:-4s"></i>'
    "</div><div class=\"cozy-load-pops\" aria-hidden=\"true\"></div>"
)
# These download so much that there is something to play with from the first moment (`cozy-toy.mjs`).
PLAY_AT_ONCE = {"pokemon-gen1"}
# An address that is safe inside a policy and an attribute. It has no query, so it cannot carry a key by accident.
INGEST = re.compile(r"https?://[A-Za-z0-9.-]+(?::[0-9]{1,5})?(?:/[A-Za-z0-9._/-]*)?")


@lru_cache(maxsize=4)
def _page_ingest(value: str) -> str | None:
    url = ingest_url({"PERF_INGEST_URL": value})
    return url if url and INGEST.fullmatch(url) else None


def page_ingest() -> str | None:
    """Where a page that is not in a launcher reports its own failure, or None."""
    return _page_ingest(os.environ.get("PERF_INGEST_URL", ""))


def meadow(game_id: str, game: dict) -> str | None:
    """When the toy for small children opens: `now`, `meadow` after a short wait, or never, as for every adult game."""
    if game_id in PLAY_AT_ONCE:
        return "now"
    return "meadow" if is_kids(game) else None


def screen(game_id: str, game: dict, digest: str, files: dict[str, int], blobs: dict[str, str], root: str,
           later: int = 0, prefix: str = "") -> bytes:
    look = theme(game_id, game)
    title = escape(str(game.get("title") or "Game"))
    colours = ";".join(f"--load-{name}:{look[name]}" for name in ("from", "to", "accent", "ink", "ring", "on"))
    picture = f"/arcade/v/{digest}/assets/{escape(game['thumb'])}" if game.get("thumb") else ""
    art = (f'<div class="cozy-load-art"><img class="cozy-load-grey" src="{picture}" alt="">'
           f'<img class="cozy-load-lit" src="{picture}" alt=""></div>') if picture else ""
    back = f'<img class="cozy-load-back" src="{picture}" alt="">' if picture and not _light(look["from"]) else ""
    toy = meadow(game_id, game)
    facts = "".join(f'data-{name}="{escape(value)}" ' for name, value in
                    (("toy", toy), ("ingest", page_ingest()), ("build", build_sha())) if value)
    return (
        f'<div id="cozy-load" style="position:fixed;inset:0;z-index:2147483647;display:block">'
        f'<template shadowrootmode="open"><style>{STYLE}</style>'
        f'<div class="cozy-load{" has-room" if toy == "now" else ""}" style="{colours}">{back}{SKY}<div class="cozy-load-head">{art}<p class="cozy-load-title">{title}</p>'
        f'<div class="cozy-load-bar" role="progressbar" aria-label="{title}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><i></i></div>'
        f'<p class="cozy-load-step"><span>{escape(look["says"][0])}</span><span class="cozy-load-dots" aria-hidden="true"><i></i><i></i><i></i></span><b>0%</b></p>'
        f'<p class="cozy-load-more" role="status"></p><button class="cozy-load-again" type="button" hidden>Try again</button>'
        "</div></div></template></div>"
        f'<script src="{escape(prefix)}cozy-load.js" data-game="{escape(game_id)}" data-root="{escape(root)}" data-later="{later}" {facts}'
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
