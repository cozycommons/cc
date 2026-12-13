"""Bounded collision-mesh loader and flash simulation helper for Cozy Coach.

Resolves the active private map pack from `CoachMapAssetStore`, builds/opens a
compact memory-mapped `.collision.idx` beside the unpacked `.collision.tri.gz`,
and runs calibrated flash trajectory, floor blind-coverage, and enemy dodge-window
physics via `coach.flash_sim`.
"""
from __future__ import annotations

from collections import OrderedDict
from pathlib import Path
import threading
from typing import Any

from . import flash_sim
from .assets import CoachMapAssetStore
from .constants import validate_game_id, validate_map_id

MAX_MAPPED_MESHES = 3


class CollisionMeshCache:
    """Thread-safe LRU cache of memory-mapped CollisionMesh instances."""

    def __init__(self, *, max_meshes: int = MAX_MAPPED_MESHES) -> None:
        self.max_meshes = max(1, max_meshes)
        self._lock = threading.RLock()
        self._meshes: OrderedDict[Path, flash_sim.CollisionMesh] = OrderedDict()

    def get(self, collision_gz: Path) -> flash_sim.CollisionMesh:
        key = collision_gz.resolve()
        with self._lock:
            mesh = self._meshes.get(key)
            if mesh is not None:
                self._meshes.move_to_end(key)
                return mesh

        loaded = flash_sim.CollisionMesh.load(key)

        with self._lock:
            existing = self._meshes.get(key)
            if existing is not None:
                loaded.close()
                self._meshes.move_to_end(key)
                return existing
            self._meshes[key] = loaded
            self._meshes.move_to_end(key)
            while len(self._meshes) > self.max_meshes:
                # Drop our cache reference without closing so in-flight raycasts finish;
                # CollisionMesh.__del__ closes the mmap once the last holder releases it.
                self._meshes.popitem(last=False)
            return loaded

    def close_all(self) -> None:
        with self._lock:
            self._meshes.clear()


_MESH_CACHE = CollisionMeshCache()


def _find_collision_file(root: Path, manifest: dict[str, Any]) -> Path:
    files = manifest.get("files") or {}
    for fname, meta in files.items():
        if isinstance(meta, dict) and meta.get("role") == "collision":
            cand = root / "files" / fname
            if cand.is_file():
                return cand
    raise LookupError("Installed map package does not contain a collision mesh")


def simulate_throw(
    assets: CoachMapAssetStore,
    *,
    game_id: str,
    map_id: str,
    origin_cm: tuple[float, float, float],
    yaw_deg: float,
    pitch_deg: float,
    kind: str = "overhand",
    version_sha256: str | None = None,
    enemies: list[dict[str, Any]] | None = None,
    smokes: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Run one calibrated flash simulation + floor coverage + enemy dodge checks."""
    game_id = validate_game_id(game_id)
    map_id = validate_map_id(map_id)
    if kind not in ("overhand", "underhand"):
        raise ValueError("kind must be 'overhand' or 'underhand'")

    root, row = assets.ensure_unpacked(game_id, map_id, version_sha256=version_sha256)
    collision_gz = _find_collision_file(root, row.get("manifest_json") or {})
    mesh = _MESH_CACHE.get(collision_gz)

    lab = flash_sim.evaluate_flash_lab(mesh, origin_cm, yaw_deg, pitch_deg, kind=kind)
    verdicts: list[dict[str, Any]] = []
    pop = lab.get("pop")
    if pop and enemies:
        for enemy in enemies[:10]:
            pos = enemy.get("eye_cm") or enemy.get("pos_cm")
            if not (isinstance(pos, (list, tuple)) and len(pos) == 3):
                continue
            eye = (float(pos[0]), float(pos[1]), float(pos[2]))
            enemy_yaw = float(enemy["yaw_deg"]) if enemy.get("yaw_deg") is not None else None
            dw = flash_sim.dodge_window_ms(mesh, lab["path"], pop, eye, enemy_yaw, times_are_ms=False)
            verdicts.append({
                "id": str(enemy.get("id") or ""),
                "label": str(enemy.get("label") or ""),
                "blinded": dw is not None,
                "dodge_ms": dw,
                "pop_flash": dw is not None and dw <= flash_sim.POP_FLASH_MS,
            })

    return {
        "game_id": game_id,
        "map_id": map_id,
        "version_sha256": str(row["version_sha256"]),
        "kind": kind,
        "fuse_s": lab.get("fuse_s"),
        "bounces": lab.get("bounces", []),
        "pop": pop,
        "path": lab.get("path", []),
        "coverage": lab.get("coverage", []),
        "blinded_spots": lab.get("blinded_spots", 0),
        "pop_spots": lab.get("pop_spots", 0),
        "verdict": lab.get("verdict", ""),
        "verdicts": verdicts,
    }
