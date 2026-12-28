import { ORDER, WORLD_FX } from "./replay-layers.js";
import { createGroundProbe } from "./replay-ground.js";
import { grenadeWindow } from "./replay-events.js";
import { disposeObjects } from "./replay-resources.js";
import { throughSmoke } from "./replay-visibility.js";
import * as THREE from "three";
import { coachFetch, registerBridgeCacheClearer } from "./coachBridge.js";
import { sourceCamera } from "./source-camera.js";

const SKY_WORLD = "biden:sky-world/";

function skyFlags({ root, nodes }, { x, y, z }) {
  // Viewer (x, z, -y) metres back to the Source axes used by the BSP planes.
  while (root >= 0) {
    const [nx, ny, nz, distance, front, back] = nodes[root];
    root = nx * x - ny * z + nz * y >= distance * 0.0254 ? front : back;
  }
  return -1 - root;
}

function sourceSurface(material, fog, detail) {
  if (!fog && !detail) return;
  const compile = material.onBeforeCompile;
  material.onBeforeCompile = (shader, renderer) => {
    compile(shader, renderer);
    let prefix = "";
    if (detail) {
      shader.uniforms.sourceDetailMap = { value: detail.map };
      shader.uniforms.sourceDetailScale = { value: detail.scale };
      shader.uniforms.sourceDetailFactor = { value: detail.factor };
      prefix += "uniform sampler2D sourceDetailMap;\nuniform float sourceDetailScale;\nuniform float sourceDetailFactor;\n";
      shader.fragmentShader = shader.fragmentShader.replace("#include <map_fragment>", `
        #include <map_fragment>
        #ifdef USE_MAP
        vec3 sourceDetailRgb = texture2D(sourceDetailMap, vMapUv * sourceDetailScale).rgb;
        diffuseColor.rgb *= mix(vec3(1.0), sourceDetailRgb * 2.0, sourceDetailFactor);
        #endif
      `);
    }
    if (fog) {
      shader.uniforms.sourceFogDensity = { value: fog.density };
      prefix += "uniform float sourceFogDensity;\n";
      // Blending the capped distance factor in output colour space matches the LDR captures.
      shader.fragmentShader = shader.fragmentShader.replace("#include <fog_fragment>", `
        #ifdef USE_FOG
        float amount = clamp((vFogDepth - fogNear) / (fogFar - fogNear), 0.0, sourceFogDensity);
        gl_FragColor.rgb = mix(gl_FragColor.rgb, fogColor, amount);
        #endif
      `);
    }
    shader.fragmentShader = prefix + shader.fragmentShader;
  };
  material.customProgramCacheKey = () => `biden-source-${fog ? 1 : 0}-${detail ? 1 : 0}`;
}

function fogOf(fog) {
  return fog && new THREE.Fog(new THREE.Color().setRGB(...fog.color.map(v => v / 255), THREE.SRGBColorSpace), fog.start, fog.end);
}

const cache = new Map();
registerBridgeCacheClearer(() => { cache.clear(); });

async function readRound(id) {
  if (cache.has(id)) return cache.get(id);
  const response = await coachFetch("/api/viewer-rounds/" + encodeURIComponent(id));
  if (!response.ok) throw new Error("Round file unavailable (" + response.status + ").");
  const round = await response.json();
  const result = {
    ...round,
    id,
    rounds: round.rounds ?? [{ n: round.round }],
    kills: round.kills ?? [],
    flashes: round.flashes ?? [],
    events: round.events ?? [],
  };
  cache.set(id, result);
  if (cache.size > 4) cache.delete(cache.keys().next().value);
  return result;
}

// source: {maps, title}, the API folder of a Source game's local map exports and the game's name.
function createMap(source, viewer) {
  const { scene, renderer, cutCount, cutaway, W, $, reference } = viewer;
  const center = new THREE.Vector3(), eye = new THREE.Vector3(), walls = [];
  const ground = createGroundProbe();
  const dark = new THREE.Color(0x05070a);
  const cube = new THREE.Group(), city = new THREE.Group();
  let loaded, foreground, backdrop, environment, worldFog, floorGrid;
  let extraTextures = [];
  let disposed = false;

  function clearLoaded() {
    ground.clear();
    walls.length = 0;
    disposeObjects([foreground, backdrop, floorGrid], extraTextures);
    foreground = backdrop = floorGrid = null;
    cube.clear();
    city.clear();
    extraTextures = [];
    environment = null;
    worldFog = null;
  }

  const map = {
    center,
    ground, walls,
    callouts: [],
    solid: true,
    get hasBackdrop() { return !!backdrop; },
    renderWorld(cam, { cutaway: useCutaway = false, skyOnly = false, flat = false } = {}) {
      const autoClear = renderer.autoClear, cuts = cutCount.value;
      const shown = foreground?.visible;
      try {
        if (!useCutaway) cutCount.value = 0;
        if (skyOnly && foreground) foreground.visible = false;
        if (backdrop) {
          scene.background = flat ? dark : null;
          scene.fog = flat ? null : worldFog;
          if (!flat) {
            if (environment?.visibility?.nodes) {
              const flags = skyFlags(environment.visibility, cam.position);
              city.visible = !!(flags & 1);
              cube.visible = !!flags;
            } else {
              city.visible = true;
              cube.visible = true;
            }
            renderer.render(backdrop, cam);
            renderer.autoClear = false;
            renderer.clearDepth();
          }
        }
        renderer.render(scene, cam);
      } finally {
        renderer.autoClear = autoClear;
        cutCount.value = cuts;
        if (foreground) foreground.visible = shown;
      }
    },
    dispose() {
      disposed = true;
      clearLoaded();
      loaded = null;
    },
    async load(round) {
      if (loaded === round.map || disposed) return;
      clearLoaded();
      const bounds = new THREE.Box3();
      for (const rows of Object.values(round.tracks || {})) {
        for (const [, x, y, z] of rows) bounds.expandByPoint(W(x, y, z));
      }
      bounds.getCenter(center);
      const res = await coachFetch("/api/" + source.maps + "/" + encodeURIComponent(round.map));
      if (disposed) return;
      if (res.ok) {
        const { GLTFLoader } = await import("three/addons/loaders/GLTFLoader.js");
        const gltf = await new GLTFLoader().parseAsync(await res.arrayBuffer(), "");
        if (disposed) {
          disposeObjects([gltf.scene]);
          return;
        }
        // Source 2 Viewer and geometry/source_bsp.py export (y, z, x) metres. Replay space uses (x, z, -y).
        gltf.scene.rotation.y = Math.PI / 2;
        foreground = gltf.scene;
        environment = foreground.userData.sourceEnvironment;
        backdrop = environment && new THREE.Scene();
        if (backdrop) {
          backdrop.background = new THREE.Color(0);
          backdrop.fog = fogOf(environment.sky?.fog);
          backdrop.add(cube, city);
          cube.rotation.y = city.rotation.y = Math.PI / 2;
          if (environment.sky) {
            const { origin: [x, y, z], scale } = environment.sky;
            city.scale.setScalar(scale);
            city.position.set(-x * scale * 0.0254, -z * scale * 0.0254, y * scale * 0.0254);
          }
          worldFog = fogOf(environment.fog);
        }
        const material = cutaway(new THREE.MeshLambertMaterial({ color: 0x81909f }));
        // source_bsp.py names its translucent faces. They stay see-through and never block the camera.
        const glass = cutaway(new THREE.MeshLambertMaterial({ color: 0x9fd0e6, transparent: true, opacity: 0.22, depthWrite: false, side: THREE.DoubleSide }));
        const lights = [], skyMeshes = [], cityMeshes = [];
        const detailTexCache = new Map();
        const detailIndices = new Set();
        gltf.scene.traverse(o => {
          const d = o.isMesh && o.material?.userData?.sourceDetail;
          if (d && Number.isInteger(d.texture)) detailIndices.add(d.texture);
        });
        const maxAniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());
        for (const idx of detailIndices) {
          try {
            const tex = await gltf.parser.getDependency("texture", idx);
            if (disposed) {
              tex?.dispose();
              return;
            }
            if (tex) {
              tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
              // Source $detail modulate (mode 0) multiplies by raw sRGB byte * 2 so mid-grey 0.5 stays 1.0.
              tex.colorSpace = THREE.NoColorSpace;
              tex.anisotropy = maxAniso;
              tex.needsUpdate = true;
              detailTexCache.set(idx, tex);
              extraTextures.push(tex);
            }
          } catch { /* ignore unavailable detail texture */ }
        }
        if (disposed) return;
        gltf.scene.traverse(o => {
          if (o.isLight) lights.push(o);
          if (!o.isMesh) return;
          const from = o.material;
          const inCity = from.name.startsWith(SKY_WORLD);
          if (inCity) {
            cityMeshes.push(o);
            if (!backdrop) return;
          }
          if (from.name.startsWith("biden:sky/")) {
            // The sky is a box of pictures that stays centred on the camera, behind everything else.
            o.material = new THREE.MeshBasicMaterial({ map: from.map, depthTest: false, depthWrite: false, fog: false });
            o.renderOrder = -1;
            o.frustumCulled = false;
            o.onBeforeRender = (_renderer, _scene, camera) => o.matrixWorld.setPosition(camera.getWorldPosition(eye));
            if (backdrop) skyMeshes.push(o);
            return;
          }
          const name = inCity ? from.name.slice(SKY_WORLD.length) : from.name;
          const fog = inCity ? environment.sky?.fog : environment?.fog;
          if (name === "biden:glass") {
            o.material = fog ? cutaway(glass.clone()) : glass;
            sourceSurface(o.material, fog, null);
            return;
          }
          // source_bsp.py gives each Source material its own colour or texture. Other exports stay one grey.
          const own = name.startsWith("biden:map/");
          // Floors are seen at a shallow angle, where a 128 px texture smears without anisotropic filtering.
          if (own && from.map) from.map.anisotropy = maxAniso;
          const rawDetail = own ? from.userData?.sourceDetail : null;
          const detail = rawDetail && rawDetail.mode === 0 && detailTexCache.has(rawDetail.texture)
            ? { map: detailTexCache.get(rawDetail.texture), scale: rawDetail.scale ?? 4, factor: rawDetail.factor ?? 1 }
            : null;
          if (own) {
            const look = { name: from.name, color: from.color, map: from.map, alphaTest: from.alphaTest, side: from.side };
            // Glass keeps its texture's alpha. A blended floor's second texture lies exactly on the first,
            // faded by vertex alpha, and the offset keeps the two from flickering.
            if (from.transparent) Object.assign(look, { transparent: true, opacity: from.opacity, depthWrite: false });
            // Decals lie a hair off their wall, so anything with holes or blending is drawn in front of what it touches.
            if (from.transparent || from.alphaTest) Object.assign(look, { polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 });
            // The map's baked light arrives as the emissive texture (glTF has no lightmap slot). A surface with
            // it, or a lit sign (unlit in the file), ignores the viewer's sun; props are lit by the viewer.
            const baked = from.emissiveMap;
            if (baked) {
              if (reference && o.geometry.attributes.uv2) o.geometry.setAttribute("uv1", o.geometry.attributes.uv2);
              baked.generateMipmaps = false;
              baked.minFilter = THREE.LinearFilter;
              Object.assign(look, { lightMap: baked, lightMapIntensity: LIGHT_RANGE * Math.PI });
            }
            // Props carry their baked light as vertex colours instead.
            if (o.geometry.attributes.color) look.vertexColors = true;
            const lit = inCity || baked || look.vertexColors || from.isMeshBasicMaterial;
            o.material = cutaway(lit ? new THREE.MeshBasicMaterial(look) : new THREE.MeshLambertMaterial(look));
          } else o.material = material;
          // A fence or pane you can see through must not pull the follow camera in front of it.
          sourceSurface(o.material, fog, detail);
          if (!inCity && !o.material.alphaTest && !o.material.transparent) walls.push(o);
        });
        for (const light of lights) light.removeFromParent();
        for (const o of skyMeshes) cube.add(o);
        for (const o of cityMeshes) {
          if (backdrop) city.add(o);
          else o.removeFromParent();
        }
        scene.add(gltf.scene);
        if (!reference) ground.indexWalls(walls);
        const aboutMap = $("about-map");
        if (aboutMap) aboutMap.textContent = "Showing static 3D map geometry for " + source.title + ".";
      } else if (res.status === 404 && !reference) {
        const size = bounds.getSize(new THREE.Vector3());
        const floor = new THREE.GridHelper(Math.max(size.x, size.z, 20) + 16, 48);
        floor.position.copy(center);
        floor.position.y = bounds.isEmpty() ? 0 : bounds.min.y - HALF_HEIGHT;
        floorGrid = floor;
        scene.add(floor);
        const aboutMap = $("about-map");
        if (aboutMap) aboutMap.textContent = "Showing 3D tactical grid floor (connect a Local Tape node or install a map package for full BSP geometry).";
      } else throw new Error("Map unavailable (" + res.status + ").");
      const msg = $("msg");
      if (msg) msg.textContent = "";
      loaded = round.map;
    },
  };
  return map;
}

// source_bsp.py stores baked light up to this brightness; three.js divides a light map by pi.
const LIGHT_RANGE = 4;

// Keep only the peak number of simultaneous shapes. Animation is a function of
// demo time, including the phase of every puff and flame after a backwards seek.
function sourceEffects(scene, models) {
  let planted, plantAt;
  const sphere = new THREE.SphereGeometry(1, 16, 12);
  const ring = new THREE.RingGeometry(0.93, 1, 48).rotateX(-Math.PI / 2);
  const disc = new THREE.CircleGeometry(1, 32).rotateX(-Math.PI / 2);
  // Share one feathered profile between the ground glow and the moving wisps.
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 96;
  const ctx = canvas.getContext("2d");
  const gradient = ctx.createRadialGradient(48, 48, 0, 48, 48, 48);
  gradient.addColorStop(0, "#fff");
  gradient.addColorStop(0.48, "#ffffffb0");
  gradient.addColorStop(1, "#ffffff00");
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 96, 96);
  const soft = new THREE.CanvasTexture(canvas);
  const pool = [], smoke = [], wisps = [], sorted = [];
  let used = 0, batch;

  function wisp(x, y, z, width, height, color, opacity, angle) {
    const puff = wisps[used] ??= { color: new THREE.Color(), order: used };
    puff.x = x;
    puff.y = z;
    puff.z = y;
    puff.color.setHex(color);
    puff.opacity = opacity;
    const c = Math.cos(angle), s = Math.sin(angle);
    puff.xx = width * c;
    puff.xy = width * s;
    puff.yx = -height * s;
    puff.yy = height * c;
    used++;
  }

  function resizeBatch() {
    if (!used || (batch && batch.instanceMatrix.count >= used)) return;
    const capacity = 2 ** Math.ceil(Math.log2(used));
    const material = batch?.material ?? new THREE.MeshBasicMaterial({
      map: soft, vertexColors: true, ...WORLD_FX,
    });
    if (batch) {
      batch.removeFromParent();
      batch.geometry.dispose();
      batch.dispose();
    }
    const geometry = new THREE.PlaneGeometry();
    geometry.setAttribute("color", new THREE.InstancedBufferAttribute(new Float32Array(capacity * 4), 4)
      .setUsage(THREE.DynamicDrawUsage));
    batch = new THREE.InstancedMesh(geometry, material, capacity);
    batch.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    batch.renderOrder = ORDER.smoke;
    batch.frustumCulled = false;
    scene.add(batch);
  }

  // Sort the entire translucent layer back to front for each camera. Three
  // uploads instance buffers before onBeforeRender, so prepare before render().
  const byDepth = (a, b) => a.depth - b.depth || a.order - b.order;
  function prepare(camera) {
    if (!used) return;
    const m = camera.matrixWorld.elements;
    sorted.length = used;
    for (let i = 0; i < used; i++) {
      const p = wisps[i];
      p.depth = m[8] * p.x + m[9] * p.y + m[10] * p.z;
      sorted[i] = p;
    }
    sorted.sort(byDepth);
    const matrices = batch.instanceMatrix, colors = batch.geometry.attributes.color;
    const a = matrices.array;
    for (let i = 0; i < used; i++) {
      const p = sorted[i], offset = 16 * i;
      for (let axis = 0; axis < 3; axis++) {
        a[offset + axis] = m[axis] * p.xx + m[4 + axis] * p.xy;
        a[offset + 4 + axis] = m[axis] * p.yx + m[4 + axis] * p.yy;
        a[offset + 8 + axis] = m[8 + axis];
      }
      a[offset + 12] = p.x;
      a[offset + 13] = p.y;
      a[offset + 14] = p.z;
      colors.setXYZW(i, p.color.r, p.color.g, p.color.b, p.opacity);
    }
    matrices.needsUpdate = colors.needsUpdate = true;
  }

  let count = 0;
  function shape(geometry, x, y, z, radius, height, color, opacity, order = ORDER.core) {
    let mesh = pool[count++];
    if (!mesh) {
      mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({
        ...WORLD_FX, side: THREE.DoubleSide,
      }));
      mesh.material.forceSinglePass = true;
      scene.add(mesh);
      pool.push(mesh);
    }
    mesh.visible = true;
    mesh.geometry = geometry;
    const mapTex = geometry === disc ? soft : null;
    if (mesh.material.map !== mapTex) {
      mesh.material.map = mapTex;
      mesh.material.needsUpdate = true;
    }
    mesh.position.set(x, z, y);
    mesh.scale.set(radius, height, radius);
    mesh.material.color.setHex(color);
    mesh.material.opacity = opacity;
    mesh.renderOrder = order;
    return mesh;
  }

  function burst([x, y, z], f, size, flash) {
    const r = size * Math.sqrt(0.05 + f);
    shape(sphere, x, y, z, r, r, flash ? 0xffffff : 0xff761b, (1 - f) ** 2, ORDER.burst);
    shape(sphere, x, y, z, r * 0.65, r * 0.65, flash ? 0xffffff : 0xffefa0, 1 - f, ORDER.burst);
    shape(ring, x, y, z + 0.14, r * 1.6, 1, flash ? 0xffffff : 0xffad46, 1 - f, ORDER.burst);
  }

  const areas = [], areaPool = [];
  let indexedRound, grenades;
  function update(round, t, bomb, overviewColors) {
    areas.length = 0;
    used = count = smoke.length = 0;
    if (planted) planted.visible = false;
    if (indexedRound !== round) {
      indexedRound = round;
      grenades = grenadeWindow(round.grenades);
    }
    for (const g of grenades(t)) {
      const age = t - g.t;
      const [x, y, z] = g.at;
      if (g.kind === "he" || g.kind === "flash") {
        const flash = g.kind === "flash", f = age / (flash ? 0.4 : 0.7);
        if (f < 1) burst(g.at, f, flash ? 1.5 : 3.4, flash);
        continue;
      }
      const fade = Math.min(1, age / 0.6, (g.end - t) / 1.2);
      if (overviewColors && (g.kind === "smoke" || g.kind === "fire")) {
        const color = overviewColors[round.players[g.thrower]?.team] ?? (g.kind === "fire" ? "#ff893c" : "#bec4c9");
        const radius = g.kind === "smoke" ? 3.6 : 3.1;
        const rim = shape(ring, x, y, z + 0.12, radius, 1, 0xffffff, 0.95);
        rim.material.color.set(color);
        rim.renderOrder = ORDER.rim;
        const area = areaPool[areas.length] ??= {};
        area.g = g;
        area.color = color;
        areas.push(area);
      }
      if (g.kind === "smoke") {
        const r = 3.6 * (0.45 + 0.55 * fade);
        const core = shape(sphere, x, y, z + 1.25, r * 0.65, r * 0.60, 0x999992, fade);
        core.visible = !overviewColors;
        core.userData.radius = r * 0.76;
        if (fade > 0.55) smoke.push(core);
        wisp(x, y, z + 1.45, 2.1 * r, 1.95 * r, 0xa4a39d, fade * 0.42, 0);
        for (let i = 0; i < 18; i++) {
          const a = i * 2.4 + age * 0.08, d = r * (i % 2 ? 0.48 : 0.32);
          const f = (age * 0.16 + i * 0.38) % 1;
          const width = r * ((overviewColors ? 0.98 : 1.35) + 0.28 * f);
          const light = overviewColors ? 0.5 + 0.35 * Math.cos(a - 0.6) + 0.3 * (f - 0.5) : f;
          wisp(x + d * Math.cos(a), y + d * Math.sin(a), z + 0.35 + 2.6 * f,
            width, width * 0.93, light < 0.32 ? 0x767874 : light < 0.65 ? 0x8c8e88 : 0xa8aaa4,
            fade * 0.82 * Math.sin(Math.PI * f), a);
        }
      } else if (g.kind === "fire") {
        shape(disc, x, y, z + 0.06, 3.4, 1, 0xe94709, 0.88 * fade, ORDER.floor);
        for (let i = 0; i < 32; i++) {
          const a = i * 2.4, d = (0.44 + 0.05 * Math.cos(i * 7)) * Math.sqrt(i);
          const u = x + d * Math.cos(a), v = y + d * Math.sin(a);
          const f = (age * (1.2 + 0.13 * (i % 5)) + i * 0.37) % 1;
          const h = 0.65 + 0.42 * Math.sin(f * Math.PI);
          const lean = 0.24 * Math.sin(6 * age + a);
          wisp(u, v, z + 0.15, 1.75, 1.18, 0xff871b, fade * 0.62, a);
          wisp(u + lean * f, v, z + 0.24 + f * 0.85, 0.68 - 0.4 * f, h,
            i % 3 ? 0xff6511 : 0xffcf43, fade * Math.sin(f * Math.PI), lean);
        }
      }
    }
    if (bomb?.at) {
      const { age, action, at } = bomb;
      const [x, y, z] = at;
      const pulse = (Math.sin(age * 8) + 1) / 2;
      if (action === "explode") {
        if (age < 1.4) burst(at, age / 1.4, 13, false);
      } else if (action !== "defuse" || age < 2) {
        const color = action === "defuse" ? 0x58ffa1 : action === "begin_defuse" ? 0x44e9ff : 0xff3434;
        planted ??= models?.c4();
        let ringY = z - 0.60;
        if (planted) {
          if (!planted.parent) scene.add(planted);
          if (plantAt !== at) {
            plantAt = at;
            const plant = (round.bomb || []).find(b => b.action === "plant" && b.at === at);
            let floor = z;
            if (plant?.positionSource === "player_tick" || plant?.positionSource === "plant_tick") {
              const row = round.tracks[plant.player]?.findLast(k => k[0] <= plant.t);
              floor -= HALF_HEIGHT - (row?.[6] || 0) * 9 * 0.0254;
            }
            planted.position.set(x, floor, y);
          }
          planted.visible = true;
          ringY = planted.position.y + 0.012;
          shape(sphere, x + 0.028, y + 0.034, planted.position.y + 0.093, 0.008 + pulse * 0.008, 0.012, color, 1);
        } else {
          shape(sphere, x, y, z, 0.17, 0.22 + 0.18 * pulse, color, 1);
        }
        shape(ring, x, y, ringY, 0.45 + (age % 1) * 1.15, 1, color, 1 - (age % 1) * 0.8, ORDER.floor);
      }
    }
    resizeBatch();
    if (batch) {
      batch.count = used;
      batch.visible = used > 0;
    }
    for (let i = count; i < pool.length; i++) pool[i].visible = false;
  }

  function obscures(eye, target) {
    return throughSmoke(smoke, eye, target);
  }

  function dispose() {
    disposeObjects([batch, ...pool], [sphere, ring, disc, soft]);
    batch = indexedRound = grenades = null;
    used = wisps.length = sorted.length = pool.length = smoke.length = areas.length = areaPool.length = 0;
    if (planted) {
      scene.remove(planted);
      planted = null;
    }
  }

  return { update, prepare, obscures, areas, dispose };
}

let current;
// Feet to capsule centre is 36 units and feet to a standing eye is 64, in CS2 and CS:GO alike.
const HALF_HEIGHT = 36 * 0.0254;
const sourceGame = (source) => ({
  source: true,
  csgo: !!source.places,
  sourceEffects,
  createMap: (viewer) => createMap(source, viewer),
  unitsPerMetre: 1,
  halfHeight: HALF_HEIGHT,
  eyeHeight: 28 * 0.0254,
  crouchEyeDrop: 9 * 0.0254,
  sourceCamera: source.places ? sourceCamera : null,
  // The 90 degree view of a 4:3 screen, which is 106.26 degrees across 16:9.
  verticalFov: 2 * Math.atan(3 / 4) * 180 / Math.PI,
  hasTour: (qs) => !!source.places && qs.has("map"),
  async moments(id, qs) {
    const bare = {
      map: qs.get("map"),
      title: qs.get("map") + " places",
      round: 0,
      start: 0,
      end: 0,
      players: {},
      tracks: {},
      shots: [],
      rounds: [{ n: 0 }],
      kills: [],
      flashes: [],
      events: [],
    };
    current = id ? await readRound(id) : bare;
    return { moments: current.moments ?? [] };
  },
  async round(id, n) {
    if (!id) return current;
    const base = await readRound(id);
    const other = (base.rounds || []).find(r => r.n === n);
    return other?.id && n !== base.round ? readRound(other.id) : base;
  },
});

export const cs2 = sourceGame({ maps: "cs2-maps", title: "Counter-Strike 2" });
// CS:GO shares CS2's units, axes, player sizes and field of view. Only the map files differ.
export const csgo = sourceGame({ maps: "csgo-maps", title: "Counter-Strike: Global Offensive", places: true });
