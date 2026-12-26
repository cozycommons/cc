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

export function dragon(parent) {
  const { root: model, keep, group, part, bake, dispose, ball, spike } = atelier(parent);
  const teal = 0x197975,
    scales = 0x2ab69d,
    belly = 0xffc668,
    ink = 0x142848,
    amber = 0xff963a;
  const torso = group(model, 0, 0.79, 0);
  const neck = group(torso, 0, 0.29, -0.49);
  const oval = (holder, color, ...args) => part(holder, ball, color, ...args);
  oval(torso, teal, 0, 0, 0, 0.43, 0.46, 0.78);
  oval(torso, belly, 0, -0.135, -0.185, 0.362, 0.37, 0.626);
  oval(torso, scales, 0, 0.186, -0.4, 0.404, 0.535, 0.424, -0.38);
  oval(neck, teal, 0, 0.089, -0.092, 0.338, 0.433, 0.389, -0.49);
  oval(neck, belly, 0, 0.024, -0.218, 0.286, 0.349, 0.298, -0.49);
  const head = group(neck, 0, 0.396, -0.257);
  oval(head, scales, 0, 0, 0, 0.416, 0.377, 0.453);
  oval(head, belly, 0, -0.179, -0.33, 0.308, 0.136, 0.339);
  oval(head, ink, 0, -0.112, -0.361, 0.32, 0.048, 0.325);
  oval(head, teal, 0, -0.026, -0.373, 0.324, 0.147, 0.322);
  const wings = [],
    legs = [];
  const membrane = keep(new T.MeshStandardMaterial({ color: 0x1f888b, side: T.DoubleSide, roughness: 0.48 }));
  for (const s of [-1, 1]) {
    oval(head, ink, s * 0.301, 0.056, -0.255, 0.119, 0.144, 0.118);
    oval(head, belly, s * 0.331, 0.057, -0.282, 0.107, 0.122, 0.108);
    oval(head, ink, s * 0.365, 0.055, -0.337, 0.067, 0.096, 0.061);
    oval(head, 0xfffff5, s * 0.39, 0.1, -0.379, 0.024, 0.029, 0.021, 0, 0, 0, true);
    oval(head, ink, s * 0.145, 0.059, -0.618, 0.041, 0.035, 0.055);
    oval(head, teal, s * 0.271, 0.195, -0.201, 0.181, 0.061, 0.11, -0.22, 0, s * 0.14);
    part(head, spike, belly, s * 0.281, 0.346, 0.17, 0.098, 0.584, 0.105, 0.75, 0, -s * 0.39);
    part(head, spike, teal, s * 0.487, 0.14, 0.139, 0.104, 0.437, 0.176, 0.31, 0, -s * 1.12);
    part(head, spike, 0xfff1bf, s * 0.249, -0.134, -0.546, 0.034, 0.114, 0.034, PI);
    for (let i = 0; i < 6; i++)
      oval(torso, scales, s * 0.373, 0.13 * sin(i * 0.62), -0.39 + i * 0.142, 0.064, 0.083, 0.122);
    for (const t of [-1, 1]) {
      const leg = group(model, s * 0.278, 0.74, t * 0.426);
      oval(leg, teal, 0, -0.155, 0.032 * t, 0.161, 0.298, 0.194, -0.19 * t);
      oval(leg, scales, 0, -0.453, 0.047 * t, 0.114, 0.251, 0.111, 0.19 * t);
      oval(leg, teal, 0, -0.64, -0.071, 0.154, 0.105, 0.22);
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
    ].map(([x, y, z]) => new T.Vector3(s * x, y, z));
    const vertices = [];
    for (let i = 1; i < tips.length; i++)
      for (const v of [elbow, tips[i - 1], tips[i]]) vertices.push(v.x, v.y, v.z);
    const web = keep(new T.BufferGeometry());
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
  for (let i = 0; i < 6; i++)
    part(torso, spike, amber, 0, 0.728 - i * 0.073, -0.342 + i * 0.18, 0.112, 0.335 - i * 0.023, 0.123, 0.46);
  const tail = [];
  let base = group(torso, 0, 0.019, 0.507);
  for (let i = 0; i < 6; i++) {
    const r = 0.217 - i * 0.031;
    oval(base, teal, 0, 0, 0.113, r, r, 0.219);
    part(base, spike, amber, 0, r, 0.103, 0.068, 0.19 - i * 0.018, 0.076, 0.67);
    tail.push(base);
    if (i < 5) base = group(base, 0, 0, 0.205);
  }
  oval(base, amber, 0, 0.1, 0.283, 0.121, 0.052, 0.265, -0.49);
  bake();
  function animate(t, flying) {
    const beat = sin(t * 8.2);
    torso.position.y = 0.79 + (flying ? 0.064 * beat : 0.021 * sin(t * 2.67));
    neck.rotation.x = 0.071 * sin(t * 2.31) + (flying ? -0.087 : 0);
    head.rotation.y = 0.16 * sin(t * 1.49);
    for (const { wing, s } of wings) {
      wing.rotation.z = s * (flying ? -0.25 + 0.68 * beat : 0.57 + 0.052 * sin(t * 2.65));
      wing.rotation.y = -s * (flying ? 0.07 : 0.63);
    }
    legs.forEach((limb, i) => {
      limb.rotation.x = flying ? -0.59 + 0.19 * sin(t * 6 + i * 2.13) : 0;
    });
    tail.forEach((joint, i) => {
      joint.rotation.y = 0.174 * sin(t * 3.3 - i * 0.61);
      joint.rotation.x = 0.154 * cos(t * 2.53 - i * 0.35);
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
  function reset() {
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
    camera.position.set(
      pos.x * (1 - zoom) - 3.7 * zoom,
      4.17 + 0.52 * pos.y + 1.73 * flight,
      pos.z + far - zoom * 3.8 + flight * 4,
    );
    camera.lookAt(
      pos.x * 0.52 * (1 - zoom) + dragonPos.x * zoom,
      1.73 + flight * 3.68,
      pos.z - 4.34 + zoom * (dragonPos.z - pos.z + 4.34),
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
