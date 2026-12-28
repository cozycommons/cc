from contextlib import redirect_stderr, redirect_stdout
from http.server import BaseHTTPRequestHandler, HTTPServer
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("cozy_env", Path(__file__).with_name("cozy-env.py"))
cozy_env = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cozy_env)

SECRET = "synthetic-secret=$value"


class Terminal(io.StringIO):
    def isatty(self):
        return True


class CozyEnvTests(unittest.TestCase):
    def setUp(self):
        test = self
        self.writes = []
        self.rows = [
            {"key": "OLD", "is_preview": False, "value": None},
            {"key": "PREVIEW_ONLY", "is_preview": True, "value": None},
        ]
        self.apps = [{"uuid": "a1", "name": "backend"}, {"uuid": "b2", "name": "frontend"}]
        self.write_status = 201

        class Handler(BaseHTTPRequestHandler):
            def reply(self, status, body):
                self.send_response(status)
                self.end_headers()
                self.wfile.write(json.dumps(body).encode())

            def do_GET(self):
                if self.headers["Authorization"] != "Bearer good":
                    self.reply(401, {})
                else:
                    self.reply(200, test.rows if self.path.endswith("/envs") else test.apps)

            def write(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                test.writes.append((self.command, self.path, body))
                self.reply(test.write_status, {"message": body["value"]})

            do_POST = do_PATCH = write

            def log_message(self, *args):
                pass

        server = HTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.token = Path(folder.name) / "cozy-env" / "token"
        self.log = []
        for name, value in (
            ("API", f"http://127.0.0.1:{server.server_port}"),
            ("TOKEN_PATH", self.token),
            ("record", self.log.append),
        ):
            patcher = patch.object(cozy_env, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def run_cli(self, *argv, stdin="", terminal=False, typed=None):
        if argv[0] != "login" and not self.token.exists():
            cozy_env.save_token("good")
        out = io.StringIO()
        source = (Terminal if terminal else io.StringIO)(stdin)
        with patch("sys.stdin", source), patch.object(cozy_env.getpass, "getpass", return_value=typed), \
                redirect_stdout(out), redirect_stderr(out):
            code = cozy_env.main(argv)
        self.assertNotIn(SECRET, out.getvalue() + "".join(self.log))
        return code, out.getvalue()

    def test_build_profile_previews_then_updates_metadata_only(self):
        app = {"base_directory": "/", "dockerfile_location": "/projects/commons/backend/Dockerfile",
               "watch_paths": "custom/**", "settings": {}}
        self.rows[0].update(is_buildtime=True, is_runtime=True)
        self.rows.append({"key": "VITE_API_URL", "is_buildtime": True})
        self.rows[1].update(is_buildtime=True)
        writes = []

        def api(token, method, path, body=None):
            if path == "/applications":
                return self.apps
            if method == "PATCH":
                writes.append((path, body))
                if path.endswith("/envs"):
                    self.rows[0].update(body)
                else:
                    app["settings"].update(body)
                    app["watch_paths"] = body["watch_paths"]
            return self.rows if path.endswith("/envs") else app

        with patch.object(cozy_env, "call", api):
            self.assertEqual(self.run_cli("configure-build", "backend")[0], 0)
            self.assertEqual(writes, [])
            self.assertEqual(self.run_cli("configure-build", "backend", "--apply")[0], 0)
        self.assertEqual(len(writes), 2)
        self.assertEqual(writes[0], ("/applications/a1/envs", {
            "key": "OLD", "is_preview": False, "is_buildtime": False,
        }))
        self.assertFalse(app["settings"]["include_source_commit_in_build"])
        self.assertFalse(app["settings"]["inject_build_args_to_dockerfile"])
        self.assertIn("custom/**", app["watch_paths"].splitlines())

    def test_unknown_build_context_fails_closed(self):
        with patch.object(cozy_env, "call", side_effect=[self.apps, {}]):
            self.assertEqual(self.run_cli("configure-build", "backend", "--apply")[0], 1)

    def test_configure_cleanup_previews_and_disables_forced_midnight_prune(self):
        servers = [{"uuid": "srv1", "name": "Production VPS"}]
        state = {
            "force_docker_cleanup": True,
            "docker_cleanup_threshold": 80,
            "delete_unused_volumes": False,
            "delete_unused_networks": False,
            "disable_application_image_retention": False,
        }
        writes = []

        def api(token, method, path, body=None):
            if path == "/servers":
                return servers
            if method == "PATCH":
                writes.append((path, body))
                state.update(body)
            return state

        with patch.object(cozy_env, "call", api):
            code, out = self.run_cli("configure-cleanup", "Production VPS")
            self.assertEqual(code, 0, out)
            self.assertEqual(writes, [])
            code, out = self.run_cli("configure-cleanup", "Production VPS", "--apply")
            self.assertEqual(code, 0, out)
        self.assertEqual(len(writes), 1)
        self.assertEqual(writes[0][0], "/servers/srv1/docker-cleanup")
        self.assertFalse(state["force_docker_cleanup"])
        self.assertEqual(state["docker_cleanup_threshold"], 80)

    def test_configure_limits_applies_compute_guardrails(self):
        self.apps.append({"uuid": "c3", "name": "Compute"})
        app = {
            "dockerfile_location": "/projects/commons/backend/compute/Dockerfile",
            "limits_memory": "0",
            "limits_cpus": "0",
            "settings": {"docker_images_to_keep": 2},
        }
        writes = []

        def api(token, method, path, body=None):
            if path == "/applications":
                return self.apps
            if method == "PATCH":
                writes.append((path, body))
                app["limits_memory"] = body.get("limits_memory", app["limits_memory"])
                app["limits_cpus"] = body.get("limits_cpus", app["limits_cpus"])
                app["settings"]["docker_images_to_keep"] = body["docker_images_to_keep"]
            return app

        with patch.object(cozy_env, "call", api):
            self.assertEqual(self.run_cli("configure-limits", "Compute")[0], 0)
            self.assertEqual(writes, [])
            self.assertEqual(self.run_cli("configure-limits", "Compute", "--apply")[0], 0)
        self.assertEqual(app["limits_memory"], "512m")
        self.assertEqual(app["limits_cpus"], "1")

    def test_configure_limits_uses_the_image_for_registry_apps(self):
        expected = {
            "commons-web": {"limits_memory": "256m", "limits_cpus": "1", "docker_images_to_keep": 2},
            "commons-compute": {"limits_memory": "512m", "limits_cpus": "1", "docker_images_to_keep": 2},
            "commons-crowdset": {"limits_memory": "2g", "limits_cpus": "2", "docker_images_to_keep": 2},
            "commons-backend": {"docker_images_to_keep": 2},
        }
        for image, limits in expected.items():
            with self.subTest(image=image):
                # A converted app can keep its old Dockerfile path. The image must win.
                app = {
                    "build_pack": "dockerimage",
                    "docker_registry_image_name": f"ghcr.io/cozycommons/{image}",
                    "dockerfile_location": "/projects/commons/backend/crowdset/Dockerfile",
                    "settings": {},
                }
                writes = []

                def api(token, method, path, body=None):
                    if path == "/applications":
                        return self.apps
                    if method == "PATCH":
                        writes.append((path, body))
                        app.update(body)
                        app["settings"].update(body)
                    return app

                with patch.object(cozy_env, "call", api):
                    self.assertEqual(self.run_cli("configure-limits", "backend")[0], 0)
                    self.assertEqual(writes, [])
                    self.assertEqual(self.run_cli("configure-limits", "backend", "--apply")[0], 0)
                self.assertEqual(writes, [("/applications/a1", limits)])

    def test_configure_limits_refuses_unknown_sources(self):
        dockerfile = "/projects/commons/backend/compute/Dockerfile"
        for app in (
            {"build_pack": "dockerimage", "docker_registry_image_name": "ghcr.io/cozycommons/other",
             "dockerfile_location": dockerfile},
            {"build_pack": "dockerimage", "dockerfile_location": dockerfile},
            {"build_pack": "dockerfile", "docker_registry_image_name": "ghcr.io/cozycommons/commons-web"},
        ):
            with self.subTest(app=app), patch.object(cozy_env, "call", side_effect=[self.apps, app]):
                self.assertEqual(self.run_cli("configure-limits", "backend", "--apply")[0], 1)

    def test_configure_registry_validates_ghcr_and_applies(self):
        app = {"build_pack": "dockerimage", "docker_registry_image_name": None, "docker_registry_image_tag": None}
        writes = []

        def api(token, method, path, body=None):
            if path == "/applications":
                return self.apps
            if method == "PATCH":
                writes.append((path, body))
                app.update(body)
            return app

        with patch.object(cozy_env, "call", api):
            self.assertEqual(self.run_cli("configure-registry", "backend", "--image", "docker.io/evil/img", "--tag", "main")[0], 1)
            self.assertEqual(self.run_cli("configure-registry", "backend", "--image", "ghcr.io/cozycommons/commons-backend", "--tag", "bad tag")[0], 1)
            self.assertEqual(self.run_cli("configure-registry", "backend", "--image", "ghcr.io/cozycommons/commons-backend", "--tag", "sha-123456789abc")[0], 0)
            self.assertEqual(writes, [])
            self.assertEqual(self.run_cli("configure-registry", "backend", "--image", "ghcr.io/cozycommons/commons-backend", "--tag", "sha-123456789abc", "--apply")[0], 0)
        self.assertEqual(app["docker_registry_image_name"], "ghcr.io/cozycommons/commons-backend")
        self.assertEqual(app["docker_registry_image_tag"], "sha-123456789abc")

    def test_create_dockerimage_and_cutover_domain(self):
        projects = [{"uuid": "p1", "name": "Cozy Commons"}]
        servers = [{"uuid": "s1", "name": "Production VPS"}]
        apps = [
            {"uuid": "old1", "name": "frontend", "build_pack": "dockerfile", "fqdn": "https://cozycommons.dev"},
            {"uuid": "new1", "name": "frontend-ghcr", "build_pack": "dockerimage", "fqdn": ""},
        ]
        writes = []

        def api(token, method, path, body=None):
            if path == "/projects":
                return projects
            if path == "/servers":
                return servers
            if path == "/applications":
                return apps
            if path == "/applications/old1" and method == "GET":
                return apps[0]
            if path == "/applications/new1" and method == "GET":
                return apps[1]
            if method == "POST" and path == "/applications/dockerimage":
                writes.append((method, path, body))
                return {"uuid": "new1"}
            if method == "PATCH":
                writes.append((method, path, body))
                return {}
            raise AssertionError(f"unexpected {method} {path}")

        with patch.object(cozy_env, "call", api):
            code, _ = self.run_cli(
                "create-dockerimage",
                "--project", "Cozy Commons",
                "--server", "Production VPS",
                "--name", "frontend-ghcr",
                "--image", "ghcr.io/cozycommons/commons-web",
                "--tag", "sha-711f9a9b27b8",
                "--apply",
            )
            self.assertEqual(code, 0)
            self.assertEqual(writes[0][0], "POST")
            self.assertEqual(writes[1][0], "PATCH")
            writes.clear()

            # Preview cutover makes no writes
            code, _ = self.run_cli("cutover-domain", "--old-app", "frontend", "--new-app", "frontend-ghcr")
            self.assertEqual((code, writes), (0, []))

            # Apply cutover archives old app and moves domain to new app
            code, _ = self.run_cli(
                "cutover-domain", "--old-app", "frontend", "--new-app", "frontend-ghcr", "--apply"
            )
            self.assertEqual(code, 0)
            self.assertEqual(writes[0], (
                "PATCH", "/applications/old1",
                {"name": "frontend-legacy-dockerfile", "domains": "", "is_auto_deploy_enabled": False},
            ))
            self.assertEqual(writes[1], (
                "PATCH", "/applications/new1",
                {
                    "name": "frontend",
                    "domains": "https://cozycommons.dev",
                    "redirect": "both",
                    "is_force_https_enabled": True,
                },
            ))

    def test_adds_a_runtime_only_setting(self):
        code, out = self.run_cli("set", "backend", "NEW", stdin=SECRET + "\n")
        self.assertEqual(code, 0, out)
        self.assertEqual(self.writes, [("POST", "/applications/a1/envs", {
            "key": "NEW", "value": SECRET, "is_preview": False, "is_literal": True,
            "is_runtime": True, "is_buildtime": False,
        })])
        self.assertEqual(self.log, ["action=added app=a1 key=NEW"])

    def test_preview_copy_does_not_count_as_existing(self):
        self.assertEqual(self.run_cli("set", "backend", "PREVIEW_ONLY", stdin=SECRET)[0], 0)
        self.assertEqual(self.writes[0][0], "POST")

    def test_replacing_needs_the_flag_and_keeps_other_options(self):
        self.assertEqual(self.run_cli("set", "backend", "OLD", stdin=SECRET)[0], 1)
        self.assertEqual(self.writes, [])
        self.assertEqual(self.run_cli("set", "backend", "OLD", "--replace", stdin=SECRET)[0], 0)
        self.assertEqual(self.writes, [("PATCH", "/applications/a1/envs", {"key": "OLD", "value": SECRET})])

    def test_replacing_in_a_terminal_asks_first(self):
        self.assertEqual(self.run_cli("set", "backend", "OLD", stdin="\n", terminal=True, typed=SECRET)[0], 1)
        self.assertEqual(self.writes, [])
        self.assertEqual(self.run_cli("set", "backend", "OLD", stdin="y\n", terminal=True, typed=SECRET)[0], 0)
        self.assertEqual(len(self.writes), 1)

    def test_bad_input_changes_nothing(self):
        self.apps.append({"uuid": "c3", "name": "frontend"})
        for app, key, value in (
            ("missing", "NEW", SECRET), ("frontend", "NEW", SECRET), ("backend", "BAD-KEY", SECRET),
            ("backend", "NEW", ""), ("backend", "NEW", " \n"), ("backend", "NEW", "one\ntwo"),
        ):
            with self.subTest(app=app, key=key, value=value):
                self.assertEqual(self.run_cli("set", app, key, stdin=value)[0], 1)
        self.assertEqual(self.writes, [])

    def test_refused_write_is_reported_and_not_logged(self):
        self.write_status = 422
        code, out = self.run_cli("set", "backend", "NEW", stdin=SECRET)
        self.assertEqual((code, self.log), (1, []))
        self.assertIn("422", out)

    def test_list_shows_live_names_only(self):
        self.assertEqual(self.run_cli("list", "backend"), (0, "OLD\n"))

    def test_login_saves_only_a_working_token_that_cannot_read_values(self):
        self.assertEqual(self.run_cli("login", stdin="bad")[0], 1)
        self.rows[0]["value"] = SECRET
        self.assertEqual(self.run_cli("login", stdin="good")[0], 1)
        self.assertFalse(self.token.exists())
        self.rows[0]["value"] = None
        self.assertEqual(self.run_cli("login", stdin="good\n")[0], 0)
        self.assertEqual(self.token.read_text(), "good\n")
        if os.name == "posix":
            self.assertEqual(self.token.stat().st_mode & 0o777, 0o600)


if __name__ == "__main__":
    unittest.main()
