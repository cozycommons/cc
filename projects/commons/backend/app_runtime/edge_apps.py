"""Reconcile declared Cloudflare Workers with the Apps registry."""

import json
import time
from uuid import UUID

from .core import slug

VISIBILITIES = ("contributors", "members", "public")


def reconcile_edge_apps(store, manifest_path):
    manifest = json.loads(manifest_path.read_text())
    if not isinstance(manifest, dict) or not isinstance(manifest.get("apps"), list):
        raise ValueError("Edge app manifest must contain an apps list")
    declared = {}
    for index, entry in enumerate(manifest["apps"]):
        try:
            name = slug(entry["slug"])
            owner = entry["owner"]
            if not isinstance(owner, str) or str(UUID(owner)) != owner:
                raise ValueError("owner must be a canonical UUID")
            visibility = entry["visibility"]
            if visibility not in VISIBILITIES:
                raise ValueError("visibility must be contributors, members, or public")
            if name in declared:
                raise ValueError(f"duplicate slug {name}")
        except (KeyError, TypeError, ValueError) as exc:
            raise ValueError(f"Invalid edge app manifest entry at index {index}: {exc}") from exc
        declared[name] = (owner, visibility)

    with store.lock:
        for name, (owner, visibility) in declared.items():
            now = time.time()
            existing = store.get(name)
            record = dict(existing) if existing else {"name": name, "members": {}, "routes": {}, "created_at": now}
            record["members"] = {**record["members"], owner: "owner"}
            record["routes"] = {
                **record["routes"],
                "default": {
                    "port": 443,
                    "public": visibility == "public",
                    "viewers": visibility in ("members", "public"),
                },
            }
            record.update(owner=owner, runtime="edge", status="running")
            if record != existing:
                record["updated_at"] = now
                store.put(record)
