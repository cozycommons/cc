"""Bounded collision-mesh loader, smoke-aware flash simulator, and deadline-capped throw optimizer.

- Resolves the active private map pack from `CoachMapAssetStore` and memory-maps
  `.collision.idx` with safe GC-backed cache eviction.
- Enforces a strict process-wide concurrency gate (`Semaphore(1)` -> HTTP 429) and
  internal 400 ms search deadline inside `find_alternative_flash` so candidate sweeps
  never stall the shared Commons API process.
"""
from __future__ import annotations

from collections import OrderedDict
from collections.abc import Iterator
from contextlib import contextmanager
import math
from pathlib import Path
import threading
import time
from typing import Any

from . import flash_sim
from .assets import CoachMapAssetStore
from .constants import validate_game_id, validate_map_id

MAX_MAPPED_MESHES = 3
IMPROVE_DEADLINE_SECONDS = 0.40


class FlashSearchBusyError(RuntimeError):
    """Raised when another flash optimization search is already running on this worker."""


class CollisionMeshCache:
    """Thread-safe LRU cache of memory-mapped CollisionMesh instances with singleflight load."""

    def __init__(self, *, max_meshes: int = MAX_MAPPED_MESHES) -> None:
        self.max_meshes = max(1, max_meshes)
        self._lock = threading.RLock()
        self._key_locks: dict[Path, threading.Lock] = {}
        self._meshes: OrderedDict[Path, flash_sim.CollisionMesh] = OrderedDict()

    def _get_key_lock(self, key: Path) -> threading.Lock:
        with self._lock:
            lock = self._key_locks.get(key)
            if lock is None:
                lock = threading.Lock()
                self._key_locks[key] = lock
            return lock

    def get(self, collision_gz: Path) -> flash_sim.CollisionMesh:
        key = collision_gz.resolve()
        with self._lock:
            mesh = self._meshes.get(key)
            if mesh is not None:
                self._meshes.move_to_end(key)
                return mesh

        # Singleflight per key so concurrent misses never build `.collision.idx` twice.
        with self._get_key_lock(key):
            with self._lock:
                mesh = self._meshes.get(key)
                if mesh is not None:
                    self._meshes.move_to_end(key)
                    return mesh
            loaded = flash_sim.CollisionMesh.load(key)
            with self._lock:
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
_IMPROVE_SEMAPHORE = threading.Semaphore(1)
_REPLAY_PREP_SEMAPHORE = threading.Semaphore(2)


@contextmanager
def replay_prep_slot() -> Iterator[None]:
    if not _REPLAY_PREP_SEMAPHORE.acquire(blocking=False):
        raise FlashSearchBusyError("Replay processing is busy. Retry in a moment.")
    try:
        yield
    finally:
        _REPLAY_PREP_SEMAPHORE.release()


def _find_collision_file(root: Path, manifest: dict[str, Any]) -> Path:
    files = manifest.get("files") or {}
    for fname, meta in files.items():
        if isinstance(meta, dict) and meta.get("role") == "collision":
            cand = root / "files" / fname
            if cand.is_file():
                return cand
    raise LookupError("Installed map package does not contain a collision mesh")


def warm_collision_index(assets: CoachMapAssetStore, game_id: str, map_id: str, *, version_sha256: str | None = None) -> None:
    """Pre-build `.collision.idx` at map install/publish time so first user requests stay fast."""
    root, row = assets.ensure_unpacked(game_id, map_id, version_sha256=version_sha256)
    try:
        collision_gz = _find_collision_file(root, row.get("manifest_json") or {})
    except LookupError:
        return
    _MESH_CACHE.get(collision_gz)


def _actor_angle_deg(eye_cm: tuple[float, float, float], yaw_deg: float | None, pop_cm: list[float], pitch_deg: float = 0.0) -> float | None:
    if yaw_deg is None or len(pop_cm) < 4:
        return None
    dx = float(pop_cm[1]) - eye_cm[0]
    dy = float(pop_cm[2]) - eye_cm[1]
    dz = float(pop_cm[3]) - eye_cm[2]
    dist = math.sqrt(dx * dx + dy * dy + dz * dz)
    if dist < 1e-3:
        return 0.0
    fx, fy, fz = flash_sim.direction(yaw_deg, pitch_deg)
    dot = (dx * fx + dy * fy + dz * fz) / dist
    return round(math.degrees(math.acos(max(-1.0, min(1.0, dot)))), 1)


def _eval_actor_flash(
    mesh: flash_sim.CollisionMesh,
    path_cm: list[list[float]],
    pop_cm: list[float],
    actor: dict[str, Any],
    smokes_m: list[tuple[float, float, float, float]],
) -> dict[str, Any] | None:
    pos = actor.get("eye_cm") or actor.get("pos_cm")
    if not (isinstance(pos, (list, tuple)) and len(pos) == 3) or len(pop_cm) < 4:
        return None
    eye = (float(pos[0]), float(pos[1]), float(pos[2]))
    actor_yaw = float(actor["yaw_deg"]) if actor.get("yaw_deg") is not None else None
    actor_pitch = float(actor.get("pitch_deg", 0.0))
    angle = _actor_angle_deg(eye, actor_yaw, pop_cm, actor_pitch)
    eye_m = (eye[0] * 0.01, eye[1] * 0.01, eye[2] * 0.01)
    pop_m = (float(pop_cm[1]) * 0.01, float(pop_cm[2]) * 0.01, float(pop_cm[3]) * 0.01)

    reason: str | None = None
    dw: int | None = None
    if math.dist(eye_m, pop_m) > flash_sim.MAX_BLIND_DIST_M:
        reason = "Out of range"
    elif flash_sim._segment_blocked_by_smokes(eye_m, pop_m, smokes_m):
        reason = "Blocked by smoke"
    elif not mesh.has_los(eye_m, pop_m):
        reason = "Blocked by wall"
    elif angle is not None and angle > 90.0:
        reason = "Facing away"
    else:
        dw = flash_sim.dodge_window_ms(
            mesh,
            path_cm,
            pop_cm,
            eye,
            actor_yaw,
            times_are_ms=False,
            enemy_pitch_deg=actor_pitch,
            smokes_m=smokes_m,
        )
        if dw is None:
            reason = "Blocked by wall"

    return {
        "id": str(actor.get("id") or ""),
        "label": str(actor.get("label") or actor.get("agent") or ""),
        "blinded": dw is not None,
        "dodge_ms": dw,
        "pop_flash": dw is not None and dw <= flash_sim.POP_FLASH_MS,
        "angle_deg": angle,
        "reason": reason,
    }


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
    mates: list[dict[str, Any]] | None = None,
    smokes: list[dict[str, Any]] | None = None,
    recorded_aim: dict[str, Any] | None = None,
    recorded_path: list[list[float]] | None = None,
    recorded_pop: list[float] | None = None,
) -> dict[str, Any]:
    """Run one calibrated flash simulation + floor coverage + smoke-aware enemy/mate dodge checks."""
    game_id = validate_game_id(game_id)
    map_id = validate_map_id(map_id)
    if kind not in ("overhand", "underhand"):
        raise ValueError("kind must be 'overhand' or 'underhand'")

    wrapped_yaw = ((float(yaw_deg) % 360.0) + 540.0) % 360.0 - 180.0
    root, row = assets.ensure_unpacked(game_id, map_id, version_sha256=version_sha256)
    collision_gz = _find_collision_file(root, row.get("manifest_json") or {})
    mesh = _MESH_CACHE.get(collision_gz)
    smokes_m = flash_sim._normalize_smokes_m(smokes)

    launch = None
    if recorded_path and recorded_aim and recorded_aim["kind"] == kind:
        velocity = flash_sim.recorded_velocity(recorded_path, 0.0)
        if velocity is not None and 0.1 < math.hypot(*velocity) < 40:
            before = flash_sim.aimed_launch(kind, recorded_aim["yaw_deg"], recorded_aim["pitch_deg"])
            after = flash_sim.aimed_launch(kind, wrapped_yaw, pitch_deg)
            launch = tuple(v + b - a for v, a, b in zip(velocity, before, after))
            origin_cm = tuple(recorded_path[0][1:])
    lab = flash_sim.evaluate_flash_lab(mesh, origin_cm, wrapped_yaw, pitch_deg, kind=kind, launch_velocity_m=launch)
    pop = lab.get("pop")

    def _eval_actors(
        actors: list[dict[str, Any]] | None,
        path_cm: list[list[float]] | None,
        pop_cm: list[float] | None,
    ) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        if not pop_cm or not path_cm or not actors:
            return out
        for actor in actors[:16]:
            verdict = _eval_actor_flash(mesh, path_cm, pop_cm, actor, smokes_m)
            if verdict is not None:
                out.append(verdict)
        return out

    verdicts = _eval_actors(enemies, lab.get("path"), pop)
    mate_verdicts = _eval_actors(mates, lab.get("path"), pop)
    recorded_verdicts = (
        _eval_actors(enemies, recorded_path, recorded_pop)
        if recorded_path and recorded_pop and len(recorded_pop) >= 4
        else []
    )
    label = "KAY/O Right-click" if kind == "underhand" else "KAY/O Left-click"

    return {
        "game_id": game_id,
        "map_id": map_id,
        "version_sha256": str(row["version_sha256"]),
        "kind": kind,
        "label": label,
        "fuse_s": lab.get("fuse_s"),
        "bounces": lab.get("bounces", []),
        "pop": pop,
        "path": lab.get("path", []),
        "coverage": lab.get("coverage", []),
        "blinded_spots": lab.get("blinded_spots", 0),
        "pop_spots": lab.get("pop_spots", 0),
        "verdict": lab.get("verdict", ""),
        "verdicts": verdicts,
        "mate_verdicts": mate_verdicts,
        "recorded_verdicts": recorded_verdicts,
        "calibrated": launch is not None,
        "lineup": None if launch is not None else flash_sim.lineup_aid(mesh, origin_cm, wrapped_yaw, pitch_deg, kind),
    }


def check_hold_los(
    assets: CoachMapAssetStore,
    *,
    game_id: str,
    map_id: str,
    observer_cm: tuple[float, float, float],
    player_cm: tuple[float, float, float],
    player_samples: list[list[float]],
    smokes: list[dict[str, Any]] | None = None,
    flash_path: list[list[float]] | None = None,
    flash_pop: list[float] | None = None,
    version_sha256: str | None = None,
) -> dict[str, Any]:
    """Find the nearest tucked cover spot around observer_cm and evaluate player head & flash sightlines."""
    game_id = validate_game_id(game_id)
    map_id = validate_map_id(map_id)
    root, _row = assets.ensure_unpacked(game_id, map_id, version_sha256=version_sha256)
    collision_gz = _find_collision_file(root, _row.get("manifest_json") or {})
    mesh = _MESH_CACHE.get(collision_gz)
    smokes_m = flash_sim._normalize_smokes_m(smokes)

    ox, oy, oz = float(observer_cm[0]), float(observer_cm[1]), float(observer_cm[2])
    px, py, pz = float(player_cm[0]), float(player_cm[1]), float(player_cm[2])
    obs_m = (ox * 0.01, oy * 0.01, (oz + 76.0) * 0.01)
    plr_m = (px * 0.01, py * 0.01, (pz + 76.0) * 0.01)

    # Probe nearby reachable spots (1.3 m and 2.6 m rings) for the closest spot tucked out of player LOS
    best_cm = (ox, oy, oz)
    best_dist = 0.0
    found_tuck = False
    for radius_cm in (130.0, 230.0, 330.0):
        for step in range(12):
            ang = (step / 12.0) * 2.0 * math.pi
            cx = ox + math.cos(ang) * radius_cm
            cy = oy + math.sin(ang) * radius_cm
            cz = oz
            cand_m = (cx * 0.01, cy * 0.01, (cz + 76.0) * 0.01)
            # Reachable from observer without passing through a wall, and occluded from player at contact/pop
            if not mesh.has_los(obs_m, cand_m):
                continue
            if not mesh.has_los(cand_m, plr_m):
                best_cm = (cx, cy, cz)
                best_dist = radius_cm * 0.01
                found_tuck = True
                break
        if found_tuck:
            break

    bx, by, bz = best_cm
    tuck_eye_cm = (bx, by, bz + 76.0)
    tuck_eye_m = (bx * 0.01, by * 0.01, (bz + 76.0) * 0.01)
    face_yaw = math.degrees(math.atan2(py - by, px - bx))

    views: list[list[Any]] = []
    for sample in player_samples[:64]:
        if not (isinstance(sample, (list, tuple)) and len(sample) >= 4):
            continue
        st = float(sample[0])
        sp_m = (float(sample[1]) * 0.01, float(sample[2]) * 0.01, (float(sample[3]) + 76.0) * 0.01)
        can_see = (
            not flash_sim._segment_blocked_by_smokes(tuck_eye_m, sp_m, smokes_m)
            and mesh.has_los(tuck_eye_m, sp_m)
        )
        views.append([round(st, 3), bool(can_see)])

    direct: bool | None = None
    warning: int | None = None
    if flash_path and flash_pop and len(flash_pop) >= 4:
        verdict = _eval_actor_flash(
            mesh,
            flash_path,
            flash_pop,
            {"id": "tuck", "eye_cm": tuck_eye_cm, "yaw_deg": face_yaw},
            smokes_m,
        )
        if verdict is not None:
            direct = bool(verdict["blinded"])
            warning = verdict["dodge_ms"]

    return {
        "pose_cm": [round(bx, 1), round(by, 1), round(bz, 1)],
        "yaw_deg": round(face_yaw, 1),
        "distance_m": round(best_dist, 2),
        "tucked": found_tuck,
        "views": views,
        "direct": direct,
        "warning": warning,
    }


def _normalize_actors(items: list[dict[str, Any]] | None) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for item in (items or [])[:10]:
        if not isinstance(item, dict):
            continue
        pos = item.get("eye_cm") or item.get("eye") or item.get("pos_cm")
        if not (isinstance(pos, (list, tuple)) and len(pos) == 3):
            continue
        raw_yaw = item.get("yaw_deg")
        if raw_yaw is None:
            raw_yaw = item.get("yaw")
        try:
            eye = (float(pos[0]), float(pos[1]), float(pos[2]))
            yaw = float(raw_yaw) if raw_yaw is not None else 0.0
        except (TypeError, ValueError):
            continue
        out.append({
            "eye": eye,
            "yaw": yaw,
            "agent": str(item.get("agent") or item.get("label") or "player"),
        })
    return out


def improve_throw(
    assets: CoachMapAssetStore,
    *,
    game_id: str,
    map_id: str,
    origin_cm: tuple[float, float, float],
    thrower_yaw: float,
    enemies: list[dict[str, Any]],
    mates: list[dict[str, Any]] | None = None,
    smokes: list[dict[str, Any]] | None = None,
    actual_dodge_ms: int | None = None,
    actual_blinded_count: int | None = None,
    actual_path: list[Any] | None = None,
    actual_pop: list[Any] | None = None,
    version_sha256: str | None = None,
    deadline_seconds: float = IMPROVE_DEADLINE_SECONDS,
) -> dict[str, Any]:
    """Bounded on-demand search for an improved pop-flash throw (<=400 ms, 1 concurrent search)."""
    game_id = validate_game_id(game_id)
    map_id = validate_map_id(map_id)

    # Load/unpack collision mesh BEFORE acquiring the search semaphore so cold builds
    # don't cause 429s for other users or burn the 400 ms search deadline.
    root, row = assets.ensure_unpacked(game_id, map_id, version_sha256=version_sha256)
    collision_gz = _find_collision_file(root, row.get("manifest_json") or {})
    mesh = _MESH_CACHE.get(collision_gz)

    norm_enemies = _normalize_actors(enemies)
    norm_mates = _normalize_actors(mates)

    if not _IMPROVE_SEMAPHORE.acquire(blocking=False):
        raise FlashSearchBusyError("Another flash optimization search is already running; retry in a moment.")
    try:
        smokes_m = flash_sim._normalize_smokes_m(smokes)
        effective_actual_dodge = actual_dodge_ms
        if effective_actual_dodge is None and actual_path and actual_pop and norm_enemies:
            dws = [
                dw
                for en in norm_enemies
                if (
                    dw := flash_sim.dodge_window_ms(
                        mesh,
                        actual_path,
                        actual_pop,
                        en["eye"],
                        en["yaw"],
                        times_are_ms=True,
                        smokes_m=smokes_m,
                    )
                )
                is not None
            ]
            if dws:
                effective_actual_dodge = max(dws)

        deadline = time.monotonic() + max(0.05, min(2.0, float(deadline_seconds)))
        meta: dict[str, Any] = {"timed_out": False}
        best = flash_sim.find_alternative_flash(
            mesh,
            origin_cm,
            thrower_yaw,
            norm_enemies,
            norm_mates,
            actual_dodge_ms=effective_actual_dodge,
            actual_blinded_count=actual_blinded_count,
            smokes=smokes,
            deadline=deadline,
            out_meta=meta,
        )
        timed_out = bool(meta.get("timed_out"))
        if best is None:
            return {
                "game_id": game_id,
                "map_id": map_id,
                "alternative": None,
                "timed_out": timed_out,
                "note": (
                    "Search hit the 400 ms time budget before finding a better angle."
                    if timed_out
                    else "No strictly better 0-team-flash angle found."
                ),
            }

        alternative = {
            "kind": best["kind"],
            "origin_cm": list(origin_cm),
            "yaw_deg": round(float(best["yaw"]), 1),
            "pitch_deg": round(float(best["pitch"]), 1),
            "fuse_s": best.get("fuse_s"),
            "bounces": best.get("bounces", []),
            "pop": best.get("pop"),
            "path": best.get("path", []),
            "dodge_ms": best.get("dodge_ms"),
            "enemies_blinded": best.get("enemies_blinded", []),
            "forgiving": bool(best.get("forgiving")),
            "verdict": best.get("summary", ""),
        }
        return {
            "game_id": game_id,
            "map_id": map_id,
            "alternative": alternative,
            "timed_out": timed_out,
        }
    finally:
        _IMPROVE_SEMAPHORE.release()
