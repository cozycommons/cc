"""World geometry of a Source 1 map (CS:GO .bsp) as a GLB for the 3D replay viewer.

Reads the compiled faces a player can see: world brushes, displacements, visible brush entities
(doors, func_brush, breakable glass) and static props. Left out, so no invisible volume turns into a
grey wall: tool textures (clip, nodraw, trigger, skybox, hint, skip, invisible), trigger and zone
entities. The miniature 3D skybox is exported separately for reference renders: faces and props in
the sky_camera's area, with props also counted by the leaves they're drawn in.

Glass keeps its texture and is blended by the texture's alpha. Translucent faces whose texture can't
be read go into one primitive whose material is named "biden:glass", which the viewer draws as a
plain pane. Ground painted with a second texture gets a second primitive, "<material>#2", faded by
vertex alpha over the first. Decals placed in the map are quads on the face under them. The sky is six pictures on a box, named
"biden:sky/<side>". Every other
Source material gets its own
primitive named "biden:map/<material>", with the material's base texture ($basetexture of its .vmt,
the mipmap at most --texture-px a side, as an embedded PNG) and texture coordinates. A material whose
texture can't be read keeps the average colour the map compiler stored for it. Brush faces carry the
map's baked light as one lightmap image (see `glb`), and static props theirs as vertex colours.
Props the game can move are drawn where the round starts them. Bump maps, detail maps and blended
second textures are not read. Positions are
(y, z, x) * 0.0254 m, the same glTF frame Source 2 Viewer writes, so the viewer treats both games'
files alike.

Static props and textures need the game files: the map's own pak lump first, then pak01_dir.vpk and
loose files under --game-dir (default: the folder two above the .bsp). A prop whose model can't be read
is skipped and counted. Stdlib only. The GLB is a derived game asset: keep it under the data folder,
never in git.

Run: python -I geometry/source_bsp.py "<...>/csgo/maps/de_highrise.bsp"
(writes %LOCALAPPDATA%\\kayo-lab\\data\\geometry\\csgo\\<map>.glb, or --out <file>; TAPE_STUDIO_DATA moves the data folder)
"""
from __future__ import annotations

import argparse
import io
import json
import lzma
import math
import os
import re
import struct
import sys
import zipfile
import zlib
from array import array
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from pathlib import Path

UNIT_M = 0.0254
GLASS = "biden:glass"
MAP = "biden:map/"  # then the Source material's name, or nothing for a prop whose material wasn't found
SKY = "biden:sky/"  # then rt, lf, bk, ft, up or dn: one side of the box of sky pictures around the map
SKY_WORLD = "biden:sky-world/"
SECOND = "#2"  # after a blended material's name: its second texture, drawn over the first

L_ENTITIES, L_PLANES, L_TEXDATA, L_VERTEXES, L_NODES, L_TEXINFO, L_FACES = 0, 1, 2, 3, 5, 6, 7
L_LIGHTING, L_LEAFS, L_EDGES, L_SURFEDGES, L_MODELS, L_LEAFFACES = 8, 10, 12, 13, 14, 16
L_LIGHTING_HDR, L_FACES_HDR = 53, 58
L_DISPINFO, L_DISPVERTS, L_GAME, L_PAK, L_TEXNAMES, L_TEXNAME_OFFSETS = 26, 33, 35, 40, 43, 44

SURF_SKY2D, SURF_SKY, SURF_TRANS, SURF_TRIGGER, SURF_NODRAW, SURF_HINT, SURF_SKIP = 0x2, 0x4, 0x10, 0x40, 0x80, 0x100, 0x200
HIDDEN_SURF = SURF_SKY2D | SURF_SKY | SURF_TRIGGER | SURF_NODRAW | SURF_HINT | SURF_SKIP
# Brush entities a player never sees. Anything else named func_* is drawn.
HIDDEN_FUNC = {
    "func_buyzone", "func_bomb_target", "func_hostage_rescue", "func_no_defuse", "func_clip_vphysics",
    "func_areaportal", "func_areaportalwindow", "func_occluder", "func_viscluster", "func_ladder",
    "func_nav_blocker", "func_nav_avoid", "func_precipitation", "func_dustmotes", "func_dustcloud",
    "func_smokevolume", "func_vehicleclip", "func_footstep_control", "func_survival_c4_target",
    "func_tablet_blocker", "func_fish_pool",
}

Vec = tuple[float, float, float]
ReadFile = Callable[[str], "bytes | None"]


@dataclass
class Soup:
    """Triangles in Source units and axes, with one normal and one texture coordinate per vertex."""
    pos: array = field(default_factory=lambda: array("f"))
    nrm: array = field(default_factory=lambda: array("f"))
    uv: array = field(default_factory=lambda: array("f"))
    lm: array = field(default_factory=lambda: array("f"))  # where the vertex sits in the lightmap, in its pixels
    reference_lm: array = field(default_factory=lambda: array("f"))
    col: array = field(default_factory=lambda: array("f"))  # baked light on the vertex (props), as linear RGB
    alpha: array = field(default_factory=lambda: array("f"))  # how much of a blended material's second texture shows
    baked: bool = False  # some vertex has its own baked light
    idx: array = field(default_factory=lambda: array("I"))
    cells: dict[tuple[int, int], Soup] = field(default_factory=dict)

    def add(self, points: list[Vec], normals: list[Vec], tris: Iterator[tuple[int, int, int]] | list[tuple[int, int, int]],
            uvs: list[tuple[float, float]] | None = None, lms: list[tuple[float, float]] | None = None,
            cols: list[Vec] | None = None, alphas: list[float] | None = None,
            reference_lms: list[tuple[float, float]] | None = None) -> None:
        """Triangles are wound to face along their vertices' normals (glTF front faces are counter-clockwise)."""
        base = len(self.pos) // 3
        if reference_lms and not self.reference_lm:
            self.reference_lm = self.lm[:]
        for p, n, t, lm in zip(points, normals, uvs or [(0.0, 0.0)] * len(points), lms or [Lightmap.PLAIN] * len(points)):
            self.pos.extend(p)
            self.nrm.extend(n)
            self.uv.extend(t)
            self.lm.extend(lm)
        if reference_lms:
            for uv in reference_lms:
                self.reference_lm.extend(uv)
        elif self.reference_lm:
            self.reference_lm.extend(self.lm[2 * base:])
        for c in cols or [(1.0, 1.0, 1.0)] * len(points):
            self.col.extend(c)
        self.alpha.extend(alphas or [1.0] * len(points))
        self.baked = self.baked or bool(cols)
        for a, b, c in tris:
            pa, pb, pc = points[a], points[b], points[c]
            n = cross(sub(pb, pa), sub(pc, pa))
            want = add3(add3(normals[a], normals[b]), normals[c])
            if dot(n, want) < 0:
                b, c = c, b
            self.idx.extend((base + a, base + b, base + c))

    def extend(self, other: Soup) -> None:
        base = len(self.pos) // 3
        self.pos.extend(other.pos)
        self.nrm.extend(other.nrm)
        self.uv.extend(other.uv)
        self.lm.extend(other.lm)
        self.col.extend(other.col)
        self.alpha.extend(other.alpha)
        self.idx.extend(i + base for i in other.idx)


def sub(a: Vec, b: Vec) -> Vec:
    return (a[0] - b[0], a[1] - b[1], a[2] - b[2])


def add3(a: Vec, b: Vec) -> Vec:
    return (a[0] + b[0], a[1] + b[1], a[2] + b[2])


def dot(a: Vec, b: Vec) -> float:
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def cross(a: Vec, b: Vec) -> Vec:
    return (a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0])


def unit(a: Vec) -> Vec:
    n = math.sqrt(dot(a, a)) or 1.0
    return (a[0] / n, a[1] / n, a[2] / n)


def lerp(a: Vec, b: Vec, f: float) -> Vec:
    return (a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f)


class Bsp:
    def __init__(self, data: bytes) -> None:
        if data[:4] != b"VBSP":
            raise ValueError("Not a Source 1 BSP file")
        self.data = data
        self.version = struct.unpack_from("<i", data, 4)[0]

    def lump(self, n: int) -> bytes:
        ofs, size = struct.unpack_from("<ii", self.data, 8 + 16 * n)
        raw = self.data[ofs:ofs + size]
        if raw[:4] == b"LZMA":  # Valve's lump wrapper: sizes, then the 5 property bytes of an .lzma file
            actual, _packed = struct.unpack_from("<II", raw, 4)
            raw = lzma.decompress(raw[12:17] + struct.pack("<Q", actual) + raw[17:], format=lzma.FORMAT_ALONE)
        return raw

    def rows(self, n: int, fmt: str) -> list[tuple]:
        return list(struct.iter_unpack(fmt, self.lump(n)))


def entities(text: str) -> list[dict[str, str]]:
    return [dict(re.findall(r'"([^"]*)"\s+"([^"]*)"', block)) for block in re.findall(r"\{([^{}]*)\}", text)]


def vec(text: str | None) -> Vec:
    parts = [float(v) for v in (text or "").split()]
    return (parts[0], parts[1], parts[2]) if len(parts) == 3 else (0.0, 0.0, 0.0)


def angle_matrix(pitch: float, yaw: float, roll: float) -> tuple[Vec, Vec, Vec]:
    """Source's AngleMatrix: rows of the rotation for QAngle (pitch, yaw, roll) in degrees."""
    sp, cp = math.sin(math.radians(pitch)), math.cos(math.radians(pitch))
    sy, cy = math.sin(math.radians(yaw)), math.cos(math.radians(yaw))
    sr, cr = math.sin(math.radians(roll)), math.cos(math.radians(roll))
    return ((cp * cy, sr * sp * cy - cr * sy, cr * sp * cy + sr * sy),
            (cp * sy, sr * sp * sy + cr * cy, cr * sp * sy - sr * cy),
            (-sp, sr * cp, cr * cp))


class Skybox:
    """The miniature 3D skybox: everything in a sky_camera's area (vbsp gives each sealed space its own).

    An area that also holds a player spawn is the playable map (a stray sky_camera sits inside
    de_highrise), so it is never treated as skybox."""

    def __init__(self, bsp: Bsp, ents: list[dict[str, str]]) -> None:
        self.planes = bsp.rows(L_PLANES, "<4fi")
        self.nodes = bsp.rows(L_NODES, "<3i6h2Hhh")
        self.leafs = bsp.rows(L_LEAFS, "<ihh6h4Hh2x")
        models = bsp.rows(L_MODELS, "<9f3i")
        self.headnode = models[0][9] if models else -1
        at = lambda prefix: {self.area(vec(e.get("origin"))) for e in ents if e.get("classname", "").startswith(prefix)}  # noqa: E731
        self.areas = at("sky_camera") - at("info_player_") if self.nodes else set()
        self.camera = next((e for e in ents if e.get("classname") == "sky_camera" and self.holds(vec(e.get("origin")))), None)
        # Faces no leaf outside the skybox touches.
        leaffaces = [r[0] for r in bsp.rows(L_LEAFFACES, "<H")]
        inside, outside = set(), set()
        for leaf in self.leafs:
            (inside if leaf[2] & 0x1FF in self.areas else outside).update(leaffaces[leaf[9]:leaf[9] + leaf[10]])
        self.faces = inside - outside

    def area(self, at: Vec) -> int:
        n = self.headnode
        while n >= 0:
            plane, front, back = self.nodes[n][:3]
            n = front if dot(self.planes[plane][:3], at) - self.planes[plane][3] >= 0 else back
        return self.leafs[-n - 1][2] & 0x1FF

    def holds(self, at: Vec) -> bool:
        return bool(self.areas) and self.area(at) in self.areas

    def holds_leafs(self, leafs: tuple[int, ...]) -> bool:
        """Whether every one of these leaves (at least one) is in the skybox."""
        return bool(self.areas and leafs) and all(n < len(self.leafs) and self.leafs[n][2] & 0x1FF in self.areas for n in leafs)

    def visibility(self) -> dict:
        """The BSP reduced to just the sky flags (3D = 1, 2D = 4) used at the eye."""
        nodes: list[list] = []

        def visit(n: int) -> int:
            if n < 0:
                contents, cluster, area_flags = self.leafs[-n - 1][:3]
                return -1 - ((area_flags >> 9 & 5) if cluster >= 0 and not contents & 1 else 0)
            plane, front, back = self.nodes[n][:3]
            a, b = visit(front), visit(back)
            if a == b:
                return a
            nodes.append([*self.planes[plane][:4], a, b])
            return len(nodes) - 1

        root = visit(self.headnode)
        return {"root": root, "nodes": nodes}


def fog_settings(entity: dict[str, str] | None) -> dict | None:
    if not entity or entity.get("fogenable") != "1":
        return None
    start, end = (float(entity.get(key, default)) * UNIT_M
                  for key, default in (("fogstart", "0"), ("fogend", "0")))
    if end <= start:
        return None
    return {"color": vec(entity.get("fogcolor")), "start": start, "end": end,
            "density": float(entity.get("fogmaxdensity", "1"))}


LIGHT_RANGE = 4.0  # the brightest light the lightmap image holds; the viewer multiplies by it


class Lightmap:
    """Every face's baked light (one RGB plus exponent sample per luxel) packed into one image, in rows."""
    WIDTH = 2048
    PLAIN = (1.0, 1.0)  # the middle of a block at the top left that holds a light of exactly 1

    def __init__(self, samples: bytes) -> None:
        self.samples, self.rects = samples, [(0, 0, 2, 2, -1)]
        self.x, self.y, self.row = 2, 0, 2

    def place(self, w: int, h: int, offset: int) -> tuple[int, int]:
        if self.x + w > self.WIDTH:
            self.x, self.y, self.row = 0, self.y + self.row, 0
        at = (self.x, self.y)
        self.rects.append((*at, w, h, offset))
        self.x, self.row = self.x + w, max(self.row, h)
        return at

    @property
    def height(self) -> int:
        return self.y + self.row

    def image(self) -> bytearray:
        """RGBA rows, sRGB encoded, with LIGHT_RANGE as white."""
        def encode(light: float) -> int:
            v = min(1.0, light / LIGHT_RANGE)
            return round(255 * (12.92 * v if v <= 0.0031308 else 1.055 * v ** (1 / 2.4) - 0.055))
        tables = {e: bytes(encode(m * 2.0 ** e / 255) for m in range(256)) for e in range(-128, 128)}
        out = bytearray(b"\0\0\0\xff" * (self.WIDTH * self.height))
        plain = encode(1.0)
        for x, y, w, h, offset in self.rects:
            for row in range(h):
                to = 4 * ((y + row) * self.WIDTH + x)
                if offset < 0:
                    out[to:to + 4 * w] = bytes((plain, plain, plain, 255)) * w
                    continue
                raw = self.samples[offset + 4 * row * w:offset + 4 * (row + 1) * w]
                for i in range(0, 4 * w, 4):
                    table = tables[raw[i + 3] - 256 if raw[i + 3] > 127 else raw[i + 3]]
                    out[to + i], out[to + i + 1], out[to + i + 2] = table[raw[i]], table[raw[i + 1]], table[raw[i + 2]]
        return out


# A flat face: its normal, corners, texture and light axes, and where its light sits in the lightmap
# (left, top, the first luxel's place along each light axis, and the last luxel across and down), if it has any.
Flat = tuple[Vec, list[Vec], tuple, "tuple[int, int, int, int, int, int] | None"]


def world(bsp: Bsp, ents: list[dict[str, str]], sky: Skybox, *, reference_uv: bool = False) -> tuple[dict[str, Soup], set[str], dict[str, Vec], Lightmap, set[str], dict[str, int], list[Flat]]:
    """Faces by material name, the materials with translucent faces (SURF_TRANS), each material's average
    colour, the baked light, the materials with baked light, and counts. A displacement painted with a
    second texture is there twice: under its material's name, and under that name plus SECOND with the
    paint as vertex alpha. Last, the flat faces decals can lie on."""
    planes = bsp.rows(L_PLANES, "<4fi")
    verts = bsp.rows(L_VERTEXES, "<3f")
    edges = bsp.rows(L_EDGES, "<2H")
    surfedges = [r[0] for r in bsp.rows(L_SURFEDGES, "<i")]
    texinfo = bsp.rows(L_TEXINFO, "<16f2i")
    texdata = bsp.rows(L_TEXDATA, "<3f5i")
    names_raw, name_ofs = bsp.lump(L_TEXNAMES), [r[0] for r in bsp.rows(L_TEXNAME_OFFSETS, "<i")]
    names = [names_raw[o:names_raw.index(b"\0", o)].decode("latin-1").lower().replace("\\", "/") for o in name_ofs]
    faces = bsp.rows(L_FACES, "<HBBihhhh4Bif4iiHHI")
    light = Lightmap(bsp.lump(L_LIGHTING))
    if not light.samples and bsp.lump(L_LIGHTING_HDR):  # a map compiled only for HDR keeps its faces and light apart
        faces, light = bsp.rows(L_FACES_HDR, "<HBBihhhh4Bif4iiHHI") or faces, Lightmap(bsp.lump(L_LIGHTING_HDR))
    lit: set[str] = set()
    models = bsp.rows(L_MODELS, "<9f3i")
    disp_raw, dispverts = bsp.lump(L_DISPINFO), bsp.rows(L_DISPVERTS, "<5f")

    # Model 0 is the world. Others belong to brush entities, placed at the entity's origin.
    placed: dict[int, Vec] = {0: (0.0, 0.0, 0.0)}
    for e in ents:
        m = re.fullmatch(r"\*(\d+)", e.get("model", ""))
        name = e.get("classname", "")
        if m and name.startswith("func_") and name not in HIDDEN_FUNC and e.get("rendermode") != "10":
            placed[int(m.group(1))] = vec(e.get("origin"))

    solid: dict[str, Soup] = {}
    trans: set[str] = set()
    flats: list[Flat] = []
    colors: dict[str, Vec] = {}
    count = {"faces": 0, "displacements": 0, "hidden_faces": 0, "skybox_faces": 0}
    for model, origin in placed.items():
        if model >= len(models):
            continue
        first, n = models[model][10:12]
        for f in range(first, first + n):
            planenum, _, _, firstedge, numedges, ti, dispinfo = faces[f][:7]
            flags, td = texinfo[ti][16:18]
            name = names[texdata[td][3]]
            if flags & HIDDEN_SURF or (name.startswith("tools/") and not name.startswith("tools/toolsblack")):
                count["hidden_faces"] += 1
                continue
            in_sky = f in sky.faces
            if in_sky:
                count["skybox_faces"] += 1
                name = SKY_WORLD + name
            # planenum is already the face's own plane, so the side byte is not applied. On de_highrise
            # every side=1 face's winding agrees with the unflipped plane; flipping turned ~7,000 away.
            normal = planes[planenum][:3]
            # Texture coordinates come from the face's two texture axes, in texels, before the entity is placed.
            axes, (width, height) = texinfo[ti], texdata[td][4:6]
            # Baked light is a small grid of samples per face (luxels), laid along two more axes.
            offset, (min_u, min_v, luxels_u, luxels_v) = faces[f][12], faces[f][14:18]
            block = None
            if 0 <= offset and offset + 4 * (luxels_u + 1) * (luxels_v + 1) <= len(light.samples) and luxels_u < light.WIDTH:
                block = light.place(luxels_u + 1, luxels_v + 1, offset)
                lit.add(name)
            ring, ring_uv, ring_lm = [], [], []
            for se in surfedges[firstedge:firstedge + numedges]:
                p = verts[edges[se][0] if se >= 0 else edges[-se][1]]
                ring.append(add3(p, origin))
                ring_uv.append(((dot(axes[0:3], p) + axes[3]) / (width or 1), (dot(axes[4:7], p) + axes[7]) / (height or 1)))
                ring_lm.append((block[0] + dot(axes[8:11], p) + axes[11] - min_u + 0.5,
                                block[1] + dot(axes[12:15], p) + axes[15] - min_v + 0.5) if block else light.PLAIN)
            colors[name] = texdata[td][:3]
            out = solid.setdefault(name, Soup())
            if flags & SURF_TRANS:
                trans.add(name)
            if dispinfo < 0:
                out.add(ring, [normal] * len(ring), [(0, i, i + 1) for i in range(1, len(ring) - 1)], ring_uv, ring_lm)
                count["faces"] += 1
                if not in_sky and not any(origin):  # the world, and brush entities that sit where they were built
                    flats.append((normal, ring, axes, block and (*block, min_u, min_v, luxels_u, luxels_v)))
                continue
            start = add3(struct.unpack_from("<3f", disp_raw, 176 * dispinfo), origin)
            vert_start, _, power = struct.unpack_from("<3i", disp_raw, 176 * dispinfo + 12)
            if len(ring) != 4:
                continue
            k = min(range(4), key=lambda i: dot(sub(ring[i], start), sub(ring[i], start)))
            c = ring[k:] + ring[:k]
            t = [(u, v, 0.0) for u, v in ring_uv[k:] + ring_uv[:k]]
            # The Highrise reference corpus was captured with planar interpolation.
            # Preserve it on a separate channel only for fixed-camera comparisons.
            ref_lm = [] if reference_uv else None
            if reference_uv:
                m = [(u, v, 0.0) for u, v in ring_lm[k:] + ring_lm[:k]]
            size = (1 << power) + 1
            grid, grid_uv, grid_lm, paint = [], [], [], []
            for i in range(size):
                a, b = lerp(c[0], c[1], i / (size - 1)), lerp(c[3], c[2], i / (size - 1))
                ta, tb = lerp(t[0], t[1], i / (size - 1)), lerp(t[3], t[2], i / (size - 1))
                if ref_lm is not None:
                    ma, mb = lerp(m[0], m[1], i / (size - 1)), lerp(m[3], m[2], i / (size - 1))
                    ref_lm.extend(lerp(ma, mb, j / (size - 1))[:2] for j in range(size))
                for j in range(size):
                    dx, dy, dz, dist, painted = dispverts[vert_start + i * size + j]
                    paint.append(min(1.0, max(0.0, painted / 255)))
                    p = lerp(a, b, j / (size - 1))
                    grid.append((p[0] + dx * dist, p[1] + dy * dist, p[2] + dz * dist))
                    grid_uv.append(lerp(ta, tb, j / (size - 1))[:2])
                    # Displacement luxels follow the grid from startPosition. The brush's
                    # planar axes can be swapped or skewed relative to this rectangle.
                    grid_lm.append((block[0] + 0.5 + luxels_u * j / (size - 1),
                                    block[1] + 0.5 + luxels_v * i / (size - 1)) if block else light.PLAIN)
            tris = []
            for i in range(size - 1):
                for j in range(size - 1):
                    q = i * size + j
                    if q % 2:  # the game alternates each cell's diagonal
                        tris += [(q, q + 1, q + size), (q + 1, q + size + 1, q + size)]
                    else:
                        tris += [(q, q + 1, q + size + 1), (q, q + size + 1, q + size)]
            # Smooth normals from the grid, each triangle flipped to the base face's side first.
            sums = [(0.0, 0.0, 0.0)] * len(grid)
            for a, b, cc in tris:
                tn = cross(sub(grid[b], grid[a]), sub(grid[cc], grid[a]))
                if dot(tn, normal) < 0:
                    tn = (-tn[0], -tn[1], -tn[2])
                for v in (a, b, cc):
                    sums[v] = add3(sums[v], tn)
            smooth = [unit(s) if dot(s, s) else normal for s in sums]
            out.add(grid, smooth, tris, grid_uv, grid_lm, reference_lms=ref_lm)
            if any(paint):
                solid.setdefault(name + SECOND, Soup()).add(grid, smooth, tris, grid_uv, grid_lm, alphas=paint, reference_lms=ref_lm)
                colors[name + SECOND] = colors[name]
                if block:
                    lit.add(name + SECOND)
            count["displacements"] += 1
    return solid, trans, colors, light, lit, count, flats


def decals(ents: list[dict[str, str]], flats: list[Flat], read: ReadFile, sky: Skybox, out: dict[str, Soup], lit: set[str]) -> dict[str, int]:
    """Decals placed in the map (infodecal: bombsite letters, signs, rugs), each as one quad on the world
    face at its spot. A texel covers one unit times the material's $decalscale, and the picture is
    turned the way the game turns it: upright on a wall, its top toward +y on a floor. A decal is cut to
    the flat faces level with the one under its spot, and stops where they stop."""
    count = {"decals": 0, "decals_skipped": 0}
    for e in ents:
        name = e.get("texture", "").lower().replace("\\", "/")
        at = vec(e.get("origin"))
        if e.get("classname") != "infodecal" or sky.holds(at):
            continue
        keys = material_keys(name, read)
        vtf = read(f"materials/{keys.get('$basetexture', '').replace(chr(92), '/').removesuffix('.vtf')}.vtf")
        best: tuple[float, Flat] | None = None
        for flat in flats:
            normal, ring = flat[0], flat[1]
            off = dot(normal, sub(at, ring[0]))
            if abs(off) > 8 or (best and abs(off) >= abs(best[0])):
                continue
            sides = [dot(cross(sub(b, a), sub(at, a)), normal) for a, b in zip(ring, ring[1:] + ring[:1])]
            if all(s <= 0.01 for s in sides) or all(s >= -0.01 for s in sides):
                best = (off, flat)
        if not best or not vtf or vtf[:4] != b"VTF\0":
            count["decals_skipped"] += 1
            continue
        off, (normal, _, axes, block) = best
        if abs(normal[2]) > math.sqrt(0.5):
            down = cross((1.0, 0.0, 0.0), normal)
            across = unit(cross(normal, down))
        else:
            across = unit(cross(normal, (0.0, 0.0, -1.0)))
        down = unit(cross(across, normal))
        scale = float(keys.get("$decalscale", 1))
        half_w, half_h = (v * scale / 2 for v in struct.unpack_from("<HH", vtf, 16))
        centre = add3(at, tuple((1.0 - off) * v for v in normal))  # one unit clear of the face
        quad = [tuple(centre[k] + across[k] * u * half_w + down[k] * v * half_h for k in range(3))
                for u, v in ((-1, -1), (1, -1), (1, 1), (-1, 1))]
        # Like the game, cut the decal to each face it lies on, so every piece takes its own face's light.
        # One face's light stretched over a decal that overhangs it puts shadows where the floor has none.
        level = dot(normal, best[1][1][0])
        soup = out.setdefault(name, Soup())
        for face_normal, ring, axes, block in flats:
            if dot(face_normal, normal) < 0.999 or abs(dot(normal, ring[0]) - level) > 0.5:
                continue
            points = clip(quad, ring, normal)
            if len(points) < 3:
                continue
            uvs = [((dot(sub(p, centre), across) / half_w + 1) / 2, (dot(sub(p, centre), down) / half_h + 1) / 2) for p in points]
            lms = [(block[0] + 0.5 + min(max(dot(axes[8:11], p) + axes[11] - block[2], 0.0), block[4]),
                    block[1] + 0.5 + min(max(dot(axes[12:15], p) + axes[15] - block[3], 0.0), block[5])) if block else Lightmap.PLAIN
                   for p in points]
            soup.add(points, [normal] * len(points), [(0, i, i + 1) for i in range(1, len(points) - 1)], uvs, lms)
            if block:
                lit.add(name)
        count["decals"] += 1
    return count


def clip(polygon: list[Vec], ring: list[Vec], normal: Vec) -> list[Vec]:
    """The part of a polygon over a convex face with that normal (the face's corners in either order)."""
    middle = tuple(sum(p[k] for p in ring) / len(ring) for k in range(3))
    for a, b in zip(ring, ring[1:] + ring[:1]):
        inward = cross(sub(b, a), normal)
        if dot(inward, sub(middle, a)) < 0:
            inward = (-inward[0], -inward[1], -inward[2])
        kept: list[Vec] = []
        for p, q in zip(polygon, polygon[1:] + polygon[:1]):
            dp, dq = dot(inward, sub(p, a)), dot(inward, sub(q, a))
            if dp >= 0:
                kept.append(p)
            if (dp > 0 > dq) or (dp < 0 < dq):
                kept.append(lerp(p, q, dp / (dp - dq)))
        polygon = kept
    return polygon


# ---------- game files ----------

def vpk_reader(dir_file: Path) -> ReadFile:
    """Files inside a Valve pak (pak01_dir.vpk and its numbered archives), by lower-case path."""
    data = dir_file.read_bytes()
    sig, version, tree_size = struct.unpack_from("<3I", data, 0)
    if sig != 0x55AA1234:
        raise ValueError(f"{dir_file} is not a VPK directory")
    pos = 12 if version == 1 else 28
    tree_end = pos + tree_size
    index: dict[str, tuple[int, int, int, int, int]] = {}

    def text() -> str:
        nonlocal pos
        end = data.index(b"\0", pos)
        s = data[pos:end].decode("latin-1")
        pos = end + 1
        return s

    while ext := text():
        while folder := text():
            while name := text():
                _, preload, archive, offset, length, _ = struct.unpack_from("<IHHIIH", data, pos)
                pos += 18
                if ext in ("mdl", "ani", "vvd", "vtx", "vmt", "vtf"):
                    index[f"{folder}/{name}.{ext}".lower()] = (pos, preload, archive, offset, length)
                pos += preload

    def read(path: str) -> bytes | None:
        hit = index.get(path)
        if not hit:
            return None
        at, preload, archive, offset, length = hit
        head = data[at:at + preload]
        if not length:
            return head
        if archive == 0x7FFF:
            return head + data[tree_end + offset:tree_end + offset + length]
        with open(dir_file.with_name(dir_file.name.replace("_dir.", f"_{archive:03d}.")), "rb") as f:
            f.seek(offset)
            return head + f.read(length)

    return read


def game_reader(bsp: Bsp, game_dir: Path | None) -> ReadFile:
    """Models, materials and textures by lower-case path: the map's own pak lump, then the game's pak, then loose files."""
    raw = bsp.lump(L_PAK)
    pak = zipfile.ZipFile(io.BytesIO(raw)) if raw else None
    packed = {info.filename.lower().replace("\\", "/"): info for info in pak.infolist()} if pak else {}
    vpk = vpk_reader(game_dir / "pak01_dir.vpk") if game_dir and (game_dir / "pak01_dir.vpk").is_file() else None

    def read(path: str) -> bytes | None:
        if pak and path in packed:
            return pak.read(packed[path])
        if vpk and (found := vpk(path)) is not None:
            return found
        loose = game_dir / path if game_dir else None
        return loose.read_bytes() if loose and loose.is_file() else None

    return read


# A material's share of a model: name, positions, normals, texture coordinates, triangles, and for each
# vertex the mesh it came from and its place in that mesh's drawing order (how baked prop light is addressed).
Part = tuple[str, list[Vec], list[Vec], list[tuple[float, float]], list[tuple[int, int, int]], list[tuple[int, int]]]


def model_materials(mdl: bytes, read: ReadFile) -> list[str]:
    """The material name each mesh material number stands for in the model's default skin ("" when unknown)."""
    n_tex, tex_at, n_dirs, dirs_at, n_refs, _, skin_at = struct.unpack_from("<7i", mdl, 204)
    text = lambda at: mdl[at:mdl.index(b"\0", at)].decode("latin-1").lower().replace("\\", "/")  # noqa: E731
    dirs = [text(struct.unpack_from("<i", mdl, dirs_at + 4 * i)[0]) for i in range(n_dirs)]
    names = []
    for i in range(n_tex):
        short = text(tex_at + 64 * i + struct.unpack_from("<i", mdl, tex_at + 64 * i)[0])
        found = [d + short for d in dirs if read(f"materials/{d}{short}.vmt")]
        names.append(found[0].strip("/") if found else "")
    skin = struct.unpack_from(f"<{n_refs}h", mdl, skin_at) if n_refs else ()
    return [names[t] if 0 <= t < len(names) else "" for t in skin] or names


def model_mesh(name: str, read: ReadFile) -> list[Part] | None:
    """A model's highest detail triangles in model space, one part per material, from its .mdl, .vvd and .dx90.vtx."""
    stem = name.lower().replace("\\", "/").removesuffix(".mdl")
    mdl, vvd, vtx = read(stem + ".mdl"), read(stem + ".vvd"), read(stem + ".dx90.vtx")
    if not mdl or not vvd or not vtx or mdl[:4] != b"IDST" or vvd[:4] != b"IDSV":
        return None
    parts = model_parts(mdl, vvd, vtx, read)
    return [part for part, _ in parts] if parts is not None else None


def model_parts(mdl: bytes, vvd: bytes, vtx: bytes, read: ReadFile) -> list[tuple[Part, list[int]]] | None:
    """Pair each part with its original VVD vertex offsets, including LOD fixups, for skin weights."""
    lod_verts = struct.unpack_from("<8i", vvd, 16)[0]
    fixups, fixup_at, vert_at = struct.unpack_from("<3i", vvd, 48)
    spans = [struct.unpack_from("<3i", vvd, fixup_at + 12 * i)[1:] for i in range(fixups)] or [(0, lod_verts)]
    offsets = []
    points, normals, uvs = [], [], []
    for src, n in spans:
        for i in range(src, src + n):
            offsets.append(vert_at + 48 * i)
            row = struct.unpack_from("<8f", vvd, offsets[-1] + 16)
            points.append(row[:3])
            normals.append(row[3:6])
            uvs.append(row[6:])
    materials = model_materials(mdl, read)
    # .mdl gives each mesh's first vertex and material; .vtx lists triangles as indices into that mesh.
    by_material: dict[str, list[tuple[int, int, int]]] = {}
    source: dict[int, tuple[int, int]] = {}
    mesh_number = 0
    parts, parts_at = struct.unpack_from("<2i", mdl, 232)
    vtx_parts_at = struct.unpack_from("<i", vtx, 32)[0]
    strip_size = 33 if struct.unpack_from("<i", mdl, 4)[0] >= 49 else 25
    for bp in range(parts):
        bp_at = parts_at + 16 * bp
        models, _, models_at = struct.unpack_from("<3i", mdl, bp_at + 4)
        vbp_at = vtx_parts_at + 8 * bp
        if not models:
            continue
        model_at = bp_at + models_at  # the first model of each body part is the one drawn by default
        first_mesh = mesh_number
        mesh_number += sum(struct.unpack_from("<i", mdl, model_at + 148 * k + 72)[0] for k in range(models))
        meshes, meshes_at, _, model_vert_at = struct.unpack_from("<4i", mdl, model_at + 72)
        vmodel_at = vbp_at + struct.unpack_from("<i", vtx, vbp_at + 4)[0]
        vlod_at = vmodel_at + struct.unpack_from("<i", vtx, vmodel_at + 4)[0]
        vmeshes_at = vlod_at + struct.unpack_from("<i", vtx, vlod_at + 4)[0]
        for m in range(meshes):
            material, _, _, mesh_vert_at = struct.unpack_from("<4i", mdl, model_at + meshes_at + 116 * m)
            first = model_vert_at // 48 + mesh_vert_at
            tris = by_material.setdefault(materials[material] if 0 <= material < len(materials) else "", [])
            vmesh_at = vmeshes_at + 9 * m
            groups, groups_at = struct.unpack_from("<2i", vtx, vmesh_at)
            drawn = 0  # baked light follows the order the mesh's vertices are drawn in, group after group
            for g in range(groups):
                g_at = vmesh_at + groups_at + strip_size * g
                n_verts, verts_at, n_idx, idx_at = struct.unpack_from("<4i", vtx, g_at)
                idx = struct.unpack_from(f"<{n_idx}H", vtx, g_at + idx_at)
                local = [struct.unpack_from("<H", vtx, g_at + verts_at + 9 * i + 4)[0] for i in range(max(idx, default=-1) + 1)]
                ids = [first + v for v in local]
                for i, v in enumerate(local):
                    source.setdefault(first + v, (first_mesh + m, drawn + i))
                drawn += n_verts
                tris += [(ids[idx[i]], ids[idx[i + 1]], ids[idx[i + 2]]) for i in range(0, n_idx - 2, 3)]
    out: list[tuple[Part, list[int]]] = []
    for material, tris in by_material.items():
        used = sorted({v for t in tris for v in t})
        if used and used[-1] >= len(points):
            return None
        at = {v: i for i, v in enumerate(used)}
        part = (material, [points[v] for v in used], [normals[v] for v in used], [uvs[v] for v in used],
                [(at[a], at[b], at[c]) for a, b, c in tris], [source[v] for v in used])
        out.append((part, [offsets[v] for v in used]))
    return out


def prop_light(data: bytes | None, *, hdr: bool = False) -> list[list[Vec]]:
    """A placed prop's baked light (the map's sp_<n>.vhv): linear RGB per vertex, per mesh, at full detail.

    Each vertex has one 4 byte colour, or three for bump-mapped props, of which the first is used. Bytes
    are red, green, blue in screen gamma at a quarter of the brightness. That scale is measured, not read
    from the format: on de_highrise it puts 348 props within about a quarter of the lightmap light on
    the floor under them. The fourth byte rises with brightness and is not used."""
    if not data or len(data) < 40 or struct.unpack_from("<i", data, 0)[0] != 2:
        return []
    # The median up-facing prop/floor light ratio is 0.18 on HDR Mirage
    # vs 0.45 on LDR Highrise at the same scale. Match those exposures.
    scale = 10 if hdr else 4
    size, _, meshes = struct.unpack_from("<IIi", data, 12)
    out = []
    for m in range(meshes):
        lod, count, at = struct.unpack_from("<3I", data, 40 + 28 * m)
        if lod == 0 and size >= 4 and at + size * count <= len(data):
            out.append([tuple(min(LIGHT_RANGE, scale * (data[at + size * k + c] / 255) ** 2.2) for c in range(3)) for k in range(count)])
    return out


def place_model(out: dict[str, Soup], mesh: list[Part], origin: Vec, angles: Vec, scale: float,
                light: list[list[Vec]], mean: Vec | None, tint: Vec, prefix: str = "", cell: tuple[int, int] | None = None) -> None:
    """Add a model at a spot in the map. `light` is per mesh and vertex; a vertex it doesn't cover gets `mean`."""
    rows = angle_matrix(*angles)
    for material, part_points, part_normals, uvs, tris, source in mesh:
        points = [(dot(rows[0], v) * scale + origin[0], dot(rows[1], v) * scale + origin[1], dot(rows[2], v) * scale + origin[2])
                  for v in part_points]
        normals = [(dot(rows[0], v), dot(rows[1], v), dot(rows[2], v)) for v in part_normals]
        cols = mean and [tuple(a * b for a, b in zip(light[m][k] if m < len(light) and k < len(light[m]) else mean, tint))
                         for m, k in source]
        batch = out.setdefault(prefix + material, Soup())
        if cell is not None:
            batch.baked |= bool(cols)
            batch = batch.cells.setdefault(cell, Soup())
        batch.add(points, normals, tris, uvs, cols=cols)


MOVABLE = ("prop_physics", "prop_dynamic", "prop_door_rotating")


def movable_props(ents: list[dict[str, str]], read: ReadFile, sky: Skybox, out: dict[str, Soup], lights: list[tuple[Vec, Vec]]) -> dict[str, int]:
    """Props the game can move (crates, monitors, doors), drawn where the round starts them. The map bakes
    no light for them, so each takes the average light of the nearest static prop (`lights`: place, light)."""
    count = {"movable_props": 0}
    cache: dict[str, list[Part] | None] = {}
    for e in ents:
        name = e.get("model", "")
        if not e.get("classname", "").startswith(MOVABLE) or not name.endswith(".mdl") or e.get("rendermode") == "10":
            continue
        origin = vec(e.get("origin"))
        if sky.holds(origin):
            continue
        if name not in cache:
            cache[name] = model_mesh(name, read)
        if not cache[name]:
            continue
        near = min(lights, key=lambda item: dot(sub(item[0], origin), sub(item[0], origin)), default=None)
        tint = tuple((v / 255) ** 2.2 for v in vec(e.get("rendercolor") or "255 255 255"))
        place_model(out, cache[name], origin, vec(e.get("angles")), float(e.get("modelscale") or 1), [], near and near[1], tint)
        count["movable_props"] += 1
    return count


def static_props(bsp: Bsp, read: ReadFile, sky: Skybox, out: dict[str, Soup], lights: list[tuple[Vec, Vec]]) -> dict[str, int]:
    """Adds each placed prop to `out` and its place and average baked light to `lights`."""
    count = {"props": 0, "props_lit": 0, "props_skipped": 0, "skybox_props": 0}
    raw = bsp.lump(L_GAME)
    if len(raw) < 4:
        return count
    for i in range(struct.unpack_from("<i", raw, 0)[0]):
        ident, _, version, ofs, size = struct.unpack_from("<iHHii", raw, 4 + 16 * i)
        if ident != 0x73707270:  # 'sprp'
            continue
        lump = bsp.data[ofs:ofs + size]  # game lump offsets are from the start of the file
        n_names = struct.unpack_from("<i", lump, 0)[0]
        names = [lump[4 + 128 * k:132 + 128 * k].split(b"\0")[0].decode("latin-1") for k in range(n_names)]
        at = 4 + 128 * n_names
        n_leafs = struct.unpack_from("<i", lump, at)[0]
        leafs = struct.unpack_from(f"<{n_leafs}H", lump, at + 4)
        at += 4 + 2 * n_leafs
        n_props = struct.unpack_from("<i", lump, at)[0]
        at += 4
        if not n_props:
            return count
        size_each = (len(lump) - at) // n_props
        hdr = not bsp.lump(L_LIGHTING) and bool(bsp.lump(L_LIGHTING_HDR))
        cache: dict[int, list[Part] | None] = {}
        for p in range(n_props):
            rec = at + size_each * p
            ox, oy, oz, pitch, yaw, roll, kind, first_leaf, leaf_count = struct.unpack_from("<6f3H", lump, rec)
            # Version 10 and later records are 76 bytes or more and carry a tint at byte 64.
            tint = tuple((v / 255) ** 2.2 for v in lump[rec + 64:rec + 67]) if size_each >= 76 else (1.0, 1.0, 1.0)
            scale = struct.unpack_from("<f", lump, rec + size_each - 4)[0] if version >= 11 else 1.0
            # A prop's origin can sit inside a wall, which belongs to no area, so the leaves it is drawn in decide too.
            in_sky = sky.holds((ox, oy, oz)) or sky.holds_leafs(leafs[first_leaf:first_leaf + leaf_count])
            if in_sky:
                count["skybox_props"] += 1
            if kind not in cache:
                cache[kind] = model_mesh(names[kind], read) if kind < len(names) else None
            mesh = cache[kind]
            if not mesh:
                count["props_skipped"] += 1
                continue
            light = prop_light(read(f"sp_hdr_{p}.vhv"), hdr=True) if hdr else []
            if not light:
                light = prop_light(read(f"sp_{p}.vhv"))
            known = [c for colors in light for c in colors]
            mean = tuple(sum(c[k] for c in known) / len(known) for k in range(3)) if known else None
            if mean and not in_sky:
                lights.append(((ox, oy, oz), mean))
                count["props_lit"] += 1
            # Small maps and the distant sky gain little from extra draw calls.
            cell = (math.floor(ox / 640), math.floor(oy / 640)) if n_props >= 1000 and not in_sky else None
            place_model(out, mesh, (ox, oy, oz), (pitch, yaw, roll), scale, light, mean, tint,
                        SKY_WORLD if in_sky else "", cell)
            count["props"] += not in_sky
    return count


# ---------- textures ----------

VMT_KEYS = (
    "$basetexture", "$basetexture2", "$decalscale", "$alphatest", "$alphatestreference",
    "$translucent", "$nocull", "$selfillum",
    "$detail", "$detailscale", "$detailblendfactor", "$detailblendmode",
)


def material_keys(material: str, read: ReadFile, depth: int = 0) -> dict[str, str]:
    """The VMT keys this exporter reads. A `patch` file's own keys replace the included file's."""
    vmt = read(f"materials/{material}.vmt")
    if not vmt:
        return {}
    text = re.sub(r"//[^\n]*", "", vmt.decode("latin-1").lower())
    # A value is quoted (and may hold spaces) or runs to the next space.
    value = lambda key: next((a or b for a, b in re.findall(rf'{re.escape(key)}"?\s+(?:"([^"]*)"|(\S+))', text)), None)  # noqa: E731
    keys: dict[str, str] = {}
    if depth < 4 and (include := value("include")):
        keys = material_keys(include.replace("\\", "/").removeprefix("materials/").removesuffix(".vmt"), read, depth + 1)
    return keys | {k: v for k in VMT_KEYS if (v := value(k)) is not None}


# Bytes per pixel and the offsets of red, green, blue and alpha in the uncompressed VTF formats read here.
RAW_FORMATS = {0: (4, 0, 1, 2, 3), 2: (3, 0, 1, 2, None), 3: (3, 2, 1, 0, None), 12: (4, 2, 1, 0, 3), 16: (4, 2, 1, 0, None)}
DXT1, DXT3, DXT5, DXT1_ALPHA = 13, 14, 15, 20


def vtf_image(data: bytes, limit: int) -> tuple[int, int, bytearray] | None:
    """RGBA rows of the largest mipmap no wider or taller than `limit`, or None for a format not read here."""
    if data[:4] != b"VTF\0":
        return None
    _, minor, header_size = struct.unpack_from("<3I", data, 4)
    width, height, flags, frames = struct.unpack_from("<HHIH", data, 16)
    fmt, mips = struct.unpack_from("<iB", data, 52)
    low_fmt, low_w, low_h = struct.unpack_from("<iBB", data, 57)
    if flags & 0x4000 or (fmt not in RAW_FORMATS and fmt not in (DXT1, DXT3, DXT5, DXT1_ALPHA)):  # 0x4000: a cubemap
        return None

    def size(w: int, h: int) -> int:
        if fmt in RAW_FORMATS:
            return w * h * RAW_FORMATS[fmt][0]
        return ((w + 3) // 4) * ((h + 3) // 4) * (8 if fmt in (DXT1, DXT1_ALPHA) else 16)

    at = header_size + (((low_w + 3) // 4) * ((low_h + 3) // 4) * 8 if low_fmt == DXT1 else 0)
    if minor >= 3:  # the header lists its parts; 0x30 is the image
        for i in range(struct.unpack_from("<I", data, 68)[0]):
            tag, offset = struct.unpack_from("<4sI", data, 80 + 8 * i)
            if tag[:3] == b"\x30\0\0":
                at = offset
    dims = [(max(1, width >> m), max(1, height >> m)) for m in range(mips)]
    level = next((m for m, (w, h) in enumerate(dims) if max(w, h) <= limit), mips - 1)
    at += sum(size(w, h) * frames for w, h in dims[level + 1:])  # mipmaps are stored smallest first
    w, h = dims[level]
    if at + size(w, h) > len(data):
        return None
    out = bytearray(b"\xff" * (w * h * 4))
    if fmt in RAW_FORMATS:
        step, r, g, b, a = RAW_FORMATS[fmt]
        out[0::4], out[1::4], out[2::4] = data[at + r:at + size(w, h):step], data[at + g:at + size(w, h):step], data[at + b:at + size(w, h):step]
        if a is not None:
            out[3::4] = data[at + a:at + size(w, h):step]
        return w, h, out
    for block in range(((w + 3) // 4) * ((h + 3) // 4)):
        bx, by = 4 * (block % ((w + 3) // 4)), 4 * (block // ((w + 3) // 4))
        alpha = None
        if fmt == DXT5:
            a0, a1, bits = data[at], data[at + 1], int.from_bytes(data[at + 2:at + 8], "little")
            steps = ([((7 - i) * a0 + i * a1) // 7 for i in range(1, 7)] if a0 > a1
                     else [((5 - i) * a0 + i * a1) // 5 for i in range(1, 5)] + [0, 255])
            alpha = [([a0, a1] + steps)[bits >> 3 * i & 7] for i in range(16)]
        elif fmt == DXT3:
            bits = int.from_bytes(data[at:at + 8], "little")
            alpha = [(bits >> 4 * i & 15) * 17 for i in range(16)]
        if alpha:
            at += 8
        c0, c1, picks = struct.unpack_from("<HHI", data, at)
        at += 8
        p0, p1 = [((c >> 11) * 255 // 31, (c >> 5 & 63) * 255 // 63, (c & 31) * 255 // 31, 255) for c in (c0, c1)]
        if c0 > c1 or alpha:
            palette = [p0, p1, tuple((2 * x + y) // 3 for x, y in zip(p0, p1)), tuple((x + 2 * y) // 3 for x, y in zip(p0, p1))]
        else:
            palette = [p0, p1, tuple((x + y) // 2 for x, y in zip(p0, p1)), (0, 0, 0, 0)]
        for i in range(16):
            x, y = bx + i % 4, by + i // 4
            if x < w and y < h:
                pixel = palette[picks >> 2 * i & 3]
                out[4 * (y * w + x):4 * (y * w + x) + 4] = bytes(pixel[:3] + (alpha[i],)) if alpha else bytes(pixel)
    return w, h, out


def png(w: int, h: int, rgba: bytearray, alpha: bool) -> bytes:
    step = 4 if alpha else 3
    pixels = bytes(rgba)
    if not alpha:
        rgb = bytearray(3 * w * h)
        rgb[0::3], rgb[1::3], rgb[2::3] = rgba[0::4], rgba[1::4], rgba[2::4]
        pixels = bytes(rgb)
    rows = b"".join(b"\0" + pixels[y * w * step:(y + 1) * w * step] for y in range(h))
    chunk = lambda kind, body: struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body))  # noqa: E731
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 6 if alpha else 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(rows, 9)) + chunk(b"IEND", b""))


def encode_image(w: int, h: int, rgba: bytearray, alpha: bool, use_webp: bool = False) -> tuple[bytes, str]:
    if use_webp and not alpha:
        try:
            from PIL import Image
            buf = io.BytesIO()
            Image.frombytes("RGBA", (w, h), bytes(rgba)).convert("RGB").save(buf, format="WEBP", quality=92)
            return buf.getvalue(), "image/webp"
        except Exception:
            pass
    return png(w, h, rgba, alpha), "image/png"


def _float_key(keys: dict[str, str], name: str, default: float) -> float:
    raw = keys.get(name)
    if not raw:
        return default
    m = re.search(r"[-+]?\d*\.?\d+", raw)
    return float(m.group(0)) if m else default


def material_look(material: str, color: Vec, read: ReadFile, limit: int, use_webp: bool = False) -> Look:
    """How a material is drawn: its base texture as a PNG/WebP at most `limit` pixels a side, else `color`.

    $alphatest cuts holes at its own threshold. $translucent blends in the game; here a texture whose
    alpha is nearly all on or off (a chain-link fence) is cut out at one half, and anything smoother
    (a window, a lamp cover) is glass, which keeps the texture's alpha. A name ending in SECOND is a
    blended material's second texture."""
    keys = material_keys(material.removesuffix(SECOND), read)
    look = Look(color, both_sides=keys.get("$nocull") == "1", glows=keys.get("$selfillum") == "1", second=material.endswith(SECOND))
    texture = keys.get("$basetexture2" if look.second else "$basetexture", "").replace("\\", "/").removesuffix(".vtf")
    vtf = read(f"materials/{texture}.vtf") if texture and limit else None
    image = vtf_image(vtf, limit) if vtf else None
    if keys.get("$alphatest") == "1":
        look.cutout = float(keys.get("$alphatestreference", 0.5))
    elif keys.get("$translucent") == "1":
        alpha = image[2][3::4] if image else b""
        if alpha and sum(a < 32 or a > 223 for a in alpha) >= 0.9 * len(alpha):
            look.cutout = 0.5
        else:
            look.glass = True
    if image:
        has_alpha = look.cutout is not None or look.glass
        look.image, look.image_mime = encode_image(*image, has_alpha, use_webp=use_webp)
    detail = keys.get("$detail", "").replace("\\", "/").removesuffix(".vtf") if not look.second and limit else ""
    if detail and look.image:
        dvtf = read(f"materials/{detail}.vtf")
        dimg = vtf_image(dvtf, min(limit, 256)) if dvtf else None
        if dimg:
            look.detail_key = detail
            look.detail_image, look.detail_mime = encode_image(*dimg, False, use_webp=use_webp)
            look.detail_scale = _float_key(keys, "$detailscale", 4.0)
            look.detail_factor = max(0.0, min(1.0, _float_key(keys, "$detailblendfactor", 1.0)))
            look.detail_mode = int(_float_key(keys, "$detailblendmode", 0.0))
    return look


# The corner of each sky picture at (s, t) from -1 to 1, as the engine lays them out: which of (s, t, 1)
# goes to x, y and z, negative for flipped. s runs left to right across the picture and t bottom to top.
SKY_SIDES = {"rt": (3, -1, 2), "lf": (-3, 1, 2), "bk": (1, 3, 2), "ft": (-1, -3, 2), "up": (-2, -1, 3), "dn": (2, -1, -3)}


def sky_box(ents: list[dict[str, str]], read: ReadFile, limit: int, use_webp: bool = False) -> tuple[dict[str, Soup], dict[str, Look]]:
    """The map's sky (worldspawn's skyname) as six pictures on the inside of a box, for the viewer to
    keep centred on the camera. Nothing when a picture can't be read."""
    name = next((e.get("skyname") for e in ents if e.get("classname") == "worldspawn"), None)
    soups: dict[str, Soup] = {}
    looks: dict[str, Look] = {}
    for side, pick in SKY_SIDES.items():
        texture = material_keys(f"skybox/{name}{side}".lower(), read).get("$basetexture", "").replace("\\", "/").removesuffix(".vtf")
        vtf = read(f"materials/{texture}.vtf") if name and texture else None
        image = vtf_image(vtf, limit) if vtf else None
        if not image:
            return {}, {}
        points, uvs = [], []
        for s, t in ((-1, -1), (1, -1), (1, 1), (-1, 1)):
            b = (s, t, 1)
            points.append(tuple(1000.0 * (b[k - 1] if k > 0 else -b[-k - 1]) for k in pick))
            uvs.append(((s + 1) / 2, (1 - t) / 2))
        inward = tuple(-(1 if k > 0 else -1) * (abs(k) == 3) for k in pick)
        soups[SKY + side] = Soup()
        soups[SKY + side].add(points, [inward] * 4, [(0, 1, 2), (0, 2, 3)], uvs)
        img_bytes, img_mime = encode_image(*image, False, use_webp=use_webp)
        looks[SKY + side] = Look(image=img_bytes, image_mime=img_mime, glows=True, clamped=True)
    return soups, looks


# ---------- GLB ----------

def gltf_axes(values: array, scale: float) -> array:
    """Source (x, y, z) to glTF (y, z, x): the frame Source 2 Viewer exports."""
    out = array("f", bytes(4 * len(values)))
    out[0::3] = array("f", [v * scale for v in values[1::3]])
    out[1::3] = array("f", [v * scale for v in values[2::3]])
    out[2::3] = array("f", [v * scale for v in values[0::3]])
    return out


GREY = (0.5, 0.56, 0.62)
# Window and floor glass is drawn at half the game's opacity. The follow camera often sits behind a pane,
# and at the game's own (about half opaque on de_highrise) the round is seen through a grey veil.
PANE_OPACITY = 0.5


@dataclass
class Look:
    """How one primitive is drawn: a flat colour, or a PNG/WebP base texture that may cut holes with its alpha."""
    color: Vec = GREY
    image: bytes | None = None
    image_mime: str = "image/png"
    cutout: float | None = None  # alpha below this is a hole
    both_sides: bool = False
    glass: bool = False  # see-through: blended by its texture's alpha, or one of the plain panes without a texture
    second: bool = False  # a blended material's second texture, blended over the first by vertex alpha
    glows: bool = False  # a lit sign or lamp: drawn at full brightness, whatever the light around it
    lit: bool = False  # has baked light in the lightmap
    vertex_lit: bool = False  # has baked light on its vertices
    opacity: float = 1.0  # multiplies the texture's alpha
    clamped: bool = False  # the texture stops at its edges instead of repeating (sky pictures, which would show seams)
    detail_key: str | None = None
    detail_image: bytes | None = None
    detail_mime: str = "image/png"
    detail_scale: float = 4.0
    detail_factor: float = 1.0
    detail_mode: int = 0


def glb(soups: dict[str, Soup], looks: dict[str, Look] | None = None, lightmap: bytes | None = None,
        environment: dict | None = None) -> bytes:
    """`lightmap` is a PNG of baked light. glTF has no slot for one, so a lit material carries it as its
    emissive texture on the second texture coordinates, and the viewer moves it to where it belongs."""
    chunks, views, accessors, primitives, materials, images = [], [], [], [], [], []
    clamped: set[int] = set()
    detail_indices: dict[str, int] = {}
    baked: list[dict] = []
    offset = 0

    def view(raw: bytes, target: int | None) -> int:
        nonlocal offset
        chunks.append(raw + b"\0" * (-len(raw) % 4))
        views.append({"buffer": 0, "byteOffset": offset, "byteLength": len(raw)} | ({"target": target} if target else {}))
        offset += len(chunks[-1])
        return len(views) - 1

    def values(data: array, target: int) -> int:
        if sys.byteorder != "little":
            data = array(data.typecode, data)
            data.byteswap()
        return view(data.tobytes(), target)

    def primitive(soup: Soup, look: Look, material: int) -> None:
        pos, nrm = gltf_axes(soup.pos, UNIT_M), gltf_axes(soup.nrm, 1.0)
        n = len(pos) // 3
        accessors.append({"bufferView": values(pos, 34962), "componentType": 5126, "count": n, "type": "VEC3",
                          "min": [min(pos[k::3]) for k in range(3)], "max": [max(pos[k::3]) for k in range(3)]})
        accessors.append({"bufferView": values(nrm, 34962), "componentType": 5126, "count": n, "type": "VEC3"})
        attributes = {"POSITION": len(accessors) - 2, "NORMAL": len(accessors) - 1}
        if look.image:
            accessors.append({"bufferView": values(soup.uv, 34962), "componentType": 5126, "count": n, "type": "VEC2"})
            attributes["TEXCOORD_0"] = len(accessors) - 1
        if look.second:  # white, with the paint as alpha
            rgba = array("f", [1.0]) * (4 * n)
            rgba[3::4] = soup.alpha
            accessors.append({"bufferView": values(rgba, 34962), "componentType": 5126, "count": n, "type": "VEC4"})
            attributes["COLOR_0"] = len(accessors) - 1
        elif look.vertex_lit and not look.glows:
            accessors.append({"bufferView": values(soup.col, 34962), "componentType": 5126, "count": n, "type": "VEC3"})
            attributes["COLOR_0"] = len(accessors) - 1
        if lightmap and look.lit and not look.glows:
            accessors.append({"bufferView": values(soup.lm, 34962), "componentType": 5126, "count": n, "type": "VEC2"})
            attributes["TEXCOORD_1"] = len(accessors) - 1
            if soup.reference_lm:
                accessors.append({"bufferView": values(soup.reference_lm, 34962), "componentType": 5126, "count": n, "type": "VEC2"})
                attributes["TEXCOORD_2"] = len(accessors) - 1
        if n <= 65535:
            accessors.append({"bufferView": values(array("H", soup.idx), 34963), "componentType": 5123, "count": len(soup.idx), "type": "SCALAR"})
        else:
            accessors.append({"bufferView": values(soup.idx, 34963), "componentType": 5125, "count": len(soup.idx), "type": "SCALAR"})
        primitives.append({"attributes": attributes, "indices": len(accessors) - 1, "material": material})

    for name, soup in soups.items():
        if not soup.idx and not soup.cells:
            continue
        look = (looks or {}).get(name, Look())
        surface: dict = {"baseColorFactor": [*look.color, 1.0], "metallicFactor": 0.0}
        if look.image:
            images.append({"bufferView": view(look.image, None), "mimeType": look.image_mime})
            if look.clamped:
                clamped.add(len(images) - 1)
            surface = {"baseColorTexture": {"index": len(images) - 1}, "metallicFactor": 0.0}
            if look.opacity < 1:
                surface["baseColorFactor"] = [1.0, 1.0, 1.0, look.opacity]
        material = ({"name": name, "pbrMetallicRoughness": surface} | ({"alphaMode": "MASK", "alphaCutoff": look.cutout} if look.cutout is not None else {})
                    | ({"alphaMode": "BLEND"} if look.glass or look.second else {})
                    | ({"doubleSided": True} if look.both_sides or look.glass else {}) | ({"extensions": {"KHR_materials_unlit": {}}} if look.glows else {}))
        if look.detail_image and look.detail_key:
            d_idx = detail_indices.get(look.detail_key)
            if d_idx is None:
                images.append({"bufferView": view(look.detail_image, None), "mimeType": look.detail_mime})
                d_idx = len(images) - 1
                detail_indices[look.detail_key] = d_idx
            material["extras"] = {
                "sourceDetail": {
                    "texture": d_idx,
                    "scale": look.detail_scale,
                    "factor": look.detail_factor,
                    "mode": look.detail_mode,
                }
            }
        if lightmap and look.lit and not look.glows:
            baked.append(material)
        materials.append(material)
        for batch in (soup, *soup.cells.values()):
            if batch.idx:
                primitive(batch, look, len(materials) - 1)
    doc = {"asset": {"version": "2.0", "generator": "Tape source_bsp.py"}, "scene": 0, "scenes": [{"nodes": [0]}],
           "nodes": [{"mesh": 0, "name": "world"}], "meshes": [{"primitives": primitives}], "materials": materials,
           "buffers": [{"byteLength": offset}], "bufferViews": views, "accessors": accessors}
    if environment:
        doc["scenes"][0]["extras"] = {"sourceEnvironment": environment}
    if baked:
        images.append({"bufferView": view(lightmap, None), "mimeType": "image/png"})
        doc["buffers"][0]["byteLength"] = offset
        for material in baked:
            material |= {"emissiveTexture": {"index": len(images) - 1, "texCoord": 1}, "emissiveFactor": [1.0, 1.0, 1.0]}
    used_exts: list[str] = []
    if any(look.glows for look in (looks or {}).values()):
        used_exts.append("KHR_materials_unlit")
    if any(img["mimeType"] == "image/webp" for img in images):
        used_exts.append("EXT_texture_webp")
    if used_exts:
        doc["extensionsUsed"] = used_exts
    if images:  # a texture with no sampler repeats, which is what map faces need
        textures = []
        for i, img in enumerate(images):
            tex = ({"extensions": {"EXT_texture_webp": {"source": i}}} if img["mimeType"] == "image/webp" else {"source": i})
            if i in clamped:
                tex["sampler"] = 0
            textures.append(tex)
        doc |= {"images": images, "textures": textures}
    if clamped:
        doc["samplers"] = [{"wrapS": 33071, "wrapT": 33071}]
    text = json.dumps(doc, separators=(",", ":")).encode()
    text += b" " * (-len(text) % 4)
    body = b"".join(chunks)
    return (struct.pack("<4sII", b"glTF", 2, 28 + len(text) + len(body))
            + struct.pack("<I4s", len(text), b"JSON") + text + struct.pack("<I4s", len(body), b"BIN\0") + body)


def convert(data: bytes, read: ReadFile | None = None, props: bool = True, texture_px: int | None = None,
            webp: bool = False, *, reference_uv: bool = False) -> tuple[bytes, dict[str, int]]:
    """A map's GLB and what went into it. `read` returns a game file by lower-case path, for static props
    and textures. Without it the map has no props and every material is one flat colour."""
    bsp = Bsp(data)
    ents = entities(bsp.lump(L_ENTITIES).decode("latin-1"))
    sky = Skybox(bsp, ents)
    solid, trans, colors, light, lit, count, flats = world(bsp, ents, sky, reference_uv=reference_uv)
    if read:
        count |= decals(ents, flats, read, sky, solid, lit)
    glass, sky_glass = Soup(), Soup()
    if read and props:
        lights: list[tuple[Vec, Vec]] = []
        count |= static_props(bsp, read, sky, solid, lights)
        count |= movable_props(ents, read, sky, solid, lights)
    soups: dict[str, Soup] = {}
    looks: dict[str, Look] = {}
    count |= {"materials": len(solid), "textures": 0}
    for name, soup in solid.items():
        # Tiny batches cost more in draw calls than they save in culled triangles.
        for cell, batch in list(soup.cells.items()):
            if len(batch.idx) < 300 * 3:
                soup.extend(soup.cells.pop(cell))
        in_sky = name.startswith(SKY_WORLD)
        material = name.removeprefix(SKY_WORLD)
        # The map compiler stores each material's average colour. Black means it never read the texture.
        color = colors[name] if any(colors.get(name, ())) else GREY
        # Near walls span the frame at eye level. Keep an extra mip on lightmapped world surfaces.
        limit = texture_px if texture_px is not None else (512 if name in lit and not in_sky else 256)
        look = material_look(material, color, read, limit, use_webp=webp) if read else Look(color, second=name.endswith(SECOND))
        if look.second and not look.image:  # painted, but the material has no second texture
            continue
        # A translucent brush face is glass unless its texture turned out to be a cut-out. Glass whose
        # texture can't be read joins the plain panes.
        if (look.glass or name in trans) and look.cutout is None and not (look.glass and look.image):
            for batch in (soup, *soup.cells.values()):
                (sky_glass if in_sky else glass).extend(batch)
            continue
        if look.glass and name in trans:
            look.opacity = PANE_OPACITY
        count["textures"] += bool(look.image)
        look.lit, look.vertex_lit = name in lit, soup.baked and name not in lit
        if look.lit:
            for batch in (soup, *soup.cells.values()):
                for uv in (batch.lm, batch.reference_lm):
                    uv[0::2] = array("f", [v / light.WIDTH for v in uv[0::2]])
                    uv[1::2] = array("f", [v / light.height for v in uv[1::2]])
        key = (SKY_WORLD if in_sky else "") + MAP + material
        soups[key], looks[key] = soup, look
    soups[GLASS] = glass
    soups[SKY_WORLD + GLASS] = sky_glass
    if read and texture_px != 0:
        sky_soups, sky_looks = sky_box(ents, read, max(texture_px or 0, 512), use_webp=webp)
        soups |= sky_soups
        looks |= sky_looks
    count["materials"] = len(looks)
    count["triangles"] = sum(len(batch.idx) for soup in soups.values() for batch in (soup, *soup.cells.values())) // 3
    count["lightmap"] = [light.WIDTH, light.height] if lit else None
    environment = None
    if sky.nodes and sky.leafs:
        camera = sky.camera
        fog = min((e for e in ents if e.get("classname") == "env_fog_controller"),
                  key=lambda e: not (int(e.get("spawnflags", "0")) & 1), default=None)
        environment = {"visibility": sky.visibility(), "fog": fog_settings(fog)}
        if camera:
            environment["sky"] = {"origin": vec(camera.get("origin")), "scale": float(camera.get("scale", "16")) or 1,
                                  "fog": fog_settings(camera)}
    return glb(soups, looks, png(light.WIDTH, light.height, light.image(), False) if lit else None, environment), count


def main() -> None:
    ap = argparse.ArgumentParser(description="Export a Source 1 map's visible geometry as a GLB for /watch3d?game=csgo.")
    ap.add_argument("bsp", type=Path)
    ap.add_argument("--game-dir", type=Path, help="folder holding pak01_dir.vpk and models/ (default: two above the .bsp)")
    ap.add_argument("--out", type=Path)
    ap.add_argument("--no-props", action="store_true")
    ap.add_argument("--png-only", action="store_true", help="keep all textures as stdlib PNG instead of WebP for opaque surfaces")
    ap.add_argument("--texture-px", type=int, help="texture size cap; 0 for flat colours (default: 512 for lightmapped world surfaces, 512 props with WebP else 256; sky at least 512)")
    args = ap.parse_args()
    data_dir = Path(os.environ.get("TAPE_STUDIO_DATA") or Path(__file__).resolve().parents[1] / "data")
    out = args.out or data_dir / "geometry" / "csgo" / f"{args.bsp.stem}.glb"
    data = args.bsp.read_bytes()
    read = game_reader(Bsp(data), args.game_dir or args.bsp.resolve().parent.parent)
    blob, count = convert(data, read, not args.no_props, args.texture_px, webp=not args.png_only,
                          reference_uv=args.bsp.stem.lower() == "de_highrise")
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(blob)
    # A replay can show named bomb targets even without a reviewed nav mesh.
    if not out.with_suffix(".places.json").is_file():
        if __package__:
            from .source_places import bomb_zones
        else:
            from source_places import bomb_zones
        zones = bomb_zones(Bsp(data), {})
        out.with_suffix(".zones.json").write_text(json.dumps({"places": [], "zones": zones}), encoding="utf-8")
    print(json.dumps({"out": out.as_posix(), "mb": round(len(blob) / 1e6, 1), **count}))


if __name__ == "__main__":
    main()
