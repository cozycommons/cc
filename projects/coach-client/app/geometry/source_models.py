"""Export the local CS:GO replay models. Run with Python and Pillow, outside the server."""
from __future__ import annotations

import argparse
import io
import json
import math
import os
import struct
from dataclasses import dataclass
from pathlib import Path

from PIL import Image

if __package__:
    from . import source_bsp as bsp
    from .source_radar import GAME_DIR
else:
    import source_bsp as bsp
    from source_radar import GAME_DIR


# Most pairs share a suffix. The M249 uses a different name in the world rig.
WEAPONS = {
    "m4a1_silencer": "rif_m4a1_s", "m4a1": "rif_m4a1", "ak47": "rif_ak47",
    "famas": "rif_famas", "galilar": "rif_galilar", "aug": "rif_aug", "sg556": "rif_sg556",
    "awp": "snip_awp", "ssg08": "snip_ssg08", "scar20": "snip_scar20", "g3sg1": "snip_g3sg1",
    "usp_silencer": "pist_223", "hkp2000": "pist_hkp2000", "glock": "pist_glock18",
    "deagle": "pist_deagle", "p250": "pist_p250", "fiveseven": "pist_fiveseven",
    "tec9": "pist_tec9", "cz75a": "pist_cz_75", "elite": "pist_elite", "revolver": "pist_revolver",
    "mp9": "smg_mp9", "mac10": "smg_mac10", "mp7": "smg_mp7", "mp5sd": "smg_mp5sd",
    "ump45": "smg_ump45", "p90": "smg_p90", "bizon": "smg_bizon",
    "nova": "shot_nova", "xm1014": "shot_xm1014", "mag7": "shot_mag7", "sawedoff": "shot_sawedoff",
    "m249": "mach_m249para", "negev": "mach_negev", "knife": "knife_default_ct",
    "knife_t": "knife_default_t", "c4": "ied", "smokegrenade": "eq_smokegrenade",
    "flashbang": "eq_flashbang", "hegrenade": "eq_fraggrenade", "molotov": "eq_molotov",
    "incgrenade": "eq_incendiarygrenade", "decoy": "eq_decoy",
}
KINDS = {"rif": "rifle", "snip": "sniper", "pist": "pistol", "smg": "smg", "shot": "shotgun",
         "mach": "machinegun", "knife": "knife", "ied": "c4", "eq": "grenade"}
PLAYERS = {"CT": "ctm_sas", "T": "tm_phoenix"}
ARMS = {"CT": "ct_arms_sas", "T": "t_arms_phoenix"}
KNIFE_RIGS = {"v_knife_default_ct": "v_ct_knife_anim", "v_knife_default_t": "v_t_knife_anim"}


def mat4_mul(a: list[float], b: list[float]) -> list[float]:
    # Column-major 4x4 multiply
    out = [0.0] * 16
    for c in range(4):
        for r in range(4):
            out[c * 4 + r] = sum(a[k * 4 + r] * b[c * 4 + k] for k in range(4))
    return out


def mat4_from_tq(t: tuple[float, float, float], q: tuple[float, float, float, float]) -> list[float]:
    x, y, z, w = q
    xx, yy, zz = x * x, y * y, z * z
    xy, xz, yz = x * y, x * z, y * z
    wx, wy, wz = w * x, w * y, w * z
    return [
        1 - 2 * (yy + zz), 2 * (xy + wz), 2 * (xz - wy), 0.0,
        2 * (xy - wz), 1 - 2 * (xx + zz), 2 * (yz + wx), 0.0,
        2 * (xz + wy), 2 * (yz - wx), 1 - 2 * (xx + yy), 0.0,
        t[0], t[1], t[2], 1.0,
    ]


def mat4_inv_rigid(m: list[float]) -> list[float]:
    # Invert orthonormal rotation + translation (column-major)
    r00, r10, r20 = m[0], m[1], m[2]
    r01, r11, r21 = m[4], m[5], m[6]
    r02, r12, r22 = m[8], m[9], m[10]
    tx, ty, tz = m[12], m[13], m[14]
    itx = -(r00 * tx + r10 * ty + r20 * tz)
    ity = -(r01 * tx + r11 * ty + r21 * tz)
    itz = -(r02 * tx + r12 * ty + r22 * tz)
    return [
        r00, r01, r02, 0.0,
        r10, r11, r12, 0.0,
        r20, r21, r22, 0.0,
        itx, ity, itz, 1.0,
    ]


@dataclass
class Bone:
    name: str
    parent: int
    position: tuple
    rotation: tuple
    world: list[float]


def read_bones(mdl: bytes) -> list[Bone]:
    count, start = struct.unpack_from("<2i", mdl, 156)
    bones: list[Bone] = []
    for i in range(count):
        at = start + i * 216
        offset, parent = struct.unpack_from("<2i", mdl, at)
        name = mdl[at + offset:mdl.index(b"\0", at + offset)].decode("latin-1")
        pos = struct.unpack_from("<3f", mdl, at + 32)
        quat = struct.unpack_from("<4f", mdl, at + 44)
        length = math.hypot(*quat)
        if not length or not -1 <= parent < i:
            raise ValueError(f"Invalid bind pose for {name}")
        quat = tuple(x / length for x in quat)
        local = mat4_from_tq(pos, quat)
        world = local if parent == -1 else mat4_mul(bones[parent].world, local)
        bones.append(Bone(name, parent, pos, quat, world))
    return bones


def quaternion48s(data: bytes, at: int) -> tuple[float, ...]:
    # Three 15-bit values start just after the largest component, wrapping
    # around XYZW. The high bits store the start index and the omitted sign.
    a, b, c = struct.unpack_from("<3H", data, at)
    start = (a >> 15) * 2 + (b >> 15)
    q = [((x & 32767) - 16384) / (16384 * math.sqrt(2)) for x in (a, b, c)]
    missing = math.sqrt(1 - sum(x * x for x in q))
    q.append(-missing if c >> 15 else missing)
    return tuple(q[-start:] + q[:-start])


def frame_zero(data: bytes, at: int, bones: list[Bone]) -> dict[str, Bone]:
    """Read the constant stream and the first varying frame of STUDIO_FRAMEANIM."""
    constant, varying = struct.unpack_from("<ii", data, at)
    offsets = [at + constant, at + varying]
    pose = {}
    for i, bone in enumerate(bones):
        flags = data[at + 24 + i]
        if flags & ~0xc5:
            raise ValueError("Unsupported frame encoding")
        pos, rot = bone.position, bone.rotation
        for stream, (rotation, position) in enumerate(((0x40, 1), (0x80, 4))):
            if flags & rotation:
                rot = quaternion48s(data, offsets[stream])
                offsets[stream] += 6
            if flags & position:
                pos = struct.unpack_from("<3e", data, offsets[stream])
                offsets[stream] += 6
        world = mat4_from_tq(pos, rot)
        if bone.parent >= 0:
            world = mat4_mul(pose[bones[bone.parent].name].world, world)
        pose[bone.name] = Bone(bone.name, bone.parent, pos, rot, world)
    return pose


def idle_pose(name: str, mdl: bytes, read: bsp.ReadFile) -> dict[str, Bone]:
    rig = KNIFE_RIGS.get(name, name)
    if rig != name:
        mdl = read(f"models/weapons/{rig}.mdl")
        if not mdl:
            return {}
    count, start = struct.unpack_from("<ii", mdl, 180)
    for at in range(start, start + count * 100, 100):
        label, _, flags = struct.unpack_from("<ifi", mdl, at + 4)
        # Skip additive layers such as the M4's silencer adjustment.
        if flags & 0x44 != 0x40 or b"idle" not in mdl[at + label:].split(b"\0", 1)[0].lower():
            continue
        block, offset = struct.unpack_from("<ii", mdl, at + 52)
        if not block:
            return frame_zero(mdl, at + offset, read_bones(mdl))
        ani = read(f"models/weapons/{rig}.ani")
        if ani:
            table, = struct.unpack_from("<i", mdl, 356)
            base, = struct.unpack_from("<i", mdl, table + 8 * block)
            return frame_zero(ani, base + offset, read_bones(mdl))
    return {}


def view_muzzle(mdl: bytes, bones: list[Bone], pose: dict[str, Bone], frame: list[float]) -> list[float]:
    # Attachment 1 is sometimes offset from the parent instead of having
    # a dedicated flash bone (P90 and revolver).
    count, at = struct.unpack_from("<ii", mdl, 240)
    if count:
        label, _, parent = struct.unpack_from("<iii", mdl, at)
        if mdl[at + label:at + label + 2] == b"1\0":
            offset = struct.unpack_from("<12f", mdl, at + 12)[3::4]
            joint = pose[bones[parent].name]
            world = mat4_mul(joint.world, mat4_from_tq(offset, (0, 0, 0, 1)))
            return mat4_mul(frame, world)[12:15]
    return [0., 0., 0.]


def influences(vvd: bytes, at: int, count: int) -> tuple[list[int], list[float]]:
    # Unused slots may contain stale indices. glTF requires all four to be valid.
    *values, n = struct.unpack_from("<3f4B", vvd, at)
    joints = values[3:3 + n]
    weights = values[:n]
    total = sum(weights)
    if n > 3 or any(j >= count for j in joints) or any(w < 0 or not math.isfinite(w) for w in weights):
        raise ValueError("Invalid VVD bone weights")
    if not total:
        return [0] * 4, [1., 0., 0., 0.]
    return joints + [0] * (4 - n), [w / total for w in weights] + [0.] * (4 - n)


def model_frame(name: str, bones: list[Bone], points: list[tuple]) -> tuple[list[float], list[float]]:
    """Column-major transform into metres (+X forward, +Y up, +Z right) and flash position."""
    s = math.sqrt(0.5)
    origin = (0., 0., 0.)
    muzzle = [0., 0., 0.]
    z_up = mat4_from_tq(origin, (-s, 0., 0., s))
    if name in PLAYERS.values():
        frame = mat4_from_tq(origin, (0., s, 0., s))
    elif name == "w_c4_planted":
        frame = z_up
        frame[13] = -min(p[2] for p in points)
    elif name.startswith("w_"):
        # Held models come posed on the entire reference player. Strip that pose
        # so the static prop can follow the animated hand without a second skin.
        grip = next(b for b in bones if b.name == "weapon_hand_R")
        if "_knife_" in name:
            z_up = mat4_mul(mat4_from_tq(origin, (0., 0., -s, s)), z_up)
        frame = mat4_mul(z_up, mat4_inv_rigid(grip.world))
    else:
        # First person bind space faces -Y. Align the visible tip, including
        # suppressors which extend well beyond the model's flash attachment.
        frame = mat4_mul(mat4_from_tq(origin, (0., s, 0., s)), z_up)
        trigger = next((b for b in bones if b.name.lower().endswith("trigger")
                        and "_L_" not in b.name), None)
        if trigger and name != "v_ied":
            front = min(p[1] for p in points)
            end = [p for p in points if p[1] < front + 0.15]
            x, _, z = [(max(axis) + min(axis)) / 2 for axis in zip(*end)]
            frame[12:15] = [trigger.world[13] + 2, -z, x]
            muzzle[0] = (frame[12] - front) * bsp.UNIT_M
        elif "_knife_" in name:
            frame = mat4_mul(mat4_from_tq(origin, (0., 0., -s, s)), frame)
        else:
            x, y, z = [(max(axis) + min(axis)) / 2 for axis in zip(*points)]
            frame[12:15] = [y, -z, x]
    return [v * bsp.UNIT_M for v in frame[:15]] + [1.], muzzle


class Glb:
    def __init__(self) -> None:
        self.data = bytearray()
        self.views = []
        self.accessors = []
        self.materials = []
        self.images = []
        self.textures = []

    def view(self, data: bytes) -> int:
        self.views.append({"buffer": 0, "byteOffset": len(self.data), "byteLength": len(data)})
        self.data.extend(data)
        self.data.extend(b"\0" * (-len(data) % 4))
        return len(self.views) - 1

    def attribute(self, rows: list | tuple, kind: str, component: int = 5126, bounds: bool = False) -> int:
        fmt = {5126: "f", 5121: "B", 5123: "H", 5125: "I"}[component]
        flat = [v for row in rows for v in row]
        raw = struct.pack(f"<{len(flat)}{fmt}", *flat)
        entry = {"bufferView": self.view(raw), "componentType": component, "type": kind,
                 "count": len(flat) if kind == "SCALAR" else len(rows)}
        if bounds:
            entry.update(min=list(map(min, zip(*rows))), max=list(map(max, zip(*rows))))
        self.accessors.append(entry)
        return len(self.accessors) - 1

    def material(self, name: str, read: bsp.ReadFile, size: int) -> int:
        keys = bsp.material_keys(name, read)
        path = keys.get("$basetexture", "").replace("\\", "/").removesuffix(".vtf")
        image = bsp.vtf_image(read(f"materials/{path}.vtf") or b"", size) if path else None
        pbr = {"metallicFactor": 0.12, "roughnessFactor": 0.62}
        mat = {"name": name, "pbrMetallicRoughness": pbr, "doubleSided": keys.get("$nocull") == "1"}
        if keys.get("$alphatest") == "1":
            mat["alphaMode"] = "MASK"
        elif keys.get("$translucent") == "1":
            mat["alphaMode"] = "BLEND"
        if image:
            w, h, pixels = image
            img = Image.frombytes("RGBA", (w, h), bytes(pixels))
            buf = io.BytesIO()
            (img if "alphaMode" in mat else img.convert("RGB")).save(buf, format="WEBP", quality=90)
            pbr["baseColorTexture"] = {"index": len(self.textures)}
            self.textures.append({"extensions": {"EXT_texture_webp": {"source": len(self.images)}}})
            self.images.append({"bufferView": self.view(buf.getvalue()), "mimeType": "image/webp"})
        elif not path and name.endswith("glass"):
            # Source draws these lenses from an environment map alone.
            mat["alphaMode"] = "BLEND"
            pbr.update(baseColorFactor=[0.12, 0.18, 0.2, 0.32], roughnessFactor=0.12)
        else:
            print(f"Missing diffuse: {name} ({path})")
            pbr["baseColorFactor"] = [0.35, 0.37, 0.41, 1.0]
        self.materials.append(mat)
        return len(self.materials) - 1

    def finish(self, name: str, frame: list, primitives: list, bones: list[Bone],
               pose: dict[str, Bone]) -> bytes:
        nodes = [{"name": name, "matrix": frame, "children": [1]}, {"mesh": 0}]
        doc = {"asset": {"version": "2.0"}, "scene": 0, "scenes": [{"nodes": [0]}], "nodes": nodes,
               "meshes": [{"primitives": primitives}], "materials": self.materials,
               "bufferViews": self.views, "accessors": self.accessors}
        if bones:
            nodes[1]["skin"] = 0
            for b in bones:
                parent = b.parent + 2 if b.parent >= 0 else 0
                nodes[parent].setdefault("children", []).append(len(nodes))
                # Keep the inverse bind from the mesh rig, even for an external idle.
                joint = pose.get(b.name, b)
                nodes.append({"name": b.name, "translation": joint.position, "rotation": joint.rotation})
            ibm = self.attribute([mat4_inv_rigid(b.world) for b in bones], "MAT4")
            doc["skins"] = [{"inverseBindMatrices": ibm, "joints": list(range(2, len(nodes)))}]
        if self.images:
            doc.update(images=self.images, textures=self.textures, extensionsUsed=["EXT_texture_webp"],
                       extensionsRequired=["EXT_texture_webp"])
        doc["buffers"] = [{"byteLength": len(self.data)}]
        js = json.dumps(doc, separators=(",", ":"), allow_nan=False).encode()
        js += b" " * (-len(js) % 4)
        return (struct.pack("<4sIII4s", b"glTF", 2, 28 + len(js) + len(self.data), len(js), b"JSON")
                + js + struct.pack("<I4s", len(self.data), b"BIN\0") + self.data)


def convert(name: str, read: bsp.ReadFile) -> tuple[bytes, list[float], int]:
    player = name in PLAYERS.values()
    stem = ("models/player/custom_player/legacy/" if player else "models/weapons/") + name
    mdl, vvd, vtx = (read(stem + ext) for ext in (".mdl", ".vvd", ".dx90.vtx"))
    if not mdl or not vvd or not vtx:
        raise FileNotFoundError(stem)
    if mdl[:4] != b"IDST" or vvd[:4] != b"IDSV" or not (mdl[8:12] == vvd[8:12] == vtx[16:20]):
        raise ValueError(f"Mismatched model files for {stem}")
    bones = read_bones(mdl)
    pose = {}
    if name.startswith("v_"):
        try:
            pose = idle_pose(name, mdl, read)
            for side in "LR":
                hand = pose.get(f"v_weapon.Bip01_{side}_Hand")
                twist = pose.get(f"v_weapon.Bip01_{side}_ForeTwist")
                # Both arm skins span roughly ten Source units from cuff to wrist.
                if (not hand or not twist or not 0 < hand.world[12] < 40
                        or not 9 < math.dist(hand.world[12:15], twist.world[12:15]) < 12):
                    pose = {}
                    break
        except (ValueError, struct.error, IndexError) as err:
            print(f"Unsupported idle for {name}: {err}")
        if not pose:
            print(f"Using weapon only for {name}")
    skinned = player or name in ARMS.values() or bool(pose)
    glb = Glb()
    primitives, points = [], []
    total = 0
    for (material, pos, normal, uv, tris, _), offsets in bsp.model_parts(mdl, vvd, vtx, read) or []:
        # Only unposed props need the separate pistol or lighter removed.
        if not pose and name in ("v_pist_elite", "w_pist_elite", "v_eq_molotov"):
            keep = [i for i, p in enumerate(pos) if (p[0] > 0) == (name == "v_eq_molotov")]
            remap = {old: i for i, old in enumerate(keep)}
            tris = [tuple(remap[i] for i in tri) for tri in tris if all(i in remap for i in tri)]
            pos, normal, uv = ([rows[i] for i in keep] for rows in (pos, normal, uv))
        if not tris:
            continue
        points.extend(pos)
        attrs = {"POSITION": glb.attribute(pos, "VEC3", bounds=True), "NORMAL": glb.attribute(normal, "VEC3"),
                 "TEXCOORD_0": glb.attribute(uv, "VEC2")}
        if skinned:
            joints, weights = zip(*(influences(vvd, at, len(bones)) for at in offsets))
            attrs["JOINTS_0"] = glb.attribute(joints, "VEC4", 5121)
            attrs["WEIGHTS_0"] = glb.attribute(weights, "VEC4")
        indices = glb.attribute([(a, c, b) for a, b, c in tris], "SCALAR", 5123 if len(pos) <= 65535 else 5125)
        primitives.append({"attributes": attrs, "indices": indices,
                           "material": glb.material(material, read, 512 if name.startswith("w_") else 1024)})
        total += len(tris)
    if not primitives:
        raise ValueError(f"No triangles in {stem}")
    if pose or name in ARMS.values():
        # Source idle space is already relative to the eye (+X forward, +Z up).
        s = math.sqrt(0.5)
        frame = mat4_from_tq((0, 0, 0), (-s, 0, 0, s))
        frame = [v * bsp.UNIT_M for v in frame[:15]] + [1.]
        muzzle = view_muzzle(mdl, bones, pose, frame) if pose else [0., 0., 0.]
    else:
        frame, muzzle = model_frame(name, bones, points)
    return glb.finish(name, frame, primitives, bones if skinned else [], pose), muzzle, total


def export_models(game_dir: Path, out: Path) -> dict:
    read = bsp.vpk_reader(game_dir / "pak01_dir.vpk")

    def save(folder: str, name: str) -> tuple[str, list[float]]:
        path = f"{folder}/{name}.glb"
        blob, muzzle, tris = convert(name, read)
        (out / folder).mkdir(parents=True, exist_ok=True)
        (out / path).write_bytes(blob)
        print(f"{path} {tris} triangles {len(blob)} bytes")
        return path, muzzle

    players = {team: save("players", name)[0] for team, name in PLAYERS.items()}
    arms = {team: save("arms", name)[0] for team, name in ARMS.items()}
    props = {"c4": save("world", "w_c4_planted")[0]}
    weapons = {}
    for key, stem in WEAPONS.items():
        view, muzzle = save("view", "v_" + stem)
        world, _ = save("world", "w_" + ("mach_m249" if key == "m249" else stem))
        weapons[key] = {"view": view, "world": world, "muzzle": muzzle, "kind": KINDS[stem.split("_")[0]]}
    manifest = {"version": 1, "players": players, "arms": arms, "props": props, "weapons": weapons}
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8", newline="\n")
    return manifest


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--game-dir", type=Path, default=GAME_DIR)
    args = parser.parse_args()
    data = Path(os.environ.get("TAPE_CLIENT_DATA") or Path(__file__).resolve().parents[1] / "data")
    export_models(args.game_dir, data / "geometry/csgo/models")
