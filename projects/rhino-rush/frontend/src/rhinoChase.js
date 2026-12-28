import * as T from 'three';

const { sin, cos, min, max, PI } = Math;

export function createChase(scene) {
  const resources = [];
  function keep(value) {
    resources.push(value);
    return value;
  }
  const sphere = keep(new T.SphereGeometry(1, 10, 8));
  const cap = keep(new T.CylinderGeometry(0.85, 1, 1, 12));
  const fabrics = new Map();
  function part(parent, color, x, y, z, w, h, d, geo = sphere) {
    if (!fabrics.has(color)) fabrics.set(color, keep(new T.MeshLambertMaterial({ color })));
    const m = new T.Mesh(geo, fabrics.get(color));
    m.position.set(x, y, z);
    m.scale.set(w, h, d);
    m.castShadow = true;
    parent.add(m);
    return m;
  }
  function joint(parent, x, y, z) {
    const node = new T.Group();
    node.position.set(x, y, z);
    parent.add(node);
    return node;
  }
  function hunter(side) {
    const model = new T.Group();
    scene.add(model);
    const body = joint(model, 0, 0, 0);
    const coat = side === 1 ? 0xad462b : 0x606430;
    part(body, coat, 0, 1, 0, 0.28, 0.43, 0.21);
    part(body, 0x50372b, 0, 1, 0.2, 0.23, 0.29, 0.13);
    part(body, 0x996345, 0, 1.51, 0, 0.207, 0.245, 0.199);
    part(body, 0xb98a46, 0, 1.66, 0, 0.37, 0.05, 0.35, cap);
    part(body, 0xdfb361, 0, 1.765, 0, 0.227, 0.19, 0.22, cap);
    const limbs = [];
    for (const s of [-1, 1]) {
      part(body, 0x1a1822, s * 0.086, 1.53, -0.177, 0.025, 0.029, 0.026);
      const hip = joint(model, s * 0.127, 0.813, 0);
      part(hip, 0x534530, 0, -0.177, 0, 0.12, 0.236, 0.121);
      const knee = joint(hip, 0, -0.366, 0);
      part(knee, 0x4b422e, 0, -0.147, 0, 0.093, 0.206, 0.096);
      const boot = part(knee, 0x392523, 0, -0.356, -0.045, 0.117, 0.096, 0.18);
      const shoulder = joint(body, s * 0.294, 1.245, 0);
      part(shoulder, coat, 0, -0.137, 0, 0.096, 0.203, 0.102);
      const elbow = joint(shoulder, 0, -0.293, 0);
      part(elbow, 0x996345, 0, -0.142, 0, 0.078, 0.186, 0.08);
      const brush = joint(elbow, 0, -0.265, 0);
      part(brush, 0x5d391d, 0, -0.155, 0, 0.023, 0.236, 0.023);
      for (let j = -2; j <= 2; j++)
        part(brush, 0xffd65e, j * 0.036, -0.37, 0, 0.042, 0.175, 0.044).rotation.z = j * 0.21;
      brush.visible = false;
      limbs.push({ s, hip, knee, boot, shoulder, elbow, brush });
    }
    return { model, side, limbs, body, stride: 0 };
  }
  const hunters = [hunter(-1), hunter(1)];
  const warning = new T.Mesh(
    keep(new T.RingGeometry(1.37, 1.54, 48)),
    keep(new T.MeshBasicMaterial({ color: 0xff4c16, side: T.DoubleSide })),
  );
  warning.rotation.x = -PI / 2;
  const net = new T.Group();
  const rope = keep(new T.MeshBasicMaterial({ color: 0xffdb87, side: T.DoubleSide }));
  const cord = keep(new T.CylinderGeometry(0.026, 0.026, 1, 5));
  for (let i = -4; i <= 4; i++) {
    for (let j = 0; j < 2; j++) {
      const line = new T.Mesh(cord, rope);
      line.scale.y = 2 * Math.sqrt(2.25 - (i * 0.3) ** 2);
      line.rotation[j ? 'x' : 'z'] = PI / 2;
      line.position[j ? 'x' : 'z'] = i * 0.3;
      net.add(line);
    }
  }
  const rim = new T.Mesh(keep(new T.TorusGeometry(1.5, 0.05, 5, 36)), rope);
  rim.rotation.x = PI / 2;
  net.add(rim);
  scene.add(net, warning);
  const keyboard = new T.Group();
  const box = keep(new T.BoxGeometry());
  part(keyboard, 0x302055, 0, 0, 0, 2.5, 0.18, 1.12, box);
  for (let row = 0; row < 3; row++)
    for (let col = 0; col < 8; col++) {
      part(
        keyboard,
        row === 1 && col < 4 ? 0xffbf29 : 0xeae9ff,
        (col - 3.5) * 0.29,
        0.13,
        (row - 1) * 0.33,
        0.249,
        0.088,
        0.263,
        box,
      );
    }
  scene.add(keyboard);
  let musicHit = false,
    throwKeys = false,
    throws = 0;
  const origin = new T.Vector3();
  let hp, elapsed, invulnerable, slow, flight, cooldown, hurt;
  let stalled, progress, impact, turnCooldown;
  function reset(pos, health = 100) {
    stalled = turnCooldown = 0;
    progress = pos.z;
    impact = '';
    elapsed = slow = flight = hurt = 0;
    hp = health;
    invulnerable = 3;
    cooldown = 5;
    keyboard.visible = musicHit = throwKeys = false;
    throws = 0;
    net.visible = warning.visible = false;
    for (const { model, side } of hunters) {
      model.position.set(pos.x + side * 1.75, pos.y, pos.z + 3);
      model.visible = false;
    }
  }
  function step(dt, pos, pads, level, moving, facing) {
    if (!elapsed && !moving) return;
    elapsed += dt;
    slow -= dt;
    invulnerable -= dt;
    cooldown -= dt;
    hurt -= dt;
    turnCooldown -= dt;
    if (pos.z < progress - 0.65) {
      progress = pos.z;
      stalled = 0;
    } else stalled += dt;
    let closest = Infinity,
      thrower;
    for (const hunter of hunters) {
      const { model, side, limbs, body } = hunter;
      model.visible = true;
      const p = model.position;
      const dx = pos.x + side * 1.02 - p.x,
        dz = pos.z + 0.85 - p.z;
      const distance = Math.hypot(dx, dz);
      const speed = min(6.1, 4.15 + 0.25 * level + distance * 0.11);
      const fraction = min(1, (speed * dt) / max(distance, 0.01));
      p.x += dx * fraction;
      p.z += dz * fraction;
      // Follow the course between island edges, jumping the gaps.
      let floor = pads[0].y;
      for (let i = 1; i < pads.length; i++) {
        const a = pads[i - 1],
          b = pads[i];
        const edge = a.z - a.d / 2;
        if (p.z > edge) break;
        const t = min(1, (edge - p.z) / (edge - b.z - b.d / 2));
        floor = a.y + (b.y - a.y) * t + 1.55 * sin(PI * t);
      }
      p.y = floor;
      const turning = Math.atan2(p.x - pos.x, p.z - pos.z) - model.rotation.y;
      model.rotation.y += Math.atan2(sin(turning), cos(turning)) * (1 - Math.exp(-dt * 14));
      const pace = min(1, distance * 0.95);
      hunter.stride += distance * fraction * 3.35;
      const reaching = pos.distanceTo(p) < 1.86 && hurt > 0;
      body.position.y = 0.036 * pace * Math.sin(2 * hunter.stride);
      body.rotation.x = -0.083 * pace;
      body.position.z = 0.082 * pace;
      for (const { s, hip, knee, boot, shoulder, elbow, brush } of limbs) {
        const phase = hunter.stride + (s > 0 ? 0 : PI);
        const drive = sin(phase) * pace;
        const lift = max(0, cos(phase)) * pace;
        hip.rotation.x = drive * 0.69 + lift * 0.46;
        knee.rotation.x = -lift * 1.07;
        hip.position.y =
          0.09 + 0.366 * cos(hip.rotation.x) + 0.356 * cos(hip.rotation.x + knee.rotation.x) + lift * 0.194;
        boot.rotation.x = -hip.rotation.x - knee.rotation.x;
        brush.visible = reaching && s === side;
        shoulder.rotation.x = brush.visible ? 1.32 + 0.2 * sin(elapsed * 40) : -0.57 * drive - 0.16;
        elbow.rotation.x = brush.visible ? 0.28 : 0.5 + pace * 0.7;
      }
      const range = pos.distanceTo(p);
      if (range < closest) {
        closest = range;
        thrower = model;
      }
    }
    const wrongWay = facing !== undefined && cos(facing) <= 1e-8;
    const stall = facing !== undefined && stalled > 2.4;
    if ((wrongWay || stall) && turnCooldown <= 0) {
      const amount = wrongWay ? 25 : 15;
      hp = max(0, hp - amount);
      impact = wrongWay ? 'Hunter strike! Face forward · −25 HP' : 'Keep moving! Hunter strike · −15 HP';
      invulnerable = turnCooldown = 2.6;
      hurt = 0.85;
    } else if (closest < 1.85 && invulnerable <= 0) {
      hp = max(0, hp - 10);
      impact = 'Tickled! −10 HP';
      invulnerable = 1.55;
      turnCooldown = max(turnCooldown, 1.55);
      hurt = 0.62;
    }
    if (cooldown <= 0 && closest < 14 && Math.abs(pos.y - thrower.position.y) < 1.6) {
      cooldown = 6.5;
      flight = 1.45;
      warning.position.copy(pos);
      warning.position.y += 0.24;
      origin.copy(thrower.position);
      origin.y += 1.6;
      throwKeys = ++throws % 2 === 0;
      warning.material.color.setHex(throwKeys ? 0xa938ff : 0xff4c16);
      warning.visible = true;
      net.visible = !throwKeys;
      keyboard.visible = throwKeys;
    }
    if (flight > 0) {
      flight = max(0, flight - dt);
      const t = 1 - flight / 1.45;
      warning.scale.setScalar(1 + 0.075 * sin(elapsed * 18));
      const projectile = throwKeys ? keyboard : net;
      projectile.position.lerpVectors(origin, warning.position, t);
      projectile.position.y += 3.6 * sin(PI * t);
      projectile.scale.setScalar(0.56 + 0.54 * t);
      projectile.rotation.y = PI * t;
      keyboard.rotation.x = 0.6 + PI * 2 * t;
      if (!flight) {
        warning.visible = false;
        keyboard.visible = false;
        if (pos.distanceTo(warning.position) < 1.55) {
          if (throwKeys) musicHit = true;
          else slow = 1.8;
        }
      }
    }
    if (slow > 0) {
      net.position.copy(pos);
      net.position.y += 1.39;
      net.scale.set(0.68, 0.7, 0.96);
    } else if (!flight) net.visible = false;
  }
  return {
    step,
    reset,
    consumeHit() {
      if (!musicHit) return false;
      musicHit = false;
      turnCooldown = invulnerable = 3;
      cooldown = 10;
      return true;
    },
    protect() {
      turnCooldown = invulnerable = 2.5;
      stalled = 0;
    },
    get hp() {
      return hp;
    },
    get slowed() {
      return slow > 0;
    },
    get tickled() {
      return hurt > 0;
    },
    get message() {
      if (hurt > 0) return impact;
      return flight > 0
        ? throwKeys
          ? 'Dodge the keyboard!'
          : 'Dodge the net!'
        : slow > 0
          ? 'Netted! Movement slowed'
          : elapsed > 0 && invulnerable > 1.6
            ? 'Hunters in pursuit!'
            : '';
    },
    dispose() {
      for (const r of resources) r.dispose();
    },
  };
}
