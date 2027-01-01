import { createGroundProbe } from "./replay-ground.js";
import { disposeObjects } from "./replay-resources.js";
import { coachFetch } from "./coachBridge.js";
import * as THREE from "three";

export function createMap({ scene, renderer, sun, full, small, light, enableAO, cutaway, invalidate, W, EYE, $ }) {
  const ground = createGroundProbe();
  let walls = [];
  let mapGroup = null, mapName = null, callouts = [], floorAt = () => null, mapCenter = new THREE.Vector3();
  let realGeometry = false;
  let mapDetails = Promise.resolve();
  let mapMinimap = null;
  let playBounds = null;
  let disposed = false;
  let detailAbort = null;

  const MAP_SKIES = {
    abyss: { top: 0x1e2c44, mid: 0x3b4f6e, horizon: 0x74859c, ground: 0x262e3a, sun: 0xfff0d8, skyCol: 0xbfd4f5, groundCol: 0x5c687a, fog: 0x4b5c74, sunI: 2.0, skyI: 1.95 },
    bind: { top: 0x3f78b8, mid: 0x99bcd9, horizon: 0xebd7b8, ground: 0x6b5c4d, sun: 0xfff0cf, skyCol: 0xd9e8ff, groundCol: 0x6e6255, fog: 0xc2b8a8, sunI: 2.35, skyI: 1.75 },
    lotus: { top: 0x366996, mid: 0x8cb3c4, horizon: 0xe6d4bc, ground: 0x525d58, sun: 0xfff1d4, skyCol: 0xd2e5f5, groundCol: 0x5d675f, fog: 0xb2bdb8, sunI: 2.2, skyI: 1.85 },
    summit: { top: 0x2f68b0, mid: 0x7faed6, horizon: 0xd9e4ee, ground: 0x4c5866, sun: 0xfff6e5, skyCol: 0xd2e4ff, groundCol: 0x5c6776, fog: 0xa6b9cc, sunI: 2.25, skyI: 1.85 },
    corrode: { top: 0x385e82, mid: 0x82a3b8, horizon: 0xd6d4ca, ground: 0x4b535c, sun: 0xfff2dc, skyCol: 0xcfe0f0, groundCol: 0x5c636d, fog: 0x9faab5, sunI: 2.15, skyI: 1.85 },
  };

  function createSkyDome(preset) {
    const skyEye = new THREE.Vector3();
    const geo = new THREE.SphereGeometry(900, 24, 16);
    const mat = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      depthTest: false,
      fog: false,
      uniforms: {
        uTop: { value: new THREE.Color(preset?.top ?? 0x3a73b8) },
        uMid: { value: new THREE.Color(preset?.mid ?? 0x88b3d6) },
        uHorizon: { value: new THREE.Color(preset?.horizon ?? 0xdcd3c6) },
        uGround: { value: new THREE.Color(preset?.ground ?? 0x525d6c) },
      },
      vertexShader: `
        varying vec3 vDir;
        void main() {
          vDir = normalize(position);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform vec3 uTop;
        uniform vec3 uMid;
        uniform vec3 uHorizon;
        uniform vec3 uGround;
        varying vec3 vDir;
        void main() {
          float h = clamp(vDir.y, -1.0, 1.0);
          vec3 col;
          if (h >= 0.0) {
            vec3 lower = mix(uHorizon, uMid, smoothstep(0.0, 0.28, h));
            col = mix(lower, uTop, smoothstep(0.18, 0.85, h));
          } else {
            col = mix(uHorizon, uGround, smoothstep(0.0, 0.35, -h));
          }
          gl_FragColor = vec4(col, 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.renderOrder = -2;
    mesh.frustumCulled = false;
    mesh.onBeforeRender = (_renderer, _scene, cam) => {
      mesh.matrixWorld.setPosition(cam.getWorldPosition(skyEye));
    };
    return mesh;
  }

  function clearMap() {
    ground.clear();
    walls = [];
    full.skyDome = null;
    full.fog = null;
    if (!mapGroup) return;
    disposeObjects([mapGroup]);
    mapGroup = null;
  }

  // Middle of played space and callout label positions, from the minimap transform and replay floors.
  function placeCallouts(M) {
    const mm = M.minimap;
    const heights = M.floors.map((f) => f[2] + EYE * 100).sort((a, b) => a - b);
    const middle = heights[Math.floor(heights.length / 2)] || 0;
    mapCenter.copy(W((0.5 - mm.ya) / mm.ym, (0.5 - mm.xa) / mm.xm, middle));
    callouts = M.callouts.map((c) => ({ name: c.name, at: W((c.v - mm.ya) / mm.ym, (c.u - mm.xa) / mm.xm, middle + 250) }));
  }

  const ABOUT_FLOORS = $("about-map").textContent;
  const DOOR = 0xf08a24;  // doors and other pieces the game moves during a round
  const ABOUT_SCENE = "The map is drawn from your installed private 3D map pack, with map textures. Doors are orange and stay where the map starts them, because the replay does not record when they open or close.";

  // The game's static levels as Biden's extractor writes them (geometry/Extractor/Program.cs, Scene):
  // each mesh once plus instance matrices, in two tiers (structure near the play area first, then the
  // rest), then small base-colour textures. Each tier is drawn as soon as it arrives.
  async function buildScene(name, M) {
    detailAbort?.abort();
    const abort = detailAbort = new AbortController();
    const base = `/api/maps3d/${encodeURIComponent(name)}`;
    const get = async (part) => {
      const r = await coachFetch(`${base}/${part}`, { signal: abort.signal });
      if (!r.ok) throw new Error(`${part}: ${r.status}`);
      return r;
    };
    const t0 = performance.now();
    $("msg").textContent = "Loading the map…";
    const S = await (await get("scene.json.gz")).json();
    if (disposed || abort.signal.aborted) return;
    clearMap();
    mapGroup = new THREE.Group();
    scene.add(mapGroup);
    placeCallouts(M);
    realGeometry = true;
    mapName = name;
    $("about-map").textContent = ABOUT_SCENE;

    const srgb = (c) => new THREE.Color().setRGB(c[0] / 255, c[1] / 255, c[2] / 255, THREE.SRGBColorSpace);
    const materials = S.materials.map((m) => cutaway(new THREE.MeshLambertMaterial({
      name: m.name, color: srgb(m.color), side: THREE.DoubleSide,
      transparent: m.blend === "translucent", opacity: m.blend === "translucent" ? 0.3 : 1,
      depthWrite: m.blend !== "translucent",
    })));
    const doorMaterial = cutaway(new THREE.MeshLambertMaterial({ color: DOOR, side: THREE.DoubleSide }));
    const fallback = cutaway(new THREE.MeshLambertMaterial({ color: 0x8a8f99, side: THREE.DoubleSide }));
    // Unreal world cm, z up, to the viewer frame (the same mirror as W()).
    const toView = new THREE.Matrix4().set(0.01, 0, 0, 0, 0, 0, 0.01, 0, 0, 0.01, 0, 0, 0, 0, 0, 1);
    const doors = new Map();  // actor -> Box3, for labels

    function geometryOf(m, buf, reflectX) {
      let o = m.off;
      const q = new Uint16Array(buf, o, m.verts * 3); o += Math.ceil(m.verts * 6 / 4) * 4;
      const t = new Uint16Array(buf, o, m.verts * 2); o += m.verts * 4;
      const index = m.wide ? new Uint32Array(buf, o, m.indices) : new Uint16Array(buf, o, m.indices);
      const pos = new Float32Array(m.verts * 3), uv = new Float32Array(m.verts * 2);
      for (let i = 0; i < pos.length; i++) { const k = i % 3; pos[i] = m.lo[k] + q[i] / 65535 * (m.hi[k] - m.lo[k]); }
      for (let i = 0; i < uv.length; i++) { const k = i & 1; uv[i] = m.uvlo[k] + t[i] / 65535 * (m.uvhi[k] - m.uvlo[k]); }
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
      g.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
      // Unreal winds inward. Reflecting local X already reverses winding, so
      // reverse the indices only on the unreflected copy before computing normals.
      if (reflectX) for (let i = 0; i < pos.length; i += 3) pos[i] = -pos[i];
      const tri = index.slice();
      if (!reflectX) for (let i = 0; i < tri.length; i += 3) { const b = tri[i + 1]; tri[i + 1] = tri[i + 2]; tri[i + 2] = b; }
      g.setIndex(new THREE.BufferAttribute(tri, 1));
      g.computeVertexNormals();
      for (const [first, count, slot] of m.sections) g.addGroup(first, count, slot);
      return g;
    }

    async function tier(n) {
      const buf = await (await get(`scene${n}.bin.gz`)).arrayBuffer();
      if (disposed || abort.signal.aborted) return;
      const geometries = new Map();
      const reflect = new THREE.Matrix4().makeScale(-1, 1, 1);
      const raw = new THREE.Matrix4(), box = new THREE.Box3();
      for (const g of S.groups) {
        if (g.tier !== n) continue;
        const slots = Math.max(g.mats.length, ...S.meshes[g.mesh].sections.map((s) => s[2] + 1));
        const mats = Array.from({ length: slots }, (_, s) => g.actor ? doorMaterial : (materials[g.mats[s]] ?? fallback));
        // Three cannot flip the front face per instance. Split mixed groups
        // and move any reflection into the vertices, preserving world positions.
        const batches = [[], []];
        const f = new Float32Array(buf, g.off, g.n * 12);
        function addInstance(a) {
          raw.set(a[0], a[1], a[2], a[3], a[4], a[5], a[6], a[7], a[8], a[9], a[10], a[11], 0, 0, 0, 1);
          raw.premultiply(toView);
          const mirrored = raw.determinant() < 0;
          if (mirrored) raw.multiply(reflect);
          batches[Number(mirrored)].push(raw.clone());
        }
        for (let i = 0; i < g.n; i++) addInstance(f.subarray(i * 12, i * 12 + 12));
        // Recovered placements share the original mesh, textures and draw call.
        for (const part of M.cover || []) {
          if (part.kind === "instance" && part.mesh === S.meshes[g.mesh].name) addInstance(part.matrix);
        }
        for (const [sign, matrices] of batches.entries()) {
          if (!matrices.length) continue;
          const key = g.mesh * 2 + sign;
          if (!geometries.has(key)) geometries.set(key, geometryOf(S.meshes[g.mesh], buf, sign === 1));
          const mesh = new THREE.InstancedMesh(geometries.get(key), mats, matrices.length);
          mesh.name = S.meshes[g.mesh].name;
          matrices.forEach((matrix, i) => mesh.setMatrixAt(i, matrix));
          mesh.computeBoundingSphere();
          // Backdrop scenery (mountain cards, the ocean, vista cliffs) is painted for the far view in game, and
          // *_For_Volumes shapes fill invisible player-clip volumes;
          // from the replay camera both read as huge flat grey walls, so they are not drawn.
          if (!g.actor && (/Vista|MountainCard|_For_Volumes/i.test(mesh.name) || !playBox.intersectsSphere(mesh.boundingSphere))) continue;
          // Far scenery would only blur the shadow map, so only pieces around the play area cast shadows.
          mesh.castShadow = !mats.some((m) => m.transparent) && playBox.intersectsSphere(mesh.boundingSphere);
          mesh.receiveShadow = true;
          mapGroup.add(mesh);
          if (mesh.castShadow) walls.push(mesh);  // camera blockers: anything solid that is drawn
          if (g.actor) {
            mesh.computeBoundingBox();
            doors.set(g.actor, (doors.get(g.actor) || new THREE.Box3()).union(box.copy(mesh.boundingBox)));
          }
        }
      }
      ground.indexWalls(walls);
      renderer.shadowMap.needsUpdate = true;
    }

    // Sun over the play area. The map doesn't move, so its shadows are drawn once per tier, not every frame.
    const play = S.play || [-5000, -5000, -1000, 5000, 5000, 1000];
    const lo = W(play[0], play[1], play[2]), hi = W(play[3], play[4], play[5]);
    const playBox = new THREE.Box3().setFromPoints([lo, hi]);
    playBounds = playBox;
    const centre = lo.clone().add(hi).multiplyScalar(0.5), reach = lo.distanceTo(hi) / 2;
    if (!M.floors.length) mapCenter.copy(centre);
    const preset = MAP_SKIES[String(name || "").trim().toLowerCase()] || null;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.12;
    const skyDome = createSkyDome(preset);
    mapGroup.add(skyDome);
    // Soft indoor fill light prevents shadowed rooms & corridors (especially Abyss) from crushing to pitch black.
    const indoorFill = new THREE.AmbientLight(0xdce6f2, 0.42);
    mapGroup.add(indoorFill);
    Object.assign(full, {
      sun: preset?.sunI ?? 2.25,
      sky: preset?.skyI ?? 1.85,
      back: preset?.fog ?? 0x9fb4c8,
      sunColor: preset?.sun ?? 0xfff3dc,
      skyColor: preset?.skyCol ?? 0xc9deff,
      groundColor: preset?.groundCol ?? 0x5a6575,
      fog: new THREE.FogExp2(preset?.fog ?? 0x9fb4c8, 0.0036),
      skyDome,
    });
    light();
    sun.target.position.copy(centre);
    sun.position.copy(centre).add(new THREE.Vector3(0.45, 1, 0.3).normalize().multiplyScalar(reach * 1.5));
    sun.castShadow = true;
    sun.shadow.intensity = 0.65;
    Object.assign(sun.shadow.camera, { left: -reach, right: reach, top: reach, bottom: -reach, near: 1, far: reach * 4 });
    sun.shadow.camera.updateProjectionMatrix();
    sun.shadow.mapSize.set(small ? 1024 : 2048, small ? 1024 : 2048);
    sun.shadow.bias = -0.0004;
    sun.shadow.normalBias = 0.03;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    renderer.shadowMap.autoUpdate = false;
    await enableAO();
    if (disposed || abort.signal.aborted) return;

    // These local collision triangles restore missing cover. Only their
    // shape is recorded, so use solid colours rather than a guessed texture.
    for (const part of M.cover || []) {
      if (part.kind === "instance") continue;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute(part.vertices, 3));
      geometry.applyMatrix4(toView);
      geometry.computeVertexNormals();
      const material = cutaway(new THREE.MeshLambertMaterial({
        color: part.kind === "cloth" ? 0xab5350 : 0x996642, side: THREE.DoubleSide,
      }));
      const mesh = new THREE.Mesh(geometry, material);
      mesh.castShadow = mesh.receiveShadow = true;
      mapGroup.add(mesh);
      walls.push(mesh);
    }
    await tier(0);
    if (disposed || abort.signal.aborted) return;
    if (window.kayo3d) window.kayo3d.firstView = Math.round(performance.now() - t0);
    $("msg").textContent = "";
    const thisMapGroup = mapGroup;
    mapDetails = (async () => {
      await tier(1);
      if (disposed || abort.signal.aborted || mapGroup !== thisMapGroup) return;
      for (const box of doors.values()) callouts.push({ name: "Door", at: box.getCenter(new THREE.Vector3()).setY(box.max.y + 0.3) });
      const tex = await (await get("tex.bin")).arrayBuffer();
      if (disposed || abort.signal.aborted || mapGroup !== thisMapGroup) return;
      const aniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());
      const matsByTex = new Map();
      S.materials.forEach((m, i) => {
        if (m.tex < 0) return;
        let list = matsByTex.get(m.tex);
        if (!list) { list = []; matsByTex.set(m.tex, list); }
        list.push(i);
      });
      // Decode and bind textures in small async chunks, yielding a frame between chunks so playback never freezes.
      const CHUNK = 12;
      const nextFrame = () => new Promise((r) => requestAnimationFrame(r));
      for (let start = 0; start < S.textures.length; start += CHUNK) {
        if (disposed || abort.signal.aborted || mapGroup !== thisMapGroup) return;
        const end = Math.min(start + CHUNK, S.textures.length);
        const batch = [];
        for (let idx = start; idx < end; idx++) {
          const t = S.textures[idx];
          batch.push(
            createImageBitmap(new Blob([new Uint8Array(tex, t.off, t.len)], { type: "image/jpeg" })).then((bitmap) => {
              const texture = new THREE.Texture(bitmap);
              Object.assign(texture, { flipY: false, colorSpace: THREE.SRGBColorSpace, wrapS: THREE.RepeatWrapping, wrapT: THREE.RepeatWrapping, anisotropy: aniso });
              texture.needsUpdate = true;
              return { idx, texture };
            })
          );
        }
        const decoded = await Promise.all(batch);
        if (disposed || abort.signal.aborted || mapGroup !== thisMapGroup) {
          for (const { texture } of decoded) {
            if (typeof texture.image?.close === "function") {
              try { texture.image.close(); } catch {}
            }
            texture.dispose();
          }
          return;
        }
        for (const { idx, texture } of decoded) {
          const list = matsByTex.get(idx);
          if (!list) {
            if (typeof texture.image?.close === "function") {
              try { texture.image.close(); } catch {}
            }
            texture.dispose();
            continue;
          }
          for (const mi of list) {
            materials[mi].map = texture;
            materials[mi].color = srgb(S.materials[mi].tint);
            materials[mi].needsUpdate = true;
          }
        }
        if (end < S.textures.length) await nextFrame();
      }
      if (!disposed && window.kayo3d) window.kayo3d.fullView = Math.round(performance.now() - t0);
    })().catch((e) => { if (!disposed && e?.name !== "AbortError") console.warn("Map detail:", e); }).finally(() => { if (!disposed) invalidate(); });
  }


  async function buildRealMap(name, M) {
    const response = await coachFetch(`/api/maps3d/${encodeURIComponent(name)}/mesh`);
    if (!response.ok) throw new Error(`Geometry: ${response.status}`);
    const positions = new Float32Array(await response.arrayBuffer());
    if (disposed) return;
    if (positions.length !== M.mesh.triangles * 9) throw new Error("Geometry size mismatch");
    for (let i = 0; i < positions.length; i += 3) {
      const y = positions[i + 1];
      positions[i] /= 100; positions[i + 1] = positions[i + 2] / 100; positions[i + 2] = y / 100;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.computeVertexNormals();
    clearMap();
    mapGroup = new THREE.Group();
    const mesh = new THREE.Mesh(geometry, cutaway(new THREE.MeshLambertMaterial({ color: 0x667681, side: THREE.DoubleSide })));
    mapGroup.add(mesh);
    walls.push(mesh);
    scene.add(mapGroup);
    ground.indexWalls(walls);
    // Centre the camera on played space, not distant decorative scenery.
    placeCallouts(M);
    realGeometry = true;
    mapName = name;
    $("about-map").textContent = "The map is drawn from your installed private 3D map pack, in one color. Doors and other moving objects are left out.";
    $("msg").textContent = "";
  }

  async function minimapAlpha(mm) {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.src = mm.image;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    const g = c.getContext("2d", { willReadFrequently: true });
    g.drawImage(img, 0, 0);
    const px = g.getImageData(0, 0, c.width, c.height).data;
    return (x, y) => {
      const u = y * mm.xm + mm.xa, v = x * mm.ym + mm.ya;
      if (u < 0 || v < 0 || u >= 1 || v >= 1) return 0;
      return px[(Math.floor(v * c.height) * c.width + Math.floor(u * c.width)) * 4 + 3];
    };
  }

  async function buildMap(name) {
    if (mapName === name) return;
    mapDetails = Promise.resolve();
    const M = await (await coachFetch(`/api/maps3d/${encodeURIComponent(name)}`)).json();
    if (disposed) return;
    mapMinimap = M.minimap || null;
    playBounds = null;
    realGeometry = false;
    renderer.toneMapping = THREE.NoToneMapping;
    renderer.toneMappingExposure = 1.0;
    Object.assign(full, {
      sun: 1.4,
      sky: 1.6,
      back: 0x0b0d11,
      sunColor: 0xffffff,
      skyColor: 0xdfe6ff,
      groundColor: 0x30343c,
      fog: null,
      skyDome: null,
    });
    light();
    $("about-map").textContent = ABOUT_FLOORS;
    if (M.mesh) {
      try { await (M.scene ? buildScene(name, M) : buildRealMap(name, M)); return; }
      catch (error) { console.warn("Using movement floors:", error); }
    }
    const S = M.cell;
    let alpha = () => 0;
    try { alpha = await minimapAlpha(M.minimap); } catch { /* no fill without the minimap */ }

    if (disposed) return;
    // Known floors per cell, lowest first.
    const known = new Map();
    for (const [ix, iy, z] of M.floors) {
      const k = ix + "," + iy;
      (known.get(k) || known.set(k, []).get(k)).push(z);
    }
    for (const zs of known.values()) zs.sort((a, b) => a - b);

    // Cells the minimap marks walkable, over the minimap's world bounds.
    const mm = M.minimap;
    const xs = [(0 - mm.ya) / mm.ym, (1 - mm.ya) / mm.ym].sort((a, b) => a - b);
    const ys = [(0 - mm.xa) / mm.xm, (1 - mm.xa) / mm.xm].sort((a, b) => a - b);
    const x0 = Math.floor(xs[0] / S), x1 = Math.ceil(xs[1] / S), y0 = Math.floor(ys[0] / S), y1 = Math.ceil(ys[1] / S);
    const open = new Set();
    for (let ix = x0; ix <= x1; ix++) for (let iy = y0; iy <= y1; iy++)
      if (alpha((ix + 0.5) * S, (iy + 0.5) * S) > 128) open.add(ix + "," + iy);

    // Guessed floors: walkable on the minimap, nobody stood there; take the nearest known
    // floor's height (breadth-first from every known cell at once).
    const guess = new Map();
    let front = [...known.keys()];
    const seen = new Set(front);
    while (front.length) {
      const next = [];
      for (const k of front) {
        const [ix, iy] = k.split(",").map(Number);
        const z = (known.get(k) || [guess.get(k)])[0];
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const n = (ix + dx) + "," + (iy + dy);
          if (seen.has(n) || !open.has(n)) continue;
          seen.add(n); guess.set(n, z); next.push(n);
        }
      }
      front = next;
    }

    const floorsOf = (k) => known.get(k) || (guess.has(k) ? [guess.get(k)] : null);
    floorAt = (x, y) => floorsOf(Math.floor(x / S) + "," + Math.floor(y / S));

    // Walls: cells with no floor next to a floor, as tall as the floors beside them plus 4 m.
    const walls = [];
    const cells = new Set([...known.keys(), ...guess.keys()]);
    const wallSeen = new Set();
    for (const k of cells) {
      const [ix, iy] = k.split(",").map(Number);
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
        const n = (ix + dx) + "," + (iy + dy);
        if (cells.has(n) || wallSeen.has(n)) continue;
        wallSeen.add(n);
        let lo = Infinity, hi = -Infinity;
        for (const [ex, ey] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
          const zs = floorsOf((ix + dx + ex) + "," + (iy + dy + ey));
          if (zs) { lo = Math.min(lo, zs[0]); hi = Math.max(hi, zs[zs.length - 1]); }
        }
        walls.push([ix + dx, iy + dy, lo, hi + 400]);
      }
    }

    // Draw: one slab per floor, reaching down to the lowest floor beside it so ledges and
    // box sides read as solid.
    const slabs = [];
    for (const k of cells) {
      const [ix, iy] = k.split(",").map(Number);
      const zs = floorsOf(k);
      let below = Infinity;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const n = floorsOf((ix + dx) + "," + (iy + dy));
        if (n) below = Math.min(below, n[0]);
      }
      zs.forEach((z, i) => {
        const bottom = i ? zs[i - 1] + 300 : Math.min(z - 20, below);  // an upper floor is a 20 cm deck
        slabs.push([ix, iy, Math.max(bottom, z - (i ? 20 : 1e9)), z, known.has(k)]);
      });
    }
    const zAll = slabs.map((s) => s[3]).sort((a, b) => a - b);
    const zLo = zAll[Math.floor(zAll.length * 0.02)] ?? 0, zHi = zAll[Math.floor(zAll.length * 0.98)] ?? 1;

    clearMap();
    mapGroup = new THREE.Group();
    const box = new THREE.BoxGeometry(1, 1, 1);
    const floorMesh = new THREE.InstancedMesh(box, cutaway(new THREE.MeshLambertMaterial()), slabs.length);
    const m4 = new THREE.Matrix4(), col = new THREE.Color();
    slabs.forEach(([ix, iy, bot, top, isKnown], i) => {
      const h = Math.max(top - bot, 10) / 100;
      m4.makeScale(S / 100, h, S / 100).setPosition((ix + 0.5) * S / 100, top / 100 - h / 2, (iy + 0.5) * S / 100);
      floorMesh.setMatrixAt(i, m4);
      const f = Math.min(Math.max((top - zLo) / Math.max(zHi - zLo, 1), 0), 1);
      col.setHSL(0.6 - 0.5 * f, 0.35, isKnown ? 0.46 : 0.26);
      floorMesh.setColorAt(i, col);
    });
    mapGroup.add(floorMesh);
    const wallMesh = new THREE.InstancedMesh(box, cutaway(new THREE.MeshLambertMaterial({ color: 0x4a505c })), walls.length);
    walls.forEach(([ix, iy, lo, hi], i) => {
      const h = (hi - lo) / 100;
      m4.makeScale(S / 100, h, S / 100).setPosition((ix + 0.5) * S / 100, lo / 100 + h / 2, (iy + 0.5) * S / 100);
      wallMesh.setMatrixAt(i, m4);
    });
    mapGroup.add(wallMesh);
    scene.add(mapGroup);
    new THREE.Box3().setFromObject(floorMesh).getCenter(mapCenter);

    callouts = M.callouts.map((c) => {
      const x = (c.v - mm.ya) / mm.ym, y = (c.u - mm.xa) / mm.xm;
      const zs = floorAt(x, y);
      return { name: c.name, at: W(x, y, (zs ? zs[zs.length - 1] : zLo) + 250) };
    });
    mapName = name;
    $("msg").textContent = M.floors.length ? "" : "No replays of this map yet, so there is no floor to draw.";
  }

  function dispose() {
    disposed = true;
    detailAbort?.abort();
    detailAbort = null;
    clearMap();
    mapName = null;
  }

  return { load: round => buildMap(round.map), dispose, ground, get walls() { return walls; }, get center() { return mapCenter; },
    get callouts() { return callouts; }, get solid() { return realGeometry; }, get details() { return mapDetails; },
    get playBounds() { return playBounds; }, get minimap() { return mapMinimap; } };
}
