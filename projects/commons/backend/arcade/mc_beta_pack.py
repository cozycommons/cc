"""Generate a zero-binary Prism Launcher instance pack for Cozy Beta Minecraft.

Produces a tiny (~5 KB) MultiMC/Prism instance `.zip` containing only open-source
JSON component metadata (Babric b1.7.3 + LWJGL 2.9.4+legacyfabric.17 for Windows and
Apple Silicon Mac + MojangFix 0.5.3 from Modrinth for direct Mojang auth, official
capes, modern skins, and a saved Multiplayer server list) plus a pre-filled
`.minecraft/servers.dat` pointing at the Cozy Commons server.

Zero Mojang JARs, client binaries, or copyrighted game assets are bundled: Prism
Launcher downloads vanilla Beta 1.7.3 directly from Mojang after the player signs in
with their own Microsoft/Minecraft account, and downloads MojangFix directly from
Modrinth verified by SHA-1.
"""
from __future__ import annotations

import io
import json
import struct
import zipfile
from typing import Any

PACK_VERSION = "1"
PACK_FILENAME = "cozy-beta-1.7.3-prism.zip"
INSTANCE_NAME = "Cozy Commons Beta 1.7.3"

MOJANGFIX_VERSION = "0.5.3"
MOJANGFIX_URL = "https://cdn.modrinth.com/data/8sdj2JBj/versions/DORFs2Sy/mojangfix-0.5.3.jar"
MOJANGFIX_SHA1 = "6a9dbe6022459d1486e55890a3015699d85a4d3c"
MOJANGFIX_SIZE = 158817

INSTANCE_CFG = (
    "InstanceType=OneSix\n"
    'JvmArgs="-Dapple.awt.application.appearance=system -Dsun.java2d.uiScale=1"\n'
    "OverrideJavaArgs=true\n"
    f"name={INSTANCE_NAME}\n"
    "iconKey=grass\n"
    "OverrideModDownloadLoaders=true\n"
    'ModDownloadLoaders=[\\"fabric\\",\\"babric\\"]\n'
)

MMC_PACK: dict[str, Any] = {
    "formatVersion": 1,
    "components": [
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
        {
            "cachedName": "MojangFix (Capes, Skins & Mojang Auth)",
            "cachedVersion": MOJANGFIX_VERSION,
            "uid": "cozy.mojangfix",
            "version": MOJANGFIX_VERSION,
        },
    ],
}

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

PATCH_MOJANGFIX: dict[str, Any] = {
    "formatVersion": 1,
    "name": "MojangFix (Capes, Skins & Mojang Auth)",
    "uid": "cozy.mojangfix",
    "version": MOJANGFIX_VERSION,
    "libraries": [
        {
            "name": f"pl.js6pak:mojangfix:{MOJANGFIX_VERSION}",
            "downloads": {
                "artifact": {
                    "url": MOJANGFIX_URL,
                    "sha1": MOJANGFIX_SHA1,
                    "size": MOJANGFIX_SIZE,
                }
            },
        }
    ],
}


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


def build_prism_pack_zip(server_address: str, *, server_name: str = INSTANCE_NAME) -> bytes:
    """Return a deterministic Prism Launcher instance `.zip` ready to import via URL or drag-and-drop."""
    buf = io.BytesIO()
    entries: list[tuple[str, bytes]] = [
        ("instance.cfg", INSTANCE_CFG.encode("utf-8")),
        ("mmc-pack.json", _json_bytes(MMC_PACK)),
        ("patches/org.lwjgl.json", _json_bytes(PATCH_ORG_LWJGL)),
        ("patches/net.minecraft.json", _json_bytes(PATCH_NET_MINECRAFT)),
        ("patches/babric.json", _json_bytes(PATCH_BABRIC)),
        ("patches/net.fabricmc.intermediary.json", _json_bytes(PATCH_INTERMEDIARY)),
        ("patches/cozy.mojangfix.json", _json_bytes(PATCH_MOJANGFIX)),
        (".minecraft/servers.dat", build_servers_dat(server_name, server_address)),
    ]
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for arcname, payload in entries:
            info = zipfile.ZipInfo(arcname, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            zf.writestr(info, payload)
    return buf.getvalue()
