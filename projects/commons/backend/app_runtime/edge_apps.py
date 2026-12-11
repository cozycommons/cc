"""Reconcile declared Cloudflare Workers with the Apps registry."""

import hashlib
import json
import logging
import re
import time
from uuid import UUID

from .core import canonical_role, slug

VISIBILITIES = ("private", "public")


def reconcile_edge_apps(store, manifest_path) -> str | None:
    if manifest_path is None:
        return None
    raw_bytes = manifest_path.read_bytes()
    manifest_sha256 = hashlib.sha256(raw_bytes).hexdigest()
    manifest = json.loads(raw_bytes)
    if not isinstance(manifest, dict) or not isinstance(manifest.get("apps"), list):
        raise ValueError("Edge app manifest must contain an apps list")
    declared = {}
    hosts = set()
    bindings = set()
    for index, entry in enumerate(manifest["apps"]):
        try:
            name = slug(entry["slug"])
            if name == "cc-app-edge":
                raise ValueError(f"reserved slug {name}")
            host = entry["host"]
            if host != f"{name}.cozycommons.dev":
                raise ValueError("host must match the app slug")
            binding = entry["binding"]
            if not re.fullmatch(r"[A-Z][A-Z0-9_]*", binding):
                raise ValueError("binding must be an uppercase identifier")
            if entry["project_dir"] != f"projects/{name}":
                raise ValueError("project_dir must match the app slug")
            owner = entry["owner"]
            if not isinstance(owner, str) or str(UUID(owner)) != owner:
                raise ValueError("owner must be a canonical UUID")
            visibility = entry["visibility"]
            if visibility not in VISIBILITIES:
                raise ValueError("visibility must be private or public")
            if name in declared:
                raise ValueError(f"duplicate slug {name}")
            if host in hosts or binding in bindings:
                raise ValueError("duplicate host or binding")
        except (KeyError, TypeError, ValueError) as exc:
            raise ValueError(f"Invalid edge app manifest entry at index {index}: {exc}") from exc
        declared[name] = (owner, visibility)
        hosts.add(host)
        bindings.add(binding)

    with store.write_transaction():
        updates = []
        for record in store.all():
            name = record["name"]
            retired = name in {"jason-health", "shell-eval", "one-more"}
            if name not in declared and (record.get("runtime") == "edge" or retired):
                updates.append({**record, "archived_at": time.time()})
        for name, (owner, visibility) in declared.items():
            now = time.time()
            existing = store.get(name, include_archived=True)
            if existing is not None:
                if existing.get("runtime") not in {"edge", "cloudflare"} or existing.get("sandbox_id"):
                    raise ValueError(f"Refusing to convert existing app {name} to the edge runtime")
                owners = {user for user, role in existing.get("members", {}).items() if role == "owner"}
                pinned = existing.get("owner")
                if (pinned is not None and pinned != owner) or (owners and owner not in owners):
                    raise ValueError(f"Conflicting owner for edge app {name}")
            record = dict(existing) if existing is not None else {"name": name, "members": {}, "routes": {}, "created_at": now}
            record.pop("archived_at", None)
            record.pop("allocation_key", None)
            record["members"] = {user: canonical_role(role) for user, role in record.get("members", {}).items()}
            record["members"][owner] = "owner"
            record["confirmed_members"] = sorted(set(record.get("confirmed_members", [])) | {owner})
            record["routes"] = {
                **record.get("routes", {}),
                "default": {
                    "port": 443,
                    "public": visibility == "public",
                    "viewers": True,
                },
            }
            record.update(owner=owner, runtime="edge", status="running")
            if record != existing:
                record["updated_at"] = now
                updates.append(record)
        store.put_apps(updates)
    archived = [record["name"] for record in store.all(include_archived=True) if "archived_at" in record]
    logging.getLogger("uvicorn.error").info("Apps manifest reconciled, %d active Workers, archived slugs %s",
                                            len(declared), sorted(archived))
    return manifest_sha256
