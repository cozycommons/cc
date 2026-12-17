#!/usr/bin/env bash
set -euo pipefail

docker logout >/dev/null 2>&1 || true
sudo docker logout >/dev/null 2>&1 || true
sudo python3 -c '
import json, pathlib
p = pathlib.Path("/etc/docker/daemon.json")
data = json.loads(p.read_text()) if p.exists() else {}
mirrors = [m for m in data.get("registry-mirrors", []) if m != "https://mirror.gcr.io"]
data["registry-mirrors"] = ["https://mirror.gcr.io", *mirrors]
p.write_text(json.dumps(data, indent=2) + "\n")
'
sudo systemctl restart docker
