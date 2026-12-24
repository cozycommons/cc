"""Pure-stdlib 3D KAY/O flash simulator, dodge-window raycaster, and forgiving pop-flash solver.

Calibrated empirically against 99 real KAY/O flashes in imported VALORANT replays:
- Gravity: 7.50 m/s^2, no drag
- Overhand (LMB): 18.28 m/s along the aim tilted up by 0.15, full player velocity, 1.60 s max fuse
- Underhand (RMB): 6.59 m/s along the aim tilted up by 0.66, 0.3 of player velocity, 1.00 s max fuse
- Both pop 0.80 s after the first bounce
- Wall bounce: normal restitution ~0.42, tangential retention ~0.45

All public coordinates are in VALORANT world cm (z up); internal physics run in metres.
"""

from __future__ import annotations

import argparse
import array
import gzip
import json
import math
import mmap
import os
import struct
import sys
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, BinaryIO, Iterable, Sequence

Json = dict[str, Any]
Vec3 = tuple[float, float, float]

GRAVITY = 7.50
BOUNCE_RESTITUTION = 0.42
BOUNCE_TANGENT = 0.45
FUSE_AFTER_BOUNCE = 0.80
STEP_DT = 1.0 / 60.0
EYE_HEIGHT_M = 1.62
CELL_M = 2.5
CELL_Z_M = 1.5
MAX_BLIND_DIST_M = 45.0
FRONT_CONE_COS = math.cos(math.radians(55.0))  # 110 deg full-blind FOV cone
POP_FLASH_MS = 250
TIGHT_FLASH_MS = 450

_INDEX_MAGIC = b"FLSHIDX1"
_INDEX_VERSION = 1
# Header (112 bytes, 8-byte aligned):
# magic(8s), version(I), flags(I), src_mtime_ns(q), src_size(q),
# cell_xy(d), cell_z(d), min_area_m2(d), bx0(d), by0(d), bz0(d),
# tri_count(I), nx(I), ny(I), nz(I), n_indices(I), n_large(I), n_outside(I), reserved(I)
_HEADER_STRUCT = struct.Struct("<8sIIqqddddddIIIIIIII")
_RAW_TRI_STRUCT = struct.Struct("<9f")
_TRI_GEOM_STRUCT = struct.Struct("<9d")
_TRI_Z_STRUCT = struct.Struct("<2f")
_BBOX_STRUCT = struct.Struct("<6f")
_CBOX_STRUCT = struct.Struct("<6H")
_EPS_GRID = 1e-4
_MAX_GRID_CELLS = 262_144
_MAX_CELLS_PER_TRI = 2048
_STREAM_HEAD_TRIS = 100_001
_STREAM_CHUNK_TRIS = 10_000


@dataclass(frozen=True)
class ThrowSpec:
    kind: str
    label: str
    speed: float
    up_tilt: float
    vel_inherit: float
    fuse_max: float


OVERHAND = ThrowSpec("overhand", "Left-click", 18.28, 0.15, 1.0, 1.60)
UNDERHAND = ThrowSpec("underhand", "Right-click", 6.59, 0.66, 0.3, 1.00)
SPECS = {"overhand": OVERHAND, "underhand": UNDERHAND}


def direction(yaw_deg: float, pitch_deg: float) -> Vec3:
    y = math.radians(yaw_deg)
    p = math.radians(pitch_deg)
    cp = math.cos(p)
    return (cp * math.cos(y), cp * math.sin(y), math.sin(p))


def aimed_launch(kind: str, yaw_deg: float, pitch_deg: float) -> Vec3:
    spec = SPECS.get(kind, OVERHAND)
    d = direction(yaw_deg, pitch_deg)
    tilted = (d[0], d[1], d[2] + spec.up_tilt)
    scale = spec.speed / math.sqrt(sum(c * c for c in tilted))
    return (tilted[0] * scale, tilted[1] * scale, tilted[2] * scale)


def _angle_diff(a: float, b: float) -> float:
    return (a - b + 180.0) % 360.0 - 180.0


def _in_front_cone(eye: Vec3, yaw_deg: float, point: Vec3, cos_limit: float = FRONT_CONE_COS) -> bool:
    dx, dy, dz = point[0] - eye[0], point[1] - eye[1], point[2] - eye[2]
    d = math.sqrt(dx * dx + dy * dy + dz * dz)
    if d < 1e-4:
        return True
    rad = math.radians(yaw_deg)
    dot = (dx * math.cos(rad) + dy * math.sin(rad)) / d
    return dot >= cos_limit


def index_path_for(path: Path) -> Path:
    """Return the companion packed memory-mapped index path for a .collision.tri.gz file."""
    name = path.name
    if name.endswith(".collision.tri.gz"):
        return path.with_name(name[: -len(".collision.tri.gz")] + ".collision.idx")
    return path.with_name(name + ".idx")


def _cell_sizes(cell_m: float) -> tuple[float, float]:
    cell_xy = float(cell_m)
    cell_z = min(cell_xy, CELL_Z_M)
    return cell_xy, cell_z


def _read_exact(fh: BinaryIO, nbytes: int) -> bytes:
    chunks: list[bytes] = []
    remaining = nbytes
    while remaining > 0:
        chunk = fh.read(remaining)
        if not chunk:
            break
        chunks.append(chunk)
        remaining -= len(chunk)
    return chunks[0] if len(chunks) == 1 else b"".join(chunks)


def _iter_gz_chunks(gz_path: Path) -> tuple[bool, Iterable[bytes]]:
    """Open gz_path and determine if raw triangle count > 100k without loading the whole file."""
    fh = gzip.open(gz_path, "rb")
    try:
        head_target = _STREAM_HEAD_TRIS * 36
        head = _read_exact(fh, head_target)
        is_large = len(head) >= head_target
    except Exception:
        fh.close()
        raise

    def _gen() -> Iterable[bytes]:
        try:
            rem = b""
            if head:
                usable = (len(head) // 36) * 36
                if usable:
                    yield head[:usable]
                rem = head[usable:]
            chunk_bytes = _STREAM_CHUNK_TRIS * 36
            while True:
                buf = fh.read(chunk_bytes)
                if not buf:
                    break
                if rem:
                    buf = rem + buf
                    rem = b""
                usable = (len(buf) // 36) * 36
                if usable:
                    yield buf[:usable]
                if usable < len(buf):
                    rem = buf[usable:]
        finally:
            fh.close()

    return is_large, _gen()


def _choose_grid_bounds(
    tri_count: int,
    bbox_bytes: bytes | bytearray,
    minx: float,
    maxx: float,
    miny: float,
    maxy: float,
    minz: float,
    maxz: float,
    cell_xy: float,
    cell_z: float,
) -> tuple[float, float, float, float, float, int, int, int]:
    """Compute a dense 3D grid box <= _MAX_GRID_CELLS, isolating distant outliers if present."""
    eps = _EPS_GRID

    def _dims(x0: float, x1: float, y0: float, y1: float, z0: float, z1: float, cxy: float, cz: float) -> tuple[float, float, float, int, int, int]:
        bx0_ = math.floor((x0 - eps) / cxy) * cxy
        by0_ = math.floor((y0 - eps) / cxy) * cxy
        bz0_ = math.floor((z0 - eps) / cz) * cz
        nx_ = max(1, math.floor((x1 + eps - bx0_) / cxy) + 1)
        ny_ = max(1, math.floor((y1 + eps - by0_) / cxy) + 1)
        nz_ = max(1, math.floor((z1 + eps - bz0_) / cz) + 1)
        return bx0_, by0_, bz0_, nx_, ny_, nz_

    bx0, by0, bz0, nx, ny, nz = _dims(minx, maxx, miny, maxy, minz, maxz, cell_xy, cell_z)
    if nx * ny * nz <= _MAX_GRID_CELLS and nx <= 65535 and ny <= 65535 and nz <= 65535:
        return cell_xy, cell_z, bx0, by0, bz0, nx, ny, nz

    # Outlier triangles expanded the bounding box: focus dense grid on the 1st-99th percentile core.
    stride = max(1, tri_count // 4096)
    unpack_bbox = _BBOX_STRUCT.unpack_from
    mxs: list[float] = []
    mys: list[float] = []
    mzs: list[float] = []
    for i in range(0, tri_count, stride):
        tx0, tx1, ty0, ty1, tz0, tz1 = unpack_bbox(bbox_bytes, i * 24)
        mxs.append(0.5 * (tx0 + tx1))
        mys.append(0.5 * (ty0 + ty1))
        mzs.append(0.5 * (tz0 + tz1))
    mxs.sort()
    mys.sort()
    mzs.sort()
    k = len(mxs)
    lo = int(k * 0.01)
    hi = min(k - 1, int(k * 0.99))

    def _core_range(vals: list[float], full_lo: float, full_hi: float) -> tuple[float, float]:
        p0, p1 = vals[lo], vals[hi]
        pad = max(10.0, 0.1 * (p1 - p0))
        return max(full_lo, p0 - pad), min(full_hi, p1 + pad)

    cx0, cx1 = _core_range(mxs, minx, maxx)
    cy0, cy1 = _core_range(mys, miny, maxy)
    cz0, cz1 = _core_range(mzs, minz, maxz)
    cxy, cz = cell_xy, cell_z
    bx0, by0, bz0, nx, ny, nz = _dims(cx0, cx1, cy0, cy1, cz0, cz1, cxy, cz)
    while nx * ny * nz > _MAX_GRID_CELLS or nx > 65535 or ny > 65535 or nz > 65535:
        scale = max(1.1, ((nx * ny * nz) / _MAX_GRID_CELLS) ** (1.0 / 3.0) * 1.05)
        cxy *= scale
        cz *= scale
        bx0, by0, bz0, nx, ny, nz = _dims(cx0, cx1, cy0, cy1, cz0, cz1, cxy, cz)
    return cxy, cz, bx0, by0, bz0, nx, ny, nz


def _build_grid_arrays(
    tri_count: int,
    bbox_bytes: bytes | bytearray,
    minx: float,
    maxx: float,
    miny: float,
    maxy: float,
    minz: float,
    maxz: float,
    cell_xy: float,
    cell_z: float,
) -> tuple[float, float, float, float, float, int, int, int, array.array, array.array, array.array, int, int]:
    """Build compact 3D CSR grid arrays + overflow lists from packed triangle bboxes."""
    if tri_count == 0:
        return (
            cell_xy,
            cell_z,
            0.0,
            0.0,
            0.0,
            1,
            1,
            1,
            array.array("I", [0, 0]),
            array.array("I"),
            array.array("I"),
            0,
            0,
        )

    cell_xy, cell_z, bx0, by0, bz0, nx, ny, nz = _choose_grid_bounds(
        tri_count, bbox_bytes, minx, maxx, miny, maxy, minz, maxz, cell_xy, cell_z
    )
    inv_xy = 1.0 / cell_xy
    inv_z = 1.0 / cell_z
    bx1 = bx0 + nx * cell_xy
    by1 = by0 + ny * cell_xy
    bz1 = bz0 + nz * cell_z
    n_cells = nx * ny * nz
    nyz = ny * nz
    nx_m1 = nx - 1
    ny_m1 = ny - 1
    nz_m1 = nz - 1
    eps = _EPS_GRID

    counts = array.array("I", [0]) * n_cells
    large_ovf = array.array("I")
    outside_ovf = array.array("I")
    cbox_chunks: list[bytes] = []
    cbox_cur = bytearray()
    pack_cbox = _CBOX_STRUCT.pack
    iter_bbox = _BBOX_STRUCT.iter_unpack

    # Pass 2a: count per-cell references and compact per-triangle cell bounds
    i = 0
    for tx0, tx1, ty0, ty1, tz0, tz1 in iter_bbox(bbox_bytes):
        ex0 = tx0 - eps
        ex1 = tx1 + eps
        ey0 = ty0 - eps
        ey1 = ty1 + eps
        ez0 = tz0 - eps
        ez1 = tz1 + eps
        overlaps = ex1 >= bx0 and ex0 <= bx1 and ey1 >= by0 and ey0 <= by1 and ez1 >= bz0 and ez0 <= bz1
        extends_out = ex0 < bx0 or ex1 > bx1 or ey0 < by0 or ey1 > by1 or ez0 < bz0 or ez1 > bz1

        if not overlaps:
            outside_ovf.append(i)
            cbox_cur += pack_cbox(1, 0, 0, 0, 0, 0)
        else:
            fx0 = (ex0 - bx0) * inv_xy
            gx0 = 0 if fx0 <= 0.0 else (nx_m1 if fx0 >= nx_m1 else int(fx0))
            fx1 = (ex1 - bx0) * inv_xy
            gx1 = 0 if fx1 <= 0.0 else (nx_m1 if fx1 >= nx_m1 else int(fx1))
            fy0 = (ey0 - by0) * inv_xy
            gy0 = 0 if fy0 <= 0.0 else (ny_m1 if fy0 >= ny_m1 else int(fy0))
            fy1 = (ey1 - by0) * inv_xy
            gy1 = 0 if fy1 <= 0.0 else (ny_m1 if fy1 >= ny_m1 else int(fy1))
            fz0 = (ez0 - bz0) * inv_z
            gz0 = 0 if fz0 <= 0.0 else (nz_m1 if fz0 >= nz_m1 else int(fz0))
            fz1 = (ez1 - bz0) * inv_z
            gz1 = 0 if fz1 <= 0.0 else (nz_m1 if fz1 >= nz_m1 else int(fz1))
            span = (gx1 - gx0 + 1) * (gy1 - gy0 + 1) * (gz1 - gz0 + 1)
            if span > _MAX_CELLS_PER_TRI:
                large_ovf.append(i)
                cbox_cur += pack_cbox(1, 0, 0, 0, 0, 0)
            else:
                if extends_out:
                    outside_ovf.append(i)
                cbox_cur += pack_cbox(gx0, gx1, gy0, gy1, gz0, gz1)
                if span == 1:
                    counts[gx0 * nyz + gy0 * nz + gz0] += 1
                else:
                    for gx in range(gx0, gx1 + 1):
                        bx = gx * nyz
                        for gy in range(gy0, gy1 + 1):
                            bxy = bx + gy * nz
                            for gz in range(gz0, gz1 + 1):
                                counts[bxy + gz] += 1
        if len(cbox_cur) >= 120_000:
            cbox_chunks.append(bytes(cbox_cur))
            cbox_cur.clear()
        i += 1
    if cbox_cur:
        cbox_chunks.append(bytes(cbox_cur))
        cbox_cur.clear()
    cbox_bytes = b"".join(cbox_chunks)
    del cbox_chunks

    offsets = array.array("I", [0]) * (n_cells + 1)
    total = 0
    for c in range(n_cells):
        offsets[c] = total
        total += counts[c]
    offsets[n_cells] = total
    del counts

    # Pass 2b: populate flat uint32 CSR indices
    indices = array.array("I", [0]) * total
    cursors = array.array("I", offsets[:n_cells])
    i = 0
    for gx0, gx1, gy0, gy1, gz0, gz1 in _CBOX_STRUCT.iter_unpack(cbox_bytes):
        if gx0 <= gx1:
            if gx0 == gx1 and gy0 == gy1 and gz0 == gz1:
                cid = gx0 * nyz + gy0 * nz + gz0
                pos = cursors[cid]
                indices[pos] = i
                cursors[cid] = pos + 1
            else:
                for gx in range(gx0, gx1 + 1):
                    bx = gx * nyz
                    for gy in range(gy0, gy1 + 1):
                        bxy = bx + gy * nz
                        for gz in range(gz0, gz1 + 1):
                            cid = bxy + gz
                            pos = cursors[cid]
                            indices[pos] = i
                            cursors[cid] = pos + 1
        i += 1
    del cbox_bytes, cursors

    n_large = len(large_ovf)
    n_outside = len(outside_ovf)
    if n_outside:
        large_ovf.extend(outside_ovf)
    return cell_xy, cell_z, bx0, by0, bz0, nx, ny, nz, offsets, indices, large_ovf, n_large, n_outside


def _pack_raw_chunks(
    chunks: Iterable[bytes],
    min_nlen_sq: float,
    *,
    geom_sink: BinaryIO | None = None,
) -> tuple[int, bytes, bytes, bytes, float, float, float, float, float, float]:
    """Stream raw float32 cm triangles into packed float64 geometry, float32 Z-bounds, and bboxes."""
    iter_raw = _RAW_TRI_STRUCT.iter_unpack
    pack_tri = _TRI_GEOM_STRUCT.pack
    pack_tz = _TRI_Z_STRUCT.pack
    pack_bbox = _BBOX_STRUCT.pack

    geom_chunks: list[bytes] = []
    tz_chunks: list[bytes] = []
    bbox_chunks: list[bytes] = []
    geom_cur = bytearray()
    tz_cur = bytearray()
    bbox_cur = bytearray()

    tri_count = 0
    minx = miny = minz = 1e30
    maxx = maxy = maxz = -1e30

    for chunk in chunks:
        for r0, r1, r2, r3, r4, r5, r6, r7, r8 in iter_raw(chunk):
            v0x = r0 * 0.01
            v0y = r1 * 0.01
            v0z = r2 * 0.01
            v1x = r3 * 0.01
            v1y = r4 * 0.01
            v1z = r5 * 0.01
            v2x = r6 * 0.01
            v2y = r7 * 0.01
            v2z = r8 * 0.01
            e1x = v1x - v0x
            e1y = v1y - v0y
            e1z = v1z - v0z
            e2x = v2x - v0x
            e2y = v2y - v0y
            e2z = v2z - v0z
            nx_ = e1y * e2z - e1z * e2y
            ny_ = e1z * e2x - e1x * e2z
            nz_ = e1x * e2y - e1y * e2x
            if nx_ * nx_ + ny_ * ny_ + nz_ * nz_ < min_nlen_sq:
                continue

            tx0 = v0x if v0x < v1x else v1x
            if v2x < tx0:
                tx0 = v2x
            tx1 = v0x if v0x > v1x else v1x
            if v2x > tx1:
                tx1 = v2x

            ty0 = v0y if v0y < v1y else v1y
            if v2y < ty0:
                ty0 = v2y
            ty1 = v0y if v0y > v1y else v1y
            if v2y > ty1:
                ty1 = v2y

            tz0 = v0z if v0z < v1z else v1z
            if v2z < tz0:
                tz0 = v2z
            tz1 = v0z if v0z > v1z else v1z
            if v2z > tz1:
                tz1 = v2z

            if tx0 < minx:
                minx = tx0
            if tx1 > maxx:
                maxx = tx1
            if ty0 < miny:
                miny = ty0
            if ty1 > maxy:
                maxy = ty1
            if tz0 < minz:
                minz = tz0
            if tz1 > maxz:
                maxz = tz1

            pad0 = 1e-5 if -10.0 <= tz0 <= 10.0 else abs(tz0) * 1e-6
            pad1 = 1e-5 if -10.0 <= tz1 <= 10.0 else abs(tz1) * 1e-6
            geom_cur += pack_tri(v0x, v0y, v0z, e1x, e1y, e1z, e2x, e2y, e2z)
            tz_cur += pack_tz(tz0 - pad0, tz1 + pad1)
            bbox_cur += pack_bbox(tx0, tx1, ty0, ty1, tz0, tz1)
            tri_count += 1
            if len(geom_cur) >= 720_000:
                if geom_sink is not None:
                    geom_sink.write(geom_cur)
                else:
                    geom_chunks.append(bytes(geom_cur))
                geom_cur.clear()
                tz_chunks.append(bytes(tz_cur))
                tz_cur.clear()
                bbox_chunks.append(bytes(bbox_cur))
                bbox_cur.clear()

    if geom_cur:
        if geom_sink is not None:
            geom_sink.write(geom_cur)
        else:
            geom_chunks.append(bytes(geom_cur))
        geom_cur.clear()
        tz_chunks.append(bytes(tz_cur))
        tz_cur.clear()
        bbox_chunks.append(bytes(bbox_cur))
        bbox_cur.clear()

    geom_bytes = b"" if geom_sink is not None else b"".join(geom_chunks)
    del geom_chunks
    tz_bytes = b"".join(tz_chunks)
    del tz_chunks
    bbox_bytes = b"".join(bbox_chunks)
    del bbox_chunks
    return tri_count, geom_bytes, tz_bytes, bbox_bytes, minx, maxx, miny, maxy, minz, maxz


def _expected_index_size(tri_count: int, nx: int, ny: int, nz: int, n_indices: int, n_large: int, n_outside: int) -> int:
    n_cells = nx * ny * nz
    return _HEADER_STRUCT.size + tri_count * 80 + (n_cells + 1 + n_indices + n_large + n_outside) * 4


def _header_matches(
    idx_path: Path,
    src_mtime_ns: int,
    src_size: int,
    cell_xy: float,
    cell_z: float,
    min_area_m2: float,
) -> bool:
    try:
        st = idx_path.stat()
        if st.st_size < _HEADER_STRUCT.size:
            return False
        with open(idx_path, "rb") as fh:
            hdr = fh.read(_HEADER_STRUCT.size)
        if len(hdr) != _HEADER_STRUCT.size:
            return False
        (
            magic,
            version,
            flags,
            mtime_ns,
            size,
            h_cxy,
            h_cz,
            h_min_area,
            _bx0,
            _by0,
            _bz0,
            tri_count,
            nx,
            ny,
            nz,
            n_indices,
            n_large,
            n_outside,
            _reserved,
        ) = _HEADER_STRUCT.unpack(hdr)
        if magic != _INDEX_MAGIC or version != _INDEX_VERSION or flags != 0:
            return False
        if mtime_ns != src_mtime_ns or size != src_size:
            return False
        if abs(h_min_area - min_area_m2) > 1e-12:
            return False
        # Allow scaled grid cell sizes when outlier clamping kicked in, as long as header is valid.
        if h_cxy < cell_xy - 1e-9 or h_cz < cell_z - 1e-9 or nx < 1 or ny < 1 or nz < 1:
            return False
        expected = _expected_index_size(tri_count, nx, ny, nz, n_indices, n_large, n_outside)
        return st.st_size == expected
    except OSError:
        return False


def build_collision_index(
    gz_path: Path,
    idx_path: Path | None = None,
    *,
    cell_m: float = CELL_M,
    min_area_m2: float = 0.02,
    force: bool = False,
) -> Path:
    """Stream a .collision.tri.gz file into a compact memory-mappable .collision.idx file."""
    gz_path = Path(gz_path)
    out_path = Path(idx_path) if idx_path is not None else index_path_for(gz_path)
    st = gz_path.stat()
    cell_xy, cell_z = _cell_sizes(cell_m)
    if not force and _header_matches(out_path, st.st_mtime_ns, st.st_size, cell_xy, cell_z, min_area_m2):
        return out_path

    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = out_path.with_name(f".{out_path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    try:
        is_large, chunks = _iter_gz_chunks(gz_path)
        min_nlen_sq = (2.0 * min_area_m2) ** 2 if is_large else 1e-12
        with open(tmp_path, "wb") as fh:
            # Reserve 112-byte header; stream tri_geom straight to disk to keep peak RAM low.
            fh.write(b"\x00" * _HEADER_STRUCT.size)
            tri_count, _, tz_bytes, bbox_bytes, minx, maxx, miny, maxy, minz, maxz = _pack_raw_chunks(
                chunks, min_nlen_sq, geom_sink=fh
            )
            used_cxy, used_cz, bx0, by0, bz0, nx, ny, nz, offsets, indices, overflow, n_large, n_outside = (
                _build_grid_arrays(tri_count, bbox_bytes, minx, maxx, miny, maxy, minz, maxz, cell_xy, cell_z)
            )
            del bbox_bytes
            fh.write(tz_bytes)
            del tz_bytes
            fh.write(memoryview(offsets).cast("B"))
            del offsets
            fh.write(memoryview(indices).cast("B"))
            n_indices = len(indices)
            del indices
            if overflow:
                fh.write(memoryview(overflow).cast("B"))
            del overflow
            fh.seek(0)
            fh.write(
                _HEADER_STRUCT.pack(
                    _INDEX_MAGIC,
                    _INDEX_VERSION,
                    0,
                    st.st_mtime_ns,
                    st.st_size,
                    used_cxy,
                    used_cz,
                    min_area_m2,
                    bx0,
                    by0,
                    bz0,
                    tri_count,
                    nx,
                    ny,
                    nz,
                    n_indices,
                    n_large,
                    n_outside,
                    0,
                )
            )
            fh.flush()
        os.replace(tmp_path, out_path)
        return out_path
    except Exception:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


class CollisionMesh:
    """Compact pure-stdlib 3D-grid triangle mesh backed by flat binary buffers or mmap."""

    __slots__ = (
        "tri_count",
        "cell_m",
        "cell_xy",
        "cell_z",
        "inv_xy",
        "inv_z",
        "bx0",
        "by0",
        "bz0",
        "bx1",
        "by1",
        "bz1",
        "nx",
        "ny",
        "nz",
        "nyz",
        "_n_large",
        "_n_outside",
        "_tri_buf",
        "_tri_z",
        "_offsets",
        "_indices",
        "_overflow",
        "_base_mv",
        "_mm",
        "_fh",
        "_owners",
    )

    def __init__(
        self,
        tri_count: int,
        cell_xy: float,
        cell_z: float,
        bx0: float,
        by0: float,
        bz0: float,
        nx: int,
        ny: int,
        nz: int,
        tri_buf: memoryview,
        tri_z: memoryview,
        offsets: memoryview,
        indices: memoryview,
        overflow: memoryview,
        n_large: int = 0,
        n_outside: int = 0,
        *,
        base_mv: memoryview | None = None,
        mm: mmap.mmap | None = None,
        fh: BinaryIO | None = None,
        owners: tuple[Any, ...] = (),
    ) -> None:
        self.tri_count = tri_count
        self.cell_m = cell_xy
        self.cell_xy = cell_xy
        self.cell_z = cell_z
        self.inv_xy = 1.0 / cell_xy
        self.inv_z = 1.0 / cell_z
        self.bx0 = bx0
        self.by0 = by0
        self.bz0 = bz0
        self.bx1 = bx0 + nx * cell_xy
        self.by1 = by0 + ny * cell_xy
        self.bz1 = bz0 + nz * cell_z
        self.nx = nx
        self.ny = ny
        self.nz = nz
        self.nyz = ny * nz
        self._n_large = n_large
        self._n_outside = n_outside
        self._tri_buf: memoryview | None = tri_buf
        self._tri_z: memoryview | None = tri_z
        self._offsets: memoryview | None = offsets
        self._indices: memoryview | None = indices
        self._overflow: memoryview | None = overflow
        self._base_mv: memoryview | None = base_mv
        self._mm: mmap.mmap | None = mm
        self._fh: BinaryIO | None = fh
        self._owners = owners

    def close(self) -> None:
        """Release memoryviews and close any underlying mmap and file handle."""
        self.tri_count = 0
        for attr in ("_tri_buf", "_tri_z", "_offsets", "_indices", "_overflow", "_base_mv"):
            mv = getattr(self, attr, None)
            if mv is not None:
                setattr(self, attr, None)
                try:
                    mv.release()
                except BufferError:
                    pass
        mm = self._mm
        if mm is not None:
            self._mm = None
            try:
                mm.close()
            except BufferError:
                pass
        fh = self._fh
        if fh is not None:
            self._fh = None
            try:
                fh.close()
            except OSError:
                pass
        self._owners = ()

    def __del__(self) -> None:
        try:
            self.close()
        except Exception:
            pass

    def __enter__(self) -> CollisionMesh:
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()

    @classmethod
    def _empty(cls, cell_xy: float = CELL_M, cell_z: float = CELL_Z_M) -> CollisionMesh:
        empty_u32 = array.array("I")
        offsets = array.array("I", [0, 0])
        empty_f32 = array.array("f")
        return cls(
            0,
            cell_xy,
            cell_z,
            0.0,
            0.0,
            0.0,
            1,
            1,
            1,
            memoryview(b""),
            memoryview(empty_f32),
            memoryview(offsets),
            memoryview(empty_u32),
            memoryview(empty_u32),
            owners=(offsets, empty_u32, empty_f32),
        )

    @classmethod
    def _from_packed(
        cls,
        tri_count: int,
        geom_bytes: bytes,
        tz_bytes: bytes,
        bbox_bytes: bytes,
        minx: float,
        maxx: float,
        miny: float,
        maxy: float,
        minz: float,
        maxz: float,
        cell_xy: float,
        cell_z: float,
    ) -> CollisionMesh:
        if tri_count == 0:
            return cls._empty(cell_xy, cell_z)
        used_cxy, used_cz, bx0, by0, bz0, nx, ny, nz, offsets, indices, overflow, n_large, n_outside = (
            _build_grid_arrays(tri_count, bbox_bytes, minx, maxx, miny, maxy, minz, maxz, cell_xy, cell_z)
        )
        return cls(
            tri_count,
            used_cxy,
            used_cz,
            bx0,
            by0,
            bz0,
            nx,
            ny,
            nz,
            memoryview(geom_bytes),
            memoryview(tz_bytes).cast("f"),
            memoryview(offsets),
            memoryview(indices),
            memoryview(overflow),
            n_large,
            n_outside,
            owners=(geom_bytes, tz_bytes, offsets, indices, overflow),
        )

    @classmethod
    def from_raw_cm(
        cls,
        raw_floats: array.array | Sequence[float] | bytes | bytearray | memoryview,
        cell_m: float = CELL_M,
        *,
        min_area_m2: float = 0.02,
    ) -> CollisionMesh:
        cell_xy, cell_z = _cell_sizes(cell_m)

        # Fast C-unpacked path for float32 byte buffers and array('f')
        if isinstance(raw_floats, (bytes, bytearray, memoryview)):
            raw_mv = memoryview(raw_floats).cast("B")
            n = len(raw_mv) // 36
            if n == 0:
                return cls._empty(cell_xy, cell_z)
            min_nlen_sq = (2.0 * min_area_m2) ** 2 if n > 100_000 else 1e-12
            tri_count, geom_bytes, tz_bytes, bbox_bytes, minx, maxx, miny, maxy, minz, maxz = _pack_raw_chunks(
                (raw_mv[: n * 36],), min_nlen_sq
            )
            return cls._from_packed(
                tri_count, geom_bytes, tz_bytes, bbox_bytes, minx, maxx, miny, maxy, minz, maxz, cell_xy, cell_z
            )

        if isinstance(raw_floats, array.array) and raw_floats.typecode == "f":
            n = len(raw_floats) // 9
            if n == 0:
                return cls._empty(cell_xy, cell_z)
            min_nlen_sq = (2.0 * min_area_m2) ** 2 if n > 100_000 else 1e-12
            raw_mv = memoryview(raw_floats).cast("B")
            try:
                tri_count, geom_bytes, tz_bytes, bbox_bytes, minx, maxx, miny, maxy, minz, maxz = _pack_raw_chunks(
                    (raw_mv[: n * 36],), min_nlen_sq
                )
            finally:
                raw_mv.release()
            return cls._from_packed(
                tri_count, geom_bytes, tz_bytes, bbox_bytes, minx, maxx, miny, maxy, minz, maxz, cell_xy, cell_z
            )

        # Exact float64 sequence path (e.g. Python list[float] from tests/synthetic meshes)
        n = len(raw_floats) // 9
        if n == 0:
            return cls._empty(cell_xy, cell_z)
        min_nlen_sq = (2.0 * min_area_m2) ** 2 if n > 100_000 else 1e-12
        pack_tri = _TRI_GEOM_STRUCT.pack
        pack_tz = _TRI_Z_STRUCT.pack
        pack_bbox = _BBOX_STRUCT.pack
        geom_cur = bytearray()
        tz_cur = bytearray()
        bbox_cur = bytearray()
        tri_count = 0
        minx = miny = minz = 1e30
        maxx = maxy = maxz = -1e30
        for o in range(0, n * 9, 9):
            v0x = raw_floats[o] * 0.01
            v0y = raw_floats[o + 1] * 0.01
            v0z = raw_floats[o + 2] * 0.01
            v1x = raw_floats[o + 3] * 0.01
            v1y = raw_floats[o + 4] * 0.01
            v1z = raw_floats[o + 5] * 0.01
            v2x = raw_floats[o + 6] * 0.01
            v2y = raw_floats[o + 7] * 0.01
            v2z = raw_floats[o + 8] * 0.01
            e1x = v1x - v0x
            e1y = v1y - v0y
            e1z = v1z - v0z
            e2x = v2x - v0x
            e2y = v2y - v0y
            e2z = v2z - v0z
            nx_ = e1y * e2z - e1z * e2y
            ny_ = e1z * e2x - e1x * e2z
            nz_ = e1x * e2y - e1y * e2x
            if nx_ * nx_ + ny_ * ny_ + nz_ * nz_ < min_nlen_sq:
                continue
            tx0 = v0x if v0x < v1x else v1x
            if v2x < tx0:
                tx0 = v2x
            tx1 = v0x if v0x > v1x else v1x
            if v2x > tx1:
                tx1 = v2x
            ty0 = v0y if v0y < v1y else v1y
            if v2y < ty0:
                ty0 = v2y
            ty1 = v0y if v0y > v1y else v1y
            if v2y > ty1:
                ty1 = v2y
            tz0 = v0z if v0z < v1z else v1z
            if v2z < tz0:
                tz0 = v2z
            tz1 = v0z if v0z > v1z else v1z
            if v2z > tz1:
                tz1 = v2z
            if tx0 < minx:
                minx = tx0
            if tx1 > maxx:
                maxx = tx1
            if ty0 < miny:
                miny = ty0
            if ty1 > maxy:
                maxy = ty1
            if tz0 < minz:
                minz = tz0
            if tz1 > maxz:
                maxz = tz1
            pad0 = 1e-5 if -10.0 <= tz0 <= 10.0 else abs(tz0) * 1e-6
            pad1 = 1e-5 if -10.0 <= tz1 <= 10.0 else abs(tz1) * 1e-6
            geom_cur += pack_tri(v0x, v0y, v0z, e1x, e1y, e1z, e2x, e2y, e2z)
            tz_cur += pack_tz(tz0 - pad0, tz1 + pad1)
            bbox_cur += pack_bbox(tx0, tx1, ty0, ty1, tz0, tz1)
            tri_count += 1
        return cls._from_packed(
            tri_count,
            bytes(geom_cur),
            bytes(tz_cur),
            bytes(bbox_cur),
            minx,
            maxx,
            miny,
            maxy,
            minz,
            maxz,
            cell_xy,
            cell_z,
        )

    @classmethod
    def open_index(
        cls,
        idx_path: Path,
        *,
        expected_mtime_ns: int | None = None,
        expected_size: int | None = None,
        expected_cell_xy: float | None = None,
        expected_cell_z: float | None = None,
        expected_min_area_m2: float | None = None,
    ) -> CollisionMesh | None:
        """Open a prebuilt .collision.idx file via read-only mmap with zero per-triangle Python allocations."""
        fh: BinaryIO | None = None
        mm: mmap.mmap | None = None
        views: list[memoryview] = []
        try:
            fh = open(idx_path, "rb")
            file_size = os.fstat(fh.fileno()).st_size
            if file_size < _HEADER_STRUCT.size:
                fh.close()
                return None
            hdr = fh.read(_HEADER_STRUCT.size)
            if len(hdr) != _HEADER_STRUCT.size:
                fh.close()
                return None
            (
                magic,
                version,
                flags,
                mtime_ns,
                size,
                cell_xy,
                cell_z,
                min_area_m2,
                bx0,
                by0,
                bz0,
                tri_count,
                nx,
                ny,
                nz,
                n_indices,
                n_large,
                n_outside,
                _reserved,
            ) = _HEADER_STRUCT.unpack(hdr)
            if magic != _INDEX_MAGIC or version != _INDEX_VERSION or flags != 0:
                fh.close()
                return None
            if expected_mtime_ns is not None and mtime_ns != expected_mtime_ns:
                fh.close()
                return None
            if expected_size is not None and size != expected_size:
                fh.close()
                return None
            if expected_min_area_m2 is not None and abs(min_area_m2 - expected_min_area_m2) > 1e-12:
                fh.close()
                return None
            if expected_cell_xy is not None and cell_xy < expected_cell_xy - 1e-9:
                fh.close()
                return None
            if expected_cell_z is not None and cell_z < expected_cell_z - 1e-9:
                fh.close()
                return None
            if nx < 1 or ny < 1 or nz < 1 or cell_xy <= 0.0 or cell_z <= 0.0:
                fh.close()
                return None
            expected = _expected_index_size(tri_count, nx, ny, nz, n_indices, n_large, n_outside)
            if file_size != expected:
                fh.close()
                return None
            if tri_count == 0:
                fh.close()
                return cls._empty(cell_xy, cell_z)

            mm = mmap.mmap(fh.fileno(), 0, access=mmap.ACCESS_READ)
            base_mv = memoryview(mm)
            views.append(base_mv)
            p = _HEADER_STRUCT.size
            geom_end = p + tri_count * 72
            tri_buf = base_mv[p:geom_end]
            views.append(tri_buf)
            p = geom_end

            tz_end = p + tri_count * 8
            tri_z = base_mv[p:tz_end].cast("f")
            views.append(tri_z)
            p = tz_end

            n_cells = nx * ny * nz
            off_end = p + (n_cells + 1) * 4
            offsets = base_mv[p:off_end].cast("I")
            views.append(offsets)
            p = off_end

            idx_end = p + n_indices * 4
            indices = base_mv[p:idx_end].cast("I")
            views.append(indices)
            p = idx_end

            ovf_end = p + (n_large + n_outside) * 4
            overflow = base_mv[p:ovf_end].cast("I")
            views.append(overflow)

            if offsets[0] != 0 or offsets[n_cells] != n_indices:
                raise ValueError("Corrupt collision index offsets")

            return cls(
                tri_count,
                cell_xy,
                cell_z,
                bx0,
                by0,
                bz0,
                nx,
                ny,
                nz,
                tri_buf,
                tri_z,
                offsets,
                indices,
                overflow,
                n_large,
                n_outside,
                base_mv=base_mv,
                mm=mm,
                fh=fh,
            )
        except (OSError, ValueError):
            for mv in reversed(views):
                try:
                    mv.release()
                except BufferError:
                    pass
            if mm is not None:
                try:
                    mm.close()
                except BufferError:
                    pass
            if fh is not None:
                try:
                    fh.close()
                except OSError:
                    pass
            return None

    @classmethod
    def load(
        cls,
        path: Path,
        *,
        cell_m: float = CELL_M,
        min_area_m2: float = 0.02,
        use_index: bool = True,
    ) -> CollisionMesh:
        path = Path(path)
        cell_xy, cell_z = _cell_sizes(cell_m)
        if use_index:
            st = path.stat()
            idx_path = index_path_for(path)
            mesh = cls.open_index(
                idx_path,
                expected_mtime_ns=st.st_mtime_ns,
                expected_size=st.st_size,
                expected_cell_xy=cell_xy,
                expected_cell_z=cell_z,
                expected_min_area_m2=min_area_m2,
            )
            if mesh is not None:
                return mesh
            try:
                build_collision_index(path, idx_path, cell_m=cell_m, min_area_m2=min_area_m2, force=True)
                mesh = cls.open_index(
                    idx_path,
                    expected_mtime_ns=st.st_mtime_ns,
                    expected_size=st.st_size,
                    expected_cell_xy=cell_xy,
                    expected_cell_z=cell_z,
                    expected_min_area_m2=min_area_m2,
                )
                if mesh is not None:
                    return mesh
            except OSError:
                # Fall back to compact in-memory packed mesh if disk index cannot be written/replaced.
                pass

        is_large, chunks = _iter_gz_chunks(path)
        min_nlen_sq = (2.0 * min_area_m2) ** 2 if is_large else 1e-12
        tri_count, geom_bytes, tz_bytes, bbox_bytes, minx, maxx, miny, maxy, minz, maxz = _pack_raw_chunks(
            chunks, min_nlen_sq
        )
        return cls._from_packed(
            tri_count, geom_bytes, tz_bytes, bbox_bytes, minx, maxx, miny, maxy, minz, maxz, cell_xy, cell_z
        )

    def raycast(self, start: Vec3, delta: Vec3) -> tuple[float, Vec3, Vec3] | None:
        """Return (t_frac, hit_pos, face_normal) for the closest hit along start + t*delta (0 < t <= 1)."""
        if self.tri_count == 0:
            return None
        ox, oy, oz = start
        dx, dy, dz = delta
        if not (
            math.isfinite(ox)
            and math.isfinite(oy)
            and math.isfinite(oz)
            and math.isfinite(dx)
            and math.isfinite(dy)
            and math.isfinite(dz)
        ):
            return None
        if dx == 0.0 and dy == 0.0 and dz == 0.0:
            return None

        ex = ox + dx
        ey = oy + dy
        ez = oz + dz
        bx0 = self.bx0
        bx1 = self.bx1
        by0 = self.by0
        by1 = self.by1
        bz0 = self.bz0
        bz1 = self.bz1

        inside_core = True
        if bx0 <= ox <= bx1 and bx0 <= ex <= bx1 and by0 <= oy <= by1 and by0 <= ey <= by1 and bz0 <= oz <= bz1 and bz0 <= ez <= bz1:
            t0 = 0.0
            t1 = 1.0
            outside = False
        else:
            outside = True
            t0 = 0.0
            t1 = 1.0
            if -1e-15 < dx < 1e-15:
                if ox < bx0 or ox > bx1:
                    inside_core = False
            else:
                inv = 1.0 / dx
                ta = (bx0 - ox) * inv
                tb = (bx1 - ox) * inv
                if ta > tb:
                    ta, tb = tb, ta
                if ta > t0:
                    t0 = ta
                if tb < t1:
                    t1 = tb
                if t0 > t1:
                    inside_core = False
            if inside_core:
                if -1e-15 < dy < 1e-15:
                    if oy < by0 or oy > by1:
                        inside_core = False
                else:
                    inv = 1.0 / dy
                    ta = (by0 - oy) * inv
                    tb = (by1 - oy) * inv
                    if ta > tb:
                        ta, tb = tb, ta
                    if ta > t0:
                        t0 = ta
                    if tb < t1:
                        t1 = tb
                    if t0 > t1:
                        inside_core = False
            if inside_core:
                if -1e-15 < dz < 1e-15:
                    if oz < bz0 or oz > bz1:
                        inside_core = False
                else:
                    inv = 1.0 / dz
                    ta = (bz0 - oz) * inv
                    tb = (bz1 - oz) * inv
                    if ta > tb:
                        ta, tb = tb, ta
                    if ta > t0:
                        t0 = ta
                    if tb < t1:
                        t1 = tb
                    if t0 > t1:
                        inside_core = False

        ovf_end = self._n_large + self._n_outside if outside else self._n_large
        if not inside_core and ovf_end == 0:
            return None

        minz = (oz if dz >= 0.0 else ez) - 1e-4
        maxz = (ez if dz >= 0.0 else oz) + 1e-4
        tri_z = self._tri_z
        tri_buf = self._tri_buf
        unpack_tri = _TRI_GEOM_STRUCT.unpack_from

        best_t = 2.0
        best_idx = -1

        if ovf_end > 0:
            overflow = self._overflow
            for idx in overflow[:ovf_end]:
                z2 = idx + idx
                if tri_z[z2 + 1] < minz or tri_z[z2] > maxz:
                    continue
                v0x, v0y, v0z, e1x, e1y, e1z, e2x, e2y, e2z = unpack_tri(tri_buf, idx * 72)
                px = dy * e2z - dz * e2y
                py = dz * e2x - dx * e2z
                pz = dx * e2y - dy * e2x
                det = e1x * px + e1y * py + e1z * pz
                if -1e-9 < det < 1e-9:
                    continue
                inv_det = 1.0 / det
                tx = ox - v0x
                ty = oy - v0y
                tz = oz - v0z
                u = (tx * px + ty * py + tz * pz) * inv_det
                if u < -1e-6 or u > 1.0 + 1e-6:
                    continue
                qx = ty * e1z - tz * e1y
                qy = tz * e1x - tx * e1z
                qz = tx * e1y - ty * e1x
                v = (dx * qx + dy * qy + dz * qz) * inv_det
                if v < -1e-6 or u + v > 1.0 + 1e-6:
                    continue
                t = (e2x * qx + e2y * qy + e2z * qz) * inv_det
                if 1e-5 < t < best_t and t <= 1.0 + 1e-6:
                    best_t = t
                    best_idx = idx

        if inside_core and best_t > t0 - 1e-5:
            inv_xy = self.inv_xy
            inv_z = self.inv_z
            nx = self.nx
            ny = self.ny
            nz = self.nz
            nyz = self.nyz
            _floor = math.floor

            sx0 = (ox + t0 * dx - bx0) * inv_xy
            sy0 = (oy + t0 * dy - by0) * inv_xy
            sz0 = (oz + t0 * dz - bz0) * inv_z
            sx1 = (ox + t1 * dx - bx0) * inv_xy
            sy1 = (oy + t1 * dy - by0) * inv_xy
            sz1 = (oz + t1 * dz - bz0) * inv_z

            gx = _floor(sx0)
            if gx < 0:
                gx = 0
            elif gx >= nx:
                gx = nx - 1
            gy = _floor(sy0)
            if gy < 0:
                gy = 0
            elif gy >= ny:
                gy = ny - 1
            gz = _floor(sz0)
            if gz < 0:
                gz = 0
            elif gz >= nz:
                gz = nz - 1

            end_gx = _floor(sx1)
            if end_gx < 0:
                end_gx = 0
            elif end_gx >= nx:
                end_gx = nx - 1
            end_gy = _floor(sy1)
            if end_gy < 0:
                end_gy = 0
            elif end_gy >= ny:
                end_gy = ny - 1
            end_gz = _floor(sz1)
            if end_gz < 0:
                end_gz = 0
            elif end_gz >= nz:
                end_gz = nz - 1

            offsets = self._offsets
            indices = self._indices

            if gx == end_gx and gy == end_gy and gz == end_gz:
                cid = gx * nyz + gy * nz + gz
                s = offsets[cid]
                e = offsets[cid + 1]
                if s < e:
                    for idx in indices[s:e]:
                        z2 = idx + idx
                        if tri_z[z2 + 1] < minz or tri_z[z2] > maxz:
                            continue
                        v0x, v0y, v0z, e1x, e1y, e1z, e2x, e2y, e2z = unpack_tri(tri_buf, idx * 72)
                        px = dy * e2z - dz * e2y
                        py = dz * e2x - dx * e2z
                        pz = dx * e2y - dy * e2x
                        det = e1x * px + e1y * py + e1z * pz
                        if -1e-9 < det < 1e-9:
                            continue
                        inv_det = 1.0 / det
                        tx = ox - v0x
                        ty = oy - v0y
                        tz = oz - v0z
                        u = (tx * px + ty * py + tz * pz) * inv_det
                        if u < -1e-6 or u > 1.0 + 1e-6:
                            continue
                        qx = ty * e1z - tz * e1y
                        qy = tz * e1x - tx * e1z
                        qz = tx * e1y - ty * e1x
                        v = (dx * qx + dy * qy + dz * qz) * inv_det
                        if v < -1e-6 or u + v > 1.0 + 1e-6:
                            continue
                        t = (e2x * qx + e2y * qy + e2z * qz) * inv_det
                        if 1e-5 < t < best_t and t <= 1.0 + 1e-6:
                            best_t = t
                            best_idx = idx
            else:
                step_x = 1 if dx > 0.0 else (-1 if dx < 0.0 else 0)
                step_y = 1 if dy > 0.0 else (-1 if dy < 0.0 else 0)
                step_z = 1 if dz > 0.0 else (-1 if dz < 0.0 else 0)
                ddx = dx * inv_xy
                ddy = dy * inv_xy
                ddz = dz * inv_z
                if step_x > 0:
                    t_delta_x = 1.0 / ddx
                    t_max_x = t0 + (gx + 1 - sx0) * t_delta_x
                elif step_x < 0:
                    t_delta_x = -1.0 / ddx
                    t_max_x = t0 + (sx0 - gx) * t_delta_x
                else:
                    t_delta_x = 1e30
                    t_max_x = 1e30
                if step_y > 0:
                    t_delta_y = 1.0 / ddy
                    t_max_y = t0 + (gy + 1 - sy0) * t_delta_y
                elif step_y < 0:
                    t_delta_y = -1.0 / ddy
                    t_max_y = t0 + (sy0 - gy) * t_delta_y
                else:
                    t_delta_y = 1e30
                    t_max_y = 1e30
                if step_z > 0:
                    t_delta_z = 1.0 / ddz
                    t_max_z = t0 + (gz + 1 - sz0) * t_delta_z
                elif step_z < 0:
                    t_delta_z = -1.0 / ddz
                    t_max_z = t0 + (sz0 - gz) * t_delta_z
                else:
                    t_delta_z = 1e30
                    t_max_z = 1e30

                seen: set[int] = set()
                seen_add = seen.add
                limit = abs(end_gx - gx) + abs(end_gy - gy) + abs(end_gz - gz) + 4
                for _ in range(limit):
                    cid = gx * nyz + gy * nz + gz
                    s = offsets[cid]
                    e = offsets[cid + 1]
                    if s < e:
                        for idx in indices[s:e]:
                            if idx in seen:
                                continue
                            seen_add(idx)
                            z2 = idx + idx
                            if tri_z[z2 + 1] < minz or tri_z[z2] > maxz:
                                continue
                            v0x, v0y, v0z, e1x, e1y, e1z, e2x, e2y, e2z = unpack_tri(tri_buf, idx * 72)
                            px = dy * e2z - dz * e2y
                            py = dz * e2x - dx * e2z
                            pz = dx * e2y - dy * e2x
                            det = e1x * px + e1y * py + e1z * pz
                            if -1e-9 < det < 1e-9:
                                continue
                            inv_det = 1.0 / det
                            tx = ox - v0x
                            ty = oy - v0y
                            tz = oz - v0z
                            u = (tx * px + ty * py + tz * pz) * inv_det
                            if u < -1e-6 or u > 1.0 + 1e-6:
                                continue
                            qx = ty * e1z - tz * e1y
                            qy = tz * e1x - tx * e1z
                            qz = tx * e1y - ty * e1x
                            v = (dx * qx + dy * qy + dz * qz) * inv_det
                            if v < -1e-6 or u + v > 1.0 + 1e-6:
                                continue
                            t = (e2x * qx + e2y * qy + e2z * qz) * inv_det
                            if 1e-5 < t < best_t and t <= 1.0 + 1e-6:
                                best_t = t
                                best_idx = idx
                    if gx == end_gx and gy == end_gy and gz == end_gz:
                        break
                    if t_max_x < t_max_y:
                        if t_max_x < t_max_z:
                            if best_t <= t_max_x - 1e-5:
                                break
                            gx += step_x
                            if gx < 0 or gx >= nx:
                                break
                            t_max_x += t_delta_x
                        else:
                            if best_t <= t_max_z - 1e-5:
                                break
                            gz += step_z
                            if gz < 0 or gz >= nz:
                                break
                            t_max_z += t_delta_z
                    else:
                        if t_max_y < t_max_z:
                            if best_t <= t_max_y - 1e-5:
                                break
                            gy += step_y
                            if gy < 0 or gy >= ny:
                                break
                            t_max_y += t_delta_y
                        else:
                            if best_t <= t_max_z - 1e-5:
                                break
                            gz += step_z
                            if gz < 0 or gz >= nz:
                                break
                            t_max_z += t_delta_z

        if best_idx < 0:
            return None
        _, _, _, e1x, e1y, e1z, e2x, e2y, e2z = unpack_tri(tri_buf, best_idx * 72)
        fnx = e1y * e2z - e1z * e2y
        fny = e1z * e2x - e1x * e2z
        fnz = e1x * e2y - e1y * e2x
        inv_n = 1.0 / math.sqrt(fnx * fnx + fny * fny + fnz * fnz)
        fnx *= inv_n
        fny *= inv_n
        fnz *= inv_n
        if dx * fnx + dy * fny + dz * fnz > 0.0:
            best_n = (-fnx, -fny, -fnz)
        else:
            best_n = (fnx, fny, fnz)
        hit = (ox + best_t * dx, oy + best_t * dy, oz + best_t * dz)
        return (best_t if best_t <= 1.0 else 1.0, hit, best_n)

    def has_los(self, a: Vec3, b: Vec3) -> bool:
        """True if segment a -> b is unobstructed by collision geometry."""
        if self.tri_count == 0:
            return True
        ox, oy, oz = a
        ex, ey, ez = b
        if not (
            math.isfinite(ox)
            and math.isfinite(oy)
            and math.isfinite(oz)
            and math.isfinite(ex)
            and math.isfinite(ey)
            and math.isfinite(ez)
        ):
            return False
        dx = ex - ox
        dy = ey - oy
        dz = ez - oz
        if dx * dx + dy * dy + dz * dz < 1e-6:
            return True

        bx0 = self.bx0
        bx1 = self.bx1
        by0 = self.by0
        by1 = self.by1
        bz0 = self.bz0
        bz1 = self.bz1

        inside_core = True
        if bx0 <= ox <= bx1 and bx0 <= ex <= bx1 and by0 <= oy <= by1 and by0 <= ey <= by1 and bz0 <= oz <= bz1 and bz0 <= ez <= bz1:
            t0 = 0.0
            t1 = 1.0
            outside = False
        else:
            outside = True
            t0 = 0.0
            t1 = 1.0
            if -1e-15 < dx < 1e-15:
                if ox < bx0 or ox > bx1:
                    inside_core = False
            else:
                inv = 1.0 / dx
                ta = (bx0 - ox) * inv
                tb = (bx1 - ox) * inv
                if ta > tb:
                    ta, tb = tb, ta
                if ta > t0:
                    t0 = ta
                if tb < t1:
                    t1 = tb
                if t0 > t1:
                    inside_core = False
            if inside_core:
                if -1e-15 < dy < 1e-15:
                    if oy < by0 or oy > by1:
                        inside_core = False
                else:
                    inv = 1.0 / dy
                    ta = (by0 - oy) * inv
                    tb = (by1 - oy) * inv
                    if ta > tb:
                        ta, tb = tb, ta
                    if ta > t0:
                        t0 = ta
                    if tb < t1:
                        t1 = tb
                    if t0 > t1:
                        inside_core = False
            if inside_core:
                if -1e-15 < dz < 1e-15:
                    if oz < bz0 or oz > bz1:
                        inside_core = False
                else:
                    inv = 1.0 / dz
                    ta = (bz0 - oz) * inv
                    tb = (bz1 - oz) * inv
                    if ta > tb:
                        ta, tb = tb, ta
                    if ta > t0:
                        t0 = ta
                    if tb < t1:
                        t1 = tb
                    if t0 > t1:
                        inside_core = False

        ovf_end = self._n_large + self._n_outside if outside else self._n_large
        if not inside_core and ovf_end == 0:
            return True

        minz = (oz if dz >= 0.0 else ez) - 1e-4
        maxz = (ez if dz >= 0.0 else oz) + 1e-4
        tri_z = self._tri_z
        tri_buf = self._tri_buf
        unpack_tri = _TRI_GEOM_STRUCT.unpack_from

        if ovf_end > 0:
            overflow = self._overflow
            for idx in overflow[:ovf_end]:
                z2 = idx + idx
                if tri_z[z2 + 1] < minz or tri_z[z2] > maxz:
                    continue
                v0x, v0y, v0z, e1x, e1y, e1z, e2x, e2y, e2z = unpack_tri(tri_buf, idx * 72)
                px = dy * e2z - dz * e2y
                py = dz * e2x - dx * e2z
                pz = dx * e2y - dy * e2x
                det = e1x * px + e1y * py + e1z * pz
                if -1e-9 < det < 1e-9:
                    continue
                inv_det = 1.0 / det
                tx = ox - v0x
                ty = oy - v0y
                tz = oz - v0z
                u = (tx * px + ty * py + tz * pz) * inv_det
                if u < -1e-6 or u > 1.0 + 1e-6:
                    continue
                qx = ty * e1z - tz * e1y
                qy = tz * e1x - tx * e1z
                qz = tx * e1y - ty * e1x
                v = (dx * qx + dy * qy + dz * qz) * inv_det
                if v < -1e-6 or u + v > 1.0 + 1e-6:
                    continue
                t = (e2x * qx + e2y * qy + e2z * qz) * inv_det
                if 1e-4 < t < 1.0 - 1e-4:
                    return False

        if not inside_core:
            return True

        inv_xy = self.inv_xy
        inv_z = self.inv_z
        nx = self.nx
        ny = self.ny
        nz = self.nz
        nyz = self.nyz
        _floor = math.floor

        sx0 = (ox + t0 * dx - bx0) * inv_xy
        sy0 = (oy + t0 * dy - by0) * inv_xy
        sz0 = (oz + t0 * dz - bz0) * inv_z
        sx1 = (ox + t1 * dx - bx0) * inv_xy
        sy1 = (oy + t1 * dy - by0) * inv_xy
        sz1 = (oz + t1 * dz - bz0) * inv_z

        gx = _floor(sx0)
        if gx < 0:
            gx = 0
        elif gx >= nx:
            gx = nx - 1
        gy = _floor(sy0)
        if gy < 0:
            gy = 0
        elif gy >= ny:
            gy = ny - 1
        gz = _floor(sz0)
        if gz < 0:
            gz = 0
        elif gz >= nz:
            gz = nz - 1

        end_gx = _floor(sx1)
        if end_gx < 0:
            end_gx = 0
        elif end_gx >= nx:
            end_gx = nx - 1
        end_gy = _floor(sy1)
        if end_gy < 0:
            end_gy = 0
        elif end_gy >= ny:
            end_gy = ny - 1
        end_gz = _floor(sz1)
        if end_gz < 0:
            end_gz = 0
        elif end_gz >= nz:
            end_gz = nz - 1

        offsets = self._offsets
        indices = self._indices

        if gx == end_gx and gy == end_gy and gz == end_gz:
            cid = gx * nyz + gy * nz + gz
            s = offsets[cid]
            e = offsets[cid + 1]
            if s < e:
                for idx in indices[s:e]:
                    z2 = idx + idx
                    if tri_z[z2 + 1] < minz or tri_z[z2] > maxz:
                        continue
                    v0x, v0y, v0z, e1x, e1y, e1z, e2x, e2y, e2z = unpack_tri(tri_buf, idx * 72)
                    px = dy * e2z - dz * e2y
                    py = dz * e2x - dx * e2z
                    pz = dx * e2y - dy * e2x
                    det = e1x * px + e1y * py + e1z * pz
                    if -1e-9 < det < 1e-9:
                        continue
                    inv_det = 1.0 / det
                    tx = ox - v0x
                    ty = oy - v0y
                    tz = oz - v0z
                    u = (tx * px + ty * py + tz * pz) * inv_det
                    if u < -1e-6 or u > 1.0 + 1e-6:
                        continue
                    qx = ty * e1z - tz * e1y
                    qy = tz * e1x - tx * e1z
                    qz = tx * e1y - ty * e1x
                    v = (dx * qx + dy * qy + dz * qz) * inv_det
                    if v < -1e-6 or u + v > 1.0 + 1e-6:
                        continue
                    t = (e2x * qx + e2y * qy + e2z * qz) * inv_det
                    if 1e-4 < t < 1.0 - 1e-4:
                        return False
            return True

        step_x = 1 if dx > 0.0 else (-1 if dx < 0.0 else 0)
        step_y = 1 if dy > 0.0 else (-1 if dy < 0.0 else 0)
        step_z = 1 if dz > 0.0 else (-1 if dz < 0.0 else 0)
        ddx = dx * inv_xy
        ddy = dy * inv_xy
        ddz = dz * inv_z
        if step_x > 0:
            t_delta_x = 1.0 / ddx
            t_max_x = t0 + (gx + 1 - sx0) * t_delta_x
        elif step_x < 0:
            t_delta_x = -1.0 / ddx
            t_max_x = t0 + (sx0 - gx) * t_delta_x
        else:
            t_delta_x = 1e30
            t_max_x = 1e30
        if step_y > 0:
            t_delta_y = 1.0 / ddy
            t_max_y = t0 + (gy + 1 - sy0) * t_delta_y
        elif step_y < 0:
            t_delta_y = -1.0 / ddy
            t_max_y = t0 + (sy0 - gy) * t_delta_y
        else:
            t_delta_y = 1e30
            t_max_y = 1e30
        if step_z > 0:
            t_delta_z = 1.0 / ddz
            t_max_z = t0 + (gz + 1 - sz0) * t_delta_z
        elif step_z < 0:
            t_delta_z = -1.0 / ddz
            t_max_z = t0 + (sz0 - gz) * t_delta_z
        else:
            t_delta_z = 1e30
            t_max_z = 1e30

        seen: set[int] = set()
        seen_add = seen.add
        limit = abs(end_gx - gx) + abs(end_gy - gy) + abs(end_gz - gz) + 4
        for _ in range(limit):
            cid = gx * nyz + gy * nz + gz
            s = offsets[cid]
            e = offsets[cid + 1]
            if s < e:
                for idx in indices[s:e]:
                    if idx in seen:
                        continue
                    seen_add(idx)
                    z2 = idx + idx
                    if tri_z[z2 + 1] < minz or tri_z[z2] > maxz:
                        continue
                    v0x, v0y, v0z, e1x, e1y, e1z, e2x, e2y, e2z = unpack_tri(tri_buf, idx * 72)
                    px = dy * e2z - dz * e2y
                    py = dz * e2x - dx * e2z
                    pz = dx * e2y - dy * e2x
                    det = e1x * px + e1y * py + e1z * pz
                    if -1e-9 < det < 1e-9:
                        continue
                    inv_det = 1.0 / det
                    tx = ox - v0x
                    ty = oy - v0y
                    tz = oz - v0z
                    u = (tx * px + ty * py + tz * pz) * inv_det
                    if u < -1e-6 or u > 1.0 + 1e-6:
                        continue
                    qx = ty * e1z - tz * e1y
                    qy = tz * e1x - tx * e1z
                    qz = tx * e1y - ty * e1x
                    v = (dx * qx + dy * qy + dz * qz) * inv_det
                    if v < -1e-6 or u + v > 1.0 + 1e-6:
                        continue
                    t = (e2x * qx + e2y * qy + e2z * qz) * inv_det
                    if 1e-4 < t < 1.0 - 1e-4:
                        return False
            if gx == end_gx and gy == end_gy and gz == end_gz:
                break
            if t_max_x < t_max_y:
                if t_max_x < t_max_z:
                    gx += step_x
                    if gx < 0 or gx >= nx:
                        break
                    t_max_x += t_delta_x
                else:
                    gz += step_z
                    if gz < 0 or gz >= nz:
                        break
                    t_max_z += t_delta_z
            else:
                if t_max_y < t_max_z:
                    gy += step_y
                    if gy < 0 or gy >= ny:
                        break
                    t_max_y += t_delta_y
                else:
                    gz += step_z
                    if gz < 0 or gz >= nz:
                        break
                    t_max_z += t_delta_z
        return True


# Bounded to at most one map in RAM at a time.
_MESH_CACHE: dict[Path, tuple[int, int, CollisionMesh]] = {}
_MESH_LOCK = threading.Lock()
_LOAD_LOCK = threading.Lock()


def clear_collision_cache() -> int:
    """Evict cached collision meshes from RAM. Safe to call when idle or concurrently."""
    with _MESH_LOCK:
        count = len(_MESH_CACHE)
        _MESH_CACHE.clear()
    return count


def get_cached_map_collision(data_dir: Path, map_name: str) -> CollisionMesh | None:
    """Return an already-loaded collision mesh from RAM cache without triggering a cold disk load."""
    if not map_name or Path(map_name).name != map_name:
        return None
    path = data_dir / "geometry" / f"{map_name}.collision.tri.gz"
    if not path.is_file():
        return None
    st = path.stat()
    with _MESH_LOCK:
        hit = _MESH_CACHE.get(path)
        if hit and hit[0] == st.st_mtime_ns and hit[1] == st.st_size:
            return hit[2]
    return None


def load_map_collision(data_dir: Path, map_name: str) -> CollisionMesh | None:
    """Load (or mmap-open) a map's collision mesh, keeping at most one map cached in RAM."""
    if not map_name or Path(map_name).name != map_name:
        return None
    path = data_dir / "geometry" / f"{map_name}.collision.tri.gz"
    if not path.is_file():
        return None
    st = path.stat()
    with _MESH_LOCK:
        hit = _MESH_CACHE.get(path)
        if hit and hit[0] == st.st_mtime_ns and hit[1] == st.st_size:
            return hit[2]
    with _LOAD_LOCK:
        st = path.stat()
        with _MESH_LOCK:
            hit = _MESH_CACHE.get(path)
            if hit and hit[0] == st.st_mtime_ns and hit[1] == st.st_size:
                return hit[2]
            # Drop stale entry for the same map before rebuilding so Windows releases any mmap handle.
            if path in _MESH_CACHE:
                del _MESH_CACHE[path]
        mesh = CollisionMesh.load(path)
        with _MESH_LOCK:
            _MESH_CACHE.clear()
            _MESH_CACHE[path] = (st.st_mtime_ns, st.st_size, mesh)
        return mesh


def recorded_velocity(path: list, release: float) -> Vec3 | None:
    """Fit launch velocity through the cast point, before the first apparent bounce."""
    if not path or abs(path[0][0] - release) > 0.01:
        return None
    _, x0, y0, z0 = path[0]
    weighted = [0., 0., 0.]
    weight = 0.
    velocity = None
    first = None
    fitted = None
    for at, x, y, z in path[1:]:
        dt = at - release
        if dt > 0.65:
            break
        if dt < 0.05:  # duplicate cast tick or too short to estimate speed
            continue
        delta = ((x - x0) / 100, (y - y0) / 100, (z - z0) / 100 + GRAVITY * dt * dt / 2)
        # Allow for rounded replay timestamps, never fit through a deflection.
        if velocity and math.dist(delta, [dt * v for v in velocity]) > 0.35:
            break
        if first is None:
            first = dt
        weight += dt * dt
        for i in range(3):
            weighted[i] += dt * delta[i]
        velocity = tuple(v / weight for v in weighted)
        if dt - first >= 0.07:
            fitted = velocity
    return fitted


def simulate_flash(
    mesh: CollisionMesh | None,
    eye_cm: Vec3,
    yaw_deg: float,
    pitch_deg: float,
    kind: str = "overhand",
    player_vel_m: Vec3 = (0.0, 0.0, 0.0),
    *,
    launch_velocity_m: Vec3 | None = None,
) -> Json:
    """Simulate a KAY/O flash from eye_cm, returning game-cm path, bounces, and pop."""
    spec = SPECS.get(kind, OVERHAND)
    d = direction(yaw_deg, pitch_deg)
    # Spawn slightly forward from the eye to match Unreal projectile spawn offset.
    px = eye_cm[0] * 0.01 + 0.25 * d[0]
    py = eye_cm[1] * 0.01 + 0.25 * d[1]
    pz = eye_cm[2] * 0.01 + 0.25 * d[2]
    aimed = aimed_launch(spec.kind, yaw_deg, pitch_deg)
    vx = aimed[0] + spec.vel_inherit * player_vel_m[0]
    vy = aimed[1] + spec.vel_inherit * player_vel_m[1]
    vz = aimed[2] + spec.vel_inherit * player_vel_m[2]

    if launch_velocity_m is not None:
        # Replay cast coordinates already include the spawn offset.
        px, py, pz = (v / 100 for v in eye_cm)
        vx, vy, vz = launch_velocity_m

    t = 0.0
    fuse_end = spec.fuse_max
    bounced = False
    path: list[list[float]] = [[0.0, round(px * 100, 1), round(py * 100, 1), round(pz * 100, 1)]]
    bounces: list[list[float]] = []

    step_idx = 0
    while t < fuse_end - 1e-6:
        dt = min(STEP_DT, fuse_end - t)
        # Midpoint ballistic step
        nx = px + vx * dt
        ny = py + vy * dt
        nz = pz + vz * dt - 0.5 * GRAVITY * dt * dt
        hit = mesh.raycast((px, py, pz), (nx - px, ny - py, nz - pz)) if mesh is not None else None
        if hit is not None:
            frac, hpos, nrm = hit
            t_hit = t + frac * dt
            vz_hit = vz - GRAVITY * frac * dt
            vn = vx * nrm[0] + vy * nrm[1] + vz_hit * nrm[2]
            # Decompose into normal + tangential components for calibrated restitution
            vtx = vx - vn * nrm[0]
            vty = vy - vn * nrm[1]
            vtz = vz_hit - vn * nrm[2]
            vx = vtx * BOUNCE_TANGENT - vn * BOUNCE_RESTITUTION * nrm[0]
            vy = vty * BOUNCE_TANGENT - vn * BOUNCE_RESTITUTION * nrm[1]
            vz = vtz * BOUNCE_TANGENT - vn * BOUNCE_RESTITUTION * nrm[2]
            # Nudge 2 cm off the wall along surface normal so next step won't re-hit
            px = hpos[0] + 0.02 * nrm[0]
            py = hpos[1] + 0.02 * nrm[1]
            pz = hpos[2] + 0.02 * nrm[2]
            t = t_hit
            if not bounced:
                bounced = True
                fuse_end = min(fuse_end, t + FUSE_AFTER_BOUNCE)
            pt = [round(t, 3), round(px * 100, 1), round(py * 100, 1), round(pz * 100, 1)]
            bounces.append(pt)
            path.append(pt)
            if len(bounces) >= 4:
                # Rest on surface until fuse expires
                t = fuse_end
                break
        else:
            px, py, pz = nx, ny, nz
            vz -= GRAVITY * dt
            t += dt
            step_idx += 1
            if step_idx % 2 == 0 or t >= fuse_end - 1e-6:
                path.append([round(t, 3), round(px * 100, 1), round(py * 100, 1), round(pz * 100, 1)])

    pop = [round(fuse_end, 3), round(px * 100, 1), round(py * 100, 1), round(pz * 100, 1)]
    if path[-1][0] != pop[0]:
        path.append(pop)
    return {
        "kind": spec.kind,
        "label": spec.label,
        "yaw": round(yaw_deg, 1),
        "pitch": round(pitch_deg, 1),
        "fuse_s": round(fuse_end, 3),
        "path": path,
        "bounces": bounces,
        "pop": pop,
    }


def _interp_path(path_s: list[tuple[float, float, float, float]], t: float) -> Vec3:
    if t <= path_s[0][0]:
        return (path_s[0][1], path_s[0][2], path_s[0][3])
    if t >= path_s[-1][0]:
        return (path_s[-1][1], path_s[-1][2], path_s[-1][3])
    lo, hi = 0, len(path_s) - 1
    while hi - lo > 1:
        mid = (lo + hi) >> 1
        if path_s[mid][0] <= t:
            lo = mid
        else:
            hi = mid
    a, b = path_s[lo], path_s[hi]
    span = b[0] - a[0]
    f = (t - a[0]) / span if span > 1e-6 else 0.0
    return (
        a[1] + (b[1] - a[1]) * f,
        a[2] + (b[2] - a[2]) * f,
        a[3] + (b[3] - a[3]) * f,
    )


def _normalize_smokes_m(smokes: Sequence[Json] | None) -> list[tuple[float, float, float, float]]:
    out: list[tuple[float, float, float, float]] = []
    for s in smokes or ():
        if not isinstance(s, dict):
            continue
        x = s.get("x")
        y = s.get("y")
        z = s.get("z")
        if x is None or y is None or z is None:
            continue
        r = float(s.get("radius") or 450.0) * 0.01
        if r > 0.1:
            out.append((float(x) * 0.01, float(y) * 0.01, float(z) * 0.01, r))
    return out


def _segment_blocked_by_smokes(a_m: Vec3, b_m: Vec3, smokes_m: Sequence[tuple[float, float, float, float]]) -> bool:
    if not smokes_m:
        return False
    dx = b_m[0] - a_m[0]
    dy = b_m[1] - a_m[1]
    dz = b_m[2] - a_m[2]
    seg_len2 = dx * dx + dy * dy + dz * dz
    for sx, sy, sz, sr in smokes_m:
        r2 = sr * sr
        if seg_len2 <= 1e-9:
            if (a_m[0] - sx) ** 2 + (a_m[1] - sy) ** 2 + (a_m[2] - sz) ** 2 <= r2:
                return True
            continue
        t = ((sx - a_m[0]) * dx + (sy - a_m[1]) * dy + (sz - a_m[2]) * dz) / seg_len2
        t = max(0.0, min(1.0, t))
        cx = a_m[0] + t * dx - sx
        cy = a_m[1] + t * dy - sy
        cz = a_m[2] + t * dz - sz
        if cx * cx + cy * cy + cz * cz <= r2:
            return True
    return False


class _SearchTimeout(Exception):
    """Internal control-flow signal raised when an optimization search hits its monotonic deadline."""


def dodge_window_ms(
    mesh: CollisionMesh | None,
    path_cm: list[list[float]],
    pop_cm: list[float],
    enemy_eye_cm: Vec3,
    enemy_yaw_deg: float | None = None,
    *,
    times_are_ms: bool = False,
    enemy_pitch_deg: float = 0.0,
    smokes_m: Sequence[tuple[float, float, float, float]] = (),
    deadline: float | None = None,
    raise_on_timeout: bool = False,
) -> int | None:
    """Estimate time from first visible flight sample to pop at a fixed viewpoint.

    Returns None if the pop point itself is blocked by geometry or active smoke spheres.
    """
    if not path_cm or len(pop_cm) < 4:
        return None
    if deadline is not None and time.monotonic() >= deadline:
        if raise_on_timeout:
            raise _SearchTimeout()
        return None
    scale_t = 0.001 if times_are_ms else 1.0
    pop_t = pop_cm[0] * scale_t
    pop_m = (pop_cm[1] * 0.01, pop_cm[2] * 0.01, pop_cm[3] * 0.01)
    eye_m = (enemy_eye_cm[0] * 0.01, enemy_eye_cm[1] * 0.01, enemy_eye_cm[2] * 0.01)
    if math.dist(eye_m, pop_m) > MAX_BLIND_DIST_M:
        return None
    if _segment_blocked_by_smokes(eye_m, pop_m, smokes_m):
        return None
    if mesh is not None and not mesh.has_los(eye_m, pop_m):
        return None
    path_s = [(pt[0] * scale_t, pt[1] * 0.01, pt[2] * 0.01, pt[3] * 0.01) for pt in path_cm if len(pt) >= 4]
    if not path_s:
        return None
    start_t = path_s[0][0]
    if not (math.isfinite(pop_t) and math.isfinite(start_t)) or pop_t <= start_t:
        return 0
    span_s = min(pop_t - start_t, 10.0)
    # An early glimpse still gives warning after a bounce takes the flash behind cover.
    forward = direction(enemy_yaw_deg, enemy_pitch_deg) if enemy_yaw_deg is not None else None
    for i in range(math.ceil(span_s / 0.025)):
        if deadline is not None and (i & 3) == 0 and time.monotonic() >= deadline:
            if raise_on_timeout:
                raise _SearchTimeout()
            return None
        probe = start_t + i * 0.025
        pt = _interp_path(path_s, probe)
        in_fov = forward is None or sum(v * (p - e) for v, p, e in zip(forward, pt, eye_m)) >= 0
        if in_fov and not _segment_blocked_by_smokes(eye_m, pt, smokes_m) and (mesh is None or mesh.has_los(eye_m, pt)):
            return round((pop_t - probe) * 1000)
    return 0


def _eval_candidate(
    mesh: CollisionMesh,
    eye_cm: Vec3,
    yaw: float,
    pitch: float,
    kind: str,
    enemies: list[Json],
    mates: list[Json],
    thrower_yaw: float,
    *,
    smokes_m: Sequence[tuple[float, float, float, float]] = (),
    deadline: float | None = None,
) -> tuple[float, Json] | None:
    if deadline is not None and time.monotonic() >= deadline:
        raise _SearchTimeout()
    sim = simulate_flash(mesh, eye_cm, yaw, pitch, kind=kind)
    pop = sim["pop"]
    pop_m = (pop[1] * 0.01, pop[2] * 0.01, pop[3] * 0.01)
    eye_m = (eye_cm[0] * 0.01, eye_cm[1] * 0.01, eye_cm[2] * 0.01)

    # Reject self-flash right in front of thrower's eyes when close
    if (
        math.dist(eye_m, pop_m) < 12.0
        and _in_front_cone(eye_m, yaw, pop_m)
        and not _segment_blocked_by_smokes(eye_m, pop_m, smokes_m)
        and mesh.has_los(eye_m, pop_m)
    ):
        return None

    # Reject full team-blinds (teammate looking toward the pop with clear LOS)
    for mate in mates:
        m_eye = (mate["eye"][0] * 0.01, mate["eye"][1] * 0.01, mate["eye"][2] * 0.01)
        if math.dist(m_eye, pop_m) <= MAX_BLIND_DIST_M and _in_front_cone(m_eye, mate["yaw"], pop_m):
            if not _segment_blocked_by_smokes(m_eye, pop_m, smokes_m) and mesh.has_los(m_eye, pop_m):
                return None

    hit_enemies: list[tuple[str, int]] = []
    for en in enemies:
        if deadline is not None and time.monotonic() >= deadline:
            raise _SearchTimeout()
        e_eye = (en["eye"][0] * 0.01, en["eye"][1] * 0.01, en["eye"][2] * 0.01)
        if math.dist(e_eye, pop_m) > MAX_BLIND_DIST_M:
            continue
        if not _in_front_cone(e_eye, en["yaw"], pop_m):
            continue
        dw = dodge_window_ms(
            mesh,
            sim["path"],
            pop,
            en["eye"],
            en["yaw"],
            times_are_ms=False,
            smokes_m=smokes_m,
            deadline=deadline,
            raise_on_timeout=True,
        )
        if dw is not None:
            hit_enemies.append((en.get("agent") or "enemy", dw))

    if not hit_enemies:
        return None

    max_dw = max(dw for _, dw in hit_enemies)
    # Prefer more enemies blinded, less warning for the earliest observer, and small aim deviation
    score = len(hit_enemies) * 1000.0 - max_dw * 1.8 - abs(_angle_diff(yaw, thrower_yaw)) * 0.8
    if max_dw <= POP_FLASH_MS:
        score += 350.0
    info = {
        **sim,
        "dodge_ms": max_dw,
        "enemies_blinded": [name for name, _ in hit_enemies],
        "target_count": len(hit_enemies),
    }
    return score, info


def find_alternative_flash(
    mesh: CollisionMesh | None,
    eye_cm: Vec3,
    thrower_yaw: float,
    enemies: list[Json],
    mates: list[Json],
    *,
    actual_dodge_ms: int | None = None,
    actual_blinded_count: int | None = None,
    smokes: Sequence[Json] | None = None,
    deadline: float | None = None,
    out_meta: Json | None = None,
) -> Json | None:
    """Search LMB & RMB throws from eye_cm for a forgiving pop-flash with zero full team-blinds."""
    if out_meta is not None:
        out_meta["timed_out"] = False
    if mesh is None or not enemies:
        return None
    smokes_m = _normalize_smokes_m(smokes)
    # Focus sweep around the nearest enemy bearing plus thrower's original yaw
    nearest = min(enemies, key=lambda e: math.dist(eye_cm, e["eye"]))
    dx = nearest["eye"][0] - eye_cm[0]
    dy = nearest["eye"][1] - eye_cm[1]
    base_yaw = math.degrees(math.atan2(dy, dx))

    # Sweep around both the nearest enemy bearing AND the thrower's actual aim direction (corner bank throws).
    yaw_set: list[float] = []
    for base, offsets in ((base_yaw, (-36, -24, -15, -8, 0, 8, 15, 24, 36)), (thrower_yaw, (-24, -12, 0, 12, 24))):
        for dyaw in offsets:
            y = (base + dyaw + 180.0) % 360.0 - 180.0
            if not any(abs(_angle_diff(y, prev)) < 4.5 for prev in yaw_set):
                yaw_set.append(y)

    # Interleave overhand & underhand pitches per yaw so neither throw type is starved on deadline.
    kind_pitches = (
        ("overhand", 10),
        ("underhand", 4),
        ("overhand", 2),
        ("underhand", -4),
        ("overhand", 20),
        ("underhand", 12),
        ("overhand", 32),
        ("underhand", 22),
    )

    candidates: list[tuple[float, Json]] = []
    timed_out = False
    try:
        for yaw in yaw_set:
            for kind, pitch in kind_pitches:
                res = _eval_candidate(
                    mesh,
                    eye_cm,
                    yaw,
                    pitch,
                    kind,
                    enemies,
                    mates,
                    thrower_yaw,
                    smokes_m=smokes_m,
                    deadline=deadline,
                )
                if res is not None:
                    candidates.append(res)
    except _SearchTimeout:
        timed_out = True

    if out_meta is not None:
        out_meta["timed_out"] = timed_out
    if not candidates:
        return None
    candidates.sort(key=lambda pair: pair[0], reverse=True)

    # Pick the highest-scoring forgiving candidate (still works at +/- 1 deg yaw & pitch).
    picked: Json | None = None
    try:
        for _, cand in candidates[:8]:
            forgiving = True
            for dp, dy in ((-1.0, 0.0), (1.0, 0.0), (0.0, -1.0), (0.0, 1.0)):
                chk = _eval_candidate(
                    mesh,
                    eye_cm,
                    cand["yaw"] + dy,
                    cand["pitch"] + dp,
                    cand["kind"],
                    enemies,
                    mates,
                    thrower_yaw,
                    smokes_m=smokes_m,
                    deadline=deadline,
                )
                if chk is None or chk[1]["dodge_ms"] > cand["dodge_ms"] + 180:
                    forgiving = False
                    break
            if forgiving:
                picked = {**cand, "forgiving": True}
                break
    except _SearchTimeout:
        timed_out = True

    if out_meta is not None:
        out_meta["timed_out"] = timed_out
    if picked is None:
        picked = {**candidates[0][1], "forgiving": False}

    # Only recommend if it actually improves on the actual throw (blinded count and/or dodge window).
    if actual_blinded_count is not None:
        if picked["target_count"] < actual_blinded_count:
            return None
        if (
            picked["target_count"] == actual_blinded_count
            and actual_dodge_ms is not None
            and picked["dodge_ms"] >= actual_dodge_ms - 50
        ):
            return None
    elif actual_dodge_ms is not None and picked["dodge_ms"] >= actual_dodge_ms - 50:
        return None

    delta_yaw = _angle_diff(picked["yaw"], thrower_yaw)
    if abs(delta_yaw) < 4:
        turn = "straight ahead"
    elif delta_yaw > 0:
        turn = f"{round(abs(delta_yaw))}° right"
    else:
        turn = f"{round(abs(delta_yaw))}° left"
    bounce_txt = f" ({len(picked['bounces'])} bounce)" if picked["bounces"] else ""
    who = ", ".join(picked["enemies_blinded"][:2])
    picked["summary"] = (
        f"{picked['label']} {turn}{bounce_txt} at {round(picked['pitch'])}° pitch: "
        f"first visible {picked['dodge_ms']} ms before pop, could blind {who} with 0 team-flashes."
    )
    picked["timed_out"] = timed_out
    return picked


def release_velocity(origin: list[float], previous: list[float] | None, seconds_per_tick: float) -> Vec3:
    if not previous or origin[0] <= previous[0]:
        return (0.0, 0.0, 0.0)
    dt = (origin[0] - previous[0]) * seconds_per_tick
    return tuple((origin[i] - previous[i]) / 100 / dt for i in (1, 2, 3))


def evaluate_flash_lab(
    mesh: CollisionMesh | None,
    eye_cm: Vec3,
    yaw_deg: float,
    pitch_deg: float,
    kind: str = "overhand",
    *,
    player_vel_m: Vec3 = (0.0, 0.0, 0.0),
    launch_velocity_m: Vec3 | None = None,
) -> Json:
    """Simulate a throw for the interactive 3D Flash Lab and sample blinded floor zones around pop."""
    sim = simulate_flash(
        mesh, eye_cm, yaw_deg, pitch_deg, kind=kind, player_vel_m=player_vel_m, launch_velocity_m=launch_velocity_m
    )
    pop = sim["pop"]
    pop_m = (pop[1] * 0.01, pop[2] * 0.01, pop[3] * 0.01)
    coverage: list[list[float]] = []  # [x_cm, y_cm, z_cm, dodge_ms]
    pop_zones = 0
    total_zones = 0
    if mesh is not None:
        # Sample concentric rings around the pop point at approximate player eye height
        base_z = eye_cm[2] * 0.01
        for radius in (4.0, 8.5, 14.0, 20.0):
            steps = 12 if radius <= 8.5 else 16
            for i in range(steps):
                ang = (2.0 * math.pi * i) / steps
                sx = pop_m[0] + radius * math.cos(ang)
                sy = pop_m[1] + radius * math.sin(ang)
                # Drop a short vertical ray to find the local floor height near this sample
                floor_hit = mesh.raycast((sx, sy, base_z + 2.5), (0.0, 0.0, -7.0))
                if floor_hit is None:
                    continue
                floor_z = floor_hit[1][2]
                sample_eye_cm = (sx * 100.0, sy * 100.0, (floor_z + EYE_HEIGHT_M) * 100.0)
                dw = dodge_window_ms(mesh, sim["path"], pop, sample_eye_cm, None, times_are_ms=False)
                if dw is None:
                    continue
                total_zones += 1
                if dw <= POP_FLASH_MS:
                    pop_zones += 1
                coverage.append([round(sx * 100, 1), round(sy * 100, 1), round((floor_z + 0.12) * 100, 1), dw])

    return {
        **sim,
        "coverage": coverage,
        "blinded_spots": total_zones,
        "pop_spots": pop_zones,
        "verdict": (
            f"Blinds {total_zones} sightlines ({pop_zones} unreactable pop-flash angles under {POP_FLASH_MS} ms)."
            if total_zones
            else "Pop point is tucked behind cover with no open sightlines nearby."
        ),
    }


def actor_angle_deg(eye_cm: tuple[float, float, float], yaw_deg: float | None, pop_cm: list[float], pitch_deg: float = 0.0) -> float | None:
    if yaw_deg is None or len(pop_cm) < 4:
        return None
    dx = float(pop_cm[1]) - eye_cm[0]
    dy = float(pop_cm[2]) - eye_cm[1]
    dz = float(pop_cm[3]) - eye_cm[2]
    dist = math.sqrt(dx * dx + dy * dy + dz * dz)
    if dist < 1e-3:
        return 0.0
    fx, fy, fz = direction(yaw_deg, pitch_deg)
    dot = (dx * fx + dy * fy + dz * fz) / dist
    return round(math.degrees(math.acos(max(-1.0, min(1.0, dot)))), 1)


def actor_blind(
    mesh: CollisionMesh,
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
    angle = actor_angle_deg(eye, actor_yaw, pop_cm, actor_pitch)
    eye_m = (eye[0] * 0.01, eye[1] * 0.01, eye[2] * 0.01)
    pop_m = (float(pop_cm[1]) * 0.01, float(pop_cm[2]) * 0.01, float(pop_cm[3]) * 0.01)

    reason: str | None = None
    dw: int | None = None
    if math.dist(eye_m, pop_m) > MAX_BLIND_DIST_M:
        reason = "Out of range"
    elif _segment_blocked_by_smokes(eye_m, pop_m, smokes_m):
        reason = "Blocked by smoke"
    elif not mesh.has_los(eye_m, pop_m):
        reason = "Blocked by wall"
    elif angle is not None and angle > 90.0:
        reason = "Facing away"
    else:
        dw = dodge_window_ms(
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
        "pop_flash": dw is not None and dw <= POP_FLASH_MS,
        "angle_deg": angle,
        "reason": reason,
    }


HOLDS_DIR = Path(__file__).resolve().parent / "holds"
HOLD_SITE_RANGE_M = 30.0


def load_holds(map_name: str) -> dict[str, list[Json]]:
    path = HOLDS_DIR / f"{map_name.strip().lower()}.json"
    if not map_name or Path(map_name).name != map_name or not path.is_file():
        return {}
    return json.loads(path.read_text(encoding="utf-8")).get("sites") or {}


def _site_centre(spots: list[Json]) -> tuple[float, float]:
    total = sum(s["share"] for s in spots) or 1.0
    return (sum(s["x"] * s["share"] for s in spots) / total, sum(s["y"] * s["share"] for s in spots) / total)


def hold_coverage(
    mesh: CollisionMesh | None,
    path_cm: list[list[float]],
    pop_cm: list[float],
    thrower_eye_cm: Vec3,
    sites: dict[str, list[Json]],
) -> Json | None:
    if mesh is None or len(pop_cm) < 4 or not sites:
        return None
    site, spots = min(sites.items(), key=lambda kv: math.dist(_site_centre(kv[1]), pop_cm[1:3]))
    if not spots or math.dist(_site_centre(spots), pop_cm[1:3]) > HOLD_SITE_RANGE_M * 100:
        return None
    rows = []
    for spot in spots:
        eye = (float(spot["x"]), float(spot["y"]), float(spot["eye_z"]))
        facing = math.degrees(math.atan2(thrower_eye_cm[1] - eye[1], thrower_eye_cm[0] - eye[0]))
        verdict = actor_blind(mesh, path_cm, pop_cm, {"eye_cm": eye, "yaw_deg": facing}, [])
        rows.append({**spot, "blinded": bool(verdict and verdict["blinded"]), "pop_flash": bool(verdict and verdict["pop_flash"])})
    total = sum(r["share"] for r in rows) or 1.0
    return {
        "site": site,
        "blinded_share": round(sum(r["share"] for r in rows if r["blinded"]) / total, 2),
        "pop_share": round(sum(r["share"] for r in rows if r["pop_flash"]) / total, 2),
        "spots": rows,
    }


AIM_WIGGLE_DEG = 1.0
STEP_WIGGLE_M = 0.5
ANCHOR_RANGE_M = 120.0


def lineup_aid(mesh: CollisionMesh | None, eye_cm: Vec3, yaw_deg: float, pitch_deg: float, kind: str) -> Json:
    base = simulate_flash(mesh, eye_cm, yaw_deg, pitch_deg, kind)["pop"][1:]

    def shift_m(eye: Vec3, yaw: float, pitch: float) -> float:
        return math.dist(base, simulate_flash(mesh, eye, yaw, pitch, kind)["pop"][1:]) / 100

    a, s = AIM_WIGGLE_DEG, STEP_WIGGLE_M * 100
    aim_m = max(shift_m(eye_cm, yaw_deg + dy, pitch_deg + dp) for dy, dp in ((a, 0), (-a, 0), (0, a), (0, -a)))
    step_m = max(
        shift_m((eye_cm[0] + dx, eye_cm[1] + dy, eye_cm[2]), yaw_deg, pitch_deg)
        for dx, dy in ((s, 0), (-s, 0), (0, s), (0, -s))
    )
    anchor = None
    if mesh is not None:
        d = direction(yaw_deg, pitch_deg)
        eye_m = (eye_cm[0] * 0.01, eye_cm[1] * 0.01, eye_cm[2] * 0.01)
        hit = mesh.raycast(eye_m, (d[0] * ANCHOR_RANGE_M, d[1] * ANCHOR_RANGE_M, d[2] * ANCHOR_RANGE_M))
        if hit is not None:
            frac, pos, _ = hit
            anchor = {
                "point": [round(pos[0] * 100, 1), round(pos[1] * 100, 1), round(pos[2] * 100, 1)],
                "distance_m": round(frac * ANCHOR_RANGE_M, 1),
            }
    return {"anchor": anchor, "aim_wiggle_m": round(aim_m, 2), "step_wiggle_m": round(step_m, 2)}


def _cli(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Build packed memory-mappable .collision.idx files from .collision.tri.gz meshes."
    )
    parser.add_argument(
        "targets",
        nargs="+",
        type=Path,
        help="One or more .collision.tri.gz files or directories containing them.",
    )
    parser.add_argument("--force", action="store_true", help="Rebuild even if index is already up to date.")
    args = parser.parse_args(argv)

    files: list[Path] = []
    for target in args.targets:
        if target.is_dir():
            files.extend(sorted(target.glob("*.collision.tri.gz")))
        else:
            files.append(target)

    if not files:
        print("No .collision.tri.gz files found.", file=sys.stderr)
        return 1

    for gz_path in files:
        idx_path = build_collision_index(gz_path, force=args.force)
        print(f"{gz_path.name} -> {idx_path.name} ({idx_path.stat().st_size:,} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(_cli())
