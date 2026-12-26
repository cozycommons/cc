"""The portable package must contain patched movies before offering faster rates."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys

import pytest


@pytest.mark.parametrize("use_override", [False, True])
def test_importer_copies_overrides_and_records_timing_support(tmp_path, use_override):
    archive = tmp_path / "archive"
    (archive / "files").mkdir(parents=True)
    player = tmp_path / "player"
    player.mkdir()
    (player / "ruffle.js").write_text("player")
    key = tmp_path / "wire-key"
    key.write_text("test-package-key")
    movie_path = "private.test/assets/games/Sprint/game.swf"
    page = 'swfobject.embedSWF("https://' + movie_path + '?version=0", "game");'
    rows = []
    for name, body, kind in [
        ("private.test/games/sprint", page.encode(), "text/html"),
        (movie_path, b"original movie", "application/x-shockwave-flash"),
        ("opponents.test/battle/0.xml", b"unused opponent", "text/xml"),
    ]:
        digest = hashlib.sha256(body).hexdigest()
        (archive / "files" / digest).write_bytes(body)
        rows.append({"key": name, "status": 200, "file": digest, "contentType": kind})
    (archive / "index.jsonl").write_text("\n".join(json.dumps(row) for row in rows))
    destination = tmp_path / "package"
    command = [sys.executable, str(Path(__file__).resolve().parents[4] / "scripts/import-arcade-package.py"),
               str(archive), str(destination), "--wire-key-file", str(key), "--ruffle", str(player)]
    if use_override:
        overrides = tmp_path / "overrides"
        movie = overrides / movie_path
        movie.parent.mkdir(parents=True)
        movie.write_bytes(b"timing corrected movie")
        command.extend(["--overrides", str(overrides)])
    subprocess.run(command, check=True, capture_output=True, timeout=20)
    manifest = json.loads((destination / "manifest.json").read_text())
    sprint = manifest["games"]["sprint"]
    assert sprint["frame_rates"] == ([0, 60, 100, 144, 240] if use_override else [0])
    assert len(manifest["assets"]) == 1
    stored = manifest["assets"][sprint["entry"]]["file"]
    assert (destination / "files" / stored).read_bytes() == (
        b"timing corrected movie" if use_override else b"original movie")

def package_bytes(*, bad_path=False, movie=b"game", games=None, api_hosts=None, version=3, shell=None, trusted=True):
    """A synthetic package. With `games`, a version 3 manifest listing those game ids."""
    import io
    import tarfile
    digest = hashlib.sha256(movie).hexdigest()
    manifest = {"wire_key":"test-package-key", "origins":{},
                "assets":{"main/movie.swf":{"file":digest,"content_type":"application/x-shockwave-flash"}}}
    if api_hosts is not None:
        manifest["api_hosts"] = api_hosts
    if games is None:
        manifest.update({"entry":"main/movie.swf", "callbacks":{}, "frame_rates":[0,60]})
    else:
        manifest.update({"version": version, "games": {game: {"title": game.title(), "entry": "main/movie.swf",
                                                         "frame_rates": [0, 60], "callbacks": {}} for game in games}})
    files = [("player/ruffle.js", b"player"), ("files/" + digest, movie)]
    if shell is not None:
        shell_movie = b"shell"
        shell_digest = hashlib.sha256(shell_movie).hexdigest()
        manifest["assets"]["main/shell.swf"] = {"file": shell_digest, "content_type": "application/x-shockwave-flash"}
        manifest["shell"] = shell
        files.append(("files/" + shell_digest, shell_movie))
    if not trusted:
        manifest["trusted"] = False
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        for name, content in [("manifest.json", json.dumps(manifest).encode()), *files]:
            info = tarfile.TarInfo("../../escaped" if bad_path else name)
            info.size = len(content)
            archive.addfile(info, io.BytesIO(content))
    return buffer.getvalue()


def test_package_validation_rejects_paths_outside_cache(tmp_path):
    from arcade.package_store import unpack
    with pytest.raises(ValueError, match="path"):
        unpack(package_bytes(bad_path=True), tmp_path / "cache")
    assert not (tmp_path / "escaped").exists()


def test_package_validation_checks_movie_before_install(tmp_path):
    from arcade.package_store import unpack
    destination = tmp_path / "cache"
    bundle = unpack(package_bytes(), destination)
    assert bundle.file("main/movie.swf")[0].read_bytes() == b"game"


def test_importer_lists_every_archived_game_with_its_own_entry_and_rates(tmp_path):
    archive = tmp_path / "archive"
    (archive / "files").mkdir(parents=True)
    player = tmp_path / "player"
    player.mkdir()
    (player / "ruffle.js").write_text("player")
    key = tmp_path / "wire-key"
    key.write_text("test-package-key")
    rows = []
    def add(name, body, kind):
        digest = hashlib.sha256(body).hexdigest()
        (archive / "files" / digest).write_bytes(body)
        rows.append({"key": name, "status": 200, "file": digest, "contentType": kind})
    for page, movie in [("sprint", "Sprint/s.swf"), ("marathon", "Marathon/m.swf"), ("battle2p", "Battle2P/b.swf")]:
        add(f"private.test/games/{page}", (f'embedSWF("https://private.test/data/{movie}?version=0", "game");'
                                           f'function js_ShowResults{page}() {{}}').encode(), "text/html")
        add(f"private.test/data/{movie}", b"FWS\x0a\0\0\0\0" + b"https://calls.test/api?x " + movie.encode(),
            "application/x-shockwave-flash")
    add("opponents.test/battle/0.xml", b"unused opponent", "text/xml")
    (archive / "index.jsonl").write_text("\n".join(json.dumps(row) for row in rows))
    overrides = tmp_path / "overrides"
    corrected = overrides / "private.test/data/Marathon/m.swf"
    corrected.parent.mkdir(parents=True)
    corrected.write_bytes(b"timing corrected marathon")
    destination = tmp_path / "package"
    subprocess.run([sys.executable, str(Path(__file__).resolve().parents[4] / "scripts/import-arcade-package.py"),
                    str(archive), str(destination), "--wire-key-file", str(key), "--ruffle", str(player),
                    "--overrides", str(overrides)], check=True, capture_output=True, timeout=20)
    manifest = json.loads((destination / "manifest.json").read_text())
    assert manifest["version"] == 3
    assert list(manifest["games"]) == ["sprint", "marathon", "battle"]
    games = manifest["games"]
    assert games["battle"]["entry"] == "main/data/Battle2P/b.swf"
    assert games["marathon"]["frame_rates"] == [0, 60, 100, 144, 240]
    assert games["sprint"]["frame_rates"] == [0]
    assert games["battle"]["callbacks"] == {"js_ShowResultsbattle2p": "result"}
    # Opponent recordings stay out of the package.
    assert len(manifest["assets"]) == 3
    # Movies that call a built-in API host get that host routed to the game API.
    assert manifest["api_hosts"] == ["calls.test"]
    from arcade.package import Package
    assert Package(destination).game("marathon")["title"] == "Marathon"


def test_version_two_manifest_reads_as_sprint_and_bad_game_entries_are_rejected(tmp_path):
    from arcade.package_store import unpack
    legacy = unpack(package_bytes(), tmp_path / "legacy")
    assert list(legacy.games) == ["sprint"]
    assert legacy.game("sprint")["frame_rates"] == [0, 60]
    many = unpack(package_bytes(games=["sprint", "marathon", "battle"]), tmp_path / "many")
    assert [game for game in many.games] == ["sprint", "marathon", "battle"]
    with pytest.raises(ValueError, match="Invalid game entry"):
        unpack(package_bytes(games=["Bad Id"]), tmp_path / "bad")
    with pytest.raises(ValueError, match="Invalid package manifest"):
        unpack(package_bytes(games=["sprint"], version="3.0"), tmp_path / "version")
    with pytest.raises(ValueError, match="API hosts"):
        unpack(package_bytes(games=["sprint"], api_hosts=["https://calls.test/api"]), tmp_path / "hosts")


def test_publish_cli_archives_a_directory_reproducibly(tmp_path):
    import importlib.util
    spec = importlib.util.spec_from_file_location("arcade_publish", Path(__file__).resolve().parents[4] / "scripts/arcade-publish.py")
    publish = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(publish)
    from arcade.package_store import unpack
    directory = tmp_path / "package"
    unpack(package_bytes(games=["sprint", "marathon"]), directory)
    first = publish.archive(directory)
    (directory / "manifest.json").touch()  # a newer mtime must not change the bytes
    assert publish.archive(directory) == first
    assert list(unpack(first, tmp_path / "again").games) == ["sprint", "marathon"]


def test_unknown_digests_leave_no_loading_lock_behind():
    from unittest.mock import MagicMock

    from arcade.package_store import PackageStore

    client = MagicMock()
    client.table.return_value.select.return_value.eq.return_value.limit.return_value.execute.return_value.data = []
    store = PackageStore(client)
    for n in range(50):
        assert store.version(f"{n:064x}") is None
    assert store.loading == {}


def test_failed_download_releases_the_digest():
    from unittest.mock import MagicMock

    from arcade.package_store import PackageStore

    client = MagicMock()
    store = PackageStore(client)
    store.active = "a" * 64
    client.storage.from_.return_value.download.side_effect = OSError("offline")
    with pytest.raises(OSError, match="offline"):
        store.version(store.active)
    assert store.loading == {}


@pytest.mark.parametrize("overrides, trusted, error", [
    ({}, True, None),
    ({"entry": "main/movie.swf"}, True, "separate"),
    ({"entry": "main/missing.swf"}, True, "Missing Blocks shell movie"),
    ({"products": {"99": "sprint"}}, True, "Invalid Blocks shell mode mapping"),
    ({}, False, "trusted package"),
])
def test_only_explicit_validated_shell_packages_launch_sibling_modes(tmp_path, overrides, trusted, error):
    from arcade.package_store import unpack
    shell = {"entry": "main/shell.swf", "products": {"1": "sprint", "2": "marathon", "3": "battle"}, **overrides}
    archive = package_bytes(games=["sprint", "marathon", "battle"], shell=shell, trusted=trusted)
    if error:
        with pytest.raises(ValueError, match=error):
            unpack(archive, tmp_path / "cache")
    else:
        bundle = unpack(archive, tmp_path / "cache")
        assert bundle.shell.entry == shell["entry"]
        assert bundle.shell.products == shell["products"]


def test_package_validates_raster_thumbnails_and_catalog_emits_versioned_thumb_url(tmp_path):
    import io
    import tarfile
    from types import SimpleNamespace
    from arcade.package_store import unpack
    from arcade.routes import catalog_games

    def build_with_thumb(content_type):
        swf = b"CWS\x0aGAME"
        img = b"\x89PNG\r\n\x1a\nFAKE"
        swf_d = hashlib.sha256(swf).hexdigest()
        img_d = hashlib.sha256(img).hexdigest()
        manifest = {
            "version": 3, "wire_key": "test-package-key", "origins": {},
            "games": {
                "strike-force-heroes-2": {
                    "title": "Strike Force Heroes 2", "entry": "classic/sfh2/game.swf",
                    "thumb": "classic/sfh2/thumb.png", "kind": "flash", "frame_rates": [0], "callbacks": {},
                },
            },
            "assets": {
                "classic/sfh2/game.swf": {"file": swf_d, "content_type": "application/x-shockwave-flash"},
                "classic/sfh2/thumb.png": {"file": img_d, "content_type": content_type},
            },
        }
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as tar:
            for name, body in [("manifest.json", json.dumps(manifest).encode()),
                               ("player/ruffle.js", b"player"), ("files/" + swf_d, swf), ("files/" + img_d, img)]:
                info = tarfile.TarInfo(name)
                info.size = len(body)
                tar.addfile(info, io.BytesIO(body))
        return buf.getvalue()

    bundle = unpack(build_with_thumb("image/png"), tmp_path / "ok")
    req = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace()))
    games = catalog_games(req, bundle, guests=True)
    assert games[0]["thumb_url"] == f"/arcade/v/{bundle.digest}/assets/classic/sfh2/thumb.png"

    with pytest.raises(ValueError, match="Invalid game thumbnail asset"):
        unpack(build_with_thumb("image/svg+xml"), tmp_path / "bad-svg")


def test_covers_reach_guests_for_launcher_games_and_web_bundles(tmp_path, monkeypatch):
    import io
    import tarfile
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from arcade import routes
    from arcade.package_store import unpack

    page, art = b"<!doctype html>", b"\xff\xd8\xffFAKE"
    page_d, art_d = (hashlib.sha256(body).hexdigest() for body in (page, art))

    def build(covers, content_type="image/jpeg"):
        manifest = {
            "version": 3, "wire_key": "test-package-key", "origins": {}, "covers": covers,
            "games": {"mw2": {"title": "Modern Warfare 3", "entry": "web/mw2/index.html", "kind": "web_bundle", "web_root": "web/mw2/",
                              "thumb": "thumbs/mw2.jpg", "frame_rates": [0], "callbacks": {}}},
            "assets": {"web/mw2/index.html": {"file": page_d, "content_type": "text/html"},
                       "thumbs/mw2.jpg": {"file": art_d, "content_type": "image/jpeg"},
                       "thumbs/bo1.jpg": {"file": art_d, "content_type": content_type}},
        }
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as tar:
            for name, body in [("manifest.json", json.dumps(manifest).encode()), ("player/ruffle.js", b"player"),
                               ("files/" + page_d, page), ("files/" + art_d, art)]:
                info = tarfile.TarInfo(name)
                info.size = len(body)
                tar.addfile(info, io.BytesIO(body))
        return buf.getvalue()

    bundle = unpack(build({"bo1": "thumbs/bo1.jpg"}), tmp_path / "ok")
    monkeypatch.setattr(routes, "local_package", lambda: bundle)
    app = FastAPI()
    app.include_router(routes.router, prefix="/arcade")
    catalog = TestClient(app).get("/arcade/guest/catalog").json()
    root = f"/arcade/v/{bundle.digest}/assets/thumbs/"
    assert catalog["covers"] == {"mw2": root + "mw2.jpg", "bo1": root + "bo1.jpg"}
    assert catalog["games"] == []

    for index, (covers, content_type) in enumerate([
        ({"bo1": "thumbs/missing.jpg"}, "image/jpeg"), ({"bo1": "thumbs/bo1.jpg"}, "image/svg+xml"),
        ({"../bo1": "thumbs/bo1.jpg"}, "image/jpeg"), ({"bo1": ["thumbs/bo1.jpg"]}, "image/jpeg"),
        (["bo1"], "image/jpeg"),
    ]):
        with pytest.raises(ValueError, match="Invalid game cover"):
            unpack(build(covers, content_type), tmp_path / f"bad-{index}")


def test_active_digest_refresh_never_blocks_loaded_version_and_survives_db_failure():
    import threading
    from unittest.mock import MagicMock

    from arcade.package_store import PackageStore

    raw = package_bytes(games=["sprint"])
    digest = hashlib.sha256(raw).hexdigest()
    started = threading.Event()
    release = threading.Event()

    class SlowFailingQuery:
        def select(self, *_):
            return self

        def eq(self, *_):
            return self

        def limit(self, *_):
            return self

        def execute(self):
            started.set()
            release.wait(timeout=5)
            raise RuntimeError("supabase stalled")

    client = MagicMock()
    client.table.return_value = SlowFailingQuery()
    pkg_store = PackageStore(client)
    bundle = pkg_store.prepare(raw)
    pkg_store.keep(bundle)
    pkg_store.active = digest
    pkg_store.checked_at = 0.0  # force stale refresh

    # Stale-while-revalidate returns last-known active digest immediately and refreshes in background.
    assert pkg_store.active_digest() == digest
    assert started.wait(timeout=2)
    # While DB refresh is in flight, loaded versions still serve without waiting on the DB.
    assert pkg_store.version(digest) is bundle
    release.set()
    # After background failure, active digest remains intact.
    assert pkg_store.active_digest() == digest


def with_files(content, extra):
    """The same package with more files in it."""
    import io
    import tarfile
    out = io.BytesIO()
    with tarfile.open(fileobj=io.BytesIO(content), mode="r:gz") as old, tarfile.open(fileobj=out, mode="w:gz") as new:
        for member in old.getmembers():
            new.addfile(member, old.extractfile(member) if member.isfile() else None)
        for name, data in extra.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            new.addfile(info, io.BytesIO(data))
    return out.getvalue()


def compressed(suffix, data):
    import compression
    made = {".gz": compression.compress_gzip, ".zst": compression.compress_zstd, ".br": compression.compress_brotli}[suffix](data)
    if made is None:
        pytest.skip(f"no codec for {suffix} here")
    return made


@pytest.mark.parametrize("suffix", [".gz", ".zst", ".br"])
def test_a_package_may_bring_its_own_compressed_copies(tmp_path, suffix):
    from arcade.package_store import unpack
    movie = b"compressible movie " * 200_000
    name = f"files/{hashlib.sha256(movie).hexdigest()}{suffix}"
    copy = compressed(suffix, movie)
    unpack(with_files(package_bytes(movie=movie), {name: copy}), tmp_path / "good")
    assert (tmp_path / "good" / name).read_bytes() == copy

    false = {
        "other bytes": compressed(suffix, b"X" + movie[1:]), "longer": compressed(suffix, movie + b"X"), "shorter": compressed(suffix, movie[:-1]),
        "cut off": copy[:-5], "not compressed": movie, "empty": b"", "extra data": copy + b"trailing",
    }
    for case, data in false.items():
        bundle = unpack(with_files(package_bytes(movie=movie), {name: data}), tmp_path / case)
        assert not (tmp_path / case / name).exists(), case
        assert bundle.file("main/movie.swf")[0].read_bytes() == movie


def test_a_false_copy_of_the_player_or_of_nothing_is_dropped(tmp_path):
    from arcade.package_store import unpack
    evil = compressed(".gz", b"alert(1)")
    unpack(with_files(package_bytes(), {"player/ruffle.js.gz": evil, "player/ghost.js.gz": evil, "files/ghost.gz": evil, "player/ruffle.js.gz.gz": evil}), tmp_path)
    assert not list(tmp_path.rglob("*.gz"))


@pytest.mark.parametrize("suffix", [".gz", ".zst", ".br"])
def test_a_copy_that_would_fill_the_memory_is_dropped_early(tmp_path, suffix):
    import tracemalloc
    from arcade.package_store import unpack
    bomb = compressed(suffix, bytes(200 * 1024 * 1024))
    content = with_files(package_bytes(movie=b"\0" * 10), {f"files/{hashlib.sha256(bytes(10)).hexdigest()}{suffix}": bomb})
    tracemalloc.start()
    try:
        unpack(content, tmp_path)
        assert tracemalloc.get_traced_memory()[1] < 40 * 1024 * 1024
    finally:
        tracemalloc.stop()
    assert not list(tmp_path.rglob(f"*{suffix}"))
