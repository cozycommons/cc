import { followCamera } from './rhinoCamera';
import * as T from 'three';

// All four halls run toward -Z. Distances below are measured up the flight.
export function stairs(scene, hero, camera, sound, witch, level) {
  const grand = level === 14;
  const flight = level === 13;
  const descending = level === 10;
  const slope = flight ? 0.105 : descending ? -0.16 : grand ? 0.235 : 0.195;
  const end = flight ? 112 : descending ? 76 : grand ? 108 : 84;
  const gaps = flight
    ? [12, 45, 78]
    : descending
      ? [12, 28, 46, 64]
      : grand
        ? [15, 42, 70, 96]
        : [13, 40, 67];
  const checkpoints = flight
    ? [0, 33, 66, 99]
    : descending
      ? [0, 20, 38, 56]
      : grand
        ? [0, 29, 56, 83]
        : [0, 27, 54];
  const width = grand ? 5.4 : 4.55;
  const root = new T.Group();
  scene.add(root);
  const { sin, abs, max, min, PI } = Math;
  const clamp = T.MathUtils.clamp;
  const height = (d) => Math.floor(d) * slope;
  const center = (d) => (grand ? 1.5 * sin(d * 0.128) : 0);
  const gapAt = (d) => gaps.some((g) => d >= g && d < g + (flight ? 17 : 3));
  const brass = 0xe0ad58,
    oak = 0x784127,
    dark = 0x321d2b,
    gold = 0xffda88;
  const rug = flight ? 0x344799 : descending ? 0x236655 : grand ? 0x55277d : 0x99223b;
  const wood = grand ? 0x97654a : oak;
  const assets = new Set();
  function own(x) {
    assets.add(x);
    return x;
  }
  const block = own(new T.BoxGeometry());
  const orb = own(new T.SphereGeometry(0.5, 12, 8));
  const peak = own(new T.ConeGeometry(0.5, 1, 8));
  const satin = own(new T.MeshStandardMaterial({ roughness: 0.78 }));
  const lit = own(new T.MeshBasicMaterial());
  const batches = new Map();
  const scratch = new T.Object3D();
  function decor(color, x, y, z, a, b, c, rot = 0, geo = block, shine = false) {
    const mat = shine ? lit : satin;
    const key = geo.id + ':' + mat.id;
    if (!batches.has(key)) batches.set(key, { geo, mat, parts: [] });
    scratch.position.set(x, y, z);
    scratch.scale.set(a, b, c);
    scratch.rotation.set(0, 0, rot);
    scratch.updateMatrix();
    batches.get(key).parts.push([scratch.matrix.clone(), color]);
  }
  const materials = new Map();
  function prop(parent, color, x, y, z, a, b, c, geo = block, shine = false) {
    const key = color + ':' + shine;
    if (!materials.has(key))
      materials.set(
        key,
        own(shine ? new T.MeshBasicMaterial({ color }) : new T.MeshStandardMaterial({ color })),
      );
    const o = new T.Mesh(geo, materials.get(key));
    o.position.set(x, y, z);
    o.scale.set(a, b, c);
    parent.add(o);
    return o;
  }
  function group(x, y, z) {
    const o = new T.Group();
    root.add(o);
    o.position.set(x, y, z);
    return o;
  }
  for (let d = -14; d < end + 8; d++) {
    if (gapAt(d)) {
      if (descending) {
        for (const side of [-1, 1]) {
          decor(wood, side * (width - 0.43), height(d) - 0.37, -d - 0.5, 0.72, 0.23, 0.88, side * 0.39);
          decor(0x553126, side * (width - 0.3), height(d) - 1.25, -d - 0.5, 0.25, 1.65, 0.27, side * 0.32);
        }
        decor(0x141025, 0, height(d) - 5, -d - 0.5, width * 2, 0.15, 1.2);
      }
      continue;
    }
    const x = center(d + 0.5),
      y = height(d),
      z = -d - 0.5;
    decor(d % 2 ? wood : 0x6b412f, x, y - 0.21, z, width * 2, 0.42, 1.015);
    decor(rug, x, y + 0.01, z, grand ? 6 : 4.6, 0.024, 0.98);
    decor(0x451b2c, x, y - 0.12, z + 0.48, width * 2, 0.2, 0.055);
    const lip = gaps.some((g) => d === g - 1 || d === g - 2);
    for (const side of [-1, 1]) {
      const edge = x + side * (width - 0.14);
      decor(brass, x + side * (grand ? 2.85 : 2.13), y + 0.037, z, 0.073, 0.034, 1.01);
      decor(dark, edge, y + 0.65, z, 0.12, 1.52, 0.14);
      decor(brass, edge, y + 1.37, z, 0.235, 0.13, 1.07);
      if (d % 3 === 0) decor(brass, edge, y + 0.69, z, 0.21, 0.48, 0.21, 0, orb);
      if (lip) decor(0xffde53, x + side * 0.46, y + 0.069, z, 0.95, 0.065, 0.32, 0, block, true);
    }
    if (lip) decor(0xffbc3d, x, y + 0.07, z + 0.4, width * 2, 0.07, 0.16, 0, block, true);
  }
  for (let d = -12; d <= end + 8; d += 6) {
    const y = height(d),
      z = -d;
    decor(0x24162f, 0, y + 13, z, 21, 0.8, 6.18);
    decor(dark, 0, y + 12.5, z, 21, 0.52, 0.4);
    for (const side of [-1, 1]) {
      const x = side * 9.4;
      decor(grand ? 0x292b55 : 0x51314b, x, y + 2, z, 0.55, 24, 6.15);
      decor(0x39212c, x - side * 0.3, y - 1, z, 0.35, 7, 6);
      decor(wood, x - side * 0.58, y + 2.43, z, 0.38, 0.18, 6.1);
      decor(wood, x - side * 0.6, y + 4, z - 2.9, 0.72, 18, 0.65);
      decor(brass, x - side * 0.63, y + 8.88, z - 2.9, 0.97, 0.27, 0.91);
      // Tall leaded windows, velvet curtains and sconces.
      decor(0x425888, x - side * 0.32, y + 6, z, 0.1, 5.6, 3.8, 0, block, true);
      for (const k of [-1, 0, 1]) decor(dark, x - side * 0.46, y + 6, z + k * 1.65, 0.19, 5.85, 0.13);
      for (const h of [-2.73, 0, 2.73]) decor(dark, x - side * 0.46, y + 6 + h, z, 0.19, 0.15, 3.7);
      for (const k of [-1, 1]) {
        decor(rug, x - side * 0.66, y + 5.7, z + k * 2, 0.55, 6.9, 0.77);
        decor(brass, x - side * 0.66, y + 5.12, z + k * 2, 0.67, 0.33, 0.82);
      }
      decor(brass, side * 8.2, y + 3.33, z - 2.9, 1.28, 0.15, 0.25);
      decor(0xffdaa4, side * 7.8, y + 3.72, z - 2.9, 0.22, 0.73, 0.22);
      decor(0xffb438, side * 7.8, y + 4.35, z - 2.9, 0.34, 0.72, 0.34, 0, peak, true);
      if (d % 12 === 0) {
        decor(0x2b222a, side * 6.75, y - 0.67, z, 4, 0.31, 5.88);
        for (let k = -2; k <= 2; k++) decor(0xaa6439, side * 7.45, y + 0.33, z + k * 0.68, 0.36, 2, 0.58);
      }
    }
    if (d % 18 === 0) {
      decor(brass, 0, y + 11.47, z, 0.1, 2.4, 0.1);
      decor(brass, 0, y + 10.29, z, 4, 0.14, 0.14);
      for (let j = -2; j <= 2; j++) decor(gold, j * 0.85, y + 10.62, z, 0.27, 0.68, 0.27, 0, orb, true);
    }
  }
  if (flight)
    for (const g of gaps)
      for (let k = 1; k < 17; k += 2) {
        for (const side of [-1, 1]) {
          decor(
            0x7befff,
            side * 1.65,
            height(g + k) + 1.92 * sin((k * PI) / 17),
            -g - k,
            0.34,
            0.34,
            0.34,
            0,
            orb,
            true,
          );
        }
      }
  for (const d of checkpoints.slice(1)) {
    const x = center(d),
      y = height(d);
    decor(0x65ffd7, x, y + 0.07, -d - 0.12, width * 2, 0.08, 0.28, 0, block, true);
    for (const s of [-1, 1]) {
      decor(brass, x + s * (width - 0.2), y + 1.39, -d, 0.25, 2.78, 0.25);
      decor(0x70ffd3, x + s * (width - 0.2), y + 3, -d, 0.59, 0.82, 0.59, 0, orb, true);
    }
  }
  const exitX = center(end),
    exitY = height(end);
  decor(0x312031, 0, exitY + 3, -end - 1, 20, 18, 1);
  decor(0xffe1a8, exitX, exitY + 3.1, -end - 0.38, 5.2, 6.2, 0.1, 0, block, true);
  for (const side of [-1, 1]) {
    decor(brass, exitX + side * 2.8, exitY + 3, -end - 0.2, 0.42, 6.3, 0.5);
    decor(wood, exitX + side * 3.35, exitY + 3, -end - 0.15, 0.63, 6.5, 0.59);
  }
  decor(brass, exitX, exitY + 6.3, -end - 0.27, 6.98, 0.4, 0.5);
  for (const { geo, mat, parts } of batches.values()) {
    const mesh = own(new T.InstancedMesh(geo, mat, parts.length));
    parts.forEach(([matrix, color], i) => {
      mesh.setMatrixAt(i, matrix);
      mesh.setColorAt(i, new T.Color(color));
    });
    mesh.receiveShadow = mat === satin;
    root.add(mesh);
  }
  const glow = new T.PointLight(0xffc192, 18, 17);
  root.add(glow);
  root.add(new T.HemisphereLight(0xffdeb9, 0xa393e9, 1.4));
  const obstacles = [];
  function place(kind, d, x) {
    const m = group(center(d) + x, height(d), -d);
    const o = { m, kind, d, x, armed: -1 };
    obstacles.push(o);
    if (kind === 'fire') {
      prop(m, dark, 0, 0.09, 0, 3.08, 0.19, 1.16);
      for (let j = -3; j <= 3; j++) {
        prop(m, 0xff5e13, j * 0.4, 0.69, 0, 0.75, 1.41, 0.8, peak, true);
        prop(m, 0xffd553, j * 0.4, 0.51, 0.28, 0.52, 0.98, 0.5, peak, true);
      }
    } else if (kind === 'beam') {
      prop(m, 0x391f21, 0, 0.05, 0, 4.3, 0.1, 1.14);
      for (let i = -4; i <= 4; i++) prop(m, 0xff472c, i * 0.45, 0.116, 0, 0.27, 0.065, 0.9, block, true);
      const plank = prop(m, wood, 0, 6, 0, 4.09, 0.68, 1.05);
      for (const side of [-1, 1]) prop(plank, brass, side * 0.41, 0, 0, 0.08, 1.11, 1.07);
      o.plank = plank;
    } else if (kind === 'ghost') {
      prop(m, 0x95e4ff, 0, 1.54, 0, 1.7, 1.95, 1.47, orb, true);
      for (const side of [-1, 1]) {
        prop(m, 0x32254d, side * 0.28, 1.72, 0.67, 0.2, 0.36, 0.11, orb);
        prop(m, 0xb4f6ff, side * 0.93, 1.29, 0.03, 0.67, 0.43, 0.41, orb, true);
      }
      prop(m, 0x493373, 0, 1.23, 0.7, 0.4, 0.18, 0.1, orb);
      for (let j = -2; j <= 2; j++) prop(m, 0xa8efff, 0.32 * j, 0.8, 0, 0.57, 0.91, 0.84, orb, true);
    } else {
      for (const side of [-1, 1]) {
        const shoe = prop(m, 0xd53155, side * 0.55, 0.38, 0, 0.89, 0.63, 1.5, orb);
        prop(shoe, 0xfecd55, 0, 0.23, 0.31, 0.62, 0.35, 0.19);
        prop(shoe, 0x642446, 0, -0.31, 0, 0.82, 0.37, 0.89);
      }
    }
  }
  if (grand) {
    for (const d of [8, 34, 62, 88]) place('ghost', d, 0);
    for (const [d, x] of [
      [24, 1.7],
      [51, -1.65],
      [78, 1.5],
      [103, -1.45],
    ])
      place('shoes', d, x);
  } else if (!descending && !flight) {
    for (const [d, x] of [
      [7, -1.46],
      [34, 1.55],
      [61, -1.37],
    ])
      place('beam', d, x);
    for (const [d, x] of [
      [22, 1.5],
      [49, -1.47],
      [76, 1.4],
    ])
      place('fire', d, x);
  }
  const lockAt = grand ? 59 : level === 12 ? 30 : 0;
  const lock = lockAt ? kitoGate(root, center(lockAt), height(lockAt), -lockAt, sound) : null;
  let flying = false,
    from = 0,
    to = 0;
  let distance,
    lateral,
    feet,
    speedY,
    grace,
    buffer,
    chaser,
    time,
    checkpoint,
    active,
    won,
    delay,
    note,
    noteTime,
    facing;
  const follow = followCamera();
  const target = new T.Vector3();
  function recover() {
    follow.reset();
    flying = false;
    distance = checkpoint;
    lateral = center(distance);
    feet = height(distance);
    speedY = delay = buffer = facing = 0;
    grace = 0.14;
    chaser = distance - 6;
    active = false;
    won = false;
    for (const o of obstacles) o.armed = -1;
  }
  function reset() {
    lock?.reset();
    checkpoint = time = noteTime = 0;
    note = '';
    recover();
    pose(0);
  }
  function pose(dt) {
    hero.position.set(lateral, feet, -distance);
    hero.rotation.set(0, facing, 0);
    witch.position.set(
      center(chaser) + 1.87 + 0.49 * sin(time * 2),
      height(chaser) + 0.56 + 0.22 * sin(time * 3),
      -chaser,
    );
    witch.rotation.y = PI - Math.atan2(lateral - witch.position.x, max(0.01, distance - chaser));
    witch.visible = !won;
    glow.position.set(lateral, feet + 5.35, 2 - distance);
    const portrait = camera.aspect < 0.8;
    const radius = portrait ? 10.5 : 8.7;
    const xTarget = lateral * 0.62 + center(distance + 4) * 0.38;
    const yTarget = distance * slope + 5.65 + min(1.3, max(0, feet - height(distance)) * 0.53);
    const focus = follow.track(target.set(xTarget, yTarget, -distance), dt);
    camera.position.set(focus.x, focus.y, radius + focus.z);
    camera.lookAt(focus.x, -focus.z * slope + (descending ? 0.1 : 1.28), focus.z - 3.25);
  }
  function miss(text, kind) {
    if (delay) return;
    delay = 1.02;
    note = text;
    noteTime = 1.02;
    sound.play(kind);
  }
  function tick(dt, x, forward, jump, dragon, giraffe, spit) {
    time += dt;
    noteTime -= dt;
    if (delay > 0) {
      delay -= dt;
      if (note === 'Through the floor!') feet -= 8 * dt;
      if (delay <= 0) {
        recover();
        pose(0);
        note = 'Back at the lanterns';
        noteTime = 1.1;
      }
    } else if (!won) {
      const door = lock?.step(dt, hero, giraffe, spit);
      if (jump) buffer = 0.16;
      if (abs(x) + abs(forward) > 0.09 || jump) active = true;
      if (buffer > 0 && grace > 0) {
        const gap = gaps.find((g) => g >= distance - 1.3);
        if (flight && dragon && gap !== undefined) {
          flying = true;
          from = distance;
          to = gap + 19;
          speedY = 0;
        } else speedY = 11.7;
        grace = buffer = 0;
        sound.play('jump');
      }
      if (!dragon) flying = false;
      if (flying) forward = max(0.84, forward);
      const scale = (8.65 * dt) / max(1, Math.hypot(x, forward));
      distance = clamp(distance + forward * scale, checkpoint - 1, door && !door.open ? lockAt - 2.8 : end);
      // Guide both edge lanes through the narrower doorway over the final steps.
      const reachX = min(width - 0.55, 1.72 + (end - distance) * 0.55);
      lateral = clamp(lateral + x * scale, center(distance) - reachX, center(distance) + reachX);
      facing += (-x * 0.69 - facing) * (1 - Math.exp(-dt * 14));
      const floor = height(distance);
      if (flying) {
        const frac = clamp((distance - from) / (to - from), 0, 1);
        feet = distance * slope + 2.96 * sin(PI * frac);
        if (frac >= 1) {
          feet = floor;
          flying = false;
        }
      } else {
        speedY -= 25 * dt;
        feet += speedY * dt;
      }
      grace -= dt;
      buffer -= dt;
      if (
        !flying &&
        !gapAt(distance) &&
        feet >= floor - 0.4 &&
        feet <= floor + (grace > 0 ? 0.28 : 0.02) &&
        speedY <= 0
      ) {
        feet = floor;
        speedY = 0;
        grace = 0.13;
      }
      if (feet < floor - 0.65) miss('Through the floor!', 'fall');
      if (active && !door?.blocked) chaser += dt * (grand ? 4.68 : 4.13);
      chaser = max(chaser, distance - 6);
      if (chaser >= distance - 1.2) miss('The witch caught up!', 'catch');
      for (const d of checkpoints) {
        if (distance >= d && checkpoint < d && grace > 0 && !delay) {
          checkpoint = d;
          note = 'Lantern checkpoint';
          noteTime = 0.45;
          sound.play('magic');
        }
      }
      let hazard = '';
      for (const o of obstacles) {
        const ahead = o.d - distance;
        const { m, kind } = o;
        if (abs(ahead) > 26) {
          m.visible = false;
          continue;
        }
        m.visible = true;
        if (kind === 'ghost') {
          m.position.x = center(o.d) + sin(time * 1.52 + o.d) * 3.47;
          m.position.y = height(o.d) + 0.17 * sin(time * 3);
        }
        if (kind === 'shoes')
          m.children.forEach((shoe, i) => (shoe.position.y = 0.34 + 0.42 * max(0, sin(time * 8 + i * PI))));
        if (kind === 'fire')
          m.children
            .slice(1)
            .forEach((p, i) => (p.scale.y = (i % 2 ? 0.92 : 1.35) + 0.36 * sin(time * 9 + i * 2)));
        if (kind === 'beam') {
          if (o.armed < 0 && ahead < 7 && active) o.armed = time;
          const t = o.armed < 0 ? 0 : clamp((time - o.armed) / 0.72, 0, 1);
          o.plank.position.y = 6.35 - 5.97 * t * t;
          o.plank.rotation.z = (1 - t) * 0.18 * sin(time * 6);
        }
        const reach = kind === 'beam' ? 2.38 : kind === 'fire' ? 1.81 : 1.31;
        const dx = abs(m.position.x - lateral);
        if (ahead > 0 && ahead < 7.2)
          hazard =
            kind === 'beam'
              ? 'Falling beam · avoid the red stripe'
              : kind === 'fire'
                ? 'Jump or go around the flames'
                : kind === 'ghost'
                  ? 'Dodge the drifting ghost'
                  : 'Jump the dancing shoes';
        if (abs(ahead) < 0.83 && dx < reach && feet - height(o.d) < (kind === 'ghost' ? 2.23 : 1.35))
          miss(
            kind === 'ghost'
              ? 'Boo!'
              : kind === 'shoes'
                ? 'Tripped by the shoes!'
                : kind === 'fire'
                  ? 'Too hot!'
                  : 'Mind the beam!',
            'impact',
          );
      }
      if (noteTime <= 0) {
        const gap = gaps.find((d) => d >= distance);
        note =
          flight && flying
            ? 'Follow the blue lights · glide across'
            : flight && gap !== undefined
              ? dragon
                ? 'Jump once to fly across'
                : 'Switch to Dragon · jump to fly'
              : gap !== undefined && gap - distance < 5.5
                ? 'Jump at the gold stripe'
                : hazard ||
                  (!active
                    ? descending
                      ? 'Jump the broken stairs · outrun the witch'
                      : 'Climb the stairs · outrun the witch'
                    : distance - chaser < 4
                      ? 'The witch is close!'
                      : descending
                        ? 'Follow the lanterns downstairs'
                        : 'Follow the lanterns upstairs');
      }
      if (door?.blocked && !delay) note = door.hint;
      if (distance >= end - 0.32 && !delay && feet >= height(end) - 0.38) {
        won = true;
        note = 'Through the door!';
        sound.play('finish');
      }
    }
    pose(dt);
    return {
      hint: note,
      flying,
      progress: clamp(Math.round((distance / end) * 100), 0, won ? 100 : 99),
      won,
    };
  }
  function step(dt, x, forward, jump, dragon = false, giraffe = false, spit = false) {
    const steps = max(1, Math.ceil(dt * 60));
    let state;
    for (let i = 0; i < steps; i++)
      state = tick(dt / steps, x, forward, jump && !i, dragon, giraffe, spit && !i);
    return state;
  }
  reset();
  return {
    step,
    reset,
    dispose() {
      lock?.dispose();
      root.removeFromParent();
      for (const item of assets) item.dispose();
    },
  };
}

// The caller owns collision and pursuit. Keep the player at least 2.8 units
// in front of this gate until open, and suspend pursuit while blocked.
export function kitoGate(scene, x, y, z, sound) {
  const root = new T.Group(),
    gate = new T.Group();
  root.position.set(x, y, z);
  scene.add(root);
  root.add(gate);
  const box = new T.BoxGeometry(),
    bead = new T.SphereGeometry(1, 12, 8);
  const iron = new T.MeshStandardMaterial({ color: 0x422944, metalness: 0.3 });
  const brass = new T.MeshStandardMaterial({ color: 0xffbc54 });
  const acid = new T.MeshBasicMaterial({ color: 0xbaff27 });
  const core = new T.MeshBasicMaterial({ color: 0xffffc8 });
  function part(parent, geo, mat, x, y, z, w, h, d) {
    const mesh = new T.Mesh(geo, mat);
    mesh.position.set(x, y, z);
    mesh.scale.set(w, h, d);
    parent.add(mesh);
    return mesh;
  }
  for (let i = -7; i <= 7; i++) part(gate, box, iron, i * 0.85, 4, 0, 0.23, 8, 0.31);
  for (const h of [0.54, 4.8, 7.68]) {
    part(gate, box, iron, 0, h, 0, 12.6, 0.55, 0.6);
    part(gate, box, brass, 0, h, 0.32, 12.6, 0.11, 0.08);
  }
  part(gate, bead, brass, 0, 4.8, 0.35, 1.24, 1.24, 0.23);
  part(gate, bead, iron, 0, 4.8, 0.47, 1.08, 1.08, 0.24);
  const target = part(gate, bead, acid, 0, 4.8, 0.6, 0.87, 0.87, 0.22);
  part(gate, bead, iron, 0, 4.8, 0.76, 0.58, 0.58, 0.14);
  part(gate, bead, core, 0, 4.8, 0.88, 0.33, 0.33, 0.1);
  const stream = new T.Group();
  root.add(stream);
  const drops = Array.from({ length: 12 }, (_, i) =>
    part(stream, bead, i % 3 ? acid : core, 0, 0, 0, 0.14, 0.14, 0.14),
  );
  const origin = new T.Vector3(),
    mark = new T.Vector3(0, 4.8, 0.99);
  let clock, shot, open;
  function reset() {
    clock = 0;
    shot = -1;
    open = false;
    gate.visible = true;
    gate.scale.y = 1;
    stream.visible = false;
  }
  reset();
  function step(dt, hero, giraffe, spit) {
    clock += dt;
    const dz = hero.position.z - z;
    const nearby = dz >= 1.8 && dz <= 9 && Math.abs(hero.position.x - x) <= 6.5;
    target.scale.x = target.scale.y = 0.86 + 0.1 * Math.sin(clock * 6);
    if (shot < 0 && nearby && giraffe && spit) {
      origin.copy(hero.position).sub(root.position);
      origin.y += 3.65;
      origin.z -= 1.8;
      stream.visible = true;
      shot = 0;
      sound.play('tap');
    }
    if (shot >= 0 && !open) {
      const last = shot;
      shot += dt;
      if (last < 0.4 && shot >= 0.4) sound.play('break');
      for (const [i, p] of drops.entries()) {
        const t = T.MathUtils.clamp((shot - i * 0.013) / 0.4, 0, 1);
        p.position.lerpVectors(origin, mark, t);
        p.position.y += Math.sin(Math.PI * t) * 0.64;
        const splash = Math.max(0, shot - 0.4 - i * 0.013);
        p.position.x += Math.sin(i * 2.4) * splash * 6;
        p.position.y += Math.cos(i * 2.4) * splash * 5 - 18 * splash * splash;
        p.position.z += splash * 2;
        p.scale.setScalar((i === 0 ? 0.24 : 0.13) * Math.min(1, Math.max(0, (0.84 - shot) * 5)));
      }
      gate.scale.y = T.MathUtils.clamp((0.84 - shot) / 0.44, 0, 1);
      if (shot >= 0.84) {
        open = true;
        gate.visible = stream.visible = false;
      }
    }
    const blocked = !open && (nearby || shot >= 0);
    const hint = !blocked
      ? ''
      : shot >= 0
        ? 'Acid is melting the lock!'
        : giraffe
          ? 'F · Spit at the glowing lock'
          : 'Switch to Kito · F to spit';
    return { blocked, hint, open };
  }
  return {
    step,
    reset,
    dispose() {
      root.removeFromParent();
      for (const item of [box, bead, iron, brass, acid, core]) item.dispose();
    },
  };
}
