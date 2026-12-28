import { followCamera } from './rhinoCamera';
import { dress, rigDragon } from './rhinoModels';
import * as T from 'three';

const { sin, cos, PI } = Math;
const smooth = T.MathUtils.smoothstep;

function atelier(parent) {
  const resources = [];
  function keep(a) {
    resources.push(a);
    return a;
  }
  function group(holder, x = 0, y = 0, z = 0) {
    const node = new T.Group();
    node.position.set(x, y, z);
    holder.add(node);
    return node;
  }
  const root = group(parent);
  const ball = keep(new T.SphereGeometry(1, 16, 12));
  const spike = keep(new T.ConeGeometry(1, 1, 10));
  const rod = keep(new T.CylinderGeometry(1, 1, 1, 10));
  const cube = keep(new T.BoxGeometry());
  const matte = keep(new T.MeshStandardMaterial({ roughness: 0.68 }));
  const bright = keep(new T.MeshBasicMaterial());
  const sets = new Map();
  function part(holder, geometry, color, x, y, z, w, h, d, rx = 0, ry = 0, rz = 0, lit = false) {
    if (!sets.has(holder)) sets.set(holder, new Map());
    const map = sets.get(holder),
      key = geometry.id + '-' + lit;
    if (!map.has(key)) map.set(key, { geometry, lit, items: [] });
    const m = new T.Matrix4().makeRotationFromEuler(new T.Euler(rx, ry, rz));
    m.scale(new T.Vector3(w, h, d)).setPosition(x, y, z);
    map.get(key).items.push([m, color]);
  }
  function bake() {
    for (const [holder, map] of sets)
      for (const { geometry, lit, items } of map.values()) {
        const m = keep(new T.InstancedMesh(geometry, lit ? bright : matte, items.length));
        items.forEach(([matrix, color], i) => {
          m.setMatrixAt(i, matrix);
          m.setColorAt(i, new T.Color(color));
        });
        m.castShadow = !lit;
        m.receiveShadow = !lit;
        holder.add(m);
      }
    sets.clear();
  }
  function dispose() {
    root.removeFromParent();
    for (const r of resources) r.dispose();
  }
  return { root, keep, group, part, bake, dispose, ball, spike, rod, cube };
}

// A continuous dorsal line from muzzle to tail. Each section describes
// distance, height, half-width and half-depth, with smaller ventral plates.
function hide(keep, torso) {
  const n = 256,
    canvas = document.createElement('canvas');
  canvas.width = canvas.height = n;
  const c = canvas.getContext('2d');
  c.fillStyle = '#0b2226';
  c.fillRect(0, 0, n, n);
  let seed = 217;
  const rand = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  for (let j = -1; j <= 16; j++)
    for (let i = -1; i <= 16; i++) {
      const x = i * 16 + (j % 2 ? 8 : 0),
        y = j * 16,
        highlight = rand();
      const ramp = c.createLinearGradient(x - 4, y - 7, x + 6, y + 8);
      ramp.addColorStop(0, '#173a39');
      ramp.addColorStop(0.47, highlight > 0.9 ? '#caaf64' : '#6c9b75');
      ramp.addColorStop(0.78, '#276561');
      ramp.addColorStop(1, '#bcd5a1');
      c.fillStyle = ramp;
      c.beginPath();
      c.moveTo(x - 7.8, y - 7);
      c.quadraticCurveTo(x, y - 12, x + 7.8, y - 7);
      c.quadraticCurveTo(x + 8, y + 4, x, y + 10);
      c.quadraticCurveTo(x - 8, y + 4, x - 7.8, y - 7);
      c.fill();
    }
  const map = keep(new T.CanvasTexture(canvas));
  map.wrapT = map.wrapS = T.RepeatWrapping;
  map.colorSpace = T.SRGBColorSpace;
  const skin = keep(
    new T.MeshStandardMaterial({
      map,
      bumpMap: map,
      bumpScale: 0.014,
      roughness: 0.55,
      vertexColors: true,
      side: T.DoubleSide,
    }),
  );
  const profile = [
    [-1.66, 0.345, 0.06, 0.055],
    [-1.58, 0.39, 0.21, 0.11],
    [-1.32, 0.41, 0.225, 0.16],
    [-1.14, 0.555, 0.3, 0.24],
    [-0.98, 0.58, 0.302, 0.235],
    [-0.84, 0.44, 0.22, 0.224],
    [-0.68, 0.25, 0.265, 0.33],
    [-0.48, 0.08, 0.408, 0.46],
    [-0.28, 0.045, 0.454, 0.495],
    [0, 0, 0.38, 0.4],
    [0.28, -0.04, 0.313, 0.33],
    [0.5, -0.015, 0.35, 0.35],
    [0.72, -0.05, 0.25, 0.23],
    [1, -0.16, 0.18, 0.146],
    [1.32, -0.32, 0.119, 0.1],
    [1.63, -0.43, 0.073, 0.06],
    [1.88, -0.445, 0.049, 0.05],
    [2.13, -0.372, 0.005, 0.009],
  ];
  const path = new T.CatmullRomCurve3(profile.map(([z, y, w]) => new T.Vector3(z, y, w)));
  const depth = new T.CatmullRomCurve3(profile.map(([z, y, , h]) => new T.Vector3(z, y, h)));
  const geo = keep(new T.BufferGeometry()),
    p = [],
    uv = [],
    colors = [],
    indices = [];
  for (let j = 0; j <= 112; j++) {
    const t = j / 112,
      { x: z, y, z: w } = path.getPoint(t),
      h = depth.getPoint(t).z;
    for (let i = 0; i <= 36; i++) {
      const a = (i * PI) / 18,
        ridge = 1 + 0.03 * cos(8 * a) * sin(PI * t) + 0.011 * cos(76 * z);
      const x = sin(a) * w * ridge;
      p.push(x, y + h * cos(a) * ridge, z);
      uv.push((i / 36) * 2.1, 3 * t);
      const stripe = 0.5 + 0.5 * cos(z * 19 + sin(a) * 1.2);
      const tint = new T.Color(0xb8eddd).lerp(new T.Color(0x406c75), stripe * 0.7);
      if (cos(a) < -0.6) tint.setRGB(2.8, 1.52, 0.6);
      colors.push(tint.r, tint.g, tint.b);
      const k = j * 37 + i;
      if (i < 36 && j < 112) indices.push(k, k + 37, k + 1, k + 1, k + 37, k + 38);
    }
  }
  const attr = (key, array, size) => geo.setAttribute(key, new T.Float32BufferAttribute(array, size));
  attr('position', p, 3);
  attr('uv', uv, 2);
  attr('color', colors, 3);
  geo.setIndex(indices);
  geo.computeVertexNormals();
  const body = new T.Mesh(geo, skin);
  body.castShadow = body.receiveShadow = true;
  torso.add(body);
  return (time, flight) => {
    const positions = geo.attributes.position;
    for (let i = 0; i < positions.count; i++) {
      const z = p[3 * i + 2];
      if (z < 0.47) continue;
      const u = (z - 0.47) / 1.66;
      positions.setXY(
        i,
        p[3 * i] + u * u * 0.45 * sin(time * 3.3 - u * 3.7),
        p[3 * i + 1] + u * (flight ? 0.38 : 0.1) * cos(time * 3 - u),
      );
    }
    positions.needsUpdate = true;
  };
}

export function dragon(parent) {
  const { root: model, keep, group, part, bake, dispose, ball, spike } = atelier(parent);
  const teal = 0x18433e,
    scales = 0x315d4b,
    belly = 0xffc668,
    ink = 0x142848,
    amber = 0xc89c51;
  const torso = group(model, 0, 0.79, 0);
  const moveTail = hide(keep, torso);
  const head = group(torso, 0, 0.55, -1.135);
  const oval = (holder, color, ...args) => part(holder, ball, color, ...args);
  oval(head, ink, 0, -0.198, -0.288, 0.211, 0.015, 0.2);
  oval(head, teal, 0, -0.232, -0.273, 0.206, 0.056, 0.21);
  const wings = [],
    legs = [];
  const membrane = keep(new T.MeshStandardMaterial({ color: 0x82512b, side: T.DoubleSide, roughness: 0.48 }));
  for (const s of [-1, 1]) {
    oval(head, ink, s * 0.233, 0.024, -0.09, 0.08, 0.087, 0.094);
    oval(head, amber, s * 0.259, 0.027, -0.099, 0.066, 0.064, 0.074);
    oval(head, ink, s * 0.31, 0.025, -0.13, 0.013, 0.052, 0.011);
    oval(head, 0xffffcf, s * 0.314, 0.052, -0.147, 0.008, 0.009, 0.011);
    oval(head, ink, s * 0.134, -0.123, -0.43, 0.031, 0.034, 0.046);
    oval(head, teal, s * 0.21, 0.11, -0.037, 0.12, 0.048, 0.169, -0.34, 0, s * 0.22);
    for (let j = 0; j < 7; j++)
      part(
        head,
        spike,
        j % 2 ? 0xb39c74 : 0xdbc699,
        s * (0.192 + j * 0.027),
        0.18 + j * 0.052,
        0.15 + j * 0.066,
        0.112 - j * 0.014,
        0.234 - j * 0.012,
        0.098 - j * 0.012,
        0.85,
        0,
        -s * 0.36,
      );
    for (let j = 0; j < 4; j++)
      part(
        head,
        spike,
        0xd5bd89,
        s * 0.226,
        -0.026 + j * 0.045,
        0.15,
        0.054,
        0.28,
        0.056,
        1.4 - j * 0.11,
        0,
        -s * 0.86,
      );
    for (let j = 0; j < 3; j++)
      part(head, spike, 0xede1bf, s * 0.193, -0.21, -0.27 - j * 0.04, 0.015, 0.085, 0.018, PI);
    for (const t of [-1, 1]) {
      const leg = group(model, s * 0.305, 0.74, t * 0.426);
      oval(leg, teal, 0, -0.155, 0.032 * t, 0.19, 0.315, 0.194, -0.19 * t);
      oval(leg, scales, 0, -0.453, 0.047 * t, 0.094, 0.245, 0.111, 0.19 * t);
      oval(leg, teal, 0, -0.64, -0.071, 0.134, 0.076, 0.195);
      for (let j = -1; j <= 1; j++)
        part(leg, spike, belly, j * 0.078, -0.667, -0.259, 0.042, 0.15, 0.041, -PI / 2);
      legs.push(leg);
    }
    const wing = group(torso, s * 0.247, 0.274, -0.188);
    const elbow = new T.Vector3(s * 0.615, 0.611, 0.052);
    const tips = [
      [1.68, 0.83, 0.085],
      [1.47, 0.544, 0.295],
      [1.466, 0.447, 0.543],
      [1.088, 0.317, 0.641],
      [1.043, 0.129, 0.936],
      [0.734, 0.13, 0.838],
      [0.598, -0.039, 1.095],
      [0.296, 0.045, 0.806],
      [0.033, -0.034, 0.732],
      [0, 0, 0],
    ].map(([x, y, z]) => new T.Vector3(s * x * 1.32, y, z * 1.25));
    const vertices = [],
      tints = [];
    // Cambered, translucent membranes stretch between six finger bones.
    for (let j = 1; j < tips.length; j++) {
      function sample(u, v) {
        const pt = elbow.clone().lerp(tips[j - 1].clone().lerp(tips[j], v), u);
        const wave = sin(PI * u) * sin(PI * v);
        pt.y -= 0.085 * wave + 0.009 * sin(v * 19) * u;
        vertices.push(pt.x, pt.y, pt.z);
        const color = new T.Color(0x314133).lerp(
          new T.Color(0xe39b52),
          0.2 + 0.7 * wave + 0.08 * sin(v * 45 + u * 8),
        );
        tints.push(color.r, color.g, color.b);
      }
      for (let a = 0; a < 8; a++)
        for (let b = 0; b < 10; b++) {
          for (const [dx, dy] of [
            [0, 0],
            [1, 0],
            [1, 1],
            [0, 0],
            [1, 1],
            [0, 1],
          ])
            sample((a + dx) / 8, (b + dy) / 10);
        }
    }
    membrane.vertexColors = true;
    membrane.color.set(0xffffff);
    const web = keep(new T.BufferGeometry());
    web.setAttribute('color', new T.Float32BufferAttribute(tints, 3));
    web.setAttribute('position', new T.Float32BufferAttribute(vertices, 3));
    web.computeVertexNormals();
    wing.add(new T.Mesh(web, membrane));
    for (const i of [0, 2, 4, 6, 8, 9]) {
      const v = tips[i],
        center = elbow.clone().lerp(v, 0.5);
      const delta = v.clone().sub(elbow);
      const direction = new T.Quaternion().setFromUnitVectors(
        new T.Vector3(0, 1, 0),
        delta.clone().normalize(),
      );
      const r = new T.Euler().setFromQuaternion(direction);
      const width = i === 9 ? 0.063 : i === 0 ? 0.05 : 0.023;
      oval(
        wing,
        i === 0 ? belly : ink,
        center.x,
        center.y,
        center.z,
        width,
        delta.length() * 0.57,
        width,
        r.x,
        r.y,
        r.z,
      );
    }
    part(wing, spike, belly, elbow.x, elbow.y + 0.075, elbow.z, 0.063, 0.264, 0.06, 0.15, 0, -s * 0.49);
    wings.push({ wing, s });
  }
  for (let i = 0; i < 14; i++) {
    const z = -0.86 + i * 0.127;
    const y = z < -0.48 ? 0.75 - i * 0.072 : 0.51 - 0.28 * (z + 0.48);
    part(torso, spike, 0xb58c52, 0, y, z, 0.047, 0.24 - i * 0.008, 0.104, 0.57);
  }
  bake();
  const drake = keep(dress(model, 'dragon', rigDragon, [...model.children]));
  function animate(t, flying, walking = false) {
    if (drake.rig) return drake.rig.animate(t, flying, walking);
    const beat = sin(t * 8.2);
    torso.position.y = 0.79 + (flying ? 0.064 * beat : 0.021 * sin(t * 2.67));
    moveTail(t, flying);
    head.rotation.y = 0.045 * sin(t * 1.49);
    for (const { wing, s } of wings) {
      wing.rotation.z = s * (flying ? -0.25 + 0.68 * beat : 0.21 + 0.052 * sin(t * 2.65));
      wing.rotation.y = -s * (flying ? 0.07 : 1.14);
    }
    legs.forEach((limb, i) => {
      limb.rotation.x = flying
        ? -0.59 + 0.19 * sin(t * 6 + i * 2.13)
        : walking
          ? 0.48 * sin(t * 13 + (i === 0 || i === 3 ? 0 : PI))
          : 0;
    });
  }
  animate(0, false);
  return { model, animate, dispose };
}

export function rescue(scene, hero, camera, sound) {
  const { root, keep, group, part, bake, dispose, ball, rod, cube, spike } = atelier(scene);
  const rock = 0x39344a,
    metal = 0x253047,
    gold = 0xe49c41,
    flame = 0xffbe4e;
  const box = (...args) => part(root, cube, ...args);
  const glow = (holder, geometry, c, x, y, z, w, h, d) =>
    part(holder, geometry, c, x, y, z, w, h, d, 0, 0, 0, true);
  const baseZ = -18;
  const friend = dragon(root);
  friend.model.rotation.y = PI;
  const bars = group(root, 0, 0, baseZ + 2.99);
  const key = group(root);
  const ring = keep(new T.TorusGeometry(0.264, 0.074, 7, 20));
  glow(key, ring, 0xffd978, 0, 0.46, 0, 1, 1, 1);
  glow(key, cube, flame, 0, -0.175, 0, 0.128, 0.811, 0.13);
  glow(key, cube, flame, 0.114, -0.544, 0, 0.31, 0.129, 0.13);
  glow(key, cube, flame, 0.098, -0.316, 0, 0.263, 0.092, 0.118);
  for (let i = -4; i <= 4; i++) part(bars, rod, metal, 0.631 * i, 2.37, 0, 0.057, 4.74, 0.057);
  for (const y of [0.18, 4.65]) part(bars, cube, gold, 0, y, 0, 5.63, 0.15, 0.19);
  part(bars, cube, metal, 0, 1.97, 0.122, 1.1, 1.24, 0.211);
  part(bars, cube, gold, 0, 1.97, 0.249, 0.967, 1.105, 0.091);
  part(bars, ball, metal, 0, 2.102, 0.322, 0.173, 0.173, 0.043);
  part(bars, spike, metal, 0, 1.867, 0.329, 0.142, 0.427, 0.048);
  for (let i = 0; i < 21; i++) {
    for (let j = -3; j <= 3; j++)
      box((i + j) % 2 ? 0x49495d : 0x555368, j * 2, -0.214, 6 - i * 1.65, 1.98, 0.424, 1.64);
    if (i % 2 === 0) box(0xe7aa59, 0, 0.012, 6 - i * 1.65, 0.34, 0.022, 0.34, 0, PI / 4);
  }
  box(0x72344b, 0, 0.006, -4.44, 3.64, 0.013, 19.94);
  for (const s of [-1, 1]) {
    box(gold, s * 1.63, 0.021, -4.44, 0.077, 0.024, 19.94);
    for (let i = 0; i < 11; i++)
      part(root, rod, metal, s * 2.86, 2.45, baseZ + 3 - i * 0.608, 0.065, 4.9, 0.065);
    for (const z of [baseZ + 3, baseZ - 3]) {
      part(root, rod, metal, s * 2.86, 2.47, z, 0.196, 4.94, 0.196);
      for (const y of [0.26, 4.73]) part(root, rod, gold, s * 2.86, y, z, 0.24, 0.23, 0.24);
      part(root, spike, gold, s * 2.86, 5.227, z, 0.198, 0.592, 0.198);
    }
    box(metal, s * 2.86, 4.89, baseZ, 0.189, 0.19, 6.12);
    box(metal, 0, 4.89, baseZ + 3 * s, 5.9, 0.19, 0.19);
    for (let i = 0; i < 6; i++) {
      const z = 3 - 5.15 * i;
      part(root, rod, rock, s * 5.94, 5, z, 0.594, 10, 0.594);
      for (const y of [0.41, 7.78]) part(root, rod, gold, s * 5.94, y, z, 0.83, 0.24, 0.83);
      box(rock, s * 3.29, 9.14, z, 0.61, 6.97, 0.99, 0, 0, s * 0.998);
      box(metal, s * 6.79, 4.94, z, 1, 10, 5.1);
      glow(root, cube, 0x544684, s * 6.24, 4.44, z - 2.41, 0.08, 6.69, 2.94);
      part(root, rod, gold, s * 5.04, 1.16, z, 0.107, 2.3, 0.107);
      part(root, spike, gold, s * 5.04, 2.41, z, 0.416, 0.428, 0.416, PI);
      glow(root, ball, flame, s * 5.04, 2.85, z, 0.266, 0.472, 0.266);
    }
  }
  box(rock, 0, 5.01, -24, 18, 12, 0.94);
  glow(root, ball, 0x93c3ed, 0, 6.61, -23.48, 3.52, 3.52, 0.09);
  for (let i = -3; i <= 3; i++) box(metal, i, 6.61, -23.29, 0.103, 7.34, 0.137);
  box(metal, 0, 6.61, -23.23, 7.22, 0.139, 0.211);
  for (let i = -4; i <= 4; i++) part(root, rod, metal, i * 0.63, 2.45, baseZ - 3, 0.054, 4.9, 0.054);
  const lamp = new T.PointLight(0x82ffce, 39, 13);
  lamp.position.set(0, 4, baseZ + 1.3);
  root.add(lamp);
  const spark = keep(new T.InstancedMesh(ball, keep(new T.MeshBasicMaterial({ color: 0xffdc71 })), 44));
  spark.frustumCulled = false;
  root.add(spark);
  const m = new T.Matrix4();
  bake();
  let t, unlock, vy;
  const follow = followCamera();
  function reset() {
    follow.reset();
    t = vy = 0;
    unlock = -1;
    hero.position.set(0, 0, 2);
    hero.rotation.set(0, 0, 0);
    friend.model.position.set(-1.27, 0, baseZ);
    friend.model.rotation.y = PI;
    spark.visible = false;
    key.visible = true;
    bars.position.y = 0;
  }
  reset();
  function step(dt, x, forward, jump) {
    t += dt;
    const pos = hero.position;
    const narrow = camera.aspect < 0.8;
    if (unlock < 0) {
      const pace = (7.8 * dt) / Math.max(1, Math.hypot(x, forward));
      pos.x = T.MathUtils.clamp(pos.x + pace * x, -4.26, 4.26);
      pos.z = T.MathUtils.clamp(pos.z - pace * forward, -12.96, 3);
      if (x || forward) hero.rotation.y = Math.atan2(-x, forward);
      if (jump && pos.y === 0) {
        vy = 10;
        sound.play('jump');
      }
      vy -= 24 * dt;
      pos.y = Math.max(0, pos.y + dt * vy);
      if (Math.abs(pos.x) < 1.85 && pos.z <= -12.42 && pos.y < 0.12) {
        unlock = 0;
        sound.play('lock');
      }
    } else {
      const before = unlock;
      unlock += dt;
      if (before < 0.69 && unlock >= 0.69) sound.play('gate');
      if (before < 1.54 && unlock >= 1.54) sound.play('magic');
      pos.y = 0;
    }
    const u = Math.max(0, unlock),
      opening = smooth(u, 0.66, 1.57),
      flight = smooth(u, 1.53, 3.67);
    key.visible = u < 0.68;
    key.position.set(
      0,
      2.96 + 0.115 * sin(t * 3.55) - 0.71 * smooth(u, 0, 0.65),
      -14.08 - 0.48 * smooth(u, 0, 0.64),
    );
    key.rotation.y = sin(t * 2) * 0.47 + u * 4;
    bars.position.y = opening * 5.63;
    const dragonPos = friend.model.position;
    dragonPos.set(
      -1.27 * (1 - opening) + 0.71 * sin(PI * flight),
      flight * 4.56 + 0.1 * (1 + sin(9 * t)) * opening,
      baseZ + 8.33 * flight,
    );
    friend.model.rotation.y = PI + 0.69 * flight + 0.14 * (1 - opening);
    friend.animate(t, u > 1.26);
    spark.visible = u > 0.6 && u < 3.89;
    if (spark.visible)
      for (let i = 0; i < spark.count; i++) {
        const phase = (i * 0.213 + u * 0.66) % 1;
        const size = 0.064 * sin(phase * PI);
        m.makeScale(size, size, size).setPosition(
          dragonPos.x + sin(i * 7) * phase * 3,
          dragonPos.y + phase * 3.61,
          dragonPos.z + cos(i * 7) * phase * 3,
        );
        spark.setMatrixAt(i, m);
      }
    spark.instanceMatrix.needsUpdate = true;
    const zoom = smooth(u, 0, 1.46);
    const far = narrow ? 10 : 7.4;
    const focus = follow.track(pos, dt);
    camera.position.set(
      focus.x * (1 - zoom) - 3.7 * zoom,
      4.17 + 0.52 * focus.y + 1.73 * flight,
      focus.z + far - zoom * 3.8 + flight * 4,
    );
    camera.lookAt(
      focus.x * 0.52 * (1 - zoom) + dragonPos.x * zoom,
      1.73 + flight * 3.68,
      focus.z - 4.34 + zoom * (dragonPos.z - focus.z + 4.34),
    );
    const hint =
      unlock < 0
        ? Math.abs(pos.x) > 1.85
          ? 'Line up with the golden key'
          : 'Walk to the cage with your key'
        : u < 1.55
          ? 'The lock is turning…'
          : 'The dragon is free!';
    return {
      hint,
      progress:
        unlock < 0
          ? Math.round(Math.max(0, (2 - pos.z) / 14.96) * 75)
          : 75 + Math.floor(25 * smooth(u, 0, 4)),
      won: u >= 4,
    };
  }
  return {
    step,
    reset,
    dispose() {
      friend.dispose();
      dispose();
    },
  };
}
