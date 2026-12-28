import json
import re
from hashlib import sha256
from html import unescape
from pathlib import Path
from types import SimpleNamespace

import pytest

from arcade import game_loading
from arcade.game_loading import first_files, theme, with_screen
from arcade.matches import PAGE_FILES

ROOT = "web/bath-time/"
PAGE = b"""<!doctype html><html><head><link rel="stylesheet" href="./style.css"><link rel="icon" href="data:,">
<link rel="modulepreload" href="./vendor/three.js"></head><body class="kids"><canvas></canvas>
<script src="./words.js"></script><script type="module" src="./game.js"></script></body></html>"""
FILES = {
    "index.html": PAGE, "style.css": b"body{}", "vendor/three.js": b"export const a = 1;" * 40, "words.js": b"var w;",
    "game.js": b"import { a } from './vendor/three.js';\nimport {\n  b,\n} from './lib/stage.js';\nexport default a;",
    "lib/stage.js": b"export { c } from '../crowd.js';", "crowd.js": b"export const c = 1;", "audio/pig.mp3": b"pig",
}


@pytest.fixture
def bundle(tmp_path: Path):
    for name, data in FILES.items():
        (tmp_path / name).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / name).write_bytes(data)

    def file(key: str):
        path = tmp_path / key.removeprefix(ROOT)
        return (path, "text/plain") if key.startswith(ROOT) and path.is_file() else None
    assets = {ROOT + name: {"file": sha256(data).hexdigest()} for name, data in FILES.items()}
    return SimpleNamespace(digest="d" * 64, file=file, manifest={"assets": assets})


def game(**more) -> dict:
    return {"title": "Bath & Time", "group": "Kids", "web_root": ROOT, "thumb": "thumbs/bath.png", **more}


def test_progress_counts_every_file_the_page_starts_with(bundle):
    files = first_files(bundle, ROOT, PAGE)
    assert files == {name: len(data) for name, data in FILES.items() if name not in {"index.html", "audio/pig.mp3"}}


def test_the_screen_comes_before_anything_of_the_game(bundle):
    page = with_screen(bundle, "bath-time", game(), PAGE, {}).decode()
    body = page.split('<body class="kids">')[1]
    assert body.startswith('<div id="cozy-load"')
    assert body.index('src="cozy-load.js"') < body.index("<canvas>")
    assert "Bath &amp; Time" in body and "Bath & Time" not in body
    assert f"/arcade/v/{'d' * 64}/assets/thumbs/bath.png" in body
    assert game_loading.THEMES["bath-time"]["accent"] in body


def test_the_screen_counts_files_that_come_from_an_address_games_share(bundle):
    page = with_screen(bundle, "bath-time", game(), PAGE, first_files(bundle, ROOT, PAGE), "/arcade/w/wl.a.b/").decode()
    assert '<script src="/arcade/w/wl.a.b/cozy-load.js"' in page
    blobs = json.loads(unescape(re.search(r'data-blobs="([^"]+)"', page).group(1)))
    assert blobs[sha256(FILES["vendor/three.js"]).hexdigest()] == "vendor/three.js"
    assert set(blobs.values()) == set(first_files(bundle, ROOT, PAGE))


@pytest.mark.parametrize("game_id", sorted(game_loading.OWN_SCREEN))
def test_a_game_with_its_own_screen_keeps_it_until_it_asks(bundle, game_id):
    plain = game(group="Xbox Games")
    assert with_screen(bundle, game_id, plain, PAGE, {}) == PAGE
    asking = PAGE.replace(b"<head>", b'<head><meta name="cozy-load" content="1">')
    assert b'id="cozy-load"' in with_screen(bundle, game_id, plain, asking, {})


def test_every_theme_is_complete_and_any_new_game_still_gets_one():
    colour = re.compile(r"#[0-9A-F]{6}")
    for game_id, look in game_loading.THEMES.items():
        assert all(colour.fullmatch(look[name]) for name in ("from", "to", "accent")), game_id
        assert len(look["says"]) == 3 and all(3 <= len(said) <= 32 for said in look["says"]), game_id
    said = [tuple(look["says"]) for look in game_loading.THEMES.values()]
    assert len(set(said)) == len(said)
    for new in ({"group": "Kids"}, {}):
        assert {"from", "to", "accent", "ink", "ring", "on", "says"} <= set(theme("brand-new", new))


def test_every_drawn_kids_game_has_its_own_theme():
    art = (Path(__file__).parents[2] / "web/src/arcade/kidsArt.jsx").read_text(encoding="utf-8")
    places = art[art.index("export const PLACES"):art.index("};", art.index("export const PLACES"))]
    ids = re.findall(r"^  '?([a-z-]+)'?: \{", places, re.MULTILINE)
    assert ids and set(ids) <= set(game_loading.THEMES)


def test_the_files_the_screen_is_built_from_are_plain_text():
    assert "</style" not in game_loading.STYLE.lower()
    assert "`" not in json.dumps(game_loading.THEMES)


def test_pokemon_opens_the_meadow_at_once_and_other_games_open_it_later(bundle):
    pok = with_screen(bundle, "pokemon-gen1", game(title="Pokémon", group="Handheld Games"), PAGE, {}).decode()
    bath = with_screen(bundle, "bath-time", game(), PAGE, {}).decode()
    assert 'class="cozy-load has-room"' in pok
    assert 'class="cozy-load"' in bath
    for page in (pok, bath):
        assert 'class="cozy-load-sky"' in page and 'class="cozy-load-head"' in page


def test_the_meadow_is_served_beside_the_script_that_opens_it():
    script = game_loading.WEB.joinpath("cozy-load.js").read_text(encoding="utf-8")
    assert "new URL('cozy-toy.mjs', tag.src" in script
    assert {"cozy-load.js", "cozy-toy.mjs"} <= set(PAGE_FILES)


def test_the_meadow_uses_only_plain_words_and_no_brand():
    toy = game_loading.WEB.joinpath("cozy-toy.mjs").read_text(encoding="utf-8")
    assert not re.search(r"pok[eé]mon|nintendo|pikachu", toy, re.IGNORECASE)
    assert not re.search(r"https?://", toy)
