import json
import socket
import tempfile
import threading
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import tape_local


class TapeLocalListenerTest(unittest.TestCase):
    def test_queues_a_replay_asset_burst_before_the_first_accept(self) -> None:
        with (
            tempfile.TemporaryDirectory() as folder,
            tape_local.TapeLocalServer(("127.0.0.1", 0), tape_local.make_handler(Path(folder))) as server,
            ExitStack() as pending,
        ):
            for _ in range(15):
                pending.enter_context(socket.create_connection(server.server_address, timeout=2))


class TapeLocalNodeTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.data = Path(self.tmp.name)
        (self.data / "viewer-rounds").mkdir(parents=True)
        (self.data / "geometry" / "csgo" / "models" / "weapons").mkdir(parents=True)
        (self.data / "geometry" / "csgo" / "radar").mkdir(parents=True)
        (self.data / "geometry" / "cs2").mkdir(parents=True)

        (self.data / "viewer-rounds" / "highrise_r1.json").write_text(
            json.dumps(
                {
                    "game": "csgo",
                    "map": "de_highrise",
                    "round": 0,
                    "title": "Highrise pistol",
                    "roundInfo": {"scoreBefore": [0, 0]},
                    "kills": [{"t": 12.4}],
                }
            ),
            encoding="utf-8",
        )
        (self.data / "geometry" / "csgo" / "de_highrise.glb").write_bytes(b"glTF-csgo")
        (self.data / "geometry" / "cs2" / "de_mirage.glb").write_bytes(b"glTF-cs2")
        (self.data / "geometry" / "csgo" / "models" / "manifest.json").write_text(
            json.dumps({"version": 1, "players": {}, "arms": {}, "weapons": {}, "props": {}}),
            encoding="utf-8",
        )
        (self.data / "geometry" / "csgo" / "models" / "weapons" / "ak47.glb").write_bytes(b"glTF-ak")
        (self.data / "geometry" / "csgo" / "radar" / "de_highrise.radar.json").write_text(
            json.dumps({"size": 1024, "scale": 5.0, "levels": [{"url": "/api/csgo-radar/de_highrise/upper"}]}),
            encoding="utf-8",
        )
        (self.data / "geometry" / "csgo" / "radar" / "de_highrise_upper.webp").write_bytes(b"WEBP")

        self.server = tape_local.TapeLocalServer(
            ("127.0.0.1", 0),
            tape_local.make_handler(self.data, extra_hosts=("node.tail1234.ts.net",)),
        )
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        self.tmp.cleanup()

    def _get(self, path: str, origin: str = "https://cozycommons.dev"):
        req = Request(f"http://127.0.0.1:{self.port}{path}", headers={"Origin": origin})
        return urlopen(req)

    def test_viewer_uses_the_built_bundle_without_exposing_the_app(self):
        viewer = self.data / "viewer"
        (viewer / "assets").mkdir(parents=True)
        (viewer / "index.html").write_bytes(b"film")
        (viewer / "assets" / "entry.js").write_bytes(b"start()")
        (viewer / "outside.js").write_bytes(b"private")
        with patch.object(tape_local, "VIEWER", viewer):
            with self._get("/watch3d?game=csgo&replay=highrise_r1&embed=1") as res:
                self.assertEqual(res.read(), b"film")
            with self._get("/viewer/assets/entry.js") as res:
                self.assertEqual(res.headers.get_content_type(), "text/javascript")
                self.assertEqual(res.read(), b"start()")
            for route in ("/viewer/assets/../outside.js", "/viewer/assets/%2e%2e/outside.js", "/api/accounts", "/api/replays"):
                with self.assertRaises(HTTPError) as err:
                    self._get(route)
                self.assertEqual(err.exception.code, 404)

    def test_health_and_cors_headers(self):
        with self._get("/api/health", origin="https://cozycommons.dev") as resp:
            self.assertEqual(resp.status, 200)
            self.assertEqual(resp.headers.get("Access-Control-Allow-Origin"), "https://cozycommons.dev")
            self.assertEqual(resp.headers.get("Access-Control-Allow-Private-Network"), "true")
            data = json.loads(resp.read().decode("utf-8"))
        self.assertTrue(data["ok"])
        self.assertEqual(data["rounds_count"], 1)
        self.assertEqual(data["maps"]["csgo"], ["de_highrise"])
        self.assertEqual(data["maps"]["cs2"], ["de_mirage"])
        self.assertTrue(data["has_csgo_models"])

    def test_untrusted_origin_receives_no_cors_allow_header(self) -> None:
        with self.assertRaises(HTTPError) as ctx:
            self._get("/api/health", origin="https://evil.example")
        self.assertEqual(ctx.exception.code, 403)
        self.assertIsNone(ctx.exception.headers.get("Access-Control-Allow-Origin"))

    def test_host_checked_without_origin_and_on_preflight(self) -> None:
        url = f"http://127.0.0.1:{self.port}/api/health"
        for method in ("GET", "OPTIONS"):
            for host in ("evil.example", "localhost.evil.example", "localhost:80@evil.example"):
                with self.assertRaises(HTTPError) as ctx:
                    urlopen(Request(url, headers={"Host": host}, method=method))
                self.assertEqual(ctx.exception.code, 403)
        with urlopen(Request(url, headers={"Host": "node.tail1234.ts.net:8765"})) as resp:
            self.assertEqual(resp.status, 200)

    def test_tailnet_origin_requires_explicit_opt_in(self) -> None:
        origin = "https://box.tail1234.ts.net"
        self.assertFalse(tape_local.is_allowed_origin(origin))
        self.assertFalse(tape_local.is_allowed_origin("https://other.cozycommons.dev"))
        self.assertTrue(tape_local.is_allowed_origin(origin, (origin,)))
        self.assertTrue(tape_local.is_allowed_origin("http://127.0.0.1:5173"))
        self.assertFalse(tape_local.is_allowed_origin("https://evil.example"))
        self.assertFalse(tape_local.is_allowed_origin("https://cozycommons.dev\r\nX-Injected: 1"))

    def test_rounds_maps_models_and_radar_served(self):
        with self._get("/api/viewer-rounds") as resp:
            listing = json.loads(resp.read().decode("utf-8"))
        self.assertEqual(len(listing["rounds"]), 1)
        self.assertEqual(listing["rounds"][0]["id"], "highrise_r1")

        with self._get("/api/viewer-rounds/highrise_r1") as resp:
            rec = json.loads(resp.read().decode("utf-8"))
        self.assertEqual(rec["map"], "de_highrise")

        with self._get("/api/csgo-maps/de_highrise") as resp:
            self.assertEqual(resp.read(), b"glTF-csgo")

        with self._get("/api/cs2-maps/de_mirage") as resp:
            self.assertEqual(resp.read(), b"glTF-cs2")

        places = self.data / "geometry" / "csgo" / "de_highrise.places.json"
        places.write_text(json.dumps({"places": [{"name": "office"}], "zones": [{"name": "A"}]}))
        with self._get("/api/csgo-places/de_highrise?zones=1") as resp:
            self.assertEqual(json.load(resp), {"places": [], "zones": [{"name": "A"}]})

        with self._get("/api/csgo-models/weapons/ak47.glb") as resp:
            self.assertEqual(resp.read(), b"glTF-ak")

        nested = self.data / "geometry/csgo/models/players/team"
        nested.mkdir(parents=True)
        (nested / "index.json").write_text('{"ready":true}', encoding="utf-8")
        with self._get("/api/csgo-models/players/team/index.json") as resp:
            self.assertEqual(json.load(resp), {"ready": True})

        with self._get("/api/csgo-radar/de_highrise/upper") as resp:
            self.assertEqual(resp.read(), b"WEBP")

    def test_traversal_and_unknown_routes_rejected(self):
        (self.data / "viewer-rounds" / "manifest.json").write_text(
            json.dumps({"rounds": [{"id": "highrise_r1"}]}),
            encoding="utf-8",
        )
        for bad in (
            "/api/viewer-rounds/manifest",
            "/api/viewer-rounds/../secret",
            "/api/csgo-models/../../etc/passwd",
            "/api/csgo-models/weapons//ak47.glb",
            "/api/csgo-models/weapons/./ak47.glb",
            "/api/csgo-maps/de_highrise.glb",
            "/api/unknown",
        ):
            with self.assertRaises(HTTPError) as ctx:
                self._get(bad)
            self.assertEqual(ctx.exception.code, 404)

    def test_non_loopback_handler_excludes_loopback_hosts(self):
        server = tape_local.TapeLocalServer(
            ("127.0.0.1", 0),
            tape_local.make_handler(
                self.data,
                extra_hosts=("node.tail1234.ts.net",),
                include_loopback=False,
            ),
        )
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            url = f"http://127.0.0.1:{port}/api/health"
            with self.assertRaises(HTTPError) as ctx:
                urlopen(Request(url, headers={"Host": f"127.0.0.1:{port}"}))
            self.assertEqual(ctx.exception.code, 403)
            with urlopen(Request(url, headers={"Host": "node.tail1234.ts.net:8765"})) as resp:
                self.assertEqual(resp.status, 200)
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)


if __name__ == "__main__":
    unittest.main()
