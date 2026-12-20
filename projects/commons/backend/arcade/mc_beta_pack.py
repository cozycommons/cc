"""Generate zero-binary Prism Launcher instance packs for Cozy Beta Minecraft.

Produces a tiny (~4 KB) MultiMC/Prism instance `.zip` containing only open-source
JSON component metadata (Babric b1.7.3 + LWJGL 2.9.4+legacyfabric.17 for Windows and
Apple Silicon Mac + pinned Modrinth QoL mods verified by SHA-1) plus a pre-filled
`.minecraft/servers.dat` pointing at the Cozy Commons server.

Presets:
# - `qol` (default): MojangFix StationAPI Edition (official capes, modern skins,
#   direct Mojang auth, saved server list) + HowManyItems (recipe book) + FOV Slider +
#   InventoryTweaks (sort & drag-craft) + Entity Culling (FPS) + Zume (zoom) +
#   My Movement Fix (no stuck walking keys) + EnviroSoundBeta (cave reverb & acoustic
#   muffling), backed by StationAPI + Glass Config API.
# - `shaders`: Everything in `qol` + Macula 1.1 GLSL shaders + 3 switchable original
#   GLSL 120 shader packs (`CozyGoldenHour.zip`, `CozyClassicShadows.zip`, `CozyVanillaPlus.zip`).
# - `minimal`: Babric b1.7.3 + MojangFix 0.5.3 only (purest Beta 1.7.3 baseline).

Zero Mojang JARs, client binaries, or copyrighted game assets are bundled.
"""
from __future__ import annotations

import io
import json
import struct
import zipfile
from typing import Any, Literal

PackPreset = Literal["qol", "shaders", "minimal"]

PACK_VERSION = "2"
PACK_FILENAME_QOL = "cozy-beta-1.7.3-qol-prism.zip"
PACK_FILENAME_SHADERS = "cozy-beta-1.7.3-shaders-prism.zip"
PACK_FILENAME_MINIMAL = "cozy-beta-1.7.3-minimal-prism.zip"
INSTANCE_NAME = "Cozy Commons Beta 1.7.3"
SHADER_PACK_FILENAME = "CozyGoldenHour.zip"
SHADER_PACK_SHADOWS = "CozyClassicShadows.zip"
SHADER_PACK_VANILLA_PLUS = "CozyVanillaPlus.zip"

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
    {
        "uid": "cozy.envirosound",
        "name": "EnviroSoundBeta (Cave Reverb & Acoustics)",
        "coord": "net.alkalus:envirosound:0.2",
        "version": "0.2",
        "url": "https://cdn.modrinth.com/data/MyeXdZ7Y/versions/bnOc6KRn/EnviroSound-0.2.jar",
        "sha1": "36fd32dac87ecbae8541f4de870f81facf6b6bc1",
        "size": 70110,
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

MACULA_MOD_SPEC: dict[str, Any] = {
    "uid": "cozy.macula",
    "name": "Macula (Beta 1.7.3 GLSL Shaders)",
    "coord": "net.mine_diver:macula:1.1",
    "version": "1.1",
    "url": "https://cdn.modrinth.com/data/3PB429lb/versions/PQXdphNq/Macula-1.1.jar",
    "sha1": "326d1f679c2b7e95040ef73495eb4a52f29b51c2",
    "size": 58221,
}

# Original GLSL 120 shader pack ("Cozy Golden Hour") tailored for Macula 1.1 on Windows & macOS.
COZY_SHADERS: dict[str, str] = {
    "gbuffers_basic.vsh": """#version 120
varying vec4 color;
varying float fogFragCoord;
void main() {
    gl_Position = ftransform();
    color = gl_Color;
    fogFragCoord = length((gl_ModelViewMatrix * gl_Vertex).xyz);
}
""",
    "gbuffers_basic.fsh": """#version 120
uniform int fogMode;
varying vec4 color;
varying float fogFragCoord;
void main() {
    vec4 outColor = color;
    if (fogMode == 9729) {
        float fog = clamp((gl_Fog.end - fogFragCoord) * gl_Fog.scale, 0.0, 1.0);
        outColor.rgb = mix(gl_Fog.color.rgb, outColor.rgb, fog);
    } else if (fogMode == 2048) {
        float fog = clamp(exp(-fogFragCoord * gl_Fog.density), 0.0, 1.0);
        outColor.rgb = mix(gl_Fog.color.rgb, outColor.rgb, fog);
    }
    gl_FragData[0] = outColor;
    gl_FragData[1] = vec4(gl_FragCoord.z, 0.0, 0.0, 1.0);
    gl_FragData[2] = vec4(0.5, 1.0, 0.5, 1.0);
}
""",
    "gbuffers_textured.vsh": """#version 120
varying vec4 color;
varying vec4 texcoord;
varying float fogFragCoord;
void main() {
    gl_Position = ftransform();
    color = gl_Color;
    texcoord = gl_MultiTexCoord0;
    fogFragCoord = length((gl_ModelViewMatrix * gl_Vertex).xyz);
}
""",
    "gbuffers_textured.fsh": """#version 120
uniform sampler2D texture;
uniform int fogMode;
varying vec4 color;
varying vec4 texcoord;
varying float fogFragCoord;
void main() {
    vec4 outColor = texture2D(texture, texcoord.st) * color;
    if (outColor.a < 0.1) discard;
    if (fogMode == 9729) {
        float fog = clamp((gl_Fog.end - fogFragCoord) * gl_Fog.scale, 0.0, 1.0);
        outColor.rgb = mix(gl_Fog.color.rgb, outColor.rgb, fog);
    } else if (fogMode == 2048) {
        float fog = clamp(exp(-fogFragCoord * gl_Fog.density), 0.0, 1.0);
        outColor.rgb = mix(gl_Fog.color.rgb, outColor.rgb, fog);
    }
    gl_FragData[0] = outColor;
    gl_FragData[1] = vec4(gl_FragCoord.z, 0.0, 0.0, 1.0);
    gl_FragData[2] = vec4(0.5, 1.0, 0.5, 1.0);
}
""",
    "gbuffers_terrain.vsh": """#version 120
attribute vec4 mc_Entity;
uniform int worldTime;
uniform vec3 cameraPosition;
varying vec4 color;
varying vec4 texcoord;
varying vec3 normal;
varying float fogFragCoord;
void main() {
    vec4 pos = gl_Vertex;
    int id = int(mc_Entity.x + 0.5);
    float t = float(worldTime) * 0.09;
    // Gently wave leaves (18), tall grass (31), flowers (37/38), wheat (59), saplings (6)
    if (id == 18 || id == 31 || id == 37 || id == 38 || id == 59 || id == 6) {
        vec3 wp = pos.xyz + cameraPosition;
        float amp = (id == 18) ? 0.032 : 0.055;
        pos.x += sin(t + wp.x * 1.3 + wp.z * 0.9 + wp.y * 0.7) * amp;
        pos.z += cos(t * 0.85 + wp.z * 1.4 + wp.x * 0.6) * amp * 0.75;
    }
    vec4 viewPos = gl_ModelViewMatrix * pos;
    gl_Position = gl_ProjectionMatrix * viewPos;
    color = gl_Color;
    texcoord = gl_MultiTexCoord0;
    normal = normalize(gl_NormalMatrix * gl_Normal);
    fogFragCoord = length(viewPos.xyz);
}
""",
    "gbuffers_terrain.fsh": """#version 120
uniform sampler2D texture;
uniform vec3 sunPosition;
uniform int fogMode;
varying vec4 color;
varying vec4 texcoord;
varying vec3 normal;
varying float fogFragCoord;
void main() {
    vec4 albedo = texture2D(texture, texcoord.st);
    if (albedo.a < 0.1) discard;
    vec3 sunDir = normalize(sunPosition);
    float sunLift = 0.93 + 0.12 * max(dot(normalize(normal), sunDir), 0.0);
    vec4 outColor = vec4(albedo.rgb * color.rgb * sunLift, albedo.a * color.a);
    if (fogMode == 9729) {
        float fog = clamp((gl_Fog.end - fogFragCoord) * gl_Fog.scale, 0.0, 1.0);
        outColor.rgb = mix(gl_Fog.color.rgb, outColor.rgb, fog);
    } else if (fogMode == 2048) {
        float fog = clamp(exp(-fogFragCoord * gl_Fog.density), 0.0, 1.0);
        outColor.rgb = mix(gl_Fog.color.rgb, outColor.rgb, fog);
    }
    gl_FragData[0] = outColor;
    gl_FragData[1] = vec4(gl_FragCoord.z, 0.0, 0.0, 1.0);
    gl_FragData[2] = vec4(normalize(normal) * 0.5 + 0.5, 1.0);
}
""",
    "gbuffers_water.vsh": """#version 120
uniform int worldTime;
uniform vec3 cameraPosition;
varying vec4 color;
varying vec4 texcoord;
varying vec3 viewPos;
varying vec3 worldPos;
varying float fogFragCoord;
void main() {
    vec4 pos = gl_Vertex;
    vec3 wp = pos.xyz + cameraPosition;
    float t = float(worldTime) * 0.11;
    pos.y += sin(t + wp.x * 1.7 + wp.z * 1.1) * 0.032 + cos(t * 0.7 + wp.z * 2.1) * 0.02;
    vec4 vp = gl_ModelViewMatrix * pos;
    gl_Position = gl_ProjectionMatrix * vp;
    color = gl_Color;
    texcoord = gl_MultiTexCoord0;
    viewPos = vp.xyz;
    worldPos = wp;
    fogFragCoord = length(vp.xyz);
}
""",
    "gbuffers_water.fsh": """#version 120
uniform sampler2D texture;
uniform vec3 sunPosition;
uniform int worldTime;
uniform int fogMode;
varying vec4 color;
varying vec4 texcoord;
varying vec3 viewPos;
varying vec3 worldPos;
varying float fogFragCoord;
void main() {
    vec4 tex = texture2D(texture, texcoord.st);
    float t = float(worldTime) * 0.12;
    float wave = sin(worldPos.x * 2.4 + t) * cos(worldPos.z * 2.1 - t * 0.8);
    vec3 n = normalize(vec3(wave * 0.09, 1.0, -wave * 0.07));
    vec3 v = normalize(-viewPos);
    vec3 l = normalize(sunPosition);
    float spec = pow(max(dot(reflect(-l, n), v), 0.0), 28.0) * 0.35;
    vec3 waterRgb = mix(tex.rgb * color.rgb, vec3(0.16, 0.48, 0.62), 0.22) + vec3(1.0, 0.95, 0.84) * spec;
    vec4 outColor = vec4(waterRgb, clamp(tex.a * color.a * 0.86, 0.55, 0.92));
    if (fogMode == 9729) {
        float fog = clamp((gl_Fog.end - fogFragCoord) * gl_Fog.scale, 0.0, 1.0);
        outColor.rgb = mix(gl_Fog.color.rgb, outColor.rgb, fog);
    } else if (fogMode == 2048) {
        float fog = clamp(exp(-fogFragCoord * gl_Fog.density), 0.0, 1.0);
        outColor.rgb = mix(gl_Fog.color.rgb, outColor.rgb, fog);
    }
    gl_FragData[0] = outColor;
    gl_FragData[1] = vec4(gl_FragCoord.z, 0.0, 0.0, 1.0);
    gl_FragData[2] = vec4(0.5, 1.0, 0.5, 1.0);
}
""",
    "composite.vsh": """#version 120
varying vec4 texcoord;
void main() {
    gl_Position = ftransform();
    texcoord = gl_MultiTexCoord0;
}
""",
    "composite.fsh": """#version 120
uniform sampler2D gcolor;
uniform int worldTime;
uniform float rainStrength;
varying vec4 texcoord;
void main() {
    vec3 c = texture2D(gcolor, texcoord.st).rgb;
    float dayAngle = float(worldTime) / 24000.0;
    // Golden hour peaks near sunrise (~23000-1200) and sunset (~11500-13500)
    float sunset = exp(-pow((dayAngle - 0.52) * 14.0, 2.0));
    float sunrise = exp(-pow((dayAngle - 0.97) * 14.0, 2.0)) + exp(-pow((dayAngle - 0.03) * 14.0, 2.0));
    float golden = clamp(sunset + sunrise, 0.0, 1.0) * (1.0 - rainStrength * 0.7);
    float night = smoothstep(0.54, 0.62, dayAngle) * (1.0 - smoothstep(0.90, 0.98, dayAngle));

    vec3 warmTint = vec3(1.10, 1.01, 0.88);
    vec3 nightTint = vec3(0.88, 0.93, 1.08);
    c *= mix(vec3(1.0), warmTint, golden * 0.75);
    c *= mix(vec3(1.0), nightTint, night * 0.35);

    // Subtle saturation boost to keep classic Beta grass lush
    float luma = dot(c, vec3(0.299, 0.587, 0.114));
    c = mix(vec3(luma), c, 1.12 - rainStrength * 0.12);
    gl_FragData[0] = vec4(c, 1.0);
}
""",
    "final.vsh": """#version 120
varying vec4 texcoord;
void main() {
    gl_Position = ftransform();
    texcoord = gl_MultiTexCoord0;
}
""",
    "final.fsh": """#version 120
uniform sampler2D gcolor;
uniform float viewWidth;
uniform float viewHeight;
varying vec4 texcoord;
void main() {
    vec2 uv = texcoord.st;
    vec3 c = texture2D(gcolor, uv).rgb;

    // Lightweight 4-tap warm bloom on bright torches/sunlight
    vec2 px = vec2(2.0 / max(viewWidth, 1.0), 2.0 / max(viewHeight, 1.0));
    vec3 blur = (
        texture2D(gcolor, uv + vec2(px.x, px.y)).rgb +
        texture2D(gcolor, uv + vec2(-px.x, px.y)).rgb +
        texture2D(gcolor, uv + vec2(px.x, -px.y)).rgb +
        texture2D(gcolor, uv + vec2(-px.x, -px.y)).rgb
    ) * 0.25;
    float bright = smoothstep(0.72, 1.15, max(blur.r, max(blur.g, blur.b)));
    c += blur * bright * 0.24;

    // Gentle filmic highlight rolloff + subtle cozy vignette
    c = c / (vec3(1.0) + c * 0.16);
    vec2 centered = uv - 0.5;
    float vig = 1.0 - dot(centered, centered) * 0.26;
    gl_FragColor = vec4(clamp(c * vig, 0.0, 1.0), 1.0);
}
""",
}

# OG SEUS-inspired GLSL 120 shader pack ("Cozy Classic Shadows") using Macula's native shadowmap.
COZY_CLASSIC_SHADOWS_SHADERS: dict[str, str] = {
    **COZY_SHADERS,
    "composite.fsh": """#version 120
/* SHADOWRES:2048 */
/* SHADOWHPL:64.0 */
uniform sampler2D gcolor;
uniform sampler2D gdepth;
uniform sampler2D gnormal;
uniform sampler2D shadow;
uniform mat4 gbufferProjectionInverse;
uniform mat4 gbufferModelViewInverse;
uniform mat4 shadowModelView;
uniform mat4 shadowProjection;
uniform vec3 sunPosition;
uniform int worldTime;
uniform float rainStrength;
varying vec4 texcoord;
void main() {
    vec2 uv = texcoord.st;
    vec3 c = texture2D(gcolor, uv).rgb;
    float depth = texture2D(gdepth, uv).r;

    float dayAngle = float(worldTime) / 24000.0;
    float dayMask = smoothstep(0.0, 0.04, dayAngle) * (1.0 - smoothstep(0.49, 0.55, dayAngle));
    float shadowWeight = dayMask * (1.0 - rainStrength * 0.85);

    if (depth < 0.9995 && shadowWeight > 0.01) {
        vec4 clipPos = vec4(uv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
        vec4 viewPos = gbufferProjectionInverse * clipPos;
        viewPos /= viewPos.w;
        vec4 worldPos = gbufferModelViewInverse * viewPos;
        vec4 shadowPos = shadowProjection * (shadowModelView * worldPos);
        vec3 sc = (shadowPos.xyz / shadowPos.w) * 0.5 + 0.5;

        float edge = max(abs(sc.x - 0.5), abs(sc.y - 0.5));
        float inRange = (1.0 - smoothstep(0.42, 0.49, edge)) * step(0.0, sc.z) * step(sc.z, 0.999);
        if (inRange > 0.01) {
            vec3 n = normalize(texture2D(gnormal, uv).xyz * 2.0 - 1.0);
            float ndotl = max(dot(n, normalize(sunPosition)), 0.0);
            float bias = 0.0012 + 0.0022 * (1.0 - ndotl);
            float px = 1.0 / 2048.0;
            float lit = 0.0;
            lit += (sc.z - bias <= texture2D(shadow, sc.xy + vec2(px, px)).r) ? 1.0 : 0.0;
            lit += (sc.z - bias <= texture2D(shadow, sc.xy + vec2(-px, px)).r) ? 1.0 : 0.0;
            lit += (sc.z - bias <= texture2D(shadow, sc.xy + vec2(px, -px)).r) ? 1.0 : 0.0;
            lit += (sc.z - bias <= texture2D(shadow, sc.xy + vec2(-px, -px)).r) ? 1.0 : 0.0;
            lit *= 0.25;

            float shade = mix(1.0, lit, inRange * shadowWeight);
            vec3 sunLight = vec3(1.12, 1.07, 0.98);
            vec3 skyShade = vec3(0.76, 0.84, 0.98);
            c *= mix(skyShade, sunLight, shade);
        }
    }

    float luma = dot(c, vec3(0.299, 0.587, 0.114));
    c = mix(vec3(luma), c, 1.15 - rainStrength * 0.14);
    gl_FragData[0] = vec4(c, 1.0);
}
""",
    "final.fsh": """#version 120
uniform sampler2D gcolor;
uniform float viewWidth;
uniform float viewHeight;
varying vec4 texcoord;
void main() {
    vec2 uv = texcoord.st;
    vec3 c = texture2D(gcolor, uv).rgb;
    vec2 px = vec2(1.5 / max(viewWidth, 1.0), 1.5 / max(viewHeight, 1.0));
    vec3 blur = (
        texture2D(gcolor, uv + vec2(px.x, px.y)).rgb +
        texture2D(gcolor, uv + vec2(-px.x, px.y)).rgb +
        texture2D(gcolor, uv + vec2(px.x, -px.y)).rgb +
        texture2D(gcolor, uv + vec2(-px.x, -px.y)).rgb
    ) * 0.25;
    float bright = smoothstep(0.76, 1.18, max(blur.r, max(blur.g, blur.b)));
    c += blur * bright * 0.20;
    c = c / (vec3(1.0) + c * 0.12);
    gl_FragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
}
""",
}

# Lightweight high-FPS crisp Beta+ shader pack ("Cozy Vanilla Plus") for laptops & integrated GPUs.
COZY_VANILLA_PLUS_SHADERS: dict[str, str] = {
    **COZY_SHADERS,
    "composite.fsh": """#version 120
uniform sampler2D gcolor;
varying vec4 texcoord;
void main() {
    vec3 c = texture2D(gcolor, texcoord.st).rgb;
    float luma = dot(c, vec3(0.299, 0.587, 0.114));
    c = mix(vec3(luma), c, 1.06);
    gl_FragData[0] = vec4(c, 1.0);
}
""",
    "final.fsh": """#version 120
uniform sampler2D gcolor;
varying vec4 texcoord;
void main() {
    vec3 c = texture2D(gcolor, texcoord.st).rgb;
    float hi = smoothstep(0.84, 1.15, max(c.r, max(c.g, c.b)));
    c += c * hi * 0.08;
    gl_FragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
}
""",
}

SHADER_PACK_PROFILES: list[tuple[str, dict[str, str]]] = [
    (SHADER_PACK_FILENAME, COZY_SHADERS),
    (SHADER_PACK_SHADOWS, COZY_CLASSIC_SHADOWS_SHADERS),
    (SHADER_PACK_VANILLA_PLUS, COZY_VANILLA_PLUS_SHADERS),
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


def build_cozy_shaderpack_zip(shaders: dict[str, str] | None = None) -> bytes:
    """Build an original GLSL 120 shader pack zip for Macula 1.1."""
    files = shaders if shaders is not None else COZY_SHADERS
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for filename, source in files.items():
            info = zipfile.ZipInfo(filename, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            zf.writestr(info, source.encode("utf-8"))
    return buf.getvalue()


def pack_filename(preset: PackPreset = "qol") -> str:
    if preset == "minimal":
        return PACK_FILENAME_MINIMAL
    if preset == "shaders":
        return PACK_FILENAME_SHADERS
    return PACK_FILENAME_QOL


def build_prism_pack_zip(
    server_address: str,
    *,
    preset: PackPreset = "qol",
    server_name: str = INSTANCE_NAME,
) -> bytes:
    """Return a deterministic Prism Launcher instance `.zip` ready to import via URL or drag-and-drop."""
    if preset == "minimal":
        mods = MINIMAL_MOD_SPECS
        instance_name = f"{server_name} (Minimal)"
    elif preset == "shaders":
        mods = [*QOL_MOD_SPECS, MACULA_MOD_SPEC]
        instance_name = f"{server_name} (Shaders)"
    else:
        mods = QOL_MOD_SPECS
        instance_name = server_name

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
    if preset == "shaders":
        for sp_name, sp_files in SHADER_PACK_PROFILES:
            entries.append((f".minecraft/shaderpacks/{sp_name}", build_cozy_shaderpack_zip(sp_files)))
        entries.append((
            ".minecraft/config/macula/shaders.properties",
            f"shaderPack={SHADER_PACK_FILENAME}\nshadowResMul=1.0\n".encode("utf-8"),
        ))

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for arcname, payload in entries:
            info = zipfile.ZipInfo(arcname, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            zf.writestr(info, payload)
    return buf.getvalue()
