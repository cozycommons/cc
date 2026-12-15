import json
import math
import struct

import pytest

from geometry import source_models as models


def triangle():
    """One skinned triangle. VVD fixups put its third vertex first."""
    mdl = bytearray(1500)
    struct.pack_into("<4si", mdl, 0, b"IDST", 49)
    struct.pack_into("<ii", mdl, 156, 2, 256)
    for i, name in enumerate([b"pelvis", b"hand_R"]):
        start = 256 + 216 * i
        struct.pack_into("<ii", mdl, start, 180, i - 1)
        struct.pack_into("<3f4f", mdl, start + 32, 0, 30 if not i else 2, 0, 0, 0, 1 - i, 1)
        mdl[start + 180:start + 180 + len(name)] = name
    struct.pack_into("<ii", mdl, 232, 1, 720)
    struct.pack_into("<iii", mdl, 724, 1, 0, 16)
    struct.pack_into("<4i", mdl, 736 + 72, 1, 148, 3, 0)
    vvd = bytearray(256)
    vvd[:4] = b"IDSV"
    struct.pack_into("<i", vvd, 16, 3)
    struct.pack_into("<3i", vvd, 48, 2, 64, 96)
    struct.pack_into("<6i", vvd, 64, 0, 2, 1, 0, 0, 2)
    for i in range(3):
        struct.pack_into("<3f4B8f", vvd, 96 + i * 48, 2, 8, 0, int(i == 2), 255, 255, 1,
                         i == 1, i == 2, 0, 0, 0, 1, 0, 0)
    vtx = bytearray(200)
    struct.pack_into("<i", vtx, 32, 40)
    for at in (40, 48, 56, 64):
        struct.pack_into("<2i", vtx, at, 1, 8 if at != 64 else 9)
    struct.pack_into("<4i", vtx, 73, 3, 33, 3, 60)
    for i in range(3):
        struct.pack_into("<H", vtx, 106 + i * 9 + 4, i)
    struct.pack_into("<3H", vtx, 133, 0, 1, 2)
    return {"mdl": bytes(mdl), "vvd": bytes(vvd), "vtx": bytes(vtx)}


def test_player_glb_tracks_fixups_and_inverse_world_bind():
    files = triangle()
    blob, _, tris = models.convert("ctm_sas", lambda path: files.get(path.split(".")[-1]))
    assert tris == 1
    magic, version, size, length, tag = struct.unpack_from("<4sIII4s", blob)
    assert (magic, version, size, tag) == (b"glTF", 2, len(blob), b"JSON")
    doc = json.loads(blob[20:20 + length])
    binary = blob[28 + length:]
    assert len(binary) == doc["buffers"][0]["byteLength"]

    def values(accessor, fmt):
        view = doc["bufferViews"][doc["accessors"][accessor]["bufferView"]]
        assert view["byteOffset"] % 4 == 0
        return struct.unpack_from(fmt, binary, view["byteOffset"])

    part = doc["meshes"][0]["primitives"][0]
    attrs = part["attributes"]
    assert values(part["indices"], "<3H") == (0, 2, 1)
    assert values(attrs["POSITION"], "<3f") == (0, 1, 0)
    assert values(attrs["JOINTS_0"], "<4B") == (1, 0, 0, 0)
    assert values(attrs["WEIGHTS_0"], "<4f") == (1., 0., 0., 0.)
    assert doc["nodes"][2]["children"] == [3]
    assert doc["skins"][0]["joints"] == [2, 3]
    # Parent rotates the child's local +Y translation into world -X.
    inverse = values(doc["skins"][0]["inverseBindMatrices"], "<32f")[16:]
    assert inverse[12:15] == pytest.approx((-30, -2, 0))
    assert doc["nodes"][0]["matrix"][8:11] == pytest.approx((0.0254, 0, 0))


def test_weights_ignore_unused_slots_and_reject_invalid_active_index():
    data = struct.pack("<3f4B", 0.2, 0.3, 90, 2, 0, 255, 2)
    ids, weights = models.influences(data, 0, 3)
    assert ids == [2, 0, 0, 0]
    assert weights == pytest.approx([0.4, 0.6, 0, 0])
    with pytest.raises(ValueError):
        models.influences(data, 0, 2)


def test_view_muzzle_includes_suppressor_and_world_cancels_hand_bind():
    world = models.mat4_from_tq((3, -7, 2), (0, 0, math.sqrt(0.5), math.sqrt(0.5)))
    trigger = models.Bone("trigger", -1, (), (), world)
    frame, muzzle = models.model_frame("v_rif_m4a1_s", [trigger], [(1, -40, 2), (3, -40, 4), (0, -31, 1)])
    assert muzzle == pytest.approx([35 * 0.0254, 0, 0])
    assert models.mat4_mul(frame, models.mat4_from_tq((2, -40, 3), (0, 0, 0, 1)))[12:15] == pytest.approx(muzzle)
    grip = models.Bone("weapon_hand_R", -1, (), (), world)
    frame, _ = models.model_frame("w_rif_ak47", [grip], [])
    attached = models.mat4_mul(frame, world)
    assert attached[12:15] == pytest.approx([0, 0, 0])
    assert attached[:3] == pytest.approx([0.0254, 0, 0])


def test_frame_zero_uses_constant_and_varying_streams_with_bind_parents():
    data = bytearray(64)
    struct.pack_into("<ii", data, 0, 28, 40)
    data[24:26] = bytes([0x41, 0x84])
    # Omit +X in the first quaternion, -W in the second.
    struct.pack_into("<3H3e", data, 28, 16384, 49152, 16384, 10, 2, 3)
    struct.pack_into("<3H3e", data, 40, 16384, 16384, 49152, 1, 4, 5)
    bones = [models.Bone("parent", -1, (), (), []), models.Bone("hand", 0, (), (), [])]
    pose = models.frame_zero(data, 0, bones)
    assert pose["parent"].rotation == (1, 0, 0, 0)
    assert pose["hand"].rotation == (0, 0, 0, -1)
    assert pose["hand"].world[12:15] == pytest.approx((11, -2, -2))


def test_arms_are_skinned_and_missing_idle_exports_rigid_weapon():
    files = triangle()

    def read(path):
        return files.get(path.split(".")[-1])

    blob, _, _ = models.convert("v_test", read)
    assert "skins" not in json.loads(blob[20:20 + struct.unpack_from("<I", blob, 12)[0]])
    blob, _, _ = models.convert("ct_arms_sas", read)
    arm = json.loads(blob[20:20 + struct.unpack_from("<I", blob, 12)[0]])
    assert arm["skins"][0]["joints"] == [2, 3]
    assert arm["nodes"][0]["matrix"][8:11] == pytest.approx([0, 0.0254, 0])


def test_catalog_in_installed_archive():
    path = models.GAME_DIR / "pak01_dir.vpk"
    if not path.is_file():
        pytest.skip("CS:GO legacy not installed")
    read = models.bsp.vpk_reader(path)
    required = set()
    for arm in models.ARMS.values():
        blob, _, _ = models.convert(arm, read)
        doc = json.loads(blob[20:20 + struct.unpack_from("<I", blob, 12)[0]])
        assert len(doc["skins"][0]["joints"]) == 48
        assert len(doc["materials"]) == len(doc["images"]) == 2
        required.update(node["name"] for node in doc["nodes"][2:]
                        if any(part in node["name"] for part in ("Hand", "Finger", "ForeTwist")))
    for name, stem in models.WEAPONS.items():
        mdl = read(f"models/weapons/v_{stem}.mdl")
        pose = models.idle_pose("v_" + stem, mdl, read)
        assert required <= pose.keys(), name
        assert required <= {b.name for b in models.read_bones(mdl)}, name
        for side in "LR":
            hand = pose[f"v_weapon.Bip01_{side}_Hand"].world
            elbow = pose[f"v_weapon.Bip01_{side}_ForeTwist"].world
            assert 0 < hand[12] < 40 and hand[14] < 0, name
            assert 9 < math.dist(hand[12:15], elbow[12:15]) < 12, name
        if name == "ak47":
            assert pose["v_weapon.AK47_flash"].world[12:15] == pytest.approx([37.9, -5, -3.5], abs=0.1)
        for prefix in ("v_", "w_"):
            suffix = "mach_m249" if name == "m249" and prefix == "w_" else stem
            base = "models/weapons/" + prefix + suffix
            for ext in (".mdl", ".vvd", ".dx90.vtx"):
                assert read(base + ext), base + ext
