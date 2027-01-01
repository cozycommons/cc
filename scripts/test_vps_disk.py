import io
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import urllib.error

from scripts import vps_disk
from scripts.vps_disk import GIB, MIB, PROFILES, load_limits, obsolete, pressure


def row(number, repo="a" * 24):
    return f"{repo}:{number:040x} image{number} 2026-01-{number:02d} 00:00:00 +0000 UTC"


# An empty variable counts as unset, so a developer's own VPS_* settings cannot change these tests.
CLEAN_ENV = dict.fromkeys(["VPS_PROFILE", *vps_disk.LIMIT_VARIABLES], "")


class PressureTests(unittest.TestCase):
    def run_guard(self, used, free, flag="--guard", avail_mem=4 * GIB, unhealthy=(), args=(), env=None):
        disk = SimpleNamespace(used=used * GIB, free=free * GIB)
        with (
            patch("sys.argv", ["cozy-disk", flag, "--ntfy-topic-file", "/nonexistent", *args]),
            patch.dict(os.environ, {**CLEAN_ENV, **(env or {})}),
            patch.object(vps_disk.shutil, "disk_usage", return_value=disk),
            patch.object(vps_disk.os.path, "ismount", return_value=True),
            patch.object(vps_disk, "available_memory_bytes", return_value=avail_mem),
            patch.object(vps_disk, "unhealthy_containers", return_value=list(unhealthy)),
            patch.object(vps_disk, "syslog") as self.syslog,
            patch.object(vps_disk, "docker") as docker,
            patch.object(vps_disk, "dispatch_alerts") as self.dispatch,
        ):
            self.addCleanup(os.umask, os.umask(0o022))
            vps_disk.main()
            return docker

    def test_service_uuids_never_reach_the_public_alert(self):
        uuid = "abcdefghijklmnopqrstuvwx"
        self.run_guard(52, 20, unhealthy=[f"{uuid}-180512", f"api_{uuid}", "cozy-halo-server"])
        self.assertEqual(
            self.dispatch.call_args[0][0],
            {"containers": "unhealthy: <uuid>-180512, api_<uuid>, cozy-halo-server"},
        )

    def test_files_are_private_by_default(self):
        self.run_guard(52, 20)
        self.assertEqual(os.umask(0o077), 0o077)

    def test_guard_only_reclaims_build_cache_under_pressure(self):
        self.run_guard(52, 20).assert_not_called()
        self.run_guard(60, 12, "--check").assert_not_called()
        for used, free in [(53, 19), (80, 20)]:
            self.run_guard(used, free).assert_called_once_with(
                "buildx", "prune", "-af", "--max-used-space", "2gb"
            )

    def alerts(self, *args, **kwargs):
        self.run_guard(*args, **kwargs)
        return self.dispatch.call_args[0][0]

    def logged(self):
        return [call.args for call in self.syslog.syslog.call_args_list]

    def test_standard_limits_and_messages_are_unchanged(self):
        self.assertEqual(self.alerts(52, 20, avail_mem=GIB - 1), {"memory": "1023 MiB available (<1 GiB)"})
        self.assertEqual(self.alerts(52, 20, avail_mem=GIB), {})
        self.assertIn((self.syslog.LOG_WARNING, "memory tight: 1024 MiB available"), self.logged())
        self.assertEqual(self.alerts(52, 20, avail_mem=2 * GIB), {})
        self.assertFalse([args for args in self.logged() if "memory" in args[1]])
        self.assertEqual(self.alerts(53, 19), {"root_disk": "73.6% used, 19456 MiB free after cache trim"})
        self.assertIn(
            (self.syslog.LOG_ALERT, "Pressure cleanup targeted 2gb, 19456 MiB available"), self.logged()
        )

    def test_standard_pressure_matches_the_original_rule(self):
        for free in range(1, 60):
            for used in range(0, 240, 3):
                disk = SimpleNamespace(used=used * GIB, free=free * GIB)
                self.assertEqual(pressure(disk), disk.free < 20 * GIB or disk.used >= 4 * disk.free, (used, free))

    def test_nano_stays_quiet_on_a_healthy_small_host(self):
        healthy = {"used": 18, "free": 7, "avail_mem": 700 * MIB}
        self.assertEqual(set(self.alerts(**healthy)), {"memory", "root_disk"})
        for choice in ({"args": ["--profile", "nano"]}, {"env": {"VPS_PROFILE": "nano"}}):
            with self.subTest(choice=choice):
                self.run_guard(**healthy, **choice).assert_not_called()
                self.assertEqual(self.dispatch.call_args[0][0], {})
                self.assertFalse([args for args in self.logged() if args[0] != self.syslog.LOG_INFO])

    def test_nano_still_alerts_when_the_host_is_in_trouble(self):
        nano = {"args": ["--profile", "nano"]}
        self.assertEqual(self.alerts(15, 10, avail_mem=400 * MIB, **nano), {})
        self.assertIn((self.syslog.LOG_WARNING, "memory tight: 400 MiB available"), self.logged())
        self.assertEqual(self.alerts(15, 10, avail_mem=200 * MIB, **nano), {"memory": "200 MiB available (<256 MiB)"})
        docker = self.run_guard(22, 3, **nano)
        docker.assert_called_once_with("buildx", "prune", "-af", "--max-used-space", "1gb")
        self.assertEqual(self.dispatch.call_args[0][0], {"root_disk": "88.0% used, 3072 MiB free after cache trim"})

    def test_the_flag_beats_the_variable_and_single_limits_beat_both(self):
        nano = PROFILES["nano"]
        self.assertEqual(load_limits(env={}), PROFILES["standard"])
        self.assertEqual(load_limits(env=CLEAN_ENV), PROFILES["standard"])
        self.assertEqual(load_limits(env={"VPS_PROFILE": "nano"}), nano)
        self.assertEqual(load_limits("standard", {"VPS_PROFILE": "nano"}), PROFILES["standard"])
        custom = load_limits("nano", {
            "VPS_DISK_PRESSURE_GB": "6", "VPS_MEM_WARN_MB": "600", "VPS_MEM_CRIT_MB": "300", "VPS_BUILDKIT_KEEP_GB": "3",
        })
        self.assertEqual(custom, nano._replace(
            disk_pressure_gb=6, mem_warn_mb=600, mem_crit_mb=300, buildkit_keep_gb=3,
        ))
        # Cleaning up under pressure never keeps more than an ordinary run does.
        self.assertEqual((custom.pressure_target_gb, nano.pressure_target_gb), (2, 1))

    def test_bad_limits_stop_the_run(self):
        for env, message in (
            ({"VPS_PROFILE": "tiny"}, "VPS_PROFILE must be one of: standard, nano"),
            ({"VPS_DISK_PRESSURE_GB": "0"}, "VPS_DISK_PRESSURE_GB must be a whole number"),
            ({"VPS_MEM_WARN_MB": "1.5"}, "VPS_MEM_WARN_MB must be a whole number"),
            ({"VPS_BUILDKIT_KEEP_GB": "-1"}, "VPS_BUILDKIT_KEEP_GB must be a whole number"),
            ({"VPS_MEM_WARN_MB": "512"}, "set VPS_MEM_WARN_MB and VPS_MEM_CRIT_MB together"),
        ):
            with self.subTest(env=env), patch("sys.stderr", io.StringIO()) as stderr:
                with self.assertRaises(SystemExit) as stopped:
                    self.run_guard(52, 20, env=env)
                self.assertEqual(stopped.exception.code, 2)
                self.assertIn(message, stderr.getvalue())

    def test_apply_keeps_the_build_cache_its_profile_allows(self):
        for used, free, args, env, target in (
            (52, 20, [], {}, "8gb"),
            (53, 19, [], {}, "2gb"),
            (15, 10, ["--profile", "nano"], {}, "1gb"),
            (22, 3, ["--profile", "nano"], {}, "1gb"),
            (52, 20, [], {"VPS_BUILDKIT_KEEP_GB": "5"}, "5gb"),
        ):
            with self.subTest(target=target, free=free), patch("sys.stdout", io.StringIO()):
                docker = self.run_guard(
                    used, free, "--apply", args=["--coolify-backup-dir", "/nonexistent", *args], env=env
                )
                docker.assert_called_with("buildx", "prune", "-af", "--max-used-space", target)


class AlertingTests(unittest.TestCase):
    def test_dispatch_deduplicates_cools_down_and_recovers(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            topic_file = root / "topic"
            topic_file.write_text("cozy-test-topic-123\n")
            os.chmod(topic_file, 0o600)
            state_file = root / "state.json"
            sent = []

            def fake_send(topic, message, priority="high", title=""):
                sent.append((topic, message, priority, title))

            with patch.object(vps_disk, "send_ntfy", fake_send), patch.object(vps_disk, "syslog"):
                # Initial alert fires immediately
                self.assertEqual(
                    vps_disk.dispatch_alerts({"memory": "512 MiB"}, topic_file, state_file, now=1000),
                    "sent",
                )
                # Same alert within cooldown is suppressed
                self.assertIsNone(
                    vps_disk.dispatch_alerts({"memory": "512 MiB"}, topic_file, state_file, now=2000)
                )
                # Additional new alert breaks cooldown immediately
                self.assertEqual(
                    vps_disk.dispatch_alerts(
                        {"memory": "512 MiB", "containers": "unhealthy: api"},
                        topic_file,
                        state_file,
                        now=2500,
                    ),
                    "sent",
                )
                # Same alerts after cooldown re-notify
                self.assertEqual(
                    vps_disk.dispatch_alerts(
                        {"memory": "512 MiB", "containers": "unhealthy: api"},
                        topic_file,
                        state_file,
                        now=6200,
                    ),
                    "sent",
                )
                # Recovery needs two healthy checks in a row, then notifies once
                self.assertIsNone(vps_disk.dispatch_alerts({}, topic_file, state_file, now=6350))
                self.assertEqual(json.loads(state_file.read_text())["active"], ["containers", "memory"])
                self.assertEqual(
                    vps_disk.dispatch_alerts({}, topic_file, state_file, now=6500),
                    "recovered",
                )
                self.assertIsNone(
                    vps_disk.dispatch_alerts({}, topic_file, state_file, now=7000)
                )

            self.assertEqual(len(sent), 4)
            self.assertIn("recovered", sent[-1][1].lower())
            self.assertEqual(json.loads(state_file.read_text())["active"], [])
            self.assertEqual(state_file.stat().st_mode & 0o777, 0o600)
            self.assertEqual(sorted(path.name for path in root.iterdir()), ["state.json", "topic"])

    def polls(self, *alert_sets, start=None, fail=()):
        """Poll every five minutes. Return the outcomes and the final state."""
        with tempfile.TemporaryDirectory() as folder:
            state_file = Path(folder) / "state.json"
            if start is not None:
                state_file.write_text(start)
            outcomes = []
            for index, keys in enumerate(alert_sets):
                error = OSError() if index in fail else None
                with patch.object(vps_disk, "send_ntfy", side_effect=error), patch.object(vps_disk, "syslog"), \
                        patch.object(vps_disk, "read_private_topic", return_value="topic"):
                    outcomes.append(vps_disk.dispatch_alerts(
                        dict.fromkeys(keys, "bad"), "unused", state_file, now=10_000 + 300 * index
                    ))
            return outcomes, json.loads(state_file.read_text()) if state_file.exists() else None

    def test_value_flapping_at_its_limit_alerts_once(self):
        outcomes, state = self.polls(["disk"], [], ["disk"], [], ["disk"], [])
        self.assertEqual(outcomes, ["sent", None, None, None, None, None])
        self.assertEqual((state["active"], state["healthy"]), (["disk"], {"disk": 1}))

    def test_each_alert_clears_on_its_own(self):
        # One healthy check does not clear b, so its return is quiet. Two do, so its return alerts.
        self.assertEqual(self.polls("ab", "a", "ab")[0], ["sent", None, None])
        self.assertEqual(self.polls("ab", "a", "a", "ab")[0], ["sent", None, None, "sent"])

    def test_failed_recovery_notice_is_sent_later(self):
        outcomes, state = self.polls("a", "", "", "", fail=[2])
        self.assertEqual(outcomes, ["sent", None, "failed", "recovered"])
        self.assertEqual(state["active"], [])

    def test_old_and_damaged_state_files(self):
        self.assertEqual(self.polls("", "", start='{"active": ["a"], "sent": 9000}')[0], [None, "recovered"])
        self.assertEqual(self.polls("a", start="[]")[0], ["sent"])
        self.assertEqual(self.polls("a", start="{")[0], ["sent"])
        self.assertEqual(self.polls("", ""), ([None, None], None))

    def test_topic_file_missing_linked_pipe_or_too_long(self):
        with tempfile.TemporaryDirectory() as folder:
            topic_file = Path(folder) / "topic"
            self.assertIsNone(vps_disk.read_private_topic(topic_file))
            topic_file.write_text("valid-topic\n")
            os.chmod(topic_file, 0o600)
            self.assertEqual(vps_disk.read_private_topic(topic_file), "valid-topic")
            link, pipe = Path(folder) / "link", Path(folder) / "pipe"
            link.symlink_to(topic_file)
            with self.assertRaises(OSError):
                vps_disk.read_private_topic(link)
            os.mkfifo(pipe, 0o600)
            # Without O_NONBLOCK this would wait forever for a writer.
            with self.assertRaises(ValueError):
                vps_disk.read_private_topic(pipe)
            topic_file.write_text("x" * 100_000)
            with self.assertRaises(ValueError):
                vps_disk.read_private_topic(topic_file)

    def test_topic_is_never_resent_to_a_redirect(self):
        seen = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                seen.append(self.path)
                self.send_response(test_status)
                self.send_header("Location", "/stolen")
                self.end_headers()

            do_GET = do_POST

            def log_message(self, *args):
                pass

        server = HTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        with patch.object(vps_disk, "NTFY_URL", f"http://127.0.0.1:{server.server_port}/"):
            for test_status in (301, 302, 307, 308):
                with self.subTest(status=test_status), self.assertRaises(urllib.error.HTTPError):
                    vps_disk.send_ntfy("private-topic", "message")
        self.assertEqual(seen, ["/"] * 4)

    def test_topic_file_rejects_non_0600_permissions(self):
        with tempfile.TemporaryDirectory() as folder:
            topic_file = Path(folder) / "topic"
            topic_file.write_text("valid-topic\n")
            os.chmod(topic_file, 0o700)
            with self.assertRaises(ValueError):
                vps_disk.read_private_topic(topic_file)

    def test_available_memory_parses_proc_meminfo(self):
        with tempfile.TemporaryDirectory() as folder:
            meminfo = Path(folder) / "meminfo"
            meminfo.write_text("MemTotal:        8000000 kB\nMemAvailable:    1500000 kB\n")
            self.assertEqual(vps_disk.available_memory_bytes(meminfo), 1500000 * 1024)


class BackupRetentionTests(unittest.TestCase):
    def test_prune_old_backups_keeps_newest_and_respects_preview(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            for idx in range(6):
                p = root / f"pg-dump-coolify-{1000 + idx}-abc.dmp"
                p.write_bytes(b"x")
                os.utime(p, (1000 + idx, 1000 + idx))
            (root / "unrelated.txt").write_text("keep")

            preview = vps_disk.prune_old_backups(root, keep=4, apply=False)
            self.assertEqual(len(preview), 2)
            self.assertEqual(len(list(root.glob("pg-dump-coolify-*.dmp"))), 6)

            pruned = vps_disk.prune_old_backups(root, keep=4, apply=True)
            self.assertEqual(len(pruned), 2)
            remaining = sorted(p.name for p in root.glob("pg-dump-coolify-*.dmp"))
            self.assertEqual(len(remaining), 4)
            self.assertIn("pg-dump-coolify-1005-abc.dmp", remaining)
            self.assertTrue((root / "unrelated.txt").exists())

    def test_links_and_folders_do_not_count_and_one_dump_always_stays(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            for number in (1, 2):
                path = root / f"pg-dump-coolify-{number}.dmp"
                path.write_bytes(b"x")
                os.utime(path, (number, number))
            (root / "pg-dump-coolify-8.dmp").symlink_to(root / "missing")
            (root / "pg-dump-coolify-9.dmp").mkdir()
            pruned = vps_disk.prune_old_backups(root, keep=1, apply=True)
            self.assertEqual([path.name for path in pruned], ["pg-dump-coolify-1.dmp"])
            self.assertEqual(len(list(root.iterdir())), 3)
            for keep in (0, -1):
                with self.assertRaises(ValueError):
                    vps_disk.prune_old_backups(root, keep=keep, apply=True)
                with patch("sys.argv", ["cozy-disk", f"--max-coolify-backups={keep}"]), \
                        patch("sys.stderr", io.StringIO()), self.assertRaises(SystemExit):
                    vps_disk.main()


class RetentionTests(unittest.TestCase):
    def test_keep_newer_active_previous_and_stopped(self):
        rows = [row(i) for i in (3, 1, 5, 4, 2)]
        self.assertEqual(
            list(obsolete(rows, {"image4", "image1"})), [row(2).split()[0]]
        )

    def test_skip_unmanaged_and_unreferenced_repositories(self):
        rows = [row(i, repo) for repo in ("postgres", "a" * 24) for i in range(1, 5)]
        self.assertEqual(list(obsolete(rows, set())), [])
        self.assertEqual(len(list(obsolete(rows, {"image4"}))), 2)

    def test_compose_services_have_separate_histories(self):
        rows = [
            row(i, "b" * 24 + suffix)
            for suffix in ("_web", "_api")
            for i in range(1, 4)
        ]
        self.assertEqual(len(list(obsolete(rows, {"image3"}))), 2)


    def ghcr(self, tag, image, day, name="web"):
        return f"ghcr.io/cozycommons/commons-{name}:{tag} {image} 2026-01-{day:02d} 00:00:00 +0000 UTC"

    def test_ghcr_releases_keep_the_active_and_one_prior_image(self):
        rows = [self.ghcr(f"sha-{day:012x}", f"image{day}", day) for day in range(1, 6)]
        self.assertEqual(
            list(obsolete(rows, {"image5"})),
            [f"ghcr.io/cozycommons/commons-web:sha-{day:012x}" for day in (3, 2, 1)],
        )
        # Another repository has its own history, and an unused one is left alone.
        other = [self.ghcr(f"sha-{day:012x}", f"api{day}", day, "backend") for day in range(1, 6)]
        self.assertEqual(len(list(obsolete(rows + other, {"image5"}))), 3)

    def test_tags_that_share_an_image_do_not_use_up_the_rollback_slot(self):
        rows = [
            self.ghcr("sha-0000005", "active", 5), self.ghcr("sha-0000004", "active", 4),
            self.ghcr("sha-0000003", "active", 3), self.ghcr("sha-0000002", "prior", 2),
            self.ghcr("sha-0000001", "oldest", 1), self.ghcr("sha-0000000", "oldest", 1),
        ]
        self.assertEqual(
            sorted(ref.rsplit(":")[-1] for ref in obsolete(rows, {"active"})), ["sha-0000000", "sha-0000001"]
        )

    def test_other_ghcr_references_are_never_removed(self):
        for ref in ("commons-web:main", "commons-web:latest", "commons-web:<none>", "commons-other:sha-0123456",
                    "commons-web:sha-012345", "commons-web:sha-0123456-build"):
            rows = [f"ghcr.io/cozycommons/{ref} image{day} 2026-01-0{day}" for day in range(1, 6)]
            with self.subTest(ref=ref):
                self.assertEqual(list(obsolete(rows, {"image5"})), [])


class ReleaseStampTests(unittest.TestCase):
    def test_stamp_replaces_baked_version_and_rejects_markup(self):
        import subprocess

        web = Path(__file__).resolve().parents[1] / "projects/commons/web"
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            pages = [root / page for page in ("index.html", "fantasy.html")]
            for page in pages:
                page.write_text((web / page.name).read_text())
            for commit in ("", "HEAD", "runtime", 'bad"markup', "two words", "line\nbreak", "caf\u00e9"):
                subprocess.run(
                    ["sh", web / "stamp-version.sh"],
                    cwd=root,
                    env={"IMAGE_SHA": "built", "SOURCE_COMMIT": commit, "LC_ALL": "en_US.UTF-8"},
                    check=True, capture_output=True,
                )
                expected = commit if commit == "runtime" else "built"
                version = json.loads((root / "version.json").read_text())
                self.assertEqual(version["git_sha"], expected)
                for page in pages:
                    self.assertIn(
                        f'name="cozy-build" content="{expected}"',
                        page.read_text(),
                    )
            stamped = (root / "version.json").read_text()
            for env in (
                {"SOURCE_COMMIT": 'bad"markup'},
                {"SOURCE_COMMIT": 'bad"markup', "IMAGE_SHA": "unknown"},
                {"SOURCE_COMMIT": 'bad"markup', "IMAGE_SHA": "also bad"},
                {"IMAGE_SHA": "also bad"},
                {"GIT_SHA": "a|b"},
            ):
                with self.subTest(env=env):
                    result = subprocess.run(
                        ["sh", web / "stamp-version.sh"], cwd=root, env=env, capture_output=True
                    )
                    self.assertNotEqual(result.returncode, 0)
                    self.assertEqual((root / "version.json").read_text(), stamped)
