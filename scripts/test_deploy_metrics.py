import contextlib
import importlib.util
import io
import json
from pathlib import Path
import subprocess
from types import SimpleNamespace
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("deploy_metrics", Path(__file__).with_name("deploy-metrics.py"))
metrics = importlib.util.module_from_spec(spec)
spec.loader.exec_module(metrics)

GIB = metrics.GIB


def deployment(start, end, status="finished"):
    return {
        "status": status,
        "created_at": f"2026-01-01T00:{start}.000000Z",
        "finished_at": f"2026-01-01 00:{end}" if end else None,
    }


class DurationTests(unittest.TestCase):
    def test_uses_only_recent_successful_deployments_in_time_order(self):
        rows = [
            deployment("10:00", "11:00"),
            deployment("30:00", "32:00"),
            deployment("20:00", "21:20"),
            deployment("40:00", "49:00", "failed"),
            deployment("50:00", None, "in_progress"),
            deployment("55:00", None),
        ]
        self.assertEqual(metrics.deploy_durations(rows, 10), [120, 80, 60])
        self.assertEqual(metrics.deploy_durations(rows, 2), [120, 80])
        report = metrics.duration_report(rows, 10)
        self.assertEqual(report["p50_seconds"], {"value": 80, "target": 90, "ok": True})
        self.assertEqual(report["latest_seconds"], {"value": 120, "target": 90, "ok": False})

    def test_no_history_is_unknown_rather_than_passing(self):
        report = metrics.duration_report([], 10)
        self.assertEqual(report["samples"], 0)
        self.assertEqual(report["p50_seconds"], {"value": None, "target": 90, "ok": None})

    def test_updated_at_covers_a_missing_finish_time(self):
        row = {
            "status": "finished",
            "created_at": "2026-01-01T00:00:00Z",
            "updated_at": "2026-01-01T00:00:45.123456Z",
        }
        self.assertEqual(metrics.deploy_durations([row], 10), [45])


class LayerTests(unittest.TestCase):
    def rows(self, repository="app-one"):
        return [
            f"{repository}\tc3\tsha256:c\t2026-01-03 00:00:00 +0000 UTC",
            f"{repository}\tc3-build\tsha256:cb\t2026-01-03 00:00:01 +0000 UTC",
            f"{repository}\tb2\tsha256:b\t2026-01-02 00:00:00 +0000 UTC",
            f"{repository}\ta1\tsha256:a\t2026-01-01 00:00:00 +0000 UTC",
            "unrelated\tlatest\tsha256:z\t2026-01-09 00:00:00 +0000 UTC",
        ]

    def test_pair_follows_the_running_release(self):
        pair = metrics.release_pair
        self.assertEqual(pair(self.rows(), {"app-one"}, {"sha256:c"}), ["sha256:c", "sha256:b"])
        self.assertEqual(pair(self.rows(), {"app-one"}, {"sha256:b"}), ["sha256:b", "sha256:a"])
        self.assertEqual(pair(self.rows(), {"app-one"}, {"sha256:a"}), ["sha256:a", None])
        self.assertEqual(pair(self.rows(), {"absent"}, set()), [None, None])

    def test_only_the_common_prefix_counts_as_shared(self):
        self.assertEqual(
            metrics.layer_reuse(["1", "2", "3", "4"], ["1", "2", "x", "4"]),
            {"shared_layers": 2, "total_layers": 4, "ratio": 0.5},
        )
        self.assertIsNone(metrics.layer_reuse([], ["1"])["ratio"])


class ParsingTests(unittest.TestCase):
    def test_json_after_an_update_banner(self):
        banner = "[notice] a new version {1.2} is available\n"
        self.assertEqual(metrics.parse_cli_json(banner + '[{"name": "backend"}]\n'), [{"name": "backend"}])
        with self.assertRaises(RuntimeError):
            metrics.parse_cli_json("not json")

    def test_buildkit_total(self):
        output = "ID\tRECLAIMABLE\tSIZE\nabc\ttrue\t9GB\nReclaimable:\t1.5GB\nTotal:\t\t5.25GB\n"
        with patch.object(metrics, "docker", return_value=output):
            self.assertEqual(metrics.buildkit_cache_bytes(), 5_250_000_000)
        with patch.object(metrics, "docker", return_value="ID\n"), self.assertRaises(RuntimeError):
            metrics.buildkit_cache_bytes()
        self.assertEqual(metrics.parse_size("2GiB"), 2 * GIB)

    def test_command_failure_does_not_reveal_the_service_id(self):
        uuid = "abcdefghijklmnopqrstuvwx"
        failed = subprocess.CompletedProcess([], 1, "", "secret detail")
        with patch.object(metrics.subprocess, "run", return_value=failed):
            # The id must be hidden wherever it appears, not only after the fourth word.
            for command in (["coolify", "app", "deployments", "list", uuid], ["coolify", "app", "get", uuid]):
                with self.assertRaises(RuntimeError) as caught:
                    metrics.run(*command)
                self.assertEqual(
                    str(caught.exception), f"{' '.join(command[:-1])} <uuid> failed with exit code 1"
                )
        self.assertEqual(metrics.redact(f"{uuid}-123 a{uuid} {'a' * 40}"), f"<uuid>-123 a{uuid} {'a' * 40}")


class DiskTests(unittest.TestCase):
    def test_targets_and_missing_fridge(self):
        disk = SimpleNamespace(used=70 * GIB, free=30 * GIB)
        with patch.object(metrics.shutil, "disk_usage", return_value=disk), patch.object(
            metrics.os.path, "ismount", return_value=False
        ):
            report = metrics.disk_report()
        self.assertEqual(report["root_used_percent"], {"value": 70, "target": 60, "ok": False})
        self.assertEqual(report["root_free_gib"], {"value": 30, "target": 20, "ok": True})
        self.assertIsNone(report["fridge_used_percent"]["ok"])


class ScorecardTests(unittest.TestCase):
    def run_main(self, *argv, missing=()):
        apps = [{"uuid": f"id-{name}", "name": name} for name in metrics.APPS if name not in missing]

        def fake_run(*args):
            command = [arg for arg in args if arg not in ("sudo", "-n")]
            if command[:3] == ["coolify", "app", "list"]:
                return json.dumps(apps)
            if command[:4] == ["coolify", "app", "deployments", "list"]:
                return json.dumps([deployment("10:00", "11:00")])
            if command[:3] == ["docker", "image", "ls"]:
                return "\n".join(
                    f"id-{name}\t{tag}\tsha256:{name}{tag}\t2026-01-0{tag}" for name in metrics.APPS for tag in "12"
                )
            if command[:2] == ["docker", "ps"]:
                return "container\n"
            if command[:3] == ["docker", "container", "inspect"]:
                return "sha256:backend2\n"
            if command[:3] == ["docker", "image", "inspect"]:
                return "\n".join(json.dumps(["base", "deps", image]) for image in command[5:])
            if command[:3] == ["docker", "buildx", "du"]:
                return "Total:\t1GB\n"
            raise AssertionError(command)

        disk = SimpleNamespace(used=50 * GIB, free=50 * GIB)
        out = io.StringIO()
        with patch.object(metrics, "run", fake_run), patch.object(
            metrics.shutil, "disk_usage", return_value=disk
        ), patch.object(metrics.os.path, "ismount", return_value=True), contextlib.redirect_stdout(out):
            code = metrics.main(list(argv))
        return code, out.getvalue()

    def test_json_scorecard(self):
        code, output = self.run_main("--json")
        report = json.loads(output)
        self.assertEqual(code, 0)
        self.assertEqual(list(report["apps"]), list(metrics.APPS))
        self.assertEqual(
            report["apps"]["Compute"]["layer_reuse"], {"shared_layers": 2, "total_layers": 3, "ratio": 0.667}
        )
        self.assertEqual(report["host"]["buildkit_cache_bytes"], 10**9)
        self.assertNotIn("id-", output)

    def test_table_reports_a_missing_app_and_still_scores_the_rest(self):
        code, output = self.run_main(missing=("Crowdset",))
        self.assertEqual(code, 1)
        self.assertIn("2/3 (67%)", output)
        self.assertIn("Crowdset: expected one Coolify app named Crowdset, found 0", output)


if __name__ == "__main__":
    unittest.main()
