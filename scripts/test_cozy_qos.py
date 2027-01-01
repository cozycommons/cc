import os
from pathlib import Path
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).with_name("cozy-qos-apply.sh")
MIB = 1 << 20

# Reads the container table from a file and logs every update.
DOCKER = r"""#!/bin/sh
case "$1" in
  ps)
    [ -z "$DOCKER_PS_FAILS" ] || exit 1
    case "$*" in *--no-trunc*coolify.name*coolify.resourceName*) ;; *) exit 9 ;; esac
    cat "$STATE/containers" ;;
  inspect)
    for id; do :; done
    cat "$STATE/shares-$id" 2>/dev/null ;;
  update)
    [ "$2" = --cpu-shares ] || exit 9
    echo "$3" >"$STATE/shares-$4"
    echo "$4 $3" >>"$STATE/updates" ;;
  *) exit 9 ;;
esac
"""


class QosTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.state, self.cgroup, self.bin = (self.root / name for name in ("state", "cgroup", "bin"))
        for path in (self.state, self.cgroup, self.bin):
            path.mkdir()
        (self.cgroup / "cgroup.controllers").write_text("cpu memory\n")
        docker = self.bin / "docker"
        docker.write_text(DOCKER)
        docker.chmod(0o700)
        self.rows = []
        self.ids = {}

    def add(self, name, label="", resource="", driver="systemd", shares=0):
        cid = f"{len(self.rows) + 1:064x}"
        parent = self.cgroup / ("system.slice" if driver == "systemd" else "docker")
        directory = parent / (f"docker-{cid}.scope" if driver == "systemd" else cid)
        directory.mkdir(parents=True)
        (parent / "memory.low").write_text("0\n")
        (directory / "memory.low").write_text("0\n")
        (directory / "memory.high").write_text("max\n")
        (self.state / f"shares-{cid}").write_text(f"{shares}\n")
        self.rows.append(f"{cid}|{name}|{label}|{resource}")
        self.ids[name] = cid, directory
        return directory

    def run_script(self, *args, **env):
        (self.state / "containers").write_text("".join(row + "\n" for row in self.rows))
        return subprocess.run(
            ["bash", str(SCRIPT), *args],
            env={**os.environ, "PATH": f"{self.bin}:{os.environ['PATH']}", "STATE": str(self.state),
                 "COZY_QOS_CGROUP_ROOT": str(self.cgroup), **env},
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=60,
        )

    def updates(self):
        path = self.state / "updates"
        return path.read_text().splitlines() if path.exists() else []

    def settings(self, name):
        cid, directory = self.ids[name]
        return (
            int((self.state / f"shares-{cid}").read_text()),
            (directory / "memory.low").read_text().strip(),
            (directory / "memory.high").read_text().strip(),
        )

    def test_every_tier(self):
        # (container name, coolify.name, coolify.resourceName, shares, low MiB, high MiB)
        cases = [
            ("coolify-proxy", "", "", 2048, 32, None),
            ("id1-120000", "id1", "backend", 2048, 64, None),
            ("id2-120000", "id2", "frontend", 2048, 16, None),
            ("cozy-halo-server", "", "", 2048, 32, None),
            ("cozy-mcbeta-server", "", "", 2048, 32, None),
            ("cc-apps-hosted-proxy", "", "", 2048, 32, None),
            ("id3-120000", "id3", "crowdset", 256, None, 1024),
            ("id4-120000", "id4", "compute", 256, None, 256),
            ("chat-id5-120000", "", "", 256, None, 128),
            ("cc-apps-hosted-manager", "", "", 256, None, 256),
            ("coolify", "", "", 256, None, 384),
            ("coolify-db", "", "", 256, None, 128),
            ("coolify-redis", "", "", 256, None, 64),
            ("coolify-sentinel", "", "", 256, None, 64),
            ("coolify-log-drain", "", "", 256, None, 64),
            ("coolify-realtime", "", "", 256, None, None),
        ]
        for name, label, resource, *_ in cases:
            self.add(name, label, resource)
        result = self.run_script()
        self.assertEqual(result.returncode, 0, result.stderr)
        for name, _, _, shares, low, high in cases:
            with self.subTest(name=name):
                self.assertEqual(self.settings(name), (
                    shares, str(low * MIB) if low else "0", str(high * MIB) if high else "max",
                ))

    def test_labels_match_any_case_and_the_pre_cutover_name(self):
        self.add("a", "Crowdset")
        self.add("b", "id", "frontend-ghcr")
        self.add("c", "backend")
        self.assertEqual(self.run_script().returncode, 0)
        self.assertEqual(self.settings("a"), (256, "0", str(1024 * MIB)))
        self.assertEqual(self.settings("b"), (2048, str(16 * MIB), "max"))
        self.assertEqual(self.settings("c"), (2048, str(64 * MIB), "max"))

    def test_unknown_and_retired_containers_are_left_alone(self):
        self.add("postgres", "id", "some-database", shares=512)
        self.add("old", "id", "frontend-legacy-dockerfile")
        self.add("my-coolify-proxy")
        result = self.run_script()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.count("left alone"), 3)
        self.assertEqual(self.updates(), [])
        self.assertEqual(self.settings("postgres"), (512, "0", "max"))

    def test_parent_floor_covers_the_containers_and_is_never_lowered(self):
        self.add("coolify-proxy")
        self.add("x", "id", "backend")
        parent = self.cgroup / "system.slice" / "memory.low"
        self.assertEqual(self.run_script().returncode, 0)
        self.assertEqual(int(parent.read_text()), 96 * MIB)
        for value in (str(500 * MIB), "max"):
            parent.write_text(value)
            self.assertEqual(self.run_script().returncode, 0)
            self.assertEqual(parent.read_text(), value)

    def test_cgroupfs_driver(self):
        self.add("coolify-proxy", driver="cgroupfs")
        self.assertEqual(self.run_script().returncode, 0)
        self.assertEqual(self.settings("coolify-proxy"), (2048, str(32 * MIB), "max"))
        self.assertEqual(int((self.cgroup / "docker" / "memory.low").read_text()), 32 * MIB)

    def test_second_run_updates_nothing(self):
        self.add("coolify-proxy")
        self.add("coolify")
        self.run_script()
        self.assertEqual(len(self.updates()), 2)
        self.assertEqual(self.run_script().returncode, 0)
        self.assertEqual(len(self.updates()), 2)

    def test_dry_run_changes_nothing(self):
        self.add("coolify-proxy")
        self.add("coolify")
        result = self.run_script("--dry-run")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("memory.low=32M", result.stdout)
        self.assertEqual(self.updates(), [])
        self.assertEqual(self.settings("coolify-proxy"), (0, "0", "max"))
        self.assertEqual(self.settings("coolify"), (0, "0", "max"))
        self.assertEqual((self.cgroup / "system.slice" / "memory.low").read_text(), "0\n")

    def test_apply_is_an_explicit_name_for_the_default(self):
        self.add("coolify")
        result = self.run_script("--apply")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.settings("coolify"), (256, "0", str(384 * MIB)))
        self.assertEqual(self.run_script("--apply", "--dry-run").returncode, 2)

    def test_one_missing_container_does_not_stop_the_rest(self):
        gone = self.add("coolify-proxy")
        for path in gone.iterdir():
            path.unlink()
        gone.rmdir()
        self.add("coolify")
        result = self.run_script()
        self.assertEqual(result.returncode, 1)
        self.assertIn("no cgroup found for coolify-proxy", result.stderr)
        self.assertEqual(self.settings("coolify"), (256, "0", str(384 * MIB)))

    def test_failures_are_reported(self):
        self.assertEqual(self.run_script().returncode, 0)
        self.assertNotEqual(self.run_script(DOCKER_PS_FAILS="1").returncode, 0)
        self.assertEqual(self.run_script("--nope").returncode, 2)
        (self.cgroup / "cgroup.controllers").unlink()
        self.assertIn("cgroup v2", self.run_script().stderr)


if __name__ == "__main__":
    unittest.main()
