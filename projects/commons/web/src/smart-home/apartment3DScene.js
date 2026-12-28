import * as THREE from 'three';
import { buildArchitecture } from '@cozy/apartment-3d/architecture.js';
import { localLights } from '@cozy/apartment-3d/lighting.js';
import { floorTop } from '@cozy/apartment-3d/materials.js';
import { bindPicking, createPicker } from '@cozy/apartment-3d/picking.js';
import { mountRuntime } from '@cozy/apartment-3d/runtime.js';
import { home3DAdapter, toWorldX, toWorldZ } from './home3DAdapter';

function kelvinToHex(kelvin = 3200) {
  if (kelvin <= 2500) return 0xffb35c;
  if (kelvin <= 3100) return 0xffcf88;
  if (kelvin <= 3900) return 0xffe4b8;
  return 0xfff5e4;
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

export function buildDeviceMesh(device, mats) {
  const root = new THREE.Group();
  root.userData = { entityId: device.entity_id, category: device.category };
  const refs = {};

  if (device.category === 'light' || device.category === 'plug') {
    const isLampPlug = device.entity_id.includes('lamp') || device.entity_id.includes('office_light');
    const isKitchenPlug = device.entity_id.includes('kitchen_cooking');

    if (isKitchenPlug) {
      // Sleek matte smart kettle / cooking appliance on counter
      addCylinder(root, 0.17, 0.21, 0.34, 16, mats.darkMetal, 0, 1.155, 0);
      refs.bulb = addCylinder(root, 0.12, 0.12, 0.05, 16, mats.emissiveOff.clone(), 0, 1.33, 0, false);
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
      new THREE.MeshBasicMaterial({ color: 0x5dc8ff, side: THREE.DoubleSide, transparent: true, opacity: 0 }),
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
    puddle.position.set(0, floorTop + 0.004, 0);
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
    new THREE.MeshBasicMaterial({ color: 0x2994f7, side: THREE.DoubleSide, transparent: true, opacity: 0 }),
  );
  selRing.rotation.x = -Math.PI / 2;
  selRing.position.set(0, 0.052, 0);
  root.add(selRing);
  refs.selRing = selRing;

  // Tag every child mesh with entityId for raycasting
  root.traverse((obj) => {
    if (obj.isMesh) {
      obj.userData.entityId = device.entity_id;
      obj.userData.pickable = !obj.material.transparent || obj === refs.sash;
      if (!obj.userData.pickable) obj.material.depthWrite = false;
    }
  });

  return { root, refs };
}


export function mountApartment3D(container, initialProps, callbacks = {}) {
  return mountRuntime(container, callbacks, (runtime) => setupApartment(runtime, initialProps, callbacks, container));
}

function setupApartment({ scene, camera, rig, pool, canvas, invalidate, onDispose, materials: mats, lights }, initialProps, callbacks, container) {
  const setLocalLights = localLights(scene);
  let apartmentGroup, dynamicRefs, stove;
  const devicesGroup = new THREE.Group();
  const effectsGroup = new THREE.Group();
  scene.add(devicesGroup, effectsGroup);

  // Subtle cooking steam particles over kitchen
  const steamParticles = [];
  for (let i = 0; i < 6; i += 1) {
    const puff = new THREE.Mesh(
      new THREE.SphereGeometry(0.16 + (i % 3) * 0.05, 10, 10),
      new THREE.MeshBasicMaterial({ color: 0xf4f8fc, depthWrite: false, transparent: true, opacity: 0 }),
    );
    effectsGroup.add(puff);
    steamParticles.push({ mesh: puff, phase: i * 1.05 });
  }

  let layoutKey = '';
  const deviceEntries = new Map();

  let currentProps = initialProps;
  let hoveredEntityId = null;

  function rebuildArchitecture(layout, cooking) {
    if (apartmentGroup) pool.disposeOwned(apartmentGroup);
    const model = home3DAdapter(layout, cooking);
    const { root, refs } = buildArchitecture(model, mats);
    apartmentGroup = pool.track(root);
    scene.add(root);
    dynamicRefs = refs;
    stove = model.metadata.anchors.stove;
    lights.place(model.bounds);
    rig.setModel(model, refs.walls);
  }

  function updateRing(entry) {
    if (!entry) return;
    const { device: dev, refs } = entry;
    const { layer, selectedId } = currentProps;
    const isSelected = dev.entity_id === selectedId;
    const isHovered = dev.entity_id === hoveredEntityId;
    if (refs.selRing) {
      if (isSelected) {
        refs.selRing.material.color.copy(mats.selection.color);
        refs.selRing.material.opacity = 0.95;
      } else if (isHovered) {
        refs.selRing.material.color.setHex(0x7fcef7);
        refs.selRing.material.opacity = 0.72;
      } else if (layer === 'cutover') {
        refs.selRing.material.color.setHex(dev.hardware_status === 'live' ? 0x19aa89 : 0x70849d);
        refs.selRing.material.opacity = 0.65;
      } else {
        refs.selRing.material.opacity = 0;
      }
    }
  }

  function hover(hit) {
    const id = hit?.entityId ?? null;
    if (id !== hoveredEntityId) {
      const previous = hoveredEntityId;
      hoveredEntityId = id;
      updateRing(deviceEntries.get(previous));
      updateRing(deviceEntries.get(id));
      canvas.style.cursor = id ? 'pointer' : 'grab';
      invalidate();
    }
    callbacks.onHover?.(hit);
  }

  function syncDevices(props) {
    currentProps = props;
    const cooking = props.cooking ?? props.devices?.find((dev) => dev.entity_id === 'switch.kitchen_cooking');
    const nextLayoutKey = JSON.stringify([props.layout?.rooms, cooking?.x_pct, cooking?.y_pct]);
    if (nextLayoutKey !== layoutKey) {
      layoutKey = nextLayoutKey;
      rebuildArchitecture(props.layout, cooking);
    }

    const devices = props.devices ?? [];
    const sources = [];
    const seen = new Set();

    for (const dev of devices) {
      seen.add(dev.entity_id);
      let entry = deviceEntries.get(dev.entity_id);
      if (entry && entry.device.category !== dev.category) {
        pool.disposeOwned(entry.root);
        entry = null;
      }
      if (!entry) {
        entry = buildDeviceMesh(dev, mats);
        pool.track(entry.root);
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
          refs.bulb.material.color.setHex(isOn ? colorHex : 0x708093);
          refs.bulb.material.emissive.setHex(isOn ? colorHex : 0x000000);
          refs.bulb.material.emissiveIntensity = isOn ? 0.55 + brightness * 0.95 : 0;
        }
        if (isOn) sources.push({
          id: dev.entity_id, color: colorHex, intensity: 0.8 + brightness * 1.9,
          position: entry.root.position.clone().add(refs.bulb.position),
        });
      } else if (dev.category === 'climate') {
        const heating = dev.state === 'heating';
        const cooling = dev.state === 'cooling';
        const paused = dev.state === 'paused_window';
        const barColor = heating ? 0xe06d3b : cooling ? 0x4ca3d9 : paused ? 0xd99b38 : 0x617489;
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
        refs.statusBar.material.color.setHex(occ ? 0x35bd93 : 0x617489);
        refs.statusBar.material.emissive.setHex(occ ? 0x35bd93 : 0x000000);
        refs.statusBar.material.emissiveIntensity = occ ? 0.8 : 0;
      } else if (dev.category === 'media' && refs.statusBar) {
        const playing = dev.state === 'playing';
        refs.statusBar.material.color.setHex(playing ? 0x4ac7ee : 0x617489);
        refs.statusBar.material.emissive.setHex(playing ? 0x4ac7ee : 0x000000);
        refs.statusBar.material.emissiveIntensity = playing ? 0.95 : 0;
      } else if (dev.category === 'vacuum' && refs.led) {
        const cleaning = dev.state === 'cleaning';
        refs.led.material.color.setHex(cleaning ? 0x6eb56c : 0x8ea4b8);
        refs.led.material.emissive.setHex(cleaning ? 0x6eb56c : 0x000000);
        refs.led.material.emissiveIntensity = cleaning ? 1.1 : 0;
      }

      updateRing(entry);
    }
    for (const [id, entry] of deviceEntries.entries()) {
      if (!seen.has(id)) {
        pool.disposeOwned(entry.root);
        deviceEntries.delete(id);
      }
    }

    if (hoveredEntityId && !deviceEntries.get(hoveredEntityId)?.root.visible) hover(null);

    // Atmosphere & lighting mood based on home_mode
    const mode = String(props.summary?.home_mode || 'Home').toLowerCase();
    const isMovie = mode === 'movie';
    lights.mode(mode);
    setLocalLights(sources, props.selectedId);

    // TV screen glow during Movie mode
    if (dynamicRefs.tvScreen) {
      dynamicRefs.tvScreen.material.emissive.setHex(isMovie ? 0x5889b8 : 0x000000);
      dynamicRefs.tvScreen.material.emissiveIntensity = isMovie ? 0.95 : 0;
    }

    // Stove burner glow when cooking plug is ON
    const cookingOn = cooking?.state === 'on';
    for (const burner of dynamicRefs.burners) {
      burner.material.emissive.setHex(cookingOn ? 0xe85a24 : 0x000000);
      burner.material.emissiveIntensity = cookingOn ? 1.2 : 0;
    }

    syncFloorColors();
  }

  function syncFloorColors() {
    const roomSummary = currentProps.roomSummary || {};
    for (const [roomId, floorMesh] of dynamicRefs.roomFloors.entries()) {
      const stat = roomSummary[roomId];
      if (stat?.active_leaks > 0) {
        floorMesh.material.color.setHex(0xf2b5ac);
      } else {
        floorMesh.material.color.copy((floorMesh.userData.tiled ? mats.tileFloor : mats.woodFloor).color);
      }
    }
  }

  onDispose(bindPicking(canvas, createPicker(canvas, camera, devicesGroup, 'entityId'), {
    hover,
    select: (hit) => { if (hit) callbacks.onSelect?.(hit.entityId); },
    toggle: (hit) => callbacks.onToggle?.(hit.entityId),
  }));
  syncDevices(initialProps);
  const projVec = new THREE.Vector3();
  let lastLabels;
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
    const serialized = JSON.stringify(labels);
    if (serialized !== lastLabels) {
      lastLabels = serialized;
      callbacks.onRoomLabels(labels);
    }
  }

  function frame(dt, elapsed) {
    let active = false;
    // Animate dynamic devices
    for (const entry of deviceEntries.values()) {
      const { device, refs } = entry;
      if (!device || !entry.root.visible) continue;

      // PTAC airflow ribbons
      if (refs.plume && (device.state === 'heating' || device.state === 'cooling')) {
        active = true;
        refs.plume.children.forEach((ribbon, idx) => {
          const cycle = (elapsed * 0.9 + idx * 0.33) % 1;
          ribbon.position.y = 0.65 + cycle * 0.72;
          ribbon.material.opacity = Math.sin(cycle * Math.PI) * 0.55;
        });
      }

      // Purifier fan spin
      if (refs.fan && !['off', 'idle'].includes(device.state)) {
        active = true;
        const speed = device.state === 'turbo' ? 14 : device.state === 'medium' ? 7 : 3;
        refs.fan.rotation.y += dt * speed;
      }

      // Robot vacuum autonomous loop across apartment floor when cleaning
      if (refs.bot) {
        if (device.state === 'cleaning') {
          active = true;
          const t = elapsed * 0.55;
          const targetX = -2.2 + Math.cos(t) * 2.1;
          const targetZ = -0.2 + Math.sin(t * 1.5) * 1.8;
          refs.bot.position.set(targetX - entry.homeX, 0, targetZ - entry.homeZ);
          refs.bot.rotation.y = -Math.atan2(Math.cos(t * 1.5) * 1.5, -Math.sin(t));
        } else {
          refs.bot.position.multiplyScalar(0.88);
          if (refs.bot.position.lengthSq() > 0.0001) active = true;
          else refs.bot.position.set(0, 0, 0);
          refs.bot.rotation.y = 0;
        }
      }

      // Sonos sound wave pulse when playing
      if (refs.soundRing) {
        if (device.state === 'playing') {
          active = true;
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
        active = true;
        const pulse = 0.85 + Math.sin(elapsed * 5.2) * 0.25;
        refs.alertRing.scale.set(pulse, pulse, 1);
      }
    }

    // Cooking PM2.5 haze over kitchen stove
    const pm25 = currentProps.summary?.pm25_ugm3 ?? 5;
    const hazeStrength = Math.max(0, Math.min(0.45, (pm25 - 18) / 140));
    for (const p of steamParticles) {
      if (stove && hazeStrength > 0.02) {
        active = true;
        const c = (elapsed * 0.42 + p.phase) % 1;
        p.mesh.position.set(
          stove.x + Math.sin(elapsed + p.phase) * 0.28,
          1.05 + c * 1.35,
          stove.z + Math.cos(elapsed * 0.8 + p.phase) * 0.22,
        );
        p.mesh.scale.setScalar(0.7 + c * 1.3);
        p.mesh.material.opacity = Math.sin(c * Math.PI) * hazeStrength;
      } else {
        p.mesh.material.opacity = 0;
      }
    }

    return active;
  }

  return {
    update: syncDevices, frame, afterRender: emitRoomLabels,
    theme() {
      syncFloorColors();
      updateRing(deviceEntries.get(currentProps.selectedId));
    },
    api: {
      focusDevice(entityId) {
        const entry = deviceEntries.get(entityId);
        if (entry) rig.focusPoint(new THREE.Vector3(entry.homeX, 0.5, entry.homeZ), 6);
      },
    },
  };
}
