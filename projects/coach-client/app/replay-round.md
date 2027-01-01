# Replay viewer round

Save one JSON round to `<TAPE_CLIENT_DATA>\viewer-rounds\<id>.json`
and open `/watch3d?game=cs2&replay=<id>`, or `game=csgo` for a CS:GO round. Use letters, digits, underscores
and hyphens for the file ID. Example with a shot at 0.1 seconds:

```json
{
  "map": "de_mirage", "round": 0, "start": 0, "end": 0.2,
  "players": {"p1": {"name": "Player 1", "team": "T", "me": true}},
  "tracks": {"p1": [[0, 0, 0, 0.9144, 0, 0], [0.2, 0.1, 0, 0.9144, 0, 0]]},
  "shots": [[0.1, "p1", 0, 0, 1.6256, 0, 0, 0, 0, false]]
}
```

Times are seconds on one timeline. Round numbers start at zero. Track rows
are [time, x, y, z, yaw, pitch], sorted by time, with optional crouch amount (0 standing to 1 fully crouched) after pitch. Positions are capsule centres.
For CS2 and CS:GO use metres, +x forward, +y right, +z up. Convert Source feet positions
with (x, -y, z + 36) * 0.0254 for a standing player. Negate Source yaw and
pitch. Positive viewer yaw turns right, positive pitch looks up.

Shot rows are [time, player ID, eye x, eye y, eye z, bullet yaw, bullet pitch,
view yaw, view pitch, hit]. Use null for unavailable view angles. Use true
for a confirmed hit and null when the import lacks damage data. The optional fields
after hit are the weapon name, a confirmed headshot flag and an array of recorded
impacts. Each impact has `at` (world x, y, z in the shot's units), `victim`,
`part`, `damage` and `wall` (penetration). A shot can have several impacts.
Without a recorded impact the tracer shows the shot direction for 30 m.
Optional kills use {t, killer, victim, weapon, callout}.
Optional moments use {round, t, me, enemy, positions, source, sentence};
positions maps the featured player IDs to capsule centres at t. Moments and
shots use the same coordinate system as tracks. Valorant's adapter consumes
the existing world endpoint in centimetres.

CS:GO rounds use the CS2 rules unchanged: the same units, axes, 36 unit capsule
centre, 64 unit standing eye and field of view. The `map` field is the map file
name, such as `de_highrise`.

## Optional CS:GO replay data

Every addition below is optional. Existing six-value tracks and ten-value shots
remain valid. Player IDs are strings, including numeric Steam IDs. All times are
seconds relative to freeze end (negative during pre-roll). Use the same mirrored
metre coordinates and angles as the tracks for every field. Array indices and
browser round numbers start at zero.

```text
tracks[id][]  [t, x, y, z, yaw, pitch, duck, punchYaw?, punchPitch?]
states[id][]  [t, weapon, hp, armor, helmet, scoped, flashDuration,
               place, defuser, defusing, money?, fov?]
shots[]       [t, id, x, y, z, bulletYaw, bulletPitch, viewYaw, viewPitch,
               hit, weapon, headshot, impacts]
damage[]      {t, attacker, victim, weapon, part, damage, armorDamage,
               healthAfter, shotIndex?}
grenades[]    {id, kind, t, end?, thrower?, at: [x, y, z], path?, endSource}
blinds[]      {t, attacker?, victim, seconds}
bomb[]        {t, action, player?, place?, at?, positionSource?}
roundInfo     {demoId, tickRate, ctTeam, tTeam, scoreBefore, scoreAfter,
               winner, reason, endTime, fileName?, bombPlanted?, plantPlace?}
rounds[]      {n, id?, winner?, ctScore?, tScore?, reason?}
moments[]     {round, t, me, enemy?, positions, source, sentence, kind,
               start?, end?, killIndices?}
```

- `tracks[id][i][6]` is duck amount, default 0. Standing and crouched capsule
  centres are 36 and 27 Source units above feet. Add `(28 - 9 * duck) * 0.0254`
  metres to the centre to get the eye (64 or 46 units above feet).
- Optional track indices 7 and 8 carry per-tick aim punch in viewer degrees
  (right and up positive). Negate the Source yaw and pitch from
  `localdata.m_Local.m_aimPunchAngle`. Keep the raw view angles separate.
  On a track with any punch samples, omitted pairs mean zero. When the
  entire track lacks punch, the viewer estimates it from shots and damage.
- State index 10 is money. Index 11 is the optional horizontal 4:3 field of
  view from `m_iFOV`. Zero means normal 90° vision. Keep the recorded zoom
  (for example 40, 15 or 10 for snipers and 45 for AUG or SG 553). Use null for missing money before a known FOV.
  Older rounds use the scoped flag and weapon to estimate zoom.
- Store state changes at their original tick times, independently of pose
  sampling. On every seek take the last row at or before the playhead. Never
  interpolate discrete state or carry it back before the first row.
  `flashDuration` is in seconds. `defuser` means carrying a kit.
- A shot can have several damage rows. Only set `shotIndex` for a known
  association. Omit `impacts` when the demo lacks impact coordinates.
  Keep estimated victim centres out of recorded impact points.
- Grenade `t` is detonation time. `endSource` distinguishes `recorded`,
  `fallback`, `instant` and `unknown` timing. A missing path means no flight
  was recorded. Path samples are `[t, x, y, z]`. Blinds describe each
  victim's interval independently. Bomb `at` is optional. `player_tick`
  and `plant_tick` identify estimates based on a player's position.
- Both scores are `[CT, T]` for this round's sides. Round summaries use
  post-round scores. A moment's `positions` maps player IDs to centres at
  `t`. Its clip may span several kills, indexed into the original `kills`.
- The adapter also preserves supplied `events`, `flashes` and `utility`.
  Utility radii and elevations use the round's own units. The generic flash
  overlay accepts a recorded `pop` as `[t, x, y, z]` without a flight path.

### Source radar

Run `python geometry/source_radar.py de_highrise` with Pillow installed.
Use `--game-dir` to select a different CS:GO installation. The exporter writes
local WebP images (PNG without WebP support) and a map description under
`data/geometry/csgo/radar`. Keep them outside git.

The viewer loads `/api/csgo-radar/<map>` once per round. Its `posX`, `posY`,
`scale` and image `size` map a point to normalized image coordinates.
Each entry in `levels` supplies an image URL and a half-open range
`[minZ, maxZ)` in Source units. Use the followed player's feet altitude.
For example,
Highrise uses `u = (x / 0.0254 + 2503) / 6144` and
`v = (y / 0.0254 + 3101) / 6144`, with level boundaries at 40, 200 and 288
Source units above map zero.
The existing Valorant `minimap` transform is separate.

## Local CS2 geometry

Source 2 Viewer CLI 21.2 exported Mirage from the installed Steam map with
the command below. Set the output directory to `data/geometry/cs2` before
running it. The viewer reads `<map>.glb` from there. Omit materials to keep
textures out of the export. A missing GLB uses the player tracks to place a grid.

```
Source2Viewer-CLI -i steam:730/game/csgo/maps/de_mirage.vpk -f maps/de_mirage/world.vwrld_c --gltf_export_format glb -o de_mirage.glb
```

## Local CS:GO geometry

`geometry/source_bsp.py` reads a compiled map from the installed game and writes
`data/geometry/csgo/<map>.glb`. It needs only Python. It keeps world brushes,
displacements, visible brush entities and static props. It leaves out clip,
nodraw, trigger, skybox, hint and skip faces and zone entities. The miniature 3D skybox
is exported separately as `biden:sky-world/` meshes. `sourceEnvironment`
supplies the sky camera, BSP visibility flags and fog settings. Glass keeps
its texture and blends by the texture's alpha. Glass
whose texture can't be read uses a material named `biden:glass`, which the
viewer draws as a plain pane. Ground painted with a second texture has a
second primitive, `biden:map/<material>#2`, faded by vertex alpha on top of
the first. Every other material is its own primitive named
`biden:map/<material>`, carrying that material's base texture (256 px a side
unless `--texture-px` says otherwise) or, when the texture can't be read, its
average colour. Brush faces also carry the map's baked light: one lightmap
image, referenced as the emissive texture on `TEXCOORD_1`, which the viewer
uses as a light map. Props carry their baked light and tint as vertex colours
(`COLOR_0`). Movable props are drawn where the round starts them. Decals placed in the map (bombsite letters, signs, rugs) are quads on the face under them. The sky is six pictures named `biden:sky/<side>`, which the viewer keeps around the camera. Bump maps
are not exported. A missing GLB falls back to the same grid as CS2.

```
python -I geometry/source_bsp.py "<Steam>/steamapps/common/csgo legacy/csgo/maps/de_highrise.bsp"
```

## Embedded viewer bridge (`?embed=1`)

Other local or tailnet tools (such as Bot Lab `/bots/`) can embed `/watch3d?game=csgo&replay=<id>&embed=1` in an `<iframe>` without duplicating geometry or Three.js assets. Optional query parameters: `t=<sec>`, `tEnd=<sec>`, `follow=<playerIdOrName>`, `eyes=1|0`, `xray=1|0`, `radar=1|0`, `roster=1|0`.

- Inbound `postMessage` from same-origin, loopback, or `*.ts.net`: `{ type: "biden:cmd", cmd: "seek" | "play" | "pause" | "rate" | "follow" | "eyes" | "xray" | "radar" | "ping", ... }`.
- Outbound `postMessage` to `window.parent`: `{ type: "biden:state", ready, t, playing, ended, rate, start, end, follow, eyes, xray, radar, roundId, map, players }` on load/transitions and `{ type: "biden:time", t, playing }` (~20 Hz during active playback, silent while paused).
