import os
from pathlib import Path
import subprocess
import tempfile
import unittest

SCRIPTS = Path(__file__).resolve().parent
HEADER = "ts,kind,name,cpu_pct,mem_mib,pids"


class Sandbox(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.log = self.root / "metrics.csv"

    def run_script(self, name, *args, **env):
        return subprocess.run(
            ["bash", str(SCRIPTS / name), *args],
            env={**os.environ, "VPS_METRICS_LOG": str(self.log), **env},
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=60,
        )


class TrendTests(Sandbox):
    def trend(self, *rows, flags=()):
        self.log.write_text("\n".join([HEADER, *rows]) + "\n")
        result = self.run_script("vps-health.sh", "--trend", *flags)
        self.assertEqual(result.returncode, 0, result.stderr)
        return [line.split() for line in result.stdout.splitlines()]

    def test_host_and_container_trends(self):
        lines = self.trend(
            "2026-01-01T00:00:00Z,host,system,5.0,avail=3000M;swap=10M,200",
            "2026-01-01T00:00:00Z,ctr,api,1.0,100.0,10",
            "2026-01-01T00:00:00Z,ctr,web,1.0,300.5,4",
            "2026-01-01T00:05:00Z,host,system,5.0,"
            "avail=900M;swap=400M;root=50%;root_avail=40000M;fridge=70%;fridge_avail=9000M,200",
            "2026-01-01T00:05:00Z,ctr,api,1.0,250.0,11",
            "2026-01-01T00:10:00Z,host,system,5.0,"
            "avail=2000M;swap=100M;root=62%;root_avail=30000M;fridge=65%;fridge_avail=9500M,200",
            "2026-01-01T00:10:00Z,ctr,api,1.0,180.0,12",
        )
        self.assertIn("Memory available 3 3000M 2000M -1000M 900M".split(), lines)
        self.assertIn("Swap used 3 10M 100M +90M 400M".split(), lines)
        self.assertIn("Root disk used 2 50% 62% +12% 62%".split(), lines)
        self.assertIn("Root disk available 2 40000M 30000M -10000M 30000M".split(), lines)
        self.assertIn("Fridge used 2 70% 65% -5% 70%".split(), lines)
        api = "api 3 100.0M 180.0M +80.0M 250.0M 12".split()
        web = "web 1 300.5M 300.5M +0.0M 300.5M 4".split()
        self.assertLess(lines.index(web), lines.index(api))

    def test_host_pairs_are_found_in_any_column_and_bad_rows_are_skipped(self):
        lines = self.trend(
            "2026-01-01T00:00:00Z,host,system,avail=1500M;swap=0M,0,0",
            "2026-01-01T00:00:00Z,ctr,api,1.0,,",
            "2026-01-01T00:00:00Z,ctr",
            "2026-01-01T00:05:00Z,ctr,api,1.0,42.0,3",
        )
        self.assertIn("Memory available 1 1500M 1500M +0M 1500M".split(), lines)
        self.assertIn("Fridge used 0 no data".split(), lines)
        self.assertIn("api 1 42.0M 42.0M +0.0M 42.0M 3".split(), lines)

    def test_past_containers_are_hidden_unless_all_is_given(self):
        rows = [
            "2026-01-01T00:00:00Z,host,system,5.0,avail=3000M;swap=10M,200",
            *(f"2026-01-01T00:00:00Z,ctr,old-{number:02},1.0,{100 + number}.0,2" for number in range(40)),
            "2026-01-01T00:05:00Z,ctr,live-big,1.0,500.0,9",
            "2026-01-01T00:05:00Z,ctr,live-small,1.0,1.0,1",
            # Docker did not answer for the newest sample, so it holds the host only.
            "2026-01-01T00:10:00Z,host,system,5.0,avail=2000M;swap=10M,200",
        ]
        names = {f"old-{number:02}" for number in range(40)} | {"live-big", "live-small"}

        lines = self.trend(*rows)
        shown = [line[0] for line in lines if line and line[0] in names]
        # The 15 largest peaks are live-big and 14 past containers. live-small shows because it is live.
        self.assertEqual(shown, ["live-big", *(f"old-{number}" for number in range(39, 25, -1)), "live-small"])
        self.assertIn("26 past containers hidden. Add --all to list them.".split(), lines)
        self.assertLess(lines.index("Memory available 2 3000M 2000M -1000M 2000M".split()),
                        lines.index("--- CONTAINER MEMORY ---".split()))

        lines = self.trend(*rows, flags=["--all"])
        self.assertEqual({line[0] for line in lines if line and line[0] in names}, names)
        self.assertNotIn("hidden.", [word for line in lines for word in line])

    def test_missing_or_empty_log_and_bad_flag(self):
        self.assertIn("No metrics logged yet", self.run_script("vps-health.sh", "--trend").stdout)
        self.log.write_text(HEADER + "\n")
        self.assertEqual(self.run_script("vps-health.sh", "--trend").returncode, 0)
        for flags in (["--trends"], ["--all"], ["--trend", "--everything"]):
            self.assertEqual(self.run_script("vps-health.sh", *flags).returncode, 2)


class LoggerTests(Sandbox):
    def setUp(self):
        super().setUp()
        self.bin, self.proc = self.root / "bin", self.root / "proc"
        self.bin.mkdir()
        for pid in ("1", "22"):
            (self.proc / pid).mkdir(parents=True)
        (self.proc / "stat").write_text("cpu  100 0 100 800 0 0 0 0 0 0\n")
        (self.proc / "meminfo").write_text(
            "MemTotal: 4194304 kB\nMemAvailable: 2097152 kB\nSwapTotal: 1048576 kB\nSwapFree: 524288 kB\n"
        )
        self.stub("timeout", 'shift; exec "$@"')
        self.stub("docker", "echo 'api,1.50%,100.5MiB / 1GiB,12'; echo 'web,0.00%,1.5GiB / 2GiB,3'")
        self.stub("df", 'echo header; if [ "$2" = / ]; then echo "d 1 1 30000 55% /"; else echo "f 1 1 800 91% /f"; fi')
        self.stub("mountpoint", "exit 0")

    def stub(self, name, body):
        path = self.bin / name
        path.write_text(f"#!/bin/sh\n{body}\n")
        path.chmod(0o700)

    def sample(self):
        result = self.run_script(
            "vps-metrics-log.sh", VPS_METRICS_PROC=str(self.proc), PATH=f"{self.bin}:{os.environ['PATH']}"
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        return [line.split(",", 1)[-1] for line in self.log.read_text().splitlines()]

    def test_rows_keep_the_existing_columns(self):
        self.assertEqual(self.sample(), [
            "kind,name,cpu_pct,mem_mib,pids",
            "host,system,0.0,2048,avail=2048M;swap=512M;root=55%;root_avail=30000M;fridge=91%;fridge_avail=800M",
            "ctr,api,1.50,100.5,12",
            "ctr,web,0.00,1536.0,3",
        ])
        self.sample()
        self.assertEqual(self.log.read_text().count(HEADER), 1)
        trend = self.run_script("vps-health.sh", "--trend").stdout
        self.assertRegex(trend, r"Fridge used +2 +91% +91%")

    def test_host_row_survives_a_missing_fridge_and_docker(self):
        self.stub("mountpoint", "exit 1")
        self.stub("docker", "exit 1")
        rows = self.sample()
        self.assertEqual(len(rows), 2)
        self.assertTrue(rows[1].endswith("root=55%;root_avail=30000M"), rows[1])

    def test_symlinked_log_is_refused(self):
        victim = self.root / "victim"
        victim.write_text("keep")
        for target in (victim, self.root / "missing"):
            self.log.symlink_to(target)
            result = self.run_script("vps-metrics-log.sh", VPS_METRICS_PROC=str(self.proc))
            self.assertEqual(result.returncode, 1)
            self.assertIn("symlink", result.stderr)
            self.log.unlink()
        self.assertEqual(victim.read_text(), "keep")
        self.assertFalse((self.root / "missing").exists())

    def live(self, journal="exit 1", **env):
        """Run the live report with stand-in system commands."""
        self.stub("sudo", 'shift; exec "$@"')
        for name in ("vmstat", "free", "uptime"):
            self.stub(name, "echo ok")
        self.stub("nproc", "echo 2")
        self.stub("journalctl", f'echo "$*" >>"{self.root}/journal-calls"\n{journal}')
        # An empty variable counts as unset.
        clean = dict.fromkeys(["VPS_PROFILE", "VPS_MEM_WARN_MB", "VPS_DISK_PRESSURE_GB"], "")
        return self.run_script("vps-health.sh", PATH=f"{self.bin}:{os.environ['PATH']}", **{**clean, **env})

    def live_oom_section(self, journal):
        result = self.live(journal)
        self.assertEqual(result.returncode, 0, result.stderr)
        return result.stdout.split("--- RECENT OOM KILLS (30d) ---\n")[1].splitlines()

    def test_oom_kills_are_filtered_by_the_journal(self):
        matches = 'case "$*" in *--grep*) for i in 1 2 3 4 5 6 7; do echo "kill $i"; done ;; esac'
        self.assertEqual(self.live_oom_section(matches), [f"kill {number}" for number in range(3, 8)])
        calls = (self.root / "journal-calls").read_text().splitlines()
        self.assertEqual(calls[-1], "-q -k --since 30 days ago --grep=oom-killer|killed process")
        # journalctl exits 1 both when nothing matches and when it cannot read the journal.
        self.assertEqual(self.live_oom_section('case "$*" in *--grep*) exit 1 ;; esac'), ["None"])
        self.assertEqual(self.live_oom_section("exit 1"), ["Unavailable"])

    def test_live_headings_show_the_limits_of_the_profile(self):
        standard = ["--- MEMORY & SWAP (watch available < 2 GiB) ---", "--- DISK (watch root > 70%, Fridge > 85%) ---"]
        nano = [
            "--- MEMORY & SWAP (watch available < 512 MiB) ---",
            "--- DISK (watch root > 75% or < 4 GiB free, Fridge > 85%) ---",
        ]
        custom = [
            "--- MEMORY & SWAP (watch available < 3 GiB) ---",
            "--- DISK (watch root > 75% or < 6 GiB free, Fridge > 85%) ---",
        ]
        for env, expected in (
            ({}, standard),
            ({"VPS_PROFILE": "standard"}, standard),
            ({"VPS_PROFILE": "nano"}, nano),
            ({"VPS_PROFILE": "nano", "VPS_MEM_WARN_MB": "3072", "VPS_DISK_PRESSURE_GB": "6"}, custom),
        ):
            with self.subTest(env=env):
                result = self.live(**env)
                self.assertEqual(result.returncode, 0, result.stderr)
                headings = [line for line in result.stdout.splitlines() if line.startswith(("--- MEMORY", "--- DISK"))]
                self.assertEqual(headings, expected)

    def test_live_limits_match_the_guard(self):
        from scripts.vps_disk import PROFILES

        script = (SCRIPTS / "vps-health.sh").read_text()
        nano, standard = PROFILES["nano"], PROFILES["standard"]
        self.assertIn(f"standard) mem_warn={standard.mem_warn_mb} root_warn={standard.root_warn_pct} ", script)
        self.assertIn(
            f"nano) mem_warn={nano.mem_warn_mb} root_warn={nano.root_warn_pct} disk_floor={nano.disk_pressure_gb} ", script
        )

    def test_bad_live_limits_are_refused(self):
        for env, name in (
            ({"VPS_PROFILE": "tiny"}, "VPS_PROFILE"),
            ({"VPS_MEM_WARN_MB": "0"}, "VPS_MEM_WARN_MB"),
            ({"VPS_MEM_WARN_MB": "2G"}, "VPS_MEM_WARN_MB"),
            ({"VPS_DISK_PRESSURE_GB": "-1"}, "VPS_DISK_PRESSURE_GB"),
        ):
            with self.subTest(env=env):
                result = self.live(**env)
                self.assertEqual((result.returncode, result.stdout), (2, ""))
                self.assertIn(f"{name} must be", result.stderr)

    def test_log_is_trimmed_to_the_newest_lines(self):
        old = [f"t{number},ctr,api,0,1.0,1" for number in range(41997)]
        self.log.write_text("\n".join([HEADER, *old]) + "\n")
        self.sample()
        lines = self.log.read_text().splitlines()
        self.assertEqual(len(lines), 40000)
        self.assertEqual(lines[0], HEADER)
        self.assertIn(",ctr,web,", lines[-1])
        self.assertEqual(self.log.stat().st_mode & 0o777, 0o644)
        self.assertEqual(sorted(path.name for path in self.root.iterdir()), ["bin", "metrics.csv", "proc"])


if __name__ == "__main__":
    unittest.main()
