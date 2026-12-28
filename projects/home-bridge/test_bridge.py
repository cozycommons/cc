from contextlib import redirect_stderr, redirect_stdout
import io
import json
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import Mock, patch
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request
from uuid import uuid4

import bridge

LAMP = "light.living_lamp"
COOKING = "switch.kitchen_cooking"
SECRET = "cch_" + "s" * 38


def command(entity=LAMP, state="on", **kwargs):
    return {"id": str(uuid4()), "entity_ids": [entity], "state": state, **kwargs}


def received():
    return time.time(), time.monotonic()


class ExecutionTests(unittest.TestCase):
    def test_local_rules_override_cloud(self):
        apartment = bridge.Apartment()
        for entity in ("light.foreign", COOKING, "sensor.temperature", "lock.front", "script.all"):
            self.assertEqual(apartment.execute(command(entity), received()), {entity: "refused"})
        self.assertEqual(apartment.execute(command(COOKING, "off"), received()), {COOKING: "off"})
        self.assertEqual(apartment.execute(command(COOKING), received()), {COOKING: "refused"})
        self.assertEqual(apartment.devices[COOKING]["state"], "off")
        for args in ({"brightness_pct": True}, {"brightness_pct": 101}, {"state": "toggle"},
                     {"state": "off", "brightness_pct": 10}, {"service": "turn_on"}, {"url": "bad"}):
            self.assertEqual(apartment.execute(command(**args), received()), {LAMP: "refused"})

    def test_service_mapping_and_readback(self):
        ha = Mock()
        config = {e: {"control": "on_off"} for e in (LAMP, "switch.test", "cover.door")}
        apartment = bridge.Apartment(ha, config)
        for entity, domain in ((LAMP, "light"), ("switch.test", "switch")):
            for state in ("on", "off"):
                ha.reset_mock()
                extra = {"brightness_pct": 24} if state == "on" and entity == LAMP else {}
                ha.request.return_value = {"state": state, "attributes": extra}
                self.assertEqual(apartment.execute(command(entity, state, **extra), received()), {entity: state})
                self.assertEqual(ha.request.call_count, 2)
                self.assertEqual(ha.request.call_args_list[0].args,
                                 (f"/api/services/{domain}/turn_{state}", {"entity_id": entity, **extra}))
                ha.request.assert_called_with("/api/states/" + entity)
        ha.reset_mock()
        for cmd in (command("cover.door"), command("switch.test", brightness_pct=50),
                    command("switch.test", state="unlock"), command("light.not_listed")):
            self.assertEqual(list(apartment.execute(cmd, received()).values()), ["refused"])
        ha.request.assert_not_called()

    def test_brightness_requires_successful_service_and_matching_readback(self):
        ha = Mock()
        apartment = bridge.Apartment(ha, {LAMP: {"control": "on_off"}})
        for post, attrs, expected in (
            (bridge.Unavailable(), {"brightness_pct": 30}, "error"),
            ([], {"brightness": 204}, "error"),
            ([], {}, "error"),
            ([], {"brightness_pct": 32}, "error"),
            ([], {"brightness_pct": 31.1}, "error"),
            ([], {"brightness_pct": 30.5}, "on"),
            ([], {"brightness_pct": 29}, "on"),
            ([], {"brightness_pct": 31}, "on"),
            ([], {"brightness": 77}, "on"),
        ):
            with self.subTest(post=post, attrs=attrs):
                ha.request.side_effect = [post, {"state": "on", "attributes": attrs}]
                self.assertEqual(apartment.execute(command(brightness_pct=30), received()), {LAMP: expected})
                ha.request.assert_called_with("/api/states/" + LAMP)

    def test_timeout_reads_once_without_retry(self):
        ha = Mock()
        apartment = bridge.Apartment(ha, {LAMP: {"control": "on_off"}})
        for read, expected in (({"state": "off"}, "off"), (bridge.Unavailable(), "unreachable")):
            ha.reset_mock()
            ha.request.side_effect = [bridge.Unavailable(), read]
            self.assertEqual(apartment.execute(command(), received()), {LAMP: expected})
            self.assertEqual(ha.request.call_count, 2)
            ha.request.assert_called_with("/api/states/" + LAMP)

    def test_stale_or_clock_jump(self):
        ha = Mock()
        apartment = bridge.Apartment(ha, {LAMP: {"control": "on_off"}})
        wall, mono = received()
        for stamp in ((wall-11, mono), (wall+1, mono), (wall, mono-11), (wall-2, mono-4)):
            self.assertEqual(apartment.execute(command(), stamp), {LAMP: "refused"})
        ha.request.assert_not_called()
        mock = bridge.Apartment()
        with patch.object(bridge.time, "time", side_effect=[wall+2, wall+1]):
            batch = command(state="off")
            batch["entity_ids"].append(COOKING)
            self.assertEqual(mock.execute(batch, (wall, mono)), {LAMP: "off", COOKING: "refused"})

    def test_live_snapshot_limits_ha_text(self):
        ha = Mock()
        ha.request.return_value = [
            {"entity_id": LAMP, "attributes": {"friendly_name": SECRET, "brightness": 51,
                                              "control": "on_off"}, "state": "on"},
            {"entity_id": "sensor.office", "state": SECRET}, {"entity_id": "lock.front"},
            {"entity_id": "switch.foreign", "state": "off"},
        ]
        config = bridge.starter(ha.request.return_value)
        self.assertEqual(set(config), {LAMP, "sensor.office", "switch.foreign"})
        self.assertTrue(all(c["control"] == "none" for c in config.values()))
        self.assertTrue(all(c["room"] == "unassigned" for c in config.values()))
        del config["switch.foreign"]
        config[LAMP].update(name="Desk", room="office")
        snapshot = bridge.Apartment(ha, config).snapshot()
        self.assertEqual(snapshot["source_mode"], "live")
        self.assertNotIn(SECRET, str(snapshot))
        self.assertNotIn("foreign", str(snapshot))
        lamp = snapshot["devices"][0]
        self.assertEqual((lamp["name"], lamp["room"]), ("Desk", "office"))
        self.assertEqual(lamp["attributes"], {"control": "none", "brightness_pct": 20})

    def test_sync_discards_only_permanently_rejected_results(self):
        for code in (413, 422, 429, 503):
            with self.subTest(code=code):
                cloud = bridge.Client("https://example.test", SECRET)
                runner = bridge.Bridge(cloud, bridge.Apartment())
                results = [{"id": str(uuid4()), "outcomes": {LAMP: "on"}}]
                runner.results = results.copy()
                error = HTTPError(cloud.url, code, SECRET, {}, io.BytesIO())
                with patch.object(cloud.opener, "open", side_effect=[error, io.BytesIO(b'{"commands":[]}')]) as send:
                    with self.assertRaises(bridge.Unavailable):
                        runner.sync()
                    runner.sync()
                    sent = json.loads(send.call_args.args[0].data)
                    self.assertEqual(sent["results"], [] if code in (413, 422) else results)
                    self.assertEqual(runner.results, [])

    def test_loop_reports_then_processes_new_claims(self):
        calls = []
        first, second = command(brightness_pct=15), command(COOKING, "off")
        batches = iter([[first], [second], [], []])

        def request(path, body):
            calls.append((path, json.loads(json.dumps(body))))
            if path.endswith("sync"):
                return {"commands": next(batches)}

        runner = bridge.Bridge(Mock(request=request), bridge.Apartment())
        with redirect_stdout(io.StringIO()):
            runner.tick()
            runner.tick()
        sync, ingest = "/smart-home/bridge/sync", "/smart-home/ingest"
        self.assertEqual([path for path, _ in calls], [sync, ingest, sync, ingest, sync, sync])
        self.assertEqual(calls[0][1], {"mode": "simulated", "results": []})
        devices = calls[1][1]["devices"]
        self.assertEqual(len(devices), 8)
        self.assertTrue(all(d["hardware_status"] == "simulated" for d in devices))
        self.assertEqual(devices[0]["attributes"]["brightness_pct"], 15)
        self.assertEqual(calls[2][1]["results"], [{"id": first["id"], "outcomes": {LAMP: "on"}}])
        self.assertEqual(calls[4][1]["results"], [{"id": second["id"], "outcomes": {COOKING: "off"}}])


class SecurityTests(unittest.TestCase):
    def test_no_implicit_mode_or_token_flags(self):
        for argv in ([], ["mock", "--token", SECRET], ["ha", "--ha-token", SECRET]):
            with redirect_stderr(io.StringIO()) as errors, self.assertRaises(SystemExit):
                bridge.main(argv)
            self.assertNotIn(SECRET, errors.getvalue())

    def test_origins(self):
        for bad in ("http://example.com", "http://127.0.0.1.example.com", "http://127.0.0.1@evil",
                    "https://user:pwd@example.org", "https://example.org/path"):
            with self.assertRaises(ValueError):
                bridge.Client(bad, SECRET)
        for bad in ("https://8.8.8.8", "http://169.254.169.254", "http://[fe80::1]",
                    "http://10.1.1.1@evil", "http://localhost?bad", "http://localhost#",
                    "http://172.32.0.1", "http://192.168.0.2/other", "http://100.64.0.1",
                    "http://localhost.example.org", "http://2130706433"):
            with self.assertRaises(ValueError):
                bridge.Client(bad, SECRET, ha=True)
        for good in ("http://127.0.0.1", "http://localhost:8123", "http://[::1]:8123"):
            self.assertEqual(bridge.origin(good), good)
            self.assertEqual(bridge.origin(good, ha=True), good)
        for good in ("http://10.0.0.5", "https://192.168.1.100:8123", "http://172.31.1.1"):
            self.assertEqual(bridge.origin(good, ha=True), good)

    def test_redirect_proxy_and_body_bounds(self):
        with patch.dict(os.environ, {"HTTPS_PROXY": "http://example.invalid"}):
            client = bridge.Client("https://example.test", SECRET)
        self.assertFalse(any(isinstance(h, ProxyHandler) and h.proxies for h in client.opener.handlers))
        handler = next(h for h in client.opener.handlers if isinstance(h, bridge.NoRedirect))
        self.assertIsNone(handler.redirect_request(Request(client.url), None, 302, "", {}, "https://other.test"))
        with patch.object(client.opener, "open", return_value=io.BytesIO(b" " * bridge.MAX_BYTES + b"{}")) as send:
            with self.assertRaises(bridge.Unavailable):
                client.request("/test")
            req = send.call_args.args[0]
            self.assertNotIn("Authorization", req.headers)
            self.assertEqual(req.unredirected_hdrs["Authorization"], "Bearer " + SECRET)

    def test_token_header_follows_the_address_unless_chosen(self):
        app, legacy = "https://smart-home.cozycommons.dev", "https://api.cozycommons.dev"
        for url, choice, expected in (
            (legacy, None, "Authorization"), (legacy, "", "Authorization"), ("http://localhost:8787", None, "Authorization"),
            ("https://smart-home.cozycommons.dev.example.org", None, "Authorization"),
            (app, None, bridge.BRIDGE_HEADER), (app + "/", None, bridge.BRIDGE_HEADER),
            ("https://SMART-HOME.cozycommons.dev", None, bridge.BRIDGE_HEADER),
            ("http://localhost:8787", "x-cozy-bridge-token", bridge.BRIDGE_HEADER), (legacy, "Authorization", "Authorization"),
            (app, bridge.BRIDGE_HEADER, bridge.BRIDGE_HEADER), ("http://localhost:8787", "Authorization", "Authorization"),
        ):
            with self.subTest(url=url, choice=choice):
                self.assertEqual(bridge.token_header(url, choice), expected)
        with self.assertRaises(bridge.ConfigError) as error:
            bridge.token_header(app, SECRET)
        self.assertNotIn(SECRET, str(error.exception))

    def test_each_target_gets_the_token_in_one_header(self):
        for header, path, name, value in (
            ("Authorization", "/smart-home/ingest", "Authorization", "Bearer " + SECRET),
            (bridge.BRIDGE_HEADER, "/api/smart-home/ingest", "X-cozy-bridge-token", SECRET),
        ):
            with self.subTest(header=header):
                client = bridge.Client("https://example.test", SECRET, header=header)
                with patch.object(client.opener, "open", return_value=io.BytesIO(b"{}")) as send:
                    client.request("/smart-home/ingest", {})
                request = send.call_args.args[0]
                self.assertEqual(request.full_url, "https://example.test" + path)
                self.assertEqual(request.unredirected_hdrs, {name: value})
                self.assertNotIn(SECRET, str(request.headers))

    def test_run_selects_the_header_and_never_changes_home_assistant(self):
        app = "https://smart-home.cozycommons.dev"
        for argv, env, header, path in (
            (["mock"], {}, "Authorization", "https://api.cozycommons.dev/smart-home/"),
            (["mock"], {"COZY_API_URL": app}, "X-cozy-bridge-token", app + "/api/smart-home/"),
            (["mock", "--header", "X-Cozy-Bridge-Token"], {"COZY_API_URL": "http://localhost:8787"},
             "X-cozy-bridge-token", "http://localhost:8787/api/smart-home/"),
            (["mock", "--header", "Authorization"],
             {"COZY_API_URL": "http://localhost:8787", "COZY_BRIDGE_HEADER": bridge.BRIDGE_HEADER},
             "Authorization", "http://localhost:8787/smart-home/"),
        ):
            error = HTTPError(app, 401, "", {}, io.BytesIO())
            with self.subTest(argv=argv, env=env), \
                    patch.dict(os.environ, {"COZY_HOME_TOKEN": SECRET, **env}, clear=True), \
                    patch("urllib.request.OpenerDirector.open", side_effect=error) as send, \
                    redirect_stderr(io.StringIO()), redirect_stdout(io.StringIO()):
                self.assertEqual(bridge.main(argv), 1)
                request = send.call_args.args[0]
                self.assertTrue(request.full_url.startswith(path), request.full_url)
                self.assertEqual(list(request.unredirected_hdrs), [header])
        with patch.dict(os.environ, {"HA_URL": "http://localhost:8123", "HA_TOKEN": SECRET,
                                     "COZY_BRIDGE_HEADER": bridge.BRIDGE_HEADER}, clear=True), \
                patch("urllib.request.OpenerDirector.open", return_value=io.BytesIO(b"[]")) as send, \
                redirect_stdout(io.StringIO()):
            self.assertEqual(bridge.main(["ha", "--list"]), 0)
        request = send.call_args.args[0]
        self.assertEqual(request.full_url, "http://localhost:8123/api/states")
        self.assertEqual(request.unredirected_hdrs, {"Authorization": "Bearer " + SECRET})

    def test_bad_header_choices_stop_before_sending(self):
        with patch("urllib.request.OpenerDirector.open") as send, redirect_stderr(io.StringIO()) as errors:
            with self.assertRaises(SystemExit):
                bridge.main(["mock", "--header", SECRET])
            with patch.dict(os.environ, {"COZY_HOME_TOKEN": SECRET, "COZY_BRIDGE_HEADER": SECRET}, clear=True):
                self.assertEqual(bridge.main(["mock"]), 1)
        send.assert_not_called()
        self.assertNotIn(SECRET, errors.getvalue())

    def test_headers_the_address_cannot_accept_stop_before_sending(self):
        app, legacy = "https://smart-home.cozycommons.dev", "https://api.cozycommons.dev"
        for url, header, required in (
            (app, "Authorization", bridge.BRIDGE_HEADER), ("https://SMART-HOME.cozycommons.dev/", "authorization", bridge.BRIDGE_HEADER),
            (legacy, bridge.BRIDGE_HEADER, "Authorization"),
        ):
            for argv, env in ((["mock"], {"COZY_BRIDGE_HEADER": header}),
                              (["mock", "--header", {"authorization": "Authorization"}.get(header, header)], {})):
                with self.subTest(url=url, argv=argv), \
                        patch.dict(os.environ, {"COZY_HOME_TOKEN": SECRET, "COZY_API_URL": url, **env}, clear=True), \
                        patch("urllib.request.OpenerDirector.open") as send, redirect_stderr(io.StringIO()) as errors:
                    self.assertEqual(bridge.main(argv), 1)
                    self.assertIn(f"only accepts the token in {required}", errors.getvalue())
                    self.assertNotIn(SECRET, errors.getvalue())
                    send.assert_not_called()

    def test_poll_interval_is_bounded_and_follows_the_address(self):
        app, legacy = "https://smart-home.cozycommons.dev", "https://api.cozycommons.dev"
        for url, choice, expected in (
            (legacy, None, 3), (legacy, "", 3), ("http://localhost:8787", None, 3), (app, None, 5),
            (app, "3", 3), (app, "0", 3), (app, "-5", 3), (legacy, "2.9", 3), (legacy, "7.5", 7.5), (legacy, "60", 60), (app, "3600", 60),
        ):
            with self.subTest(url=url, choice=choice):
                self.assertEqual(bridge.poll_interval(url, choice), expected)
        for bad in ("soon", "nan", "inf", "-inf", SECRET):
            with self.subTest(bad=bad), self.assertRaises(bridge.ConfigError) as error:
                bridge.poll_interval(app, bad)
            self.assertNotIn(SECRET, str(error.exception))

    def test_run_waits_for_the_chosen_interval(self):
        app = "https://smart-home.cozycommons.dev"
        for argv, env, expected in (
            (["mock"], {}, 3), (["mock"], {"COZY_API_URL": app}, 5), (["mock"], {"COZY_BRIDGE_INTERVAL": "20"}, 20),
            (["mock", "--interval", "10"], {"COZY_BRIDGE_INTERVAL": "20"}, 10), (["mock", "--interval", "999"], {}, 60),
        ):
            with self.subTest(argv=argv, env=env), \
                    patch.dict(os.environ, {"COZY_HOME_TOKEN": SECRET, **env}, clear=True), \
                    patch.object(bridge.Bridge, "tick"), \
                    patch.object(bridge.time, "sleep", side_effect=KeyboardInterrupt) as sleep, \
                    redirect_stdout(io.StringIO()):
                self.assertEqual(bridge.main(argv), 0)
                sleep.assert_called_once_with(expected)

    def test_cloud_requests_wait_longer_than_home_assistant_requests(self):
        for ha, seconds in ((False, 6), (True, 3)):
            client = bridge.Client("http://localhost", SECRET, ha=ha)
            with patch.object(client.opener, "open", return_value=io.BytesIO(b"{}")) as send:
                client.request("/test")
            self.assertEqual(send.call_args.kwargs["timeout"], seconds)

    def test_missing_ha_never_simulates(self):
        for env in ({}, {"HA_URL": "http://localhost"}, {"HA_TOKEN": SECRET},
                    {"HA_URL": "http://localhost", "HA_TOKEN": SECRET}):
            with patch.dict(os.environ, env, clear=True), patch.object(bridge, "mock_devices") as mock, \
                    redirect_stderr(io.StringIO()) as errors, tempfile.TemporaryDirectory() as directory:
                self.assertNotEqual(bridge.main(["ha", "--config", str(Path(directory) / "missing")]), 0)
                self.assertNotIn(SECRET, errors.getvalue())
                mock.assert_not_called()

    def test_revocation_stops_without_logging_secrets(self):
        error = HTTPError("https://example.org", 401, SECRET, {}, io.BytesIO(SECRET.encode()))
        with patch.dict(os.environ, {"COZY_HOME_TOKEN": SECRET}, clear=True), \
                patch("urllib.request.OpenerDirector.open", side_effect=error) as send, \
                redirect_stderr(io.StringIO()) as errors, redirect_stdout(io.StringIO()) as logs:
            self.assertEqual(bridge.main(["mock"]), 1)
            self.assertEqual(send.call_count, 1)
            self.assertNotIn(SECRET, errors.getvalue() + logs.getvalue())

    def test_token_environment_precedence(self):
        with patch.dict(os.environ, {"COZY_HOME_INGEST_TOKEN": SECRET}, clear=True):
            self.assertEqual(bridge.home_token(), SECRET)
            os.environ["COZY_HOME_TOKEN"] = SECRET + "x"
            self.assertEqual(bridge.home_token(), SECRET + "x")

    def test_actionable_config_errors_do_not_echo_input(self):
        canary = "canary-config-marker"
        with tempfile.TemporaryDirectory() as directory, \
                patch.dict(os.environ, {"HA_URL": "http://localhost", "HA_TOKEN": SECRET}, clear=True):
            path = Path(directory) / canary
            for content, message in (
                (None, "ha --list"),
                ("{" + canary, "Invalid JSON"),
                (json.dumps({f"light.lamp{i}": canary for i in range(121)}), "120 devices"),
                (json.dumps({canary: {"control": canary}}), "Invalid device entry 1"),
            ):
                with self.subTest(message=message), redirect_stderr(io.StringIO()) as errors:
                    if content:
                        path.write_text(content, encoding="utf-8")
                    self.assertEqual(bridge.main(["ha", "--config", str(path)]), 1)
                    self.assertIn(message, errors.getvalue())
                    self.assertNotIn(canary, errors.getvalue())
                    self.assertNotIn(SECRET, errors.getvalue())

    def test_config_encodings_and_device_limit(self):
        devices = bridge.starter([{"entity_id": f"light.desk{i}"} for i in range(120)])
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "config.json"
            for encoding in ("utf-8-sig", "utf-16"):
                with self.subTest(encoding=encoding):
                    path.write_bytes(json.dumps(devices).encode(encoding))
                    self.assertEqual(bridge.load_config(path), devices)

    def test_prompt_and_config(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(bridge, "CONFIG", Path(directory)), \
                patch.dict(os.environ, {}, clear=True), patch.object(bridge.sys.stdin, "isatty", return_value=True), \
                patch.object(bridge.getpass, "getpass", return_value=SECRET) as prompt:
            self.assertEqual(bridge.home_token(), SECRET)
            path = Path(directory) / "home-bridge-token"
            if os.name == "posix":
                self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            else:
                self.assertFalse(path.exists())
            self.assertEqual(bridge.home_token(), SECRET)
            self.assertEqual(prompt.call_count, 1 if os.name == "posix" else 2)
            config = Path(directory) / "config.json"
            config.write_text(json.dumps(bridge.starter([{"entity_id": LAMP}])), encoding="utf-8")
            self.assertEqual(bridge.load_config(config)[LAMP]["control"], "none")
            config.write_text('{"script.all":{"control":"on_off","name":"All","room":"den"}}', encoding="utf-8")
            with self.assertRaises(ValueError):
                bridge.load_config(config)


if __name__ == "__main__":
    unittest.main()
