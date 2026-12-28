import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

SCRIPTS = Path(__file__).resolve().parent
SCRIPT = SCRIPTS / "cozy-firewall-guard.sh"
CHAIN = "COZY-FW-GUARD"
PORTS = ("8000", "6001", "6002")

# A small stateful iptables: enough of -S, -C, -I, -D and restore for the guard. Each chain
# is a file with one rule per line. It is shell because the guard calls it many times.
IPTABLES = r"""#!/bin/bash
tool="${0##*/}"
table="$STATE/${tool%-restore}"
[ -d "$table" ] || { echo "Permission denied (you must be root)" >&2; exit 4; }
[ "$1 $2" = "-w 10" ] || exit 9
shift 2
if [ "$tool" != "${tool%-restore}" ]; then
  [ "$*" = --noflush ] || exit 9
  read -r line; [ "$line" = "*filter" ] || exit 9
  while read -r flag chain rule; do
    case "$flag" in
      :*) : >"$table/${flag#:}" ;;
      -A) echo "$rule" >>"$table/$chain" ;;
      COMMIT) echo "$tool restore" >>"$STATE/changes"; exit 0 ;;
      *) exit 9 ;;
    esac
  done
  exit 9
fi
action="$1" chain="$2"
shift 2
file="$table/$chain"
[ -f "$file" ] || { echo "No chain/target/match by that name." >&2; exit 1; }
case "$action" in
  -S)
    if [ "$chain" = INPUT ]; then echo "-P INPUT DROP"; else echo "-N $chain"; fi
    while read -r rule; do echo "-A $chain $rule"; done <"$file" ;;
  -C) while read -r rule; do [ "$rule" != "$*" ] || exit 0; done <"$file"; exit 1 ;;
  -I)
    [ -z "$INSERT_FAILS" ] && [ "$1" = 1 ] || exit 4
    shift
    rules="$(cat "$file")"
    { echo "$*"; [ -z "$rules" ] || echo "$rules"; } >"$file"
    echo "$tool insert $chain" >>"$STATE/changes" ;;
  -D)
    rules="$(sed "$1d" "$file")"
    { [ -z "$rules" ] || echo "$rules"; } >"$file"
    echo "$tool delete $chain" >>"$STATE/changes" ;;
  *) exit 9 ;;
esac
"""

IP = """#!/bin/sh
case "$*" in
  "route show default") cat "$STATE/route4" ;;
  "-6 route show default") cat "$STATE/route6" ;;
  *) exit 9 ;;
esac
"""


class GuardTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.state, self.bin = Path(folder.name) / "state", Path(folder.name) / "bin"
        self.state.mkdir()
        self.bin.mkdir()
        for name in ("iptables", "ip6tables", "iptables-restore", "ip6tables-restore"):
            self.stub(name, IPTABLES)
        self.stub("ip", IP)
        self.routes("default via 192.0.2.1 dev eth0 proto static\n", "default via fe80::1 dev eth0 metric 1024\n")
        for tool in ("iptables", "ip6tables"):
            self.save(tool, {"INPUT": ["-j ufw-before-input"], "DOCKER-USER": ["-j RETURN"], "FORWARD": []})

    def stub(self, name, body):
        path = self.bin / name
        path.write_text(body)
        path.chmod(0o700)

    def routes(self, ipv4, ipv6=""):
        (self.state / "route4").write_text(ipv4)
        (self.state / "route6").write_text(ipv6)

    def save(self, tool, chains):
        shutil.rmtree(self.state / tool, ignore_errors=True)
        (self.state / tool).mkdir()
        for chain, rules in chains.items():
            (self.state / tool / chain).write_text("".join(rule + "\n" for rule in rules))

    def load(self, tool):
        return {path.name: path.read_text().splitlines() for path in (self.state / tool).iterdir()}

    def changes(self):
        path = self.state / "changes"
        return path.read_text().splitlines() if path.exists() else []

    def run_script(self, *args, **env):
        return subprocess.run(
            ["bash", str(SCRIPT), *args],
            env={**os.environ, "PATH": f"{self.bin}:{os.environ['PATH']}", "STATE": str(self.state), **env},
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=60,
        )

    def expected(self, *interfaces):
        return [f"-i {name} -j RETURN" for name in ("lo", "tailscale0", "docker0", "br-+")] + [
            f"-i {name} -p tcp -m conntrack --ctorigdstport {port} --ctdir ORIGINAL -j DROP"
            for name in interfaces for port in PORTS
        ]

    def test_apply_guards_both_families_and_keeps_other_rules(self):
        result = self.run_script("--apply")
        self.assertEqual(result.returncode, 0, result.stderr)
        for tool in ("iptables", "ip6tables"):
            with self.subTest(tool=tool):
                self.assertEqual(self.load(tool), {
                    "INPUT": [f"-j {CHAIN}", "-j ufw-before-input"],
                    "DOCKER-USER": [f"-j {CHAIN}", "-j RETURN"],
                    "FORWARD": [],
                    CHAIN: self.expected("eth0"),
                })

    def test_drops_match_the_original_port_on_the_public_interface_only(self):
        self.run_script("--apply")
        drops = [rule for rule in self.load("iptables")[CHAIN] if rule.endswith("DROP")]
        self.assertEqual(len(drops), 3)
        for rule in drops:
            self.assertTrue(rule.startswith("-i eth0 -p tcp "), rule)
            self.assertIn("--ctdir ORIGINAL", rule)
            self.assertNotIn("--dport", rule)

    def test_second_apply_changes_nothing(self):
        self.run_script("--apply")
        before = self.changes()
        result = self.run_script("--apply")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.changes(), before)

    def test_apply_repairs_drift(self):
        self.run_script("--apply")
        wanted = self.load("iptables")
        for name, broken in (
            ("rule removed", {**wanted, CHAIN: wanted[CHAIN][:-1]}),
            ("extra rule", {**wanted, CHAIN: ["-j RETURN", *wanted[CHAIN]]}),
            ("jump not first", {**wanted, "INPUT": ["-j ufw-before-input", f"-j {CHAIN}"]}),
            ("jump repeated", {**wanted, "INPUT": [f"-j {CHAIN}", "-j ufw-before-input", f"-j {CHAIN}"]}),
            ("jump removed", {**wanted, "DOCKER-USER": ["-j RETURN"]}),
        ):
            with self.subTest(name):
                self.save("iptables", broken)
                self.assertEqual(self.run_script("--apply").returncode, 0)
                self.assertEqual(self.load("iptables"), wanted)

    def test_dry_run_is_the_default_and_changes_nothing(self):
        for args in ((), ("--dry-run",)):
            result = self.run_script(*args)
            self.assertEqual(result.returncode, 0, result.stderr)
            for rule in self.expected("eth0"):
                self.assertIn(f"-A {CHAIN} {rule}", result.stdout)
            self.assertIn("Dry run", result.stdout)
        self.assertEqual(self.changes(), [])

    def test_unreadable_firewall_previews_but_does_not_apply(self):
        for tool in ("iptables", "ip6tables"):
            shutil.rmtree(self.state / tool)
        self.assertEqual(self.run_script("--dry-run").returncode, 0)
        result = self.run_script("--apply")
        self.assertEqual(result.returncode, 1)
        self.assertIn("run as root", result.stderr)

    def test_interface_detection(self):
        for ipv4, ipv6, wanted in (
            ("default via 192.0.2.1 dev ens3 metric 100\n", "", ("ens3",)),
            ("default via 192.0.2.1 dev ens3\n", "default via fe80::1 dev ens4\n", ("ens3", "ens4")),
            ("default proto static\n\tnexthop via 192.0.2.1 dev ens3 weight 1\n"
             "\tnexthop via 192.0.2.2 dev ens4 weight 1\n", "", ("ens3", "ens4")),
        ):
            with self.subTest(wanted=wanted):
                self.routes(ipv4, ipv6)
                self.assertEqual(self.run_script("--apply").returncode, 0)
                self.assertEqual(self.load("iptables")[CHAIN], self.expected(*wanted))
        self.routes("")
        self.assertIn("no default route", self.run_script("--apply").stderr)

    def test_iface_overrides_detection(self):
        self.routes("")
        self.assertEqual(self.run_script("--apply", "--iface", "wan0", "--iface", "wan0").returncode, 0)
        self.assertEqual(self.load("ip6tables")[CHAIN], self.expected("wan0"))

    def test_private_and_malformed_interfaces_are_refused(self):
        for name in ("lo", "tailscale0", "docker0", "br-abc", "veth1", "eth+", "-j", "a b;c", "x" * 16, ""):
            with self.subTest(name=name):
                self.assertNotEqual(self.run_script("--apply", "--iface", name).returncode, 0)
        self.assertEqual(self.run_script("--iface").returncode, 2)
        self.assertEqual(self.run_script("--nope").returncode, 2)
        self.assertEqual(self.changes(), [])

    def test_missing_docker_chain(self):
        chains = {"INPUT": [], "FORWARD": []}
        self.save("ip6tables", chains)
        self.assertEqual(self.run_script("--apply").returncode, 0)
        self.assertEqual(self.load("ip6tables")["INPUT"], [f"-j {CHAIN}"])
        self.save("iptables", chains)
        result = self.run_script("--apply")
        self.assertEqual(result.returncode, 1)
        self.assertIn("NOT protected", result.stderr)
        self.assertEqual(self.load("iptables")["INPUT"], [f"-j {CHAIN}"])

    def test_failed_insert_deletes_nothing(self):
        chains = {"INPUT": ["-j ufw-before-input", f"-j {CHAIN}"], "DOCKER-USER": []}
        self.save("iptables", chains)
        self.assertEqual(self.run_script("--apply", INSERT_FAILS="1").returncode, 1)
        self.assertEqual(self.load("iptables")["INPUT"], chains["INPUT"])

    def test_unit_reapplies_after_docker(self):
        unit = (SCRIPTS / "systemd" / "cozy-firewall-guard.service").read_text().splitlines()
        self.assertIn("docker.service", next(line for line in unit if line.startswith("After=")))
        self.assertIn("PartOf=docker.service", unit)
        self.assertIn("ExecStart=/usr/local/sbin/cozy-firewall-guard --apply", unit)
        self.assertIn("docker.service", next(line for line in unit if line.startswith("WantedBy=")))


if __name__ == "__main__":
    unittest.main()
