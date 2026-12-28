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
REAL_RECORD = cozy_env.record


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
        threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True).start()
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
            "commons-crowdset": {
                "limits_memory": "2g",
                "limits_cpus": "2",
                "docker_images_to_keep": 2,
                "is_stripprefix_enabled": False,
            },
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
                if path == "/applications/old1" or "domains" in body:
                    app = apps[0] if path == "/applications/old1" else apps[1]
                    app.update(name=body["name"], fqdn=body["domains"])
                    if "is_auto_deploy_enabled" in body:
                        app["settings"] = {"is_auto_deploy_enabled": body["is_auto_deploy_enabled"]}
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

    def cutover(self, *argv, stuck=()):
        """Run cutover-domain against two apps. Changes to a stuck app are accepted but not saved."""
        apps = [
            {"uuid": "old1", "name": "frontend", "fqdn": "https://cozycommons.dev"},
            {"uuid": "new1", "name": "frontend-ghcr", "build_pack": "dockerimage", "fqdn": ""},
        ]
        requests = []

        def api(token, method, path, body=None):
            requests.append((method, path, body))
            if path == "/applications":
                return apps
            app = next(app for app in apps if path.endswith(app["uuid"]))
            if method == "PATCH" and app["uuid"] not in stuck:
                app.update(name=body["name"], fqdn=body["domains"].upper() + "/" if body["domains"] else None)
                app["settings"] = {"is_auto_deploy_enabled": body.get("is_auto_deploy_enabled", True)}
            return app

        with patch.object(cozy_env, "call", api):
            code, out = self.run_cli(
                "cutover-domain", "--old-app", "frontend", "--new-app", "frontend-ghcr", *argv
            )
        return code, out, [request for request in requests if request[0] == "PATCH"], requests

    def test_cutover_checks_both_apps_and_overrides_domains_only_on_request(self):
        code, _, writes, requests = self.cutover("--apply")
        self.assertEqual(code, 0)
        self.assertNotIn("force_domain_override", writes[1][2])
        self.assertEqual([request[:2] for request in requests[-4:]], [
            ("PATCH", "/applications/old1"), ("GET", "/applications/old1"),
            ("PATCH", "/applications/new1"), ("GET", "/applications/new1"),
        ])
        code, _, writes, _ = self.cutover("--apply", "--force-domain-override")
        self.assertEqual(code, 0)
        self.assertNotIn("force_domain_override", writes[0][2])
        self.assertIs(writes[1][2]["force_domain_override"], True)

    def test_cutover_reports_changes_that_did_not_stick(self):
        code, out, writes, _ = self.cutover("--apply", stuck=("old1",))
        self.assertEqual((code, len(writes)), (1, 1))
        self.assertIn("the new app was not changed", out)
        code, out, writes, _ = self.cutover("--apply", stuck=("new1",))
        self.assertEqual((code, len(writes)), (1, 2))
        self.assertIn("the old app has released https://cozycommons.dev", out)

    def test_control_characters_are_refused_before_any_request(self):
        create = {"--project": "p", "--server": "s", "--name": "web", "--image": "ghcr.io/cozycommons/commons-web",
                  "--tag": "main", "--environment": "production", "--ports-exposes": "80", "--domains": ""}
        cutover = {"--old-app": "frontend", "--new-app": "backend"}
        with patch.object(cozy_env, "call", side_effect=AssertionError("no request expected")):
            for command, base, option in (
                *(("create-dockerimage", create, option)
                  for option in ("--name", "--environment", "--ports-exposes", "--domains")),
                *(("cutover-domain", cutover, option)
                  for option in ("--domains", "--archive-name", "--canonical-name")),
            ):
                for bad in ("x\naction=login by=root", "x\r", "x\x1b[2K", "x\u2028y"):
                    with self.subTest(option=option, bad=bad):
                        argv = [word for pair in {**base, option: bad}.items() for word in pair]
                        code, out = self.run_cli(command, *argv, "--apply")
                        self.assertEqual(code, 1)
                        self.assertIn(f"{option} must be a single line", out)
        self.assertEqual(self.log, [])

    def test_audit_lines_stay_on_one_line(self):
        import syslog

        lines = []
        with patch.object(syslog, "openlog"), patch.object(syslog, "syslog", lambda level, line: lines.append(line)), \
                patch.dict(os.environ, {"SUDO_USER": "operator"}):
            REAL_RECORD("action=x name=a\nb")
        self.assertEqual(lines, ["action=x name=a?b by=operator"])

    def test_only_the_published_images_and_tags_are_accepted(self):
        for image, tag, accepted in (
            *((f"ghcr.io/cozycommons/commons-{name}", "sha-0123456", True)
              for name in ("backend", "web", "compute", "crowdset")),
            ("ghcr.io/cozycommons/commons-web", "main", True),
            ("ghcr.io/cozycommons/other", "main", False),
            ("ghcr.io/cozycommons/commons-web-evil", "main", False),
            ("ghcr.io/cozycommons/commons-web\n", "main", False),
            ("ghcrXio/cozycommons/commons-web", "main", False),
            ("ghcr.io/cozycommons/commons-web", "latest", False),
            ("ghcr.io/cozycommons/commons-web", "sha-012345", False),
            ("ghcr.io/cozycommons/commons-web", "sha-" + "a" * 41, False),
            ("ghcr.io/cozycommons/commons-web", "main\n", False),
        ):
            with self.subTest(image=image, tag=tag):
                with patch.object(cozy_env, "call", side_effect=[self.apps, {}]):
                    code, _ = self.run_cli("configure-registry", "backend", "--image", image, "--tag", tag)
                self.assertEqual(code, 0 if accepted else 1)

    def test_token_never_follows_a_redirect_or_a_proxy(self):
        seen = []

        class Elsewhere(BaseHTTPRequestHandler):
            def do_GET(self):
                seen.append((self.path, self.headers["Authorization"]))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"[]")

            def log_message(self, *args):
                pass

        other = HTTPServer(("127.0.0.1", 0), Elsewhere)
        threading.Thread(target=other.serve_forever, args=(0.01,), daemon=True).start()
        self.addCleanup(other.server_close)
        self.addCleanup(other.shutdown)
        elsewhere = f"http://127.0.0.1:{other.server_port}"

        class Redirect(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(302)
                self.send_header("Location", elsewhere + "/stolen")
                self.end_headers()

            def log_message(self, *args):
                pass

        redirect = HTTPServer(("127.0.0.1", 0), Redirect)
        threading.Thread(target=redirect.serve_forever, args=(0.01,), daemon=True).start()
        self.addCleanup(redirect.server_close)
        self.addCleanup(redirect.shutdown)
        with patch.object(cozy_env, "API", f"http://127.0.0.1:{redirect.server_port}"):
            with self.assertRaisesRegex(cozy_env.Failure, "HTTP 302"):
                cozy_env.call("good", "GET", "/applications")
        # The opener is built at import, so load the module again under a hostile environment.
        with patch.dict(os.environ, {"http_proxy": elsewhere, "HTTP_PROXY": elsewhere, "no_proxy": ""}):
            fresh = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(fresh)
            fresh.API = cozy_env.API
            self.assertEqual(fresh.call("good", "GET", "/applications"), self.apps)
        self.assertEqual(seen, [])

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

    def _private_token_file(self, content="read-once\n"):
        path = self.token.parent / "read-token"
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        path.write_text(content)
        path.chmod(0o600)
        return path

    def test_load_read_token_enforces_permissions_no_symlinks_and_separation(self):
        cozy_env.save_token("good")
        ok = self._private_token_file("read-once\n")
        # Non-private mode rejected (simulated via fstat to avoid creating a world-readable file)
        wide_stat = os.stat_result((0o100644, *os.stat(ok)[1:]))
        with patch.object(cozy_env.os, "fstat", return_value=wide_stat):
            with self.assertRaisesRegex(cozy_env.Failure, "0600"):
                cozy_env.load_read_token(str(ok), "good")
        # Directory rejected cleanly without traceback
        with self.assertRaisesRegex(cozy_env.Failure, "regular file"):
            cozy_env.load_read_token(str(self.token.parent), "good")
        # Invalid UTF-8 rejected cleanly without traceback
        bad_utf8 = self.token.parent / "bad-utf8"
        bad_utf8.write_bytes(b"\xff\xfe\xfd")
        bad_utf8.chmod(0o600)
        with self.assertRaisesRegex(cozy_env.Failure, "UTF-8"):
            cozy_env.load_read_token(str(bad_utf8), "good")
        # Symlink rejected
        link = self.token.parent / "read-link"
        link.symlink_to(ok)
        with self.assertRaisesRegex(cozy_env.Failure, "symlink"):
            cozy_env.load_read_token(str(link), "good")
        # Standing token path rejected
        with self.assertRaisesRegex(cozy_env.Failure, "standing token file"):
            cozy_env.load_read_token(str(self.token), "other")
        # Same token value (including whitespace variant) rejected
        same = self._private_token_file("good \n")
        with self.assertRaisesRegex(cozy_env.Failure, "separate one-time token"):
            cozy_env.load_read_token(str(same), "good")
        # Clean private 0600 token file accepted
        ok = self._private_token_file("read-once\n")
        self.assertEqual(cozy_env.load_read_token(str(ok), "good"), "read-once")

    def test_copy_envs_previews_then_blindly_copies_without_leaking_values(self):
        src_envs = [
            {"key": "API_SECRET", "value": SECRET, "is_preview": False, "is_literal": True,
             "is_runtime": True, "is_buildtime": True},
            {"key": "BUILD_ONLY", "value": SECRET, "is_preview": False,
             "is_literal": True, "is_runtime": False, "is_buildtime": True},
            {"key": "EMPTY_VAR", "value": None, "is_preview": False, "is_literal": True, "is_runtime": True},
            {"key": "COOLIFY_FQDN", "value": "ignored", "is_preview": False, "is_coolify": True},
            {"key": "PREVIEW_ONLY", "value": SECRET, "is_preview": True},
        ]
        dst_envs = [{"key": "EXISTING", "value": None, "is_preview": False}]
        apps = [
            {"uuid": "a1", "name": "backend", "build_pack": "dockerfile"},
            {"uuid": "b2", "name": "backend-ghcr", "build_pack": "dockerimage"},
        ]
        writes = []

        def api(token, method, path, body=None):
            if path == "/applications":
                return apps
            if path == "/applications/b2":
                return apps[1]
            if path == "/applications/a1/envs":
                if token == "read-once":
                    return src_envs
                return [{**r, "value": None} for r in src_envs]
            if path == "/applications/b2/envs":
                if method == "GET":
                    return dst_envs
                writes.append((token, method, body))
                dst_envs.append({"key": body["key"], "value": None, "is_preview": False})
                return {"uuid": "ok"}
            raise AssertionError((token, method, path))

        token_file = self._private_token_file("read-once\n")
        with patch.object(cozy_env, "call", api):
            code, out = self.run_cli("copy-envs", "backend", "backend-ghcr")
            self.assertEqual(code, 0, out)
            self.assertEqual(writes, [])
            self.assertIn("API_SECRET: add", out)
            self.assertIn("BUILD_ONLY: skipped (build-only)", out)
            self.assertIn("COOLIFY_FQDN: skipped (coolify-managed)", out)
            code, out = self.run_cli(
                "copy-envs", "backend", "backend-ghcr", "--read-token-file", str(token_file), "--apply"
            )
            self.assertEqual(code, 0, out)
        self.assertEqual(len(writes), 2)
        self.assertTrue(all(tok == "good" for tok, _, _ in writes))
        by_key = {b["key"]: b for _, _, b in writes}
        self.assertFalse(by_key["API_SECRET"]["is_buildtime"])
        self.assertEqual(by_key["API_SECRET"]["value"], SECRET)
        self.assertEqual(by_key["EMPTY_VAR"]["value"], "")
        self.assertTrue(any("keys=API_SECRET,EMPTY_VAR" in entry for entry in self.log))

    def test_copy_envs_refuses_token_without_read_sensitive_and_locked_keys(self):
        apps = [{"uuid": "a1", "name": "backend"}, {"uuid": "b2", "name": "backend-ghcr", "build_pack": "dockerimage"}]
        # Coolify omits "value" when the token lacks read:sensitive
        rows = [{"key": "API_SECRET", "is_preview": False}]
        token_file = self._private_token_file("no-sensitive\n")

        def api(token, method, path, body=None):
            if path == "/applications":
                return apps
            if path == "/applications/b2":
                return apps[1]
            if path.endswith("/envs"):
                return rows if path == "/applications/a1/envs" else []
            raise AssertionError((method, path))

        with patch.object(cozy_env, "call", api):
            code, out = self.run_cli(
                "copy-envs", "backend", "backend-ghcr", "--read-token-file", str(token_file), "--apply"
            )
        self.assertEqual(code, 1)
        self.assertIn("read:sensitive", out)

        rows[0] = {"key": "API_SECRET", "value": None, "is_preview": False, "is_shown_once": True}
        with patch.object(cozy_env, "call", api):
            code, out = self.run_cli(
                "copy-envs", "backend", "backend-ghcr", "--read-token-file", str(token_file), "--apply"
            )
        self.assertEqual(code, 1)
        self.assertIn("is_shown_once", out)
        self.assertIn("API_SECRET", out)

        # An all-empty source with "value": None (read:sensitive present) succeeds as empty string
        written = []
        rows[0] = {"key": "EMPTY_ONLY", "value": None, "is_preview": False}

        def api_empty(token, method, path, body=None):
            if path == "/applications":
                return apps
            if path == "/applications/b2":
                return apps[1]
            if path == "/applications/a1/envs":
                return rows if token == "no-sensitive" else [{"key": "EMPTY_ONLY", "is_preview": False}]
            if path == "/applications/b2/envs":
                if method == "GET":
                    return written
                written.append({"key": body["key"], "value": None, "is_preview": False})
                return {"uuid": "ok"}
            raise AssertionError((method, path))

        with patch.object(cozy_env, "call", api_empty):
            code, out = self.run_cli(
                "copy-envs", "backend", "backend-ghcr", "--read-token-file", str(token_file), "--apply"
            )
        self.assertEqual(code, 0, out)
        self.assertEqual(len(written), 1)

    def test_promote_shared_and_wire_shared_end_to_end_without_leaks(self):
        projects = [{"uuid": "p1", "name": "Cozy Commons"}]
        apps = [
            {"uuid": "a1", "name": "Compute", "build_pack": "dockerfile"},
            {"uuid": "b2", "name": "Compute-ghcr", "build_pack": "dockerimage"},
        ]
        src_envs = [
            {"key": "CC_COMPUTE_WORKER_TOKEN", "value": SECRET, "is_preview": False, "is_literal": True},
            {"key": "CC_COMPUTE_DB", "value": "line1\nline2", "is_preview": False, "is_literal": True,
             "is_multiline": True},
        ]
        shared = []
        dst_envs = []
        shared_writes = []
        dst_writes = []

        def api(token, method, path, body=None):
            if path == "/applications":
                return apps
            if path == "/applications/b2":
                return apps[1]
            if path == "/projects":
                return projects
            if path == "/projects/p1/production":
                return {"applications": apps}
            if path == "/applications/a1/envs":
                return src_envs if token == "read-once" else [{**r, "value": None} for r in src_envs]
            if path == "/projects/p1/environments/production/envs":
                if method == "GET":
                    if token == "read-once":
                        return shared
                    return [{**r, "value": None} for r in shared]
                shared_writes.append((token, method, body))
                shared.append({"id": len(shared) + 1, "key": body["key"], "value": body["value"],
                               "is_multiline": body["is_multiline"]})
                return {"id": len(shared)}
            if path.startswith("/projects/p1/environments/production/envs/"):
                shared_writes.append((token, method, body))
                return {"ok": True}
            if path == "/applications/b2/envs":
                if method == "GET":
                    return dst_envs
                dst_writes.append((token, method, body))
                dst_envs.append({"key": body["key"], "value": None, "is_preview": False})
                return {"uuid": "ok"}
            raise AssertionError((token, method, path))

        token_file = self._private_token_file("read-once\n")
        with patch.object(cozy_env, "call", api):
            code, out = self.run_cli(
                "promote-shared", "Compute", "--project", "Cozy Commons", "--target-app", "Compute-ghcr"
            )
            self.assertEqual(code, 0, out)
            self.assertEqual(shared_writes, [])
            # Apply promotes to environment shared-env and wires target with is_literal=True + matching is_multiline
            code, out = self.run_cli(
                "promote-shared", "Compute", "--project", "Cozy Commons", "--target-app", "Compute-ghcr",
                "--read-token-file", str(token_file), "--apply",
            )
            self.assertEqual(code, 0, out)
            # Re-promoting with identical values is an idempotent no-op (resumable without --replace)
            before_count = len(shared_writes)
            code, out = self.run_cli(
                "promote-shared", "Compute", "--project", "Cozy Commons",
                "--read-token-file", str(token_file), "--apply",
            )
            self.assertEqual(code, 0, out)
            self.assertEqual(len(shared_writes), before_count)
            # Different value on existing shared key fails closed without --replace
            shared[0]["value"] = "different-secret"
            code, out = self.run_cli(
                "promote-shared", "Compute", "--project", "Cozy Commons",
                "--read-token-file", str(token_file), "--apply",
            )
            self.assertEqual(code, 1)
            self.assertIn("different or locked values", out)
            self.assertEqual(len(shared_writes), before_count)
            # Locked (is_shown_once) existing shared key also fails closed even for empty source values
            shared[0]["is_shown_once"] = True
            shared[0].pop("value", None)
            code, out = self.run_cli(
                "promote-shared", "Compute", "--project", "Cozy Commons",
                "--read-token-file", str(token_file), "--apply",
            )
            self.assertEqual(code, 1)
            self.assertIn("different or locked values", out)
            shared[0]["is_shown_once"] = False
            shared[0]["value"] = SECRET
            # wire-shared works with ONLY the write-only standing token
            dst_envs.clear()
            dst_writes.clear()
            code, out = self.run_cli(
                "wire-shared", "Compute-ghcr", "--project", "Cozy Commons", "--from-app", "Compute", "--apply"
            )
            self.assertEqual(code, 0, out)
        self.assertTrue(all(tok == "good" for tok, _, _ in shared_writes))
        self.assertTrue(all(b["is_literal"] is True for _, _, b in shared_writes))
        self.assertEqual(len(dst_writes), 2)
        by_dst = {b["key"]: b for _, _, b in dst_writes}
        # B1: pointers MUST be is_literal=True so Docker Compose preserves '$' in secrets
        self.assertTrue(by_dst["CC_COMPUTE_WORKER_TOKEN"]["is_literal"])
        self.assertFalse(by_dst["CC_COMPUTE_WORKER_TOKEN"]["is_multiline"])
        self.assertTrue(by_dst["CC_COMPUTE_DB"]["is_literal"])
        self.assertTrue(by_dst["CC_COMPUTE_DB"]["is_multiline"])
        self.assertTrue(all(b["value"].startswith("{{environment.") for _, _, b in dst_writes))

    def test_wire_shared_refuses_app_outside_environment_and_embedded_refs_blocked(self):
        projects = [{"uuid": "p1", "name": "Cozy Commons"}]
        apps = [
            {"uuid": "a1", "name": "Compute", "build_pack": "dockerfile"},
            {"uuid": "b2", "name": "OtherApp", "build_pack": "dockerimage"},
        ]
        # B2: target app not in project/environment -> refused before any write
        def api_wrong_env(token, method, path, body=None):
            if path == "/applications":
                return apps
            if path == "/projects":
                return projects
            if path == "/projects/p1/staging":
                return {"applications": [apps[0]]}
            raise AssertionError((method, path))

        with patch.object(cozy_env, "call", api_wrong_env):
            code, out = self.run_cli(
                "wire-shared", "OtherApp", "--project", "Cozy Commons",
                "--environment", "staging", "--keys", "FOO", "--apply",
            )
        self.assertEqual(code, 1)
        self.assertIn("not in Cozy Commons/staging", out)

        # Embedded/spaced shared reference rejected in promote-shared
        src_envs = [
            {"key": "DB_URL", "value": "postgres://u:{{ environment.DB_PASS }}@h", "is_preview": False},
        ]
        token_file = self._private_token_file("read-once\n")

        def api_ref(token, method, path, body=None):
            if path == "/applications":
                return apps
            if path == "/projects":
                return projects
            if path == "/projects/p1/environments/production/envs":
                return []
            if path == "/applications/a1/envs":
                return src_envs if token == "read-once" else [{**r, "value": None} for r in src_envs]
            raise AssertionError((method, path))

        with patch.object(cozy_env, "call", api_ref):
            code, out = self.run_cli(
                "promote-shared", "Compute", "--project", "Cozy Commons",
                "--read-token-file", str(token_file), "--apply",
            )
        self.assertEqual(code, 1)
        self.assertIn("wire-shared", out)

    def test_partial_write_records_audit_and_names_written_keys(self):
        projects = [{"uuid": "p1", "name": "Cozy Commons"}]
        apps = [{"uuid": "a1", "name": "Compute", "build_pack": "dockerfile"}]
        src_envs = [
            {"key": "A_KEY", "value": SECRET, "is_preview": False},
            {"key": "B_KEY", "value": SECRET, "is_preview": False},
        ]
        token_file = self._private_token_file("read-once\n")
        calls = 0

        def api(token, method, path, body=None):
            nonlocal calls
            if path == "/applications":
                return apps
            if path == "/projects":
                return projects
            if path == "/projects/p1/environments/production/envs":
                if method == "GET":
                    return []
                calls += 1
                if calls == 2:
                    raise cozy_env.Failure("Coolify refused the request (HTTP 500)")
                return {"id": 1}
            if path == "/applications/a1/envs":
                return src_envs if token == "read-once" else [{**r, "value": None} for r in src_envs]
            raise AssertionError((method, path))

        with patch.object(cozy_env, "call", api):
            code, out = self.run_cli(
                "promote-shared", "Compute", "--project", "Cozy Commons",
                "--read-token-file", str(token_file), "--apply",
            )
        self.assertEqual(code, 1)
        self.assertIn("B_KEY", out)
        self.assertIn("A_KEY", out)
        self.assertTrue(any("partial=1" in entry and "failed_key=B_KEY" in entry for entry in self.log))

    def test_add_storage_enforces_allowlisted_paths_and_verifies(self):
        persistent = []
        file_mounts = []
        writes = []

        def api(token, method, path, body=None):
            if path == "/applications":
                return self.apps
            if path == "/applications/a1/storages":
                if method == "GET":
                    return {"file_storages": file_mounts, "persistent_storages": persistent}
                writes.append(body)
                (file_mounts if body["type"] == "file" else persistent).append(body)
                return {"id": 1}
            raise AssertionError((method, path))

        with patch.object(cozy_env, "call", api):
            # Disallowed host path / traversal rejected before any API call
            self.assertEqual(
                self.run_cli("add-storage", "backend",
                             "--host-path", "/etc/shadow", "--mount-path", "/data", "--apply")[0],
                1,
            )
            self.assertEqual(
                self.run_cli("add-storage", "backend",
                             "--host-path", "/var/lib/cozy-a/../etc", "--mount-path", "/data", "--apply")[0],
                1,
            )
            # Preview makes no writes
            self.assertEqual(
                self.run_cli("add-storage", "backend",
                             "--host-path", "/var/lib/cozy-fridge-cache", "--mount-path", "/var/lib/cozy-fridge-cache")[0],
                0,
            )
            self.assertEqual(writes, [])
            # Apply directory bind mount (Coolify type=file, is_directory=True) and persistent volume
            self.assertEqual(
                self.run_cli("add-storage", "backend",
                             "--host-path", "/var/lib/cozy-fridge-cache", "--mount-path", "/var/lib/cozy-fridge-cache",
                             "--apply")[0],
                0,
            )
            self.assertEqual(
                self.run_cli("add-storage", "backend",
                             "--name", "compute-data", "--mount-path", "/data", "--apply")[0],
                0,
            )
            # Duplicate mount path is an idempotent no-op
            self.assertEqual(
                self.run_cli("add-storage", "backend",
                             "--name", "compute-data", "--mount-path", "/data", "--apply")[0],
                0,
            )
        self.assertEqual(len(writes), 2)
        self.assertEqual(writes[0], {
            "type": "file", "is_directory": True,
            "fs_path": "/var/lib/cozy-fridge-cache", "mount_path": "/var/lib/cozy-fridge-cache",
        })
        self.assertEqual(writes[1], {"type": "persistent", "name": "compute-data", "mount_path": "/data"})


if __name__ == "__main__":
    unittest.main()
