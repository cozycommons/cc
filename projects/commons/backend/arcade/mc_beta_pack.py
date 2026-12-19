"""Generate zero-binary Prism Launcher instance packs for Cozy Beta Minecraft.

Produces a tiny (~4 KB) MultiMC/Prism instance `.zip` containing only open-source
JSON component metadata (Babric b1.7.3 + LWJGL 2.9.4+legacyfabric.17 for Windows and
Apple Silicon Mac + pinned Modrinth QoL mods verified by SHA-1) plus a pre-filled
`.minecraft/servers.dat` pointing at the Cozy Commons server.

Presets:
- `qol` (default): MojangFix StationAPI Edition (official capes, modern skins,
  direct Mojang auth, saved server list) + HowManyItems (recipe book) + FOV Slider +
  InventoryTweaks (sort & drag-craft) + Entity Culling (FPS) + Zume (zoom) +
  My Movement Fix (no stuck walking keys), backed by StationAPI + Glass Config API.
- `minimal`: Babric b1.7.3 + MojangFix 0.5.3 only (purest Beta 1.7.3 baseline).

Zero Mojang JARs, client binaries, or copyrighted game assets are bundled.
"""
from __future__ import annotations

import io
import json
import struct
import zipfile
from typing import Any, Literal

PackPreset = Literal["qol", "minimal"]

PACK_VERSION = "2"
PACK_FILENAME_QOL = "cozy-beta-1.7.3-qol-prism.zip"
PACK_FILENAME_MINIMAL = "cozy-beta-1.7.3-minimal-prism.zip"
INSTANCE_NAME = "Cozy Commons Beta 1.7.3"

# Pinned Modrinth artifacts (verified against Modrinth API & fabric.mod.json for b1.7.3)
QOL_MOD_SPECS: list[dict[str, Any]] = [
    {
        "uid": "cozy.stationapi",
        "name": "StationAPI",
        "coord": "net.modificationstation:stationapi:2.0.0-alpha.6.5",
        "version": "2.0.0-alpha.6.5",
        "url": "https://cdn.modrinth.com/data/472oW63Q/versions/YsQonigP/StationAPI-2.0.0-alpha.6.5.jar",
        "sha1": "ddee4ed251afd37e0ab550a27658ac5b9748decf",
        "size": 32652740,
    },
    {
        "uid": "cozy.glass-networking",
        "name": "Glass Networking",
        "coord": "net.glasslauncher:glass-networking:1.0.7",
        "version": "1.0.7",
        "url": "https://cdn.modrinth.com/data/2r34vF2R/versions/IrykFyJd/glass-networking-1.0.7.jar",
        "sha1": "93d1f7d97ca22228ad8d5c0a12dc7e3f23b679ec",
        "size": 24203,
    },
    {
        "uid": "cozy.glass-config-api",
        "name": "Glass Config API",
        "coord": "net.glasslauncher:glass-config-api:3.2.5",
        "version": "3.2.5",
        "url": "https://cdn.modrinth.com/data/rFeWTq4G/versions/OWPc554s/GlassConfigAPI-3.2.5.jar",
        "sha1": "ecb1e349a33cab9a9d3a348ce1160ca55f42d1f0",
        "size": 3329613,
    },
    {
        "uid": "cozy.mojangfix-stationapi",
        "name": "MojangFix StationAPI (Capes, Skins & Mojang Auth)",
        "coord": "pl.js6pak:mojangfixstationapi:2.4.5",
        "version": "2.4.5",
        "url": "https://cdn.modrinth.com/data/cTg2WC1D/versions/T9SQ75b1/mojangfixstationapi-2.4.5.jar",
        "sha1": "8c2ecbced031d0cde8e6704cfecfdfb7f97a75be",
        "size": 260208,
    },
    {
        "uid": "cozy.howmanyitems",
        "name": "HowManyItems (Recipe Book)",
        "coord": "com.github.kozibrodka:howmanyitems-fabric:5.2.1",
        "version": "5.2.1",
        "url": "https://cdn.modrinth.com/data/D02vmxDl/versions/chTHH6YA/HowManyItems-Fabric-Unofficial-5.2.1.jar",
        "sha1": "d369604ccb70ef664bbb94e63b048f06b50ced06",
        "size": 111750,
    },
    {
        "uid": "cozy.fov-slider",
        "name": "FOV Slider",
        "coord": "net.cozy.modrinth:fov-slider:1.0.3",
        "version": "1.0.3",
        "url": "https://cdn.modrinth.com/data/gnDE8oPB/versions/HCPdvpGW/fov_slider-1.0.3.jar",
        "sha1": "b849d913ff60d466121bb5d6019801055d0a6927",
        "size": 33142,
    },
    {
        "uid": "cozy.inventorytweaks",
        "name": "InventoryTweaks (Sort & Drag-Craft)",
        "coord": "net.cozy.modrinth:inventorytweaks:2.6.2",
        "version": "2.6.2",
        "url": "https://cdn.modrinth.com/data/wHcBlPi1/versions/HE8NpKcy/InventoryTweaks-2.6.2.jar",
        "sha1": "4234ef1b6980113a296c983c0a58a4d380fb2254",
        "size": 44249,
    },
    {
        "uid": "cozy.entityculling",
        "name": "Entity Culling (FPS Boost)",
        "coord": "dev.tr7zw:entityculling:1.6.3-b1.7.3",
        "version": "1.6.3-b1.7.3",
        "url": "https://cdn.modrinth.com/data/NNAgCjsB/versions/2I1m95aJ/entity-culling-1.6.3.jar",
        "sha1": "5bb1c13d18911bde8b45e7e698f4f3023aee2bc5",
        "size": 40941,
    },
    {
        "uid": "cozy.zume",
        "name": "Zume (Zoom Key)",
        "coord": "dev.nolij:zume:1.2.2",
        "version": "1.2.2",
        "url": "https://cdn.modrinth.com/data/o6qsdrrQ/versions/Rh2ImJ86/zume-1.2.2.jar",
        "sha1": "cbd353ee0e2a35d122a758b9cbb26b2f54145f3f",
        "size": 99445,
    },
    {
        "uid": "cozy.my-movement-fix",
        "name": "My Movement Fix",
        "coord": "net.cozy.modrinth:my-movement-fix:1.0.0",
        "version": "1.0.0",
        "url": "https://cdn.modrinth.com/data/RL6orQen/versions/GVDZCdQq/mymovementfix-1.0.0.jar",
        "sha1": "3a4343eb0f73f63919e2d8e5a4dcb51e74a02f8b",
        "size": 5454,
    },
]

MINIMAL_MOD_SPECS: list[dict[str, Any]] = [
    {
        "uid": "cozy.mojangfix",
        "name": "MojangFix (Capes, Skins & Mojang Auth)",
        "coord": "pl.js6pak:mojangfix:0.5.3",
        "version": "0.5.3",
        "url": "https://cdn.modrinth.com/data/8sdj2JBj/versions/DORFs2Sy/mojangfix-0.5.3.jar",
        "sha1": "6a9dbe6022459d1486e55890a3015699d85a4d3c",
        "size": 158817,
    },
]

BASE_COMPONENTS: list[dict[str, Any]] = [
    {
        "cachedName": "LWJGL 2",
        "cachedVersion": "2.9.4+legacyfabric.17",
        "cachedVolatile": True,
        "dependencyOnly": True,
        "uid": "org.lwjgl",
        "version": "2.9.4+legacyfabric.17",
    },
    {
        "cachedName": "Minecraft",
        "cachedRequires": [
            {"suggests": "2.9.4+legacyfabric.17", "uid": "org.lwjgl"},
        ],
        "cachedVersion": "b1.7.3",
        "important": True,
        "uid": "net.minecraft",
        "version": "b1.7.3",
    },
    {
        "cachedName": "Babric",
        "cachedVersion": "b1.7.3",
        "uid": "babric",
    },
    {
        "cachedName": "Intermediary Mappings",
        "cachedRequires": [
            {"equals": "b1.7.3", "uid": "net.minecraft"},
        ],
        "cachedVersion": "b1.7.3",
        "cachedVolatile": True,
        "dependencyOnly": True,
        "uid": "net.fabricmc.intermediary",
        "version": "b1.7.3",
    },
    {
        "cachedName": "Fabric Loader",
        "cachedRequires": [
            {"equals": "b1.7.3", "uid": "net.fabricmc.intermediary"},
        ],
        "cachedVersion": "0.19.5",
        "uid": "net.fabricmc.fabric-loader",
        "version": "0.19.5",
    },
]

PATCH_ORG_LWJGL: dict[str, Any] = {
    "formatVersion": 1,
    "name": "LWJGL 2",
    "type": "release",
    "uid": "org.lwjgl",
    "version": "2.9.4+legacyfabric.15",
    "volatile": True,
    "libraries": [
        {
            "downloads": {
                "classifiers": {
                    "natives-linux": {
                        "sha1": "7ff832a6eb9ab6a767f1ade2b548092d0fa64795",
                        "size": 10362,
                        "url": "https://libraries.minecraft.net/net/java/jinput/jinput-platform/2.0.5/jinput-platform-2.0.5-natives-linux.jar",
                    },
                    "natives-linux-arm32": {
                        "sha1": "f3c455b71c5146acb5f8a9513247fc06db182fd5",
                        "size": 4521,
                        "url": "https://github.com/theofficialgman/lwjgl3-binaries-arm32/raw/lwjgl-2.9.4/jinput-platform-2.0.5-natives-linux.jar",
                    },
                    "natives-linux-arm64": {
                        "sha1": "42b388ccb7c63cec4e9f24f4dddef33325f8b212",
                        "size": 10932,
                        "url": "https://github.com/theofficialgman/lwjgl3-binaries-arm64/raw/lwjgl-2.9.4/jinput-platform-2.0.5-natives-linux.jar",
                    },
                    "natives-osx": {
                        "sha1": "53f9c919f34d2ca9de8c51fc4e1e8282029a9232",
                        "size": 12186,
                        "url": "https://libraries.minecraft.net/net/java/jinput/jinput-platform/2.0.5/jinput-platform-2.0.5-natives-osx.jar",
                    },
                    "natives-osx-arm64": {
                        "sha1": "5189eb40db3087fb11ca063b68fa4f4c20b199dd",
                        "size": 10031,
                        "url": "https://github.com/r58Playz/jinput-m1/raw/main/plugins/OSX/bin/jinput-platform-2.0.5.jar",
                    },
                    "natives-windows": {
                        "sha1": "385ee093e01f587f30ee1c8a2ee7d408fd732e16",
                        "size": 155179,
                        "url": "https://libraries.minecraft.net/net/java/jinput/jinput-platform/2.0.5/jinput-platform-2.0.5-natives-windows.jar",
                    },
                }
            },
            "extract": {"exclude": ["META-INF/"]},
            "name": "net.java.jinput:jinput-platform:2.0.5",
            "natives": {
                "linux": "natives-linux",
                "linux-arm32": "natives-linux-arm32",
                "linux-arm64": "natives-linux-arm64",
                "osx": "natives-osx",
                "osx-arm64": "natives-osx-arm64",
                "windows": "natives-windows",
            },
        },
        {
            "downloads": {
                "artifact": {
                    "sha1": "39c7796b469a600f72380316f6b1f11db6c2c7c4",
                    "size": 208338,
                    "url": "https://libraries.minecraft.net/net/java/jinput/jinput/2.0.5/jinput-2.0.5.jar",
                }
            },
            "name": "net.java.jinput:jinput:2.0.5",
        },
        {
            "downloads": {
                "artifact": {
                    "sha1": "e12fe1fda814bd348c1579329c86943d2cd3c6a6",
                    "size": 7508,
                    "url": "https://libraries.minecraft.net/net/java/jutils/jutils/1.0.0/jutils-1.0.0.jar",
                }
            },
            "name": "net.java.jutils:jutils:1.0.0",
        },
        {
            "extract": {"exclude": ["META-INF/"]},
            "name": "org.lwjgl.lwjgl:lwjgl-platform:2.9.4+legacyfabric.17",
            "url": "https://maven.legacyfabric.net/",
            "natives": {
                "linux": "natives-linux",
                "linux-arm32": "natives-linux",
                "linux-arm64": "natives-linux",
                "osx": "natives-osx",
                "osx-arm64": "natives-osx",
                "windows": "natives-windows",
            },
        },
        {
            "name": "org.lwjgl.lwjgl:lwjgl:2.9.4+legacyfabric.17",
            "url": "https://maven.legacyfabric.net/",
        },
        {
            "name": "org.lwjgl.lwjgl:lwjgl_util:2.9.4+legacyfabric.17",
            "url": "https://maven.legacyfabric.net/",
        },
    ],
}

PATCH_NET_MINECRAFT: dict[str, Any] = {
    "+traits": ["legacyLaunch", "legacyServices", "texturepacks"],
    "assetIndex": {
        "id": "pre-1.6",
        "sha1": "3d8e55480977e32acd9844e545177e69a52f594b",
        "size": 74091,
        "totalSize": 49505710,
        "url": "https://piston-meta.mojang.com/v1/packages/3d8e55480977e32acd9844e545177e69a52f594b/pre-1.6.json",
    },
    "compatibleJavaMajors": [8, 17, 21, 25],
    "compatibleJavaName": "java-runtime-delta",
    "formatVersion": 1,
    "mainJar": {
        "downloads": {
            "artifact": {
                "sha1": "43db9b498cb67058d2e12d394e6507722e71bb45",
                "size": 1465375,
                "url": "https://launcher.mojang.com/v1/objects/43db9b498cb67058d2e12d394e6507722e71bb45/client.jar",
            }
        },
        "name": "com.mojang:minecraft:b1.7.3:client",
    },
    "minecraftArguments": "${auth_player_name} ${auth_session} --gameDir ${game_directory} --assetsDir ${game_assets}",
    "name": "Minecraft",
    "releaseTime": "2011-07-08T00:00:00+02:00",
    "requires": [{"suggests": "2.9.4+legacyfabric.15", "uid": "org.lwjgl"}],
    "type": "old_beta",
    "uid": "net.minecraft",
    "version": "b1.7.3",
}

PATCH_BABRIC: dict[str, Any] = {
    "formatVersion": 1,
    "name": "Babric",
    "uid": "babric",
    "version": "b1.7.3",
    "minecraftArguments": "--username ${auth_player_name} --session ${auth_session} --gameDir ${game_directory} --assetsDir ${game_assets}",
    "+traits": ["noapplet"],
    "libraries": [
        {"name": "babric:log4j-config:1.0.0", "url": "https://maven.glass-launcher.net/babric/"},
        {"name": "net.minecrell:terminalconsoleappender:1.2.0", "url": "https://repo1.maven.org/maven2/"},
        {"name": "org.slf4j:slf4j-api:1.8.0-beta4"},
        {"name": "org.apache.logging.log4j:log4j-slf4j18-impl:2.16.0"},
        {"name": "org.apache.logging.log4j:log4j-api:2.16.0"},
        {"name": "org.apache.logging.log4j:log4j-core:2.16.0"},
        {"name": "com.google.code.gson:gson:2.8.9"},
        {"name": "com.google.guava:guava:31.0.1-jre"},
        {"name": "com.google.guava:failureaccess:1.0.1"},
        {"name": "org.apache.commons:commons-lang3:3.12.0"},
        {"name": "commons-io:commons-io:2.11.0"},
        {"name": "commons-codec:commons-codec:1.15"},
    ],
}

PATCH_INTERMEDIARY: dict[str, Any] = {
    "formatVersion": 1,
    "libraries": [
        {
            "name": "babric:intermediary-upstream:b1.7.3",
            "url": "https://maven.glass-launcher.net/babric",
        }
    ],
    "name": "Intermediary Mappings",
    "releaseTime": "2024-10-18T18:57:03.000Z",
    "requires": [{"equals": "b1.7.3", "uid": "net.minecraft"}],
    "type": "release",
    "uid": "net.fabricmc.intermediary",
    "version": "b1.7.3",
    "volatile": True,
}


def _mod_patch(spec: dict[str, Any]) -> dict[str, Any]:
    return {
        "formatVersion": 1,
        "name": spec["name"],
        "uid": spec["uid"],
        "version": spec["version"],
        "libraries": [
            {
                "name": spec["coord"],
                "downloads": {
                    "artifact": {
                        "url": spec["url"],
                        "sha1": spec["sha1"],
                        "size": spec["size"],
                    }
                },
            }
        ],
    }


def _instance_cfg(instance_name: str) -> str:
    return (
        "InstanceType=OneSix\n"
        'JvmArgs="-Dapple.awt.application.appearance=system -Dsun.java2d.uiScale=1"\n'
        "OverrideJavaArgs=true\n"
        f"name={instance_name}\n"
        "iconKey=grass\n"
        "OverrideModDownloadLoaders=true\n"
        'ModDownloadLoaders=[\\"fabric\\",\\"babric\\"]\n'
    )


def _nbt_string_payload(text: str) -> bytes:
    encoded = text.encode("utf-8")
    return struct.pack(">H", len(encoded)) + encoded


def _nbt_tag_string(name: str, value: str) -> bytes:
    return b"\x08" + _nbt_string_payload(name) + _nbt_string_payload(value)


def build_servers_dat(server_name: str, server_address: str) -> bytes:
    """Build uncompressed Minecraft NBT `servers.dat` readable by MojangFix's MultiplayerScreen."""
    entry = (
        _nbt_tag_string("name", server_name)
        + _nbt_tag_string("ip", server_address)
        + b"\x00"  # TAG_End for ServerData compound
    )
    servers_list = (
        b"\x09"  # TAG_List
        + _nbt_string_payload("servers")
        + b"\x0a"  # element type: TAG_Compound
        + struct.pack(">i", 1)  # 1 entry
        + entry
    )
    return (
        b"\x0a"  # root TAG_Compound
        + _nbt_string_payload("")
        + servers_list
        + b"\x00"  # root TAG_End
    )


def _json_bytes(obj: dict[str, Any]) -> bytes:
    return (json.dumps(obj, indent=2) + "\n").encode("utf-8")


def pack_filename(preset: PackPreset = "qol") -> str:
    return PACK_FILENAME_MINIMAL if preset == "minimal" else PACK_FILENAME_QOL


def build_prism_pack_zip(
    server_address: str,
    *,
    preset: PackPreset = "qol",
    server_name: str = INSTANCE_NAME,
) -> bytes:
    """Return a deterministic Prism Launcher instance `.zip` ready to import via URL or drag-and-drop."""
    mods = MINIMAL_MOD_SPECS if preset == "minimal" else QOL_MOD_SPECS
    instance_name = f"{server_name} (Minimal)" if preset == "minimal" else server_name

    mmc_pack: dict[str, Any] = {
        "formatVersion": 1,
        "components": [
            *BASE_COMPONENTS,
            *(
                {
                    "cachedName": spec["name"],
                    "cachedVersion": spec["version"],
                    "uid": spec["uid"],
                    "version": spec["version"],
                }
                for spec in mods
            ),
        ],
    }

    entries: list[tuple[str, bytes]] = [
        ("instance.cfg", _instance_cfg(instance_name).encode("utf-8")),
        ("mmc-pack.json", _json_bytes(mmc_pack)),
        ("patches/org.lwjgl.json", _json_bytes(PATCH_ORG_LWJGL)),
        ("patches/net.minecraft.json", _json_bytes(PATCH_NET_MINECRAFT)),
        ("patches/babric.json", _json_bytes(PATCH_BABRIC)),
        ("patches/net.fabricmc.intermediary.json", _json_bytes(PATCH_INTERMEDIARY)),
        *(
            (f"patches/{spec['uid']}.json", _json_bytes(_mod_patch(spec)))
            for spec in mods
        ),
        (".minecraft/servers.dat", build_servers_dat(server_name, server_address)),
    ]

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for arcname, payload in entries:
            info = zipfile.ZipInfo(arcname, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            zf.writestr(info, payload)
    return buf.getvalue()
