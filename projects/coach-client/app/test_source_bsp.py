import json
import struct

from geometry import source_bsp

QUAD = [(0, 0, 0), (0, 64, 0), (64, 64, 0), (64, 0, 0)]  # clockwise seen from above: Source's front side


def tiny_bsp(ceiling: bool = False, displacement: bool = False) -> bytes:
    """Four floor quads sharing one outline. The world has a concrete one, a player clip and a glass pane;
    a trigger owns the third model's and a func_brush raised 100 units owns the last.

    A ceiling turns every quad over the way vbsp writes one: a downward plane, side 1, and wound
    clockwise seen from below."""
    names = [b"concrete/floor", b"TOOLS/TOOLSCLIP", b"glass/window"]
    blob, offsets = b"", []
    for n in names:
        offsets.append(len(blob))
        blob += n + b"\0"
    face = lambda texinfo: struct.pack("<HBBihhhh4Bif4iiHHI", 0, int(ceiling), 0, 0, 4, texinfo, -1, 0, 0, 0, 0, 0, 0, 4096.0, 0, 0, 0, 0, 0, 0, 0, 0)  # noqa: E731
    model = lambda first, n: struct.pack("<9f3i", *[0.0] * 9, 0, first, n)  # noqa: E731
    lumps = {
        0: b'{\n"classname" "worldspawn"\n}\n{\n"classname" "trigger_multiple"\n"model" "*1"\n}\n'
           b'{\n"classname" "func_brush"\n"model" "*2"\n"origin" "0 0 100"\n}\n\0',
        1: struct.pack("<4fi", 0, 0, -1 if ceiling else 1, 0, 2),
        2: b"".join(struct.pack("<3f5i", 0, 0, 0, i, 64, 64, 64, 64) for i in range(3)),
        3: b"".join(struct.pack("<3f", *v) for v in (QUAD[::-1] if ceiling else QUAD)),
        6: b"".join(struct.pack("<16f2i", *[0.0] * 16, flags, i) for i, flags in enumerate((0, 0, source_bsp.SURF_TRANS))),
        7: face(0) + face(1) + face(2) + face(0) + face(0),
        12: struct.pack("<10H", 0, 0, 0, 1, 1, 2, 2, 3, 3, 0),
        13: struct.pack("<4i", 1, 2, 3, 4),
        14: model(0, 3) + model(3, 1) + model(4, 1),
        43: blob,
        44: struct.pack("<3i", *offsets),
    }
    if displacement:
        # Brush axes span 4 by 16, while the displacement grid is 16 by 4.
        lumps[6] = struct.pack("<16f2i", *[0.0] * 8, 1/16, 0, 0, 0, 0, 1/4, 0, 0, 0, 0) + lumps[6][72:]
        lumps[7] = struct.pack("<HBBihhhh4Bif4iiHHI", 0, 0, 0, 0, 4, 0, 0, 0, 0, 0, 0, 0, 0, 4096., 0, 0, 16, 4, 0, 0, 0, 0)
        lumps[14] = model(0, 1)
        lumps[26] = struct.pack("<3f3i", *QUAD[1], 0, 0, 2).ljust(176, b"\0")
        lumps[33] = bytes(25 * 20)
        lumps[8] = bytes(17 * 5 * 4)
    header, body = b"VBSP" + struct.pack("<i", 21), b""
    start = 8 + 64 * 16 + 4
    for i in range(64):
        raw = lumps.get(i, b"")
        header += struct.pack("<iii4s", start + len(body), len(raw), 0, b"\0" * 4)
        body += raw
    return header + struct.pack("<i", 1) + body


def test_bsp_export_keeps_visible_faces_and_writes_the_viewer_frame():
    blob, count = source_bsp.convert(tiny_bsp())
    assert count == {"faces": 3, "displacements": 0, "hidden_faces": 1, "skybox_faces": 0, "materials": 1, "textures": 0, "triangles": 6, "lightmap": None}
    assert blob[:4] == b"glTF" and struct.unpack_from("<I", blob, 8)[0] == len(blob)
    size = struct.unpack_from("<I", blob, 12)[0]
    doc, data = json.loads(blob[20:20 + size]), blob[28 + size:]
    world, glass = doc["meshes"][0]["primitives"]
    assert [m["name"] for m in doc["materials"]] == ["biden:map/concrete/floor", "biden:glass"]
    assert "images" not in doc and "TEXCOORD_0" not in world["attributes"]

    def read(accessor: int, fmt: str, width: int) -> list[tuple]:
        a = doc["accessors"][accessor]
        view = doc["bufferViews"][a["bufferView"]]
        flat = struct.unpack_from(f"<{a['count'] * width}{fmt}", data, view["byteOffset"])
        return [flat[i:i + width] for i in range(0, len(flat), width)]

    pos = read(world["attributes"]["POSITION"], "f", 3)
    # Source (x, y, z) inches become (y, z, x) metres; the func_brush sits 100 units (2.54 m) up.
    assert len(pos) == 8 and len(read(glass["attributes"]["POSITION"], "f", 3)) == 4
    assert pos[2] == tuple(struct.unpack("<3f", struct.pack("<3f", 64 * 0.0254, 0, 64 * 0.0254)))
    assert {round(p[1], 4) for p in pos} == {0.0, 2.54}
    # Every triangle is counter-clockwise seen from its normal's side, which is glTF's front.
    normals = read(world["attributes"]["NORMAL"], "f", 3)
    idx_acc = doc["accessors"][world["indices"]]
    index = [i[0] for i in read(world["indices"], "H" if idx_acc["componentType"] == 5123 else "I", 1)]
    assert idx_acc["componentType"] == 5123
    assert len(index) == 12 and all(n == (0.0, 1.0, 0.0) for n in normals)
    for a, b, c in zip(index[0::3], index[1::3], index[2::3]):
        assert source_bsp.cross(source_bsp.sub(pos[b], pos[a]), source_bsp.sub(pos[c], pos[a]))[1] > 0


def test_bsp_export_keeps_a_ceiling_facing_down():
    # planenum is the face's own plane; the side byte must not flip it again (de_highrise ceilings and walls).
    blob, _ = source_bsp.convert(tiny_bsp(ceiling=True))
    size = struct.unpack_from("<I", blob, 12)[0]
    doc, data = json.loads(blob[20:20 + size]), blob[28 + size:]
    world = doc["meshes"][0]["primitives"][0]
    a = doc["accessors"][world["attributes"]["NORMAL"]]
    view = doc["bufferViews"][a["bufferView"]]
    flat = struct.unpack_from(f"<{a['count'] * 3}f", data, view["byteOffset"])
    assert {flat[i:i + 3] for i in range(0, len(flat), 3)} == {(0.0, -1.0, 0.0)}


def tiny_vtf() -> bytes:
    """An 8x8 DXT1 texture with a 4x4 mipmap, version 7.1. The big image is red and the small one blue."""
    header = struct.pack("<4s3I2HI2H4x3f4xfiBiBBx", b"VTF\0", 7, 1, 64, 8, 8, 0, 1, 0, 0, 0, 0, 1.0, 13, 2, -1, 0, 0)
    block = lambda color: struct.pack("<HHI", color, 0, 0)  # noqa: E731
    return header + block(0x001F) + block(0xF800) * 4


def test_material_texture_is_embedded_at_the_size_asked_for():
    files = {
        # A map's own materials are patches that point at the real one.
        "materials/concrete/floor.vmt": b'patch\n{\n\tinclude "materials/concrete/the base.vmt"\n\tinsert\n\t{\n\t\t$nocull 1\n\t}\n}\n',
        "materials/concrete/the base.vmt": b'LightmappedGeneric\n{\n\t"$basetexture" "Concrete\\Floor01" // comment\n\t"$alphatest" 1\n}\n',
        "materials/concrete/floor01.vtf": tiny_vtf(),
    }
    assert source_bsp.material_keys("concrete/floor", files.get) == {"$basetexture": "concrete\\floor01", "$alphatest": "1", "$nocull": "1"}
    # $alphatest is inherited from the included file and cuts at one half unless the material says otherwise.
    assert source_bsp.material_look("concrete/floor", (0, 0, 0), files.get, 4).cutout == 0.5
    assert source_bsp.vtf_image(tiny_vtf(), 8) == (8, 8, bytearray(b"\xff\x00\x00\xff" * 64))
    assert source_bsp.vtf_image(tiny_vtf(), 4) == (4, 4, bytearray(b"\x00\x00\xff\xff" * 16))

    blob, count = source_bsp.convert(tiny_bsp(), files.get, texture_px=4)
    assert count["textures"] == 1
    size = struct.unpack_from("<I", blob, 12)[0]
    doc, data = json.loads(blob[20:20 + size]), blob[28 + size:]
    world = doc["meshes"][0]["primitives"][0]
    assert doc["materials"][0]["pbrMetallicRoughness"]["baseColorTexture"] == {"index": 0}
    assert "TEXCOORD_0" in world["attributes"] and doc["materials"][0]["alphaCutoff"] == 0.5
    assert doc["materials"][0]["doubleSided"] is True
    view = doc["bufferViews"][doc["images"][0]["bufferView"]]
    image = data[view["byteOffset"]:view["byteOffset"] + view["byteLength"]]
    assert image[:8] == b"\x89PNG\r\n\x1a\n" and struct.unpack_from(">II", image, 16) == (4, 4)


def test_displacement_luxels_stay_inside_the_allocated_block():
    bsp = source_bsp.Bsp(tiny_bsp(displacement=True))
    solid, _, _, light, _, counts, _ = source_bsp.world(bsp, [], source_bsp.Skybox(bsp, []))
    assert counts["displacements"] == 1
    x, y, w, h, _ = light.rects[-1]
    uv = solid["concrete/floor"].lm
    assert len(uv) == 50
    assert all(x < u < x + w and y < v < y + h for u, v in zip(uv[::2], uv[1::2]))
    assert tuple(uv[:2]) == (x + 0.5, y + 0.5)
    assert tuple(uv[-2:]) == (x + w - 0.5, y + h - 0.5)
    ref = source_bsp.world(bsp, [], source_bsp.Skybox(bsp, []), reference_uv=True)[0]["concrete/floor"]
    assert ref.lm == uv
    assert len(ref.reference_lm) == len(uv)
    assert tuple(ref.reference_lm[:2]) == (x + 0.5, y + 16.5)


def test_lightmap_packs_faces_in_rows_and_encodes_light():
    # Two luxels: red at a light of 1 (255 * 2^0 / 255), and white at 4 or more (64 * 2^4 / 255), the brightest kept.
    light = source_bsp.Lightmap(bytes((255, 0, 0, 0)) + bytes((64, 64, 64, 4)))
    assert light.place(2, 1, 0) == (2, 0)  # after the 2x2 block of plain light at the top left
    assert light.place(light.WIDTH - 3, 5, -1) == (0, 2) and light.height == 7  # too wide for the first row
    image = light.image()
    one = image[0]  # a light of 1 is a quarter of the range: 137 in sRGB
    assert one == 137 and bytes(image[8:16]) == bytes((one, 0, 0, 255, 255, 255, 255, 255))


def test_prop_cells_share_a_material_and_keep_separate_bounds():
    soup = source_bsp.Soup()
    for i in (0, 1):
        cell = soup.cells[i, 0] = source_bsp.Soup()
        cell.add([(x + i * 1000, y, z) for x, y, z in QUAD], [(0, 0, 1)] * 4, [(0, 1, 2), (0, 2, 3)])
    blob = source_bsp.glb({"prop": soup}, {"prop": source_bsp.Look(vertex_lit=True)})
    doc = json.loads(blob[20:20 + struct.unpack_from("<I", blob, 12)[0]])
    first, second = doc["meshes"][0]["primitives"]
    assert first["material"] == second["material"] == 0
    assert "COLOR_0" in first["attributes"] and "COLOR_0" in second["attributes"]
    a, b = [doc["accessors"][p["attributes"]["POSITION"]] for p in (first, second)]
    assert a["max"][2] < b["min"][2]


def test_static_prop_rotation_matches_source_angles():
    rows = source_bsp.angle_matrix(0, 90, 0)  # yaw 90 turns +x into +y
    forward = tuple(round(source_bsp.dot(r, (1, 0, 0)), 6) for r in rows)
    assert forward == (0.0, 1.0, 0.0)
    rows = source_bsp.angle_matrix(-90, 0, 0)  # pitch is positive looking down, so -90 looks straight up
    assert tuple(round(source_bsp.dot(r, (1, 0, 0)), 6) for r in rows) == (0.0, 0.0, 1.0)


def test_glass_keeps_its_texture_and_a_second_texture_fades_by_vertex_alpha():
    # A 4x4 DXT5 texture, grey at half alpha: too smooth for a cut-out, so it is glass.
    header = struct.pack("<4s3I2HI2H4x3f4xfiBiBBx", b"VTF\0", 7, 1, 64, 4, 4, 0, 1, 0, 0, 0, 0, 1.0, 15, 1, -1, 0, 0)
    files = {
        "materials/glass/window.vmt": b'LightmappedGeneric\n{\n\t$basetexture "glass/pane"\n\t$translucent 1\n}\n',
        "materials/glass/pane.vtf": header + bytes((128, 128, 0, 0, 0, 0, 0, 0)) + struct.pack("<HHI", 0x8410, 0x8410, 0),
    }
    blob, _ = source_bsp.convert(tiny_bsp(), files.get, texture_px=4)
    size = struct.unpack_from("<I", blob, 12)[0]
    glass = next(m for m in json.loads(blob[20:20 + size])["materials"] if m["name"] == "biden:map/glass/window")
    assert glass["alphaMode"] == "BLEND" and glass["doubleSided"] is True and "baseColorTexture" in glass["pbrMetallicRoughness"]
    assert glass["pbrMetallicRoughness"]["baseColorFactor"] == [1.0, 1.0, 1.0, 0.5]  # panes are thinned for the camera

    soup = source_bsp.Soup()
    soup.add(QUAD, [(0, 0, 1)] * 4, [(0, 1, 2), (0, 2, 3)], alphas=[0.0, 0.25, 1.0, 0.5])
    look = source_bsp.Look(image=source_bsp.png(1, 1, bytearray(b"\xff" * 4), False), second=True)
    blob = source_bsp.glb({"biden:map/mud#2": soup}, {"biden:map/mud#2": look})
    size = struct.unpack_from("<I", blob, 12)[0]
    doc, data = json.loads(blob[20:20 + size]), blob[28 + size:]
    color = doc["accessors"][doc["meshes"][0]["primitives"][0]["attributes"]["COLOR_0"]]
    assert color["type"] == "VEC4" and doc["materials"][0]["alphaMode"] == "BLEND"
    assert struct.unpack_from("<16f", data, doc["bufferViews"][color["bufferView"]]["byteOffset"])[3::4] == (0.0, 0.25, 1.0, 0.5)

def test_decal_is_a_quad_on_the_face_under_it_sized_by_its_texture():
    files = {"materials/decals/b.vmt": b'LightmappedGeneric\n{\n\t$basetexture "decals/b"\n\t$decalscale 0.5\n\t$translucent 1\n}\n',
             "materials/decals/b.vtf": tiny_vtf()}
    floor = ((0.0, 0.0, 1.0), QUAD, (0.0,) * 16, None)
    wall = ((1.0, 0.0, 0.0), [(64, 0, 0), (64, 0, 64), (64, 64, 64), (64, 64, 0)], (0.0,) * 16, None)
    ents = [{"classname": "infodecal", "texture": "Decals/B", "origin": "32 32 2"},
            {"classname": "infodecal", "texture": "decals/b", "origin": "64 32 32"},
            {"classname": "infodecal", "texture": "decals/b", "origin": "32 32 40"}]  # too far from any face
    nowhere = type("NoSkybox", (), {"holds": lambda self, at: False})()
    out: dict[str, source_bsp.Soup] = {}
    assert source_bsp.decals(ents, [floor, wall], files.get, nowhere, out, set()) == {"decals": 2, "decals_skipped": 1}
    pos = list(out["decals/b"].pos)
    # The 8 px texture at half scale is 4 units a side, one unit off the face. On a floor its top is toward +y.
    assert [tuple(pos[i:i + 3]) for i in range(0, 12, 3)] == [(30, 34, 1), (34, 34, 1), (34, 30, 1), (30, 30, 1)]
    # On a wall facing +x it is upright: left to right is +y for someone looking at it, top is up.
    assert [tuple(pos[i:i + 3]) for i in range(12, 24, 3)] == [(65, 30, 34), (65, 34, 34), (65, 34, 30), (65, 30, 30)]


def test_decal_over_two_faces_is_cut_to_each_and_takes_each_face_light():
    files = {"materials/decals/b.vmt": b'LightmappedGeneric\n{\n\t$basetexture "decals/b"\n\t$decalscale 0.5\n\t$translucent 1\n}\n',
             "materials/decals/b.vtf": tiny_vtf()}
    # Two floor faces meeting at x = 64, one luxel per 16 units along x and y, at different places in the lightmap.
    axes = (0.0,) * 8 + (1 / 16, 0.0, 0.0, 0.0, 0.0, 1 / 16, 0.0, 0.0)
    left = ((0.0, 0.0, 1.0), QUAD, axes, (10, 20, 0, 0, 4, 4))
    right = ((0.0, 0.0, 1.0), [(x + 64, y, z) for x, y, z in QUAD], axes, (50, 20, 4, 0, 4, 4))
    below = ((0.0, 0.0, 1.0), [(x + 64, y, z - 8) for x, y, z in QUAD], axes, None)  # not level with the decal's face
    ents = [{"classname": "infodecal", "texture": "decals/b", "origin": "63 32 0"}]  # 4 units a side: x 61 to 65
    nowhere = type("NoSkybox", (), {"holds": lambda self, at: False})()
    out: dict[str, source_bsp.Soup] = {}
    assert source_bsp.decals(ents, [left, right, below], files.get, nowhere, out, set()) == {"decals": 1, "decals_skipped": 0}
    soup = out["decals/b"]
    xs, us, lights = soup.pos[0::3], soup.uv[0::2], soup.lm[0::2]
    assert len(xs) == 8 and set(soup.pos[2::3]) == {1.0}
    assert sorted(set(xs[:4])) == [61, 64] and sorted(set(xs[4:])) == [64, 65]
    assert sorted(set(us)) == [0.0, 0.75, 1.0]  # the picture runs on across the cut
    # Each piece reads its own face's luxels: the left face's block starts at 10, the right one's at 50.
    assert all(10 <= v <= 15 for v in lights[:4]) and all(50 <= v <= 55 for v in lights[4:])


def test_static_prop_drawn_only_in_skybox_leaves_is_skybox():
    sky = object.__new__(source_bsp.Skybox)
    sky.areas, sky.leafs = {3}, [(0, 0, 1), (0, 0, 3), (0, 0, 3)]  # a leaf's third value holds its area
    assert sky.holds_leafs((1, 2)) and not sky.holds_leafs((0, 1)) and not sky.holds_leafs(())


def test_sky_visibility_preserves_sky_flags_but_collapses_solid_leaves():
    sky = object.__new__(source_bsp.Skybox)
    sky.headnode = 0
    sky.planes = [(1.0, 0.0, 0.0, 40.0, 0), (0.0, 0.0, 1.0, 100.0, 2)]
    sky.nodes = [(0, -1, 1), (1, -2, -3)]
    sky.leafs = [(0, 0, 3 | (1 << 9)), (1, -1, 1 << 9), (0, -1, 4 << 9)]
    assert sky.visibility() == {"root": 0, "nodes": [[1.0, 0.0, 0.0, 40.0, -2, -1]]}


def test_fog_is_exported_in_metres_and_disabled_fog_is_absent():
    keys = {"fogenable": "1", "fogcolor": "240 250 255", "fogstart": "2000", "fogend": "8000", "fogmaxdensity": ".4"}
    assert source_bsp.fog_settings(keys) == {"color": (240, 250, 255), "start": 50.8, "end": 203.2, "density": 0.4}
    assert source_bsp.fog_settings(keys | {"fogenable": "0"}) is None


def test_sky_is_six_clamped_pictures_facing_inward():
    files = {f"materials/skybox/day{side}.vmt": f'UnlitGeneric\n{{\n\t"$basetexture" "skybox\\day{side}"\n}}\n'.encode() for side in source_bsp.SKY_SIDES}
    files |= {f"materials/skybox/day{side}.vtf": tiny_vtf() for side in source_bsp.SKY_SIDES}
    soups, looks = source_bsp.sky_box([{"classname": "worldspawn", "skyname": "day"}], files.get, 8)
    assert list(soups) == ["biden:sky/rt", "biden:sky/lf", "biden:sky/bk", "biden:sky/ft", "biden:sky/up", "biden:sky/dn"]
    # "rt" is the wall at +x, seen from inside: its picture's left edge is at +y and its top is up.
    right = soups["biden:sky/rt"]
    assert tuple(right.pos[:3]) == (1000, 1000, -1000) and tuple(right.uv[:2]) == (0, 1) and tuple(right.nrm[:3]) == (-1, 0, 0)
    assert {tuple(soups["biden:sky/up"].pos[i:i + 3])[2] for i in range(0, 12, 3)} == {1000}
    doc_size = struct.unpack_from("<I", source_bsp.glb(soups, looks), 12)[0]
    doc = json.loads(source_bsp.glb(soups, looks)[20:20 + doc_size])
    assert doc["samplers"] == [{"wrapS": 33071, "wrapT": 33071}] and all(t["sampler"] == 0 for t in doc["textures"])
    del files["materials/skybox/dayup.vtf"]
    assert source_bsp.sky_box([{"classname": "worldspawn", "skyname": "day"}], files.get, 8) == ({}, {})


def test_detail_textures_are_deduplicated_and_webp_uses_extension():
    files = {
        "materials/concrete/floor.vmt": b'LightmappedGeneric\n{\n\t"$basetexture" "concrete/floor"\n\t"$detail" "detail/dt_stone1"\n\t"$detailscale" "10"\n\t"$detailblendfactor" "0.8"\n\t"$detailblendmode" "0"\n}\n',
        "materials/concrete/floor.vtf": tiny_vtf(),
        "materials/detail/dt_stone1.vtf": tiny_vtf(),
    }
    blob, _ = source_bsp.convert(tiny_bsp(), files.get, texture_px=8, webp=True)
    size = struct.unpack_from("<I", blob, 12)[0]
    doc = json.loads(blob[20:20 + size])
    mat = next(m for m in doc["materials"] if m["name"] == "biden:map/concrete/floor")
    detail = mat["extras"]["sourceDetail"]
    assert detail["scale"] == 10.0 and detail["factor"] == 0.8 and detail["mode"] == 0
    assert 0 <= detail["texture"] < len(doc["textures"])
    # When Pillow WebP is available, opaque textures use EXT_texture_webp cleanly.
    if any(img["mimeType"] == "image/webp" for img in doc["images"]):
        assert "EXT_texture_webp" in doc["extensionsUsed"]
        assert "EXT_texture_webp" in doc["textures"][detail["texture"]]["extensions"]
