import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const WORLD_W = 16;
const WORLD_D = 10;
const WALL_H = 1.68;
const WALL_T = 0.16;

function toWorldX(pct) {
  return ((pct - 50) / 100) * WORLD_W;
}

function toWorldZ(pct) {
  return ((pct - 50) / 100) * WORLD_D;
}

function kelvinToHex(kelvin = 3200) {
  if (kelvin <= 2500) return 0xffb35c;
  if (kelvin <= 3100) return 0xffcf88;
  if (kelvin <= 3900) return 0xffe4b8;
  return 0xfff5e4;
}

function createWoodFloorTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 512;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.fillStyle = '#c8a67b';
  ctx.fillRect(0, 0, 512, 512);

  const plankH = 32;
  for (let row = 0; row < 16; row += 1) {
    const y = row * plankH;
    const shade = (row * 17) % 18 - 9;
    ctx.fillStyle = `rgb(${198 + shade}, ${163 + Math.round(shade * 0.8)}, ${120 + Math.round(shade * 0.6)})`;
    ctx.fillRect(0, y, 512, plankH - 1);

    // Subtle grain streaks
    ctx.fillStyle = 'rgba(110, 74, 42, 0.08)';
    for (let g = 0; g < 4; g += 1) {
      ctx.fillRect(0, y + 4 + g * 7, 512, 1.5);
    }

    // Plank joints
    ctx.fillStyle = 'rgba(72, 48, 28, 0.28)';
    ctx.fillRect(0, y + plankH - 1, 512, 1);
    const offset = (row % 3) * 170 + 60;
    ctx.fillRect(offset % 512, y, 1.5, plankH);
    ctx.fillRect((offset + 256) % 512, y, 1.5, plankH);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(3, 2);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createTileFloorTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.fillStyle = '#dcd4c5';
  ctx.fillRect(0, 0, 256, 256);

  const step = 64;
  for (let y = 0; y < 256; y += step) {
    for (let x = 0; x < 256; x += step) {
      const jitter = ((x + y) / step) % 2 === 0 ? 4 : -4;
      ctx.fillStyle = `rgb(${224 + jitter}, ${217 + jitter}, ${204 + jitter})`;
      ctx.fillRect(x + 2, y + 2, step - 4, step - 4);
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(3, 2);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function addBox(parent, w, h, d, material, x, y, z, castShadow = true, receiveShadow = true) {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), material);
  mesh.position.set(x, y, z);
  mesh.castShadow = castShadow;
  mesh.receiveShadow = receiveShadow;
  parent.add(mesh);
  return mesh;
}

function addCylinder(parent, rt, rb, h, segs, material, x, y, z, castShadow = true) {
  const mesh = new THREE.Mesh(new THREE.CylinderGeometry(rt, rb, h, segs), material);
  mesh.position.set(x, y, z);
  mesh.castShadow = castShadow;
  mesh.receiveShadow = true;
  parent.add(mesh);
  return mesh;
}

function buildFurnitureForRoom(room, group, mats, dynamicRefs) {
  const cx = toWorldX(room.x + room.w / 2);
  const cz = toWorldZ(room.y + room.h / 2);
  const rw = (room.w / 100) * WORLD_W;
  const rd = (room.h / 100) * WORLD_D;
  const x0 = cx - rw / 2;
  const x1 = cx + rw / 2;
  const z0 = cz - rd / 2;
  const z1 = cz + rd / 2;

  const id = String(room.id || '').toLowerCase();

  if (id.includes('living') || id.includes('office')) {
    // Area rug
    addBox(group, rw * 0.48, 0.025, rd * 0.44, mats.rugCream, cx + rw * 0.08, 0.015, cz + rd * 0.05, false, true);

    // Low modern L-sofa facing south media console
    const sx = cx + rw * 0.14;
    const sz = cz - rd * 0.06;
    addBox(group, 2.25, 0.34, 0.88, mats.fabricCream, sx, 0.19, sz);
    addBox(group, 2.25, 0.56, 0.22, mats.fabricCream, sx, 0.44, sz - 0.34);
    addBox(group, 0.2, 0.46, 0.88, mats.fabricCream, sx + 1.04, 0.35, sz);
    // Chaise extension
    addBox(group, 0.82, 0.34, 0.72, mats.fabricCream, sx + 0.72, 0.19, sz + 0.74);
    // Moss & clay accent pillows
    addBox(group, 0.36, 0.28, 0.14, mats.pillowMoss, sx - 0.65, 0.46, sz - 0.16);
    addBox(group, 0.34, 0.26, 0.14, mats.pillowClay, sx + 0.52, 0.45, sz - 0.16);

    // Walnut coffee table
    addBox(group, 1.15, 0.07, 0.62, mats.walnut, sx - 0.15, 0.32, sz + 0.96);
    addCylinder(group, 0.03, 0.025, 0.28, 8, mats.darkMetal, sx - 0.62, 0.14, sz + 0.72);
    addCylinder(group, 0.03, 0.025, 0.28, 8, mats.darkMetal, sx + 0.32, 0.14, sz + 0.72);
    addCylinder(group, 0.03, 0.025, 0.28, 8, mats.darkMetal, sx - 0.62, 0.14, sz + 1.2);
    addCylinder(group, 0.03, 0.025, 0.28, 8, mats.darkMetal, sx + 0.32, 0.14, sz + 1.2);

    // Media console + TV against bottom interior wall
    const mx = cx + rw * 0.04;
    const mz = z1 - 0.48;
    addBox(group, 1.9, 0.42, 0.44, mats.walnut, mx, 0.21, mz);
    addBox(group, 1.32, 0.74, 0.05, mats.darkMetal, mx, 0.86, mz + 0.04);
    const tvScreen = addBox(group, 1.24, 0.66, 0.02, mats.tvScreen, mx, 0.86, mz + 0.01, false, false);
    dynamicRefs.tvScreen = tvScreen;

    // Standing desk + monitor + chair in left office nook
    const dx = x0 + 0.95;
    const dz = z0 + 1.75;
    addBox(group, 0.76, 0.06, 1.5, mats.oak, dx, 0.72, dz);
    addBox(group, 0.06, 0.7, 0.06, mats.darkMetal, dx - 0.28, 0.35, dz - 0.62);
    addBox(group, 0.06, 0.7, 0.06, mats.darkMetal, dx - 0.28, 0.35, dz + 0.62);
    addBox(group, 0.06, 0.7, 0.06, mats.darkMetal, dx + 0.28, 0.35, dz - 0.62);
    addBox(group, 0.06, 0.7, 0.06, mats.darkMetal, dx + 0.28, 0.35, dz + 0.62);
    // Ultrawide monitor
    addBox(group, 0.05, 0.34, 0.76, mats.darkMetal, dx - 0.2, 1.0, dz);
    addBox(group, 0.02, 0.3, 0.72, mats.monitorGlow, dx - 0.17, 1.0, dz, false, false);
    // Desk chair
    addCylinder(group, 0.26, 0.26, 0.08, 16, mats.pillowMoss, dx + 0.68, 0.44, dz);
    addBox(group, 0.08, 0.42, 0.44, mats.pillowMoss, dx + 0.92, 0.66, dz);
    addCylinder(group, 0.04, 0.22, 0.4, 12, mats.darkMetal, dx + 0.68, 0.2, dz);

    // Potted indoor plant in corner
    addCylinder(group, 0.22, 0.16, 0.36, 14, mats.terracotta, x0 + 0.52, 0.18, z1 - 0.52);
    const foliage = new THREE.Mesh(new THREE.DodecahedronGeometry(0.32, 1), mats.plantGreen);
    foliage.position.set(x0 + 0.52, 0.56, z1 - 0.52);
    foliage.castShadow = true;
    group.add(foliage);
  } else if (id.includes('bed')) {
    // Bedroom woven rug
    addBox(group, rw * 0.62, 0.025, rd * 0.52, mats.rugWarm, cx, 0.015, cz + 0.25, false, true);

    // Platform bed centered along east wall
    const bx = x1 - 1.48;
    const bz = cz + 0.22;
    addBox(group, 2.15, 0.26, 1.82, mats.walnut, bx, 0.13, bz);
    // Headboard
    addBox(group, 0.14, 0.95, 1.88, mats.walnut, bx + 1.06, 0.48, bz);
    // Mattress + duvet
    addBox(group, 1.98, 0.24, 1.68, mats.fabricCream, bx - 0.03, 0.36, bz);
    addBox(group, 1.42, 0.26, 1.7, mats.duvetSage, bx - 0.32, 0.37, bz);
    // Pillows
    addBox(group, 0.4, 0.14, 0.64, mats.whiteCeramic, bx + 0.68, 0.52, bz - 0.4);
    addBox(group, 0.4, 0.14, 0.64, mats.whiteCeramic, bx + 0.68, 0.52, bz + 0.4);

    // Nightstand
    addBox(group, 0.5, 0.46, 0.52, mats.walnut, bx + 0.84, 0.23, bz + 1.24);
    // Dresser against west bedroom wall
    addBox(group, 0.48, 0.72, 1.45, mats.oak, x0 + 0.44, 0.36, cz + 0.15);
  } else if (id.includes('kitchen')) {
    // Countertop along west + south wall
    addBox(group, 0.68, 0.86, rd - 0.55, mats.cabinetWood, x0 + 0.46, 0.43, cz);
    addBox(group, 0.72, 0.06, rd - 0.5, mats.counterQuartz, x0 + 0.46, 0.88, cz);
    addBox(group, rw * 0.52, 0.86, 0.66, mats.cabinetWood, cx + 0.25, 0.43, z1 - 0.45);
    addBox(group, rw * 0.54, 0.06, 0.7, mats.counterQuartz, cx + 0.25, 0.88, z1 - 0.45);

    // Sink basin
    addBox(group, 0.46, 0.05, 0.58, mats.steel, x0 + 0.48, 0.91, z0 + 0.85);
    // Stove top + burners
    const stX = cx + 0.42;
    const stZ = z1 - 0.46;
    addBox(group, 0.78, 0.04, 0.58, mats.darkMetal, stX, 0.92, stZ);
    const burner1 = addCylinder(group, 0.11, 0.11, 0.02, 16, mats.burnerIdle, stX - 0.18, 0.945, stZ - 0.1, false);
    const burner2 = addCylinder(group, 0.09, 0.09, 0.02, 16, mats.burnerIdle, stX + 0.18, 0.945, stZ + 0.1, false);
    dynamicRefs.burners.push(burner1, burner2);

    // Stainless fridge
    addBox(group, 0.74, 1.56, 0.74, mats.steel, x1 - 0.52, 0.78, z1 - 0.52);
  } else if (id.includes('bath')) {
    // Floating vanity + sink
    addBox(group, 1.25, 0.58, 0.52, mats.oak, x0 + 1.05, 0.52, z1 - 0.42);
    addBox(group, 1.28, 0.06, 0.56, mats.whiteCeramic, x0 + 1.05, 0.83, z1 - 0.42);
    addBox(group, 0.46, 0.06, 0.34, mats.counterQuartz, x0 + 1.05, 0.86, z1 - 0.42);
    // Walk-in glass shower
    addBox(group, 1.6, 0.1, rd - 0.5, mats.whiteCeramic, x1 - 0.95, 0.06, cz);
    addBox(group, 0.04, 1.48, rd - 0.58, mats.glass, x1 - 1.74, 0.76, cz, false, false);
  } else if (id.includes('entry')) {
    // Doormat + slim console
    addBox(group, 0.9, 0.025, 0.52, mats.rugWarm, cx, 0.015, z1 - 0.48, false, true);
    addBox(group, 0.36, 0.76, 1.05, mats.walnut, x1 - 0.34, 0.38, cz - 0.15);
  }
}

function buildDeviceMesh(device, mats) {
  const root = new THREE.Group();
  root.userData = { entityId: device.entity_id, category: device.category };
  const refs = {};

  if (device.category === 'light' || device.category === 'plug') {
    const isLampPlug = device.entity_id.includes('lamp') || device.entity_id.includes('office_light');
    const isKitchenPlug = device.entity_id.includes('kitchen_cooking');

    if (isKitchenPlug) {
      // Sleek matte smart kettle / cooking appliance on counter
      addCylinder(root, 0.17, 0.21, 0.34, 16, mats.darkMetal, 0, 1.09, 0);
      refs.bulb = addCylinder(root, 0.12, 0.12, 0.05, 16, mats.emissiveOff.clone(), 0, 1.27, 0, false);
    } else if (isLampPlug || device.entity_id.includes('nightstand')) {
      // Sculptural modern floor/table lamp
      const tall = device.entity_id.includes('corner_lamp');
      const baseY = device.entity_id.includes('nightstand') ? 0.46 : (device.entity_id.includes('office_light') ? 0.75 : 0);
      const stemH = tall ? 1.25 : 0.42;
      addCylinder(root, 0.16, 0.18, 0.05, 16, mats.brass, 0, baseY + 0.03, 0);
      addCylinder(root, 0.025, 0.025, stemH, 10, mats.brass, 0, baseY + stemH / 2, 0);
      refs.bulb = addCylinder(root, 0.14, 0.24, 0.28, 18, mats.emissiveOff.clone(), 0, baseY + stemH + 0.08, 0, false);
    } else {
      // Soft architectural light diffuser dome (warm pearl/champagne from above, never a black puck)
      addCylinder(root, 0.22, 0.22, 0.04, 24, mats.brass, 0, 1.56, 0, false);
      refs.bulb = new THREE.Mesh(
        new THREE.SphereGeometry(0.18, 20, 14, 0, Math.PI * 2, 0, Math.PI * 0.65),
        mats.emissiveOff.clone(),
      );
      refs.bulb.position.set(0, 1.54, 0);
      root.add(refs.bulb);
    }

    const ptLight = new THREE.PointLight(0xffd89c, 0, 5.5, 1.7);
    ptLight.position.set(0, 1.4, 0);
    root.add(ptLight);
    refs.pointLight = ptLight;
  } else if (device.category === 'climate') {
    // Under-window Islandaire PTAC cabinet
    addBox(root, 1.48, 0.54, 0.34, mats.ptacBody, 0, 0.29, 0);
    addBox(root, 1.26, 0.04, 0.2, mats.darkMetal, 0, 0.57, 0);
    refs.statusBar = addBox(root, 0.28, 0.03, 0.06, mats.emissiveOff.clone(), 0.45, 0.58, 0.1, false, false);

    // Animated airflow plume above PTAC grille
    const plume = new THREE.Group();
    for (let i = 0; i < 3; i += 1) {
      const ribbon = new THREE.Mesh(
        new THREE.BoxGeometry(0.95, 0.025, 0.08),
        new THREE.MeshBasicMaterial({ color: 0xe27d4b, transparent: true, opacity: 0.0 }),
      );
      ribbon.position.set(0, 0.72 + i * 0.24, 0);
      plume.add(ribbon);
    }
    root.add(plume);
    refs.plume = plume;
  } else if (device.category === 'vacuum') {
    // Charging dock + animated LiDAR robot vacuum puck
    addBox(root, 0.48, 0.18, 0.2, mats.darkMetal, 0, 0.09, -0.28);
    const bot = new THREE.Group();
    addCylinder(bot, 0.26, 0.26, 0.09, 24, mats.vacuumBody, 0, 0.055, 0);
    addCylinder(bot, 0.08, 0.09, 0.04, 16, mats.darkMetal, 0, 0.115, 0.04);
    refs.led = addCylinder(bot, 0.035, 0.035, 0.015, 12, mats.emissiveOff.clone(), 0, 0.105, -0.12, false);
    root.add(bot);
    refs.bot = bot;
  } else if (device.category === 'media') {
    // Sonos capsule speaker on media console
    addCylinder(root, 0.16, 0.16, 0.34, 20, mats.darkMetal, 0, 0.59, 0);
    refs.statusBar = addCylinder(root, 0.04, 0.04, 0.02, 12, mats.emissiveOff.clone(), 0, 0.765, 0, false);
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(0.24, 0.3, 28),
      new THREE.MeshBasicMaterial({ color: 0x8ea87a, side: THREE.DoubleSide, transparent: true, opacity: 0 }),
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(0, 0.72, 0);
    root.add(ring);
    refs.soundRing = ring;
  } else if (device.category === 'air_quality') {
    if (device.entity_id.includes('purifier')) {
      // Sleek cylindrical HEPA purifier tower
      addCylinder(root, 0.22, 0.24, 0.74, 22, mats.whiteCeramic, 0, 0.37, 0);
      addCylinder(root, 0.19, 0.19, 0.04, 22, mats.darkMetal, 0, 0.75, 0);
      const fan = new THREE.Group();
      addBox(fan, 0.3, 0.02, 0.05, mats.steel, 0, 0.77, 0, false, false);
      addBox(fan, 0.05, 0.02, 0.3, mats.steel, 0, 0.77, 0, false, false);
      root.add(fan);
      refs.fan = fan;
    } else {
      // Tabletop air quality cube sensor
      addBox(root, 0.24, 0.22, 0.2, mats.whiteCeramic, 0, 0.45, 0);
      refs.statusBar = addBox(root, 0.16, 0.1, 0.02, mats.emissiveOff.clone(), 0, 0.47, 0.105, false, false);
    }
  } else if (device.category === 'leak') {
    // Sleek floor puck sensor + animated 3D water puddle
    addCylinder(root, 0.13, 0.14, 0.05, 18, mats.whiteCeramic, 0, 0.03, 0);
    refs.statusBar = addCylinder(root, 0.05, 0.05, 0.02, 12, mats.emissiveOff.clone(), 0, 0.06, 0, false);
    const puddle = new THREE.Mesh(
      new THREE.CircleGeometry(0.62, 28),
      new THREE.MeshStandardMaterial({
        color: 0x3b8ec2,
        roughness: 0.12,
        metalness: 0.2,
        transparent: true,
        opacity: 0,
      }),
    );
    puddle.rotation.x = -Math.PI / 2;
    puddle.position.set(0, 0.022, 0);
    root.add(puddle);
    refs.puddle = puddle;

    const alertRing = new THREE.Mesh(
      new THREE.RingGeometry(0.32, 0.42, 28),
      new THREE.MeshBasicMaterial({ color: 0xd9483b, side: THREE.DoubleSide, transparent: true, opacity: 0 }),
    );
    alertRing.rotation.x = -Math.PI / 2;
    alertRing.position.set(0, 0.04, 0);
    root.add(alertRing);
    refs.alertRing = alertRing;
  } else if (device.category === 'window') {
    // Window sash frame + sliding glass leaf
    addBox(root, 1.32, 0.1, 0.14, mats.darkMetal, 0, 0.72, 0);
    const sash = addBox(root, 1.22, 0.72, 0.06, mats.glass, 0, 1.12, 0, false, false);
    refs.sash = sash;
    refs.statusBar = addBox(root, 0.18, 0.06, 0.18, mats.emissiveOff.clone(), 0.56, 0.76, 0, false, false);
  } else if (device.category === 'presence') {
    // Sleek angled mmWave radar sensor puck
    addBox(root, 0.18, 0.18, 0.08, mats.whiteCeramic, 0, 1.25, 0);
    refs.statusBar = addCylinder(root, 0.04, 0.04, 0.03, 12, mats.emissiveOff.clone(), 0, 1.25, 0.05, false);
  }

  // Selection ring on the floor (hidden until selected or hovered)
  const selRing = new THREE.Mesh(
    new THREE.RingGeometry(0.34, 0.44, 28),
    new THREE.MeshBasicMaterial({ color: 0x7e9669, side: THREE.DoubleSide, transparent: true, opacity: 0 }),
  );
  selRing.rotation.x = -Math.PI / 2;
  selRing.position.set(0, 0.035, 0);
  root.add(selRing);
  refs.selRing = selRing;

  // Tag every child mesh with entityId for raycasting
  root.traverse((obj) => {
    if (obj.isMesh) {
      obj.userData.entityId = device.entity_id;
    }
  });

  return { root, refs };
}

export function mountApartment3D(container, initialProps, callbacks) {
  const scene = new THREE.Scene();

  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: 'high-performance' });
  } catch {
    throw new Error('WebGL is unavailable in this browser.');
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.08;
  container.appendChild(renderer.domElement);

  const camera = new THREE.PerspectiveCamera(36, 1, 0.1, 120);
  camera.position.set(0.3, 10.4, 11.2);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.07;
  controls.maxPolarAngle = Math.PI / 2.15;
  controls.minPolarAngle = 0.18;
  controls.minDistance = 4.8;
  controls.maxDistance = 24;
  controls.target.set(0, 0.25, 0.45);

  // Lights
  const hemiLight = new THREE.HemisphereLight(0xfff6e8, 0x3b332b, 0.95);
  scene.add(hemiLight);

  const sunLight = new THREE.DirectionalLight(0xfff1dc, 1.35);
  sunLight.position.set(9, 16, 10);
  sunLight.castShadow = true;
  sunLight.shadow.mapSize.set(1024, 1024);
  sunLight.shadow.camera.near = 2;
  sunLight.shadow.camera.far = 42;
  sunLight.shadow.camera.left = -12;
  sunLight.shadow.camera.right = 12;
  sunLight.shadow.camera.top = 10;
  sunLight.shadow.camera.bottom = -10;
  sunLight.shadow.bias = -0.0005;
  scene.add(sunLight);

  const fillLight = new THREE.DirectionalLight(0xc2d4e8, 0.45);
  fillLight.position.set(-10, 9, -8);
  scene.add(fillLight);

  // Shared materials
  const woodTex = createWoodFloorTexture();
  const tileTex = createTileFloorTexture();
  const mats = {
    plinth: new THREE.MeshStandardMaterial({ color: 0x2d241e, roughness: 0.78, metalness: 0.08 }),
    woodFloor: new THREE.MeshStandardMaterial({ map: woodTex, roughness: 0.68, metalness: 0.04 }),
    tileFloor: new THREE.MeshStandardMaterial({ map: tileTex, roughness: 0.52, metalness: 0.05 }),
    wall: new THREE.MeshStandardMaterial({ color: 0xefe8db, roughness: 0.88 }),
    wallCap: new THREE.MeshStandardMaterial({ color: 0x453930, roughness: 0.72 }),
    walnut: new THREE.MeshStandardMaterial({ color: 0x6b4b34, roughness: 0.62 }),
    oak: new THREE.MeshStandardMaterial({ color: 0xb98d5c, roughness: 0.66 }),
    cabinetWood: new THREE.MeshStandardMaterial({ color: 0x7d6854, roughness: 0.68 }),
    counterQuartz: new THREE.MeshStandardMaterial({ color: 0xf4efe6, roughness: 0.32 }),
    fabricCream: new THREE.MeshStandardMaterial({ color: 0xe6dfd3, roughness: 0.92 }),
    rugCream: new THREE.MeshStandardMaterial({ color: 0xd8cfc0, roughness: 0.95 }),
    rugWarm: new THREE.MeshStandardMaterial({ color: 0xc9b9a1, roughness: 0.95 }),
    duvetSage: new THREE.MeshStandardMaterial({ color: 0x798a6b, roughness: 0.88 }),
    pillowMoss: new THREE.MeshStandardMaterial({ color: 0x5c6f51, roughness: 0.85 }),
    pillowClay: new THREE.MeshStandardMaterial({ color: 0xc36c48, roughness: 0.85 }),
    terracotta: new THREE.MeshStandardMaterial({ color: 0xb86240, roughness: 0.78 }),
    plantGreen: new THREE.MeshStandardMaterial({ color: 0x4f7547, roughness: 0.82 }),
    darkMetal: new THREE.MeshStandardMaterial({ color: 0x332d28, roughness: 0.45, metalness: 0.35 }),
    steel: new THREE.MeshStandardMaterial({ color: 0xb8bcc0, roughness: 0.35, metalness: 0.55 }),
    brass: new THREE.MeshStandardMaterial({ color: 0xc7a35e, roughness: 0.32, metalness: 0.65 }),
    whiteCeramic: new THREE.MeshStandardMaterial({ color: 0xf7f4ee, roughness: 0.4 }),
    ptacBody: new THREE.MeshStandardMaterial({ color: 0xe6e2da, roughness: 0.55, metalness: 0.08 }),
    vacuumBody: new THREE.MeshStandardMaterial({ color: 0x2a2623, roughness: 0.32, metalness: 0.3 }),
    glass: new THREE.MeshPhysicalMaterial({ color: 0xbad6e4, transparent: true, opacity: 0.36, roughness: 0.12 }),
    tvScreen: new THREE.MeshStandardMaterial({ color: 0x16181c, emissive: 0x000000, roughness: 0.2 }),
    monitorGlow: new THREE.MeshStandardMaterial({ color: 0x22303c, emissive: 0x3a6484, emissiveIntensity: 0.35, roughness: 0.2 }),
    burnerIdle: new THREE.MeshStandardMaterial({ color: 0x22201e, emissive: 0x000000, roughness: 0.5 }),
    emissiveOff: new THREE.MeshStandardMaterial({ color: 0xded6c8, emissive: 0x000000, roughness: 0.35 }),
  };

  // Architectural floating plinth + warm sub-floor seam slab so rooms connect seamlessly
  const plinth = addBox(scene, WORLD_W - 0.8, 0.34, WORLD_D - 0.6, mats.plinth, 0, -0.22, 0, true, true);
  plinth.receiveShadow = true;
  addBox(scene, WORLD_W - 1.15, 0.07, WORLD_D - 1.05, mats.wallCap, 0, -0.025, 0, false, true);

  const apartmentGroup = new THREE.Group();
  const devicesGroup = new THREE.Group();
  const effectsGroup = new THREE.Group();
  scene.add(apartmentGroup, devicesGroup, effectsGroup);

  // Subtle cooking steam particles over kitchen
  const steamParticles = [];
  for (let i = 0; i < 6; i += 1) {
    const puff = new THREE.Mesh(
      new THREE.SphereGeometry(0.16 + (i % 3) * 0.05, 10, 10),
      new THREE.MeshBasicMaterial({ color: 0xf0e7d8, transparent: true, opacity: 0 }),
    );
    effectsGroup.add(puff);
    steamParticles.push({ mesh: puff, phase: i * 1.05 });
  }

  let layoutKey = '';
  const deviceEntries = new Map();
  const dynamicRefs = { tvScreen: null, burners: [], roomFloors: new Map() };
  let currentProps = initialProps;
  let hoveredEntityId = null;

  // Smooth camera transition target
  let cameraGoal = null;

  function applyTheme(dark) {
    scene.background = new THREE.Color(dark ? 0x1d1714 : 0xe9e1d2);
    mats.wall.color.setHex(dark ? 0xd9cfc0 : 0xf4eee3);
    mats.wallCap.color.setHex(dark ? 0x5c4f43 : 0x3b3129);
  }

  function rebuildArchitecture(layout) {
    while (apartmentGroup.children.length > 0) {
      apartmentGroup.remove(apartmentGroup.children[0]);
    }
    dynamicRefs.tvScreen = null;
    dynamicRefs.burners = [];
    dynamicRefs.roomFloors.clear();

    const rooms = layout?.rooms ?? [];
    for (const room of rooms) {
      // Expand each room slightly (+1.2% overlap) so adjacent rooms meet cleanly without dark trenches
      const rw = ((room.w + 1.8) / 100) * WORLD_W;
      const rd = ((room.h + 1.8) / 100) * WORLD_D;
      const cx = toWorldX(room.x + room.w / 2);
      const cz = toWorldZ(room.y + room.h / 2);

      const id = String(room.id || '').toLowerCase();
      const isTiled = id.includes('kitchen') || id.includes('bath');
      const floorMat = (isTiled ? mats.tileFloor : mats.woodFloor).clone();
      const floor = addBox(apartmentGroup, rw, 0.08, rd, floorMat, cx, -0.015, cz, false, true);
      dynamicRefs.roomFloors.set(room.id, floor);

      // Cutaway walls with doorway openings on interior edges
      const x0 = cx - rw / 2;
      const x1 = cx + rw / 2;
      const z0 = cz - rd / 2;
      const z1 = cz + rd / 2;

      const buildWall = (w, d, x, z, h = WALL_H) => {
        addBox(apartmentGroup, w, h, d, mats.wall, x, h / 2, z);
        addBox(apartmentGroup, w + 0.02, 0.05, d + 0.02, mats.wallCap, x, h + 0.025, z, false, false);
      };

      // North wall (lower cutaway parapet for windows if along outer north edge)
      if (room.y <= 10) {
        buildWall(rw, WALL_T, cx, z0, 0.72);
      } else {
        // Interior north wall with centered doorway gap
        const seg = Math.max(0.4, (rw - 1.3) / 2);
        buildWall(seg, WALL_T, x0 + seg / 2, z0, WALL_H * 0.85);
        buildWall(seg, WALL_T, x1 - seg / 2, z0, WALL_H * 0.85);
      }

      // South wall (short front cutaway rim so camera has a clear dollhouse view!)
      const southH = room.y + room.h >= 88 ? 0.42 : WALL_H * 0.82;
      buildWall(rw, WALL_T, cx, z1, southH);

      // West & East walls
      const westH = room.x <= 8 ? WALL_H : WALL_H * 0.85;
      const eastH = room.x + room.w >= 90 ? WALL_H : WALL_H * 0.85;
      buildWall(WALL_T, rd, x0, cz, westH);
      buildWall(WALL_T, rd, x1, cz, eastH);

      buildFurnitureForRoom(room, apartmentGroup, mats, dynamicRefs);
    }
  }

  function syncDevices(props) {
    currentProps = props;
    const nextLayoutKey = JSON.stringify(props.layout?.rooms ?? []);
    if (nextLayoutKey !== layoutKey) {
      layoutKey = nextLayoutKey;
      rebuildArchitecture(props.layout);
    }

    const devices = props.devices ?? [];
    const seen = new Set();

    for (const dev of devices) {
      seen.add(dev.entity_id);
      let entry = deviceEntries.get(dev.entity_id);
      if (!entry) {
        entry = buildDeviceMesh(dev, mats);
        deviceEntries.set(dev.entity_id, entry);
        devicesGroup.add(entry.root);
      }
      entry.device = dev;

      // Update base position unless vacuum is currently roaming
      const wx = toWorldX(dev.x_pct);
      const wz = toWorldZ(dev.y_pct);
      entry.homeX = wx;
      entry.homeZ = wz;
      entry.root.position.set(wx, 0, wz);

      // Layer visibility dimming
      const layer = props.layer || 'all';
      const inLayer =
        layer === 'all' ||
        layer === 'cutover' ||
        (layer === 'climate' && ['climate', 'window', 'presence'].includes(dev.category)) ||
        (layer === 'lighting' && ['light', 'plug', 'media'].includes(dev.category)) ||
        (layer === 'air' && ['air_quality', 'leak', 'vacuum'].includes(dev.category));
      entry.root.visible = inLayer;

      // Update live visual state
      const { refs } = entry;
      if (dev.category === 'light' || dev.category === 'plug') {
        const isOn = dev.state === 'on';
        const colorHex = kelvinToHex(dev.attributes?.kelvin ?? 3200);
        const brightness = dev.attributes?.brightness != null ? dev.attributes.brightness / 100 : 1;
        if (refs.bulb) {
          refs.bulb.material.color.setHex(isOn ? colorHex : 0x7b7369);
          refs.bulb.material.emissive.setHex(isOn ? colorHex : 0x000000);
          refs.bulb.material.emissiveIntensity = isOn ? 0.55 + brightness * 0.95 : 0;
        }
        if (refs.pointLight) {
          refs.pointLight.color.setHex(colorHex);
          refs.pointLight.intensity = isOn ? (0.8 + brightness * 1.9) : 0;
        }
      } else if (dev.category === 'climate') {
        const heating = dev.state === 'heating';
        const cooling = dev.state === 'cooling';
        const paused = dev.state === 'paused_window';
        const barColor = heating ? 0xe06d3b : cooling ? 0x4ca3d9 : paused ? 0xd99b38 : 0x6f685f;
        if (refs.statusBar) {
          refs.statusBar.material.color.setHex(barColor);
          refs.statusBar.material.emissive.setHex(heating || cooling || paused ? barColor : 0x000000);
          refs.statusBar.material.emissiveIntensity = heating || cooling ? 1.1 : paused ? 0.6 : 0;
        }
        if (refs.plume) {
          refs.plume.children.forEach((ribbon) => {
            ribbon.material.color.setHex(heating ? 0xe67a45 : 0x4ca3d9);
            ribbon.visible = heating || cooling;
          });
        }
      } else if (dev.category === 'leak') {
        const wet = dev.state === 'wet';
        if (refs.statusBar) {
          refs.statusBar.material.color.setHex(wet ? 0xd9483b : 0x5c8a5e);
          refs.statusBar.material.emissive.setHex(wet ? 0xd9483b : 0x000000);
          refs.statusBar.material.emissiveIntensity = wet ? 1.4 : 0;
        }
        if (refs.puddle) refs.puddle.material.opacity = wet ? 0.72 : 0;
        if (refs.alertRing) refs.alertRing.material.opacity = wet ? 0.9 : 0;
      } else if (dev.category === 'window') {
        const open = dev.state === 'open';
        if (refs.sash) {
          refs.sash.position.y = open ? 1.44 : 1.12;
        }
        if (refs.statusBar) {
          refs.statusBar.material.color.setHex(open ? 0xd98a36 : 0x5c8a5e);
          refs.statusBar.material.emissive.setHex(open ? 0xd98a36 : 0x000000);
          refs.statusBar.material.emissiveIntensity = open ? 0.9 : 0;
        }
      } else if (dev.category === 'air_quality' && refs.statusBar) {
        const alert = dev.state === 'alert';
        refs.statusBar.material.color.setHex(alert ? 0xd9483b : 0x5d9391);
        refs.statusBar.material.emissive.setHex(alert ? 0xd9483b : 0x4e8684);
        refs.statusBar.material.emissiveIntensity = alert ? 1.2 : 0.45;
      } else if (dev.category === 'presence' && refs.statusBar) {
        const occ = dev.state === 'occupied';
        refs.statusBar.material.color.setHex(occ ? 0x6f9460 : 0x777068);
        refs.statusBar.material.emissive.setHex(occ ? 0x6f9460 : 0x000000);
        refs.statusBar.material.emissiveIntensity = occ ? 0.8 : 0;
      } else if (dev.category === 'media' && refs.statusBar) {
        const playing = dev.state === 'playing';
        refs.statusBar.material.color.setHex(playing ? 0x7ea16b : 0x777068);
        refs.statusBar.material.emissive.setHex(playing ? 0x7ea16b : 0x000000);
        refs.statusBar.material.emissiveIntensity = playing ? 0.95 : 0;
      } else if (dev.category === 'vacuum' && refs.led) {
        const cleaning = dev.state === 'cleaning';
        refs.led.material.color.setHex(cleaning ? 0x6eb56c : 0x8ea4b8);
        refs.led.material.emissive.setHex(cleaning ? 0x6eb56c : 0x000000);
        refs.led.material.emissiveIntensity = cleaning ? 1.1 : 0;
      }

      // Cutover mode highlights live vs simulated hardware on selection rings
      const isSelected = dev.entity_id === props.selectedId;
      const isHovered = dev.entity_id === hoveredEntityId;
      if (refs.selRing) {
        if (isSelected) {
          refs.selRing.material.color.setHex(0x88a870);
          refs.selRing.material.opacity = 0.95;
        } else if (isHovered) {
          refs.selRing.material.color.setHex(0xdfc69a);
          refs.selRing.material.opacity = 0.72;
        } else if (layer === 'cutover') {
          refs.selRing.material.color.setHex(dev.hardware_status === 'live' ? 0x6da365 : 0x9c8264);
          refs.selRing.material.opacity = 0.65;
        } else {
          refs.selRing.material.opacity = 0;
        }
      }
    }

    for (const [id, entry] of deviceEntries.entries()) {
      if (!seen.has(id)) {
        devicesGroup.remove(entry.root);
        deviceEntries.delete(id);
      }
    }

    // Atmosphere & lighting mood based on home_mode
    const mode = String(props.summary?.home_mode || 'Home').toLowerCase();
    const isMovie = mode === 'movie';
    const isSleep = mode === 'sleep';
    const isAway = mode === 'away';
    sunLight.intensity = isSleep ? 0.25 : isMovie ? 0.42 : isAway ? 0.95 : 1.38;
    sunLight.color.setHex(isSleep ? 0x7c97c2 : isMovie ? 0xdba974 : 0xfff0d9);
    hemiLight.intensity = isSleep ? 0.35 : isMovie ? 0.45 : 0.96;

    // TV screen glow during Movie mode
    if (dynamicRefs.tvScreen) {
      dynamicRefs.tvScreen.material.emissive.setHex(isMovie ? 0x5889b8 : 0x000000);
      dynamicRefs.tvScreen.material.emissiveIntensity = isMovie ? 0.95 : 0;
    }

    // Stove burner glow when cooking plug is ON
    const cookingOn = devices.some((d) => d.entity_id === 'switch.kitchen_cooking' && d.state === 'on');
    for (const burner of dynamicRefs.burners) {
      burner.material.emissive.setHex(cookingOn ? 0xe85a24 : 0x000000);
      burner.material.emissiveIntensity = cookingOn ? 1.2 : 0;
    }

    // Subtle leak tint on room floor
    const roomSummary = props.roomSummary || {};
    for (const [roomId, floorMesh] of dynamicRefs.roomFloors.entries()) {
      const stat = roomSummary[roomId];
      if (stat?.active_leaks > 0) {
        floorMesh.material.color.setHex(0xf2b5ac);
      } else {
        floorMesh.material.color.setHex(0xffffff);
      }
    }
  }

  function setCameraPreset(preset) {
    const map = {
      iso: { pos: new THREE.Vector3(0.3, 10.4, 11.2), target: new THREE.Vector3(0, 0.25, 0.45) },
      top: { pos: new THREE.Vector3(0, 15.2, 0.5), target: new THREE.Vector3(0, 0, 0.1) },
      living_room: { pos: new THREE.Vector3(-3.8, 5.6, 5.6), target: new THREE.Vector3(-3.4, 0.5, -1.0) },
      bedroom: { pos: new THREE.Vector3(5.2, 5.8, 5.2), target: new THREE.Vector3(3.6, 0.5, -1.0) },
      kitchen: { pos: new THREE.Vector3(-5.2, 4.9, 6.8), target: new THREE.Vector3(-4.6, 0.6, 2.8) },
    };
    const goal = map[preset] || map.iso;
    cameraGoal = { pos: goal.pos.clone(), target: goal.target.clone() };
  }

  function focusDevice(entityId) {
    const entry = deviceEntries.get(entityId);
    if (!entry) return;
    const t = new THREE.Vector3(entry.homeX, 0.5, entry.homeZ);
    cameraGoal = {
      pos: new THREE.Vector3(entry.homeX + 2.8, 5.4, entry.homeZ + 4.4),
      target: t,
    };
  }

  // Raycasting for hover + click
  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  let downPos = null;

  function pickEntity(event) {
    const rect = renderer.domElement.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointer, camera);
    const hits = raycaster.intersectObjects(devicesGroup.children, true);
    for (const hit of hits) {
      if (hit.object?.userData?.entityId) {
        return {
          entityId: hit.object.userData.entityId,
          x: event.clientX - rect.left,
          y: event.clientY - rect.top,
        };
      }
    }
    return null;
  }

  function onPointerDown(event) {
    downPos = { x: event.clientX, y: event.clientY };
    cameraGoal = null; // user took manual orbit control
  }

  function onPointerMove(event) {
    const hit = pickEntity(event);
    const nextHover = hit?.entityId ?? null;
    if (nextHover !== hoveredEntityId) {
      hoveredEntityId = nextHover;
      renderer.domElement.style.cursor = nextHover ? 'pointer' : 'grab';
      syncDevices(currentProps);
    }
    callbacks?.onHover?.(hit);
  }

  function onPointerUp(event) {
    if (!downPos) return;
    const dist = Math.hypot(event.clientX - downPos.x, event.clientY - downPos.y);
    downPos = null;
    if (dist < 6) {
      const hit = pickEntity(event);
      if (hit?.entityId) {
        callbacks?.onSelect?.(hit.entityId);
      }
    }
  }

  function onDoubleClick(event) {
    const hit = pickEntity(event);
    if (hit?.entityId) {
      callbacks?.onToggle?.(hit.entityId);
    }
  }

  renderer.domElement.addEventListener('pointerdown', onPointerDown);
  renderer.domElement.addEventListener('pointermove', onPointerMove);
  renderer.domElement.addEventListener('pointerup', onPointerUp);
  renderer.domElement.addEventListener('dblclick', onDoubleClick);

  const resize = () => {
    const width = Math.max(container.clientWidth, 1);
    const height = Math.max(container.clientHeight, 1);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    renderer.setSize(width, height);
  };
  const observer = new ResizeObserver(resize);
  observer.observe(container);
  resize();

  const mql = window.matchMedia?.('(prefers-color-scheme: dark)');
  const syncTheme = () => {
    const themeAttr = container.closest('.commons-theme')?.getAttribute('data-theme');
    const dark = themeAttr === 'dark' || (themeAttr !== 'light' && Boolean(mql?.matches));
    applyTheme(dark);
  };
  syncTheme();
  mql?.addEventListener?.('change', syncTheme);

  syncDevices(initialProps);

  const clock = new THREE.Clock();
  let disposed = false;

  const projVec = new THREE.Vector3();
  let lastLabelFrame = 0;

  function emitRoomLabels() {
    if (!callbacks?.onRoomLabels) return;
    const width = container.clientWidth;
    const height = container.clientHeight;
    if (!width || !height) return;
    const rooms = currentProps.layout?.rooms ?? [];
    const rs = currentProps.roomSummary || {};
    const labels = [];
    for (const room of rooms) {
      const cx = toWorldX(room.x + room.w / 2);
      const cz = toWorldZ(room.y + room.h / 2);
      projVec.set(cx, 1.85, cz);
      projVec.project(camera);
      if (projVec.z > 1) continue;
      const sx = (projVec.x * 0.5 + 0.5) * width;
      const sy = (-projVec.y * 0.5 + 0.5) * height;
      const stat = rs[room.id];
      labels.push({
        id: room.id,
        name: room.name,
        tempF: typeof stat?.temp_f === 'number' ? stat.temp_f : null,
        leak: Boolean(stat?.active_leaks > 0),
        x: Math.round(sx),
        y: Math.round(sy),
      });
    }
    callbacks.onRoomLabels(labels);
  }

  renderer.setAnimationLoop(() => {
    if (disposed) return;
    const dt = Math.min(clock.getDelta(), 0.05);
    const elapsed = clock.elapsedTime;
    lastLabelFrame += 1;
    if (lastLabelFrame % 4 === 1) {
      emitRoomLabels();
    }

    // Smooth camera fly-to
    if (cameraGoal) {
      camera.position.lerp(cameraGoal.pos, 0.1);
      controls.target.lerp(cameraGoal.target, 0.1);
      if (camera.position.distanceTo(cameraGoal.pos) < 0.06 && controls.target.distanceTo(cameraGoal.target) < 0.06) {
        cameraGoal = null;
      }
    }

    // Animate dynamic devices
    for (const entry of deviceEntries.values()) {
      const { device, refs } = entry;
      if (!device) continue;

      // PTAC airflow ribbons
      if (refs.plume && (device.state === 'heating' || device.state === 'cooling')) {
        refs.plume.children.forEach((ribbon, idx) => {
          const cycle = (elapsed * 0.9 + idx * 0.33) % 1;
          ribbon.position.y = 0.65 + cycle * 0.72;
          ribbon.material.opacity = Math.sin(cycle * Math.PI) * 0.55;
        });
      }

      // Purifier fan spin
      if (refs.fan) {
        const speed = device.state === 'turbo' ? 14 : device.state === 'medium' ? 7 : 3;
        refs.fan.rotation.y += dt * speed;
      }

      // Robot vacuum autonomous loop across apartment floor when cleaning
      if (refs.bot) {
        if (device.state === 'cleaning') {
          const t = elapsed * 0.55;
          const targetX = -2.2 + Math.cos(t) * 2.1;
          const targetZ = -0.2 + Math.sin(t * 1.5) * 1.8;
          refs.bot.position.set(targetX - entry.homeX, 0, targetZ - entry.homeZ);
          refs.bot.rotation.y = -Math.atan2(Math.cos(t * 1.5) * 1.5, -Math.sin(t));
        } else {
          refs.bot.position.lerp(new THREE.Vector3(0, 0, 0), 0.12);
          refs.bot.rotation.y = 0;
        }
      }

      // Sonos sound wave pulse when playing
      if (refs.soundRing) {
        if (device.state === 'playing') {
          const cycle = (elapsed * 0.85) % 1;
          const scale = 0.7 + cycle * 2.1;
          refs.soundRing.scale.set(scale, scale, 1);
          refs.soundRing.material.opacity = (1 - cycle) * 0.65;
        } else {
          refs.soundRing.material.opacity = 0;
        }
      }

      // Leak sensor alert beacon pulse
      if (refs.alertRing && device.state === 'wet') {
        const pulse = 0.85 + Math.sin(elapsed * 5.2) * 0.25;
        refs.alertRing.scale.set(pulse, pulse, 1);
      }
    }

    // Cooking PM2.5 haze over kitchen stove
    const pm25 = currentProps.summary?.pm25_ugm3 ?? 5;
    const hazeStrength = Math.max(0, Math.min(0.45, (pm25 - 18) / 140));
    const stoveX = toWorldX(22);
    const stoveZ = toWorldZ(86);
    for (const p of steamParticles) {
      if (hazeStrength > 0.02) {
        const c = (elapsed * 0.42 + p.phase) % 1;
        p.mesh.position.set(
          stoveX + Math.sin(elapsed + p.phase) * 0.28,
          1.05 + c * 1.35,
          stoveZ + Math.cos(elapsed * 0.8 + p.phase) * 0.22,
        );
        p.mesh.scale.setScalar(0.7 + c * 1.3);
        p.mesh.material.opacity = Math.sin(c * Math.PI) * hazeStrength;
      } else {
        p.mesh.material.opacity = 0;
      }
    }

    controls.update();
    renderer.render(scene, camera);
  });

  return {
    update(nextProps) {
      syncDevices(nextProps);
    },
    setCameraPreset,
    focusDevice,
    dispose() {
      if (disposed) return;
      disposed = true;
      observer.disconnect();
      mql?.removeEventListener?.('change', syncTheme);
      renderer.domElement.removeEventListener('pointerdown', onPointerDown);
      renderer.domElement.removeEventListener('pointermove', onPointerMove);
      renderer.domElement.removeEventListener('pointerup', onPointerUp);
      renderer.domElement.removeEventListener('dblclick', onDoubleClick);
      controls.dispose();
      renderer.setAnimationLoop(null);
      scene.traverse((obj) => {
        if (obj.geometry) obj.geometry.dispose();
        if (obj.material) {
          const list = Array.isArray(obj.material) ? obj.material : [obj.material];
          list.forEach((m) => m.dispose());
        }
      });
      woodTex?.dispose();
      tileTex?.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      renderer.domElement.remove();
    },
  };
}
