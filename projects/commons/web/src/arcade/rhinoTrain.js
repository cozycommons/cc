import * as T from 'three';

const { PI, sin, cos } = Math;
const iron = 0x202937,
  steel = 0x8896a3,
  gold = 0xd99d45,
  red = 0x992f29,
  enamel = 0x115159;

function workshop(parent) {
  const model = new T.Group();
  parent.add(model);
  const assets = [];
  function keep(item) {
    assets.push(item);
    return item;
  }
  const cube = keep(new T.BoxGeometry()),
    cylinder = keep(new T.CylinderGeometry(1, 1, 1, 24));
  const metal = keep(new T.MeshPhongMaterial({ specular: 0x3f4851, shininess: 38 }));
  const glow = keep(new T.MeshBasicMaterial());
  const batches = new Map();
  const mat = new T.Matrix4(),
    v = new T.Vector3(),
    e = new T.Euler();
  function part(geo, c, x, y, z, w, h, d, rx = 0, ry = 0, rz = 0, material = metal) {
    const key = geo.id + '-' + material.id;
    if (!batches.has(key)) batches.set(key, { geo, material, parts: [] });
    mat
      .makeRotationFromEuler(e.set(rx, ry, rz))
      .scale(v.set(w, h, d))
      .setPosition(x, y, z);
    batches.get(key).parts.push([mat.clone(), c]);
  }
  function bake() {
    for (const { geo, material, parts } of batches.values()) {
      const mesh = keep(new T.InstancedMesh(geo, material, parts.length));
      parts.forEach(([m, c], i) => {
        mesh.setMatrixAt(i, m);
        mesh.setColorAt(i, new T.Color(c));
      });
      mesh.castShadow = mesh.receiveShadow = material === metal;
      model.add(mesh);
    }
    batches.clear();
  }
  const box = (...args) => part(cube, ...args);
  const tube = (...args) => part(cylinder, ...args);
  function dispose() {
    model.removeFromParent();
    for (const item of assets) item.dispose();
  }
  return { model, keep, box, tube, part, cube, metal, glow, bake, dispose };
}

export function tracks(parent, length) {
  const { model, box, bake, dispose } = workshop(parent);
  box(0x574e49, 0, -0.42, 0, 3.5, 0.42, length);
  for (const s of [-1, 1]) {
    const x = s * 1.34;
    box(0x67473a, x, -0.159, 0, 0.24, 0.06, length);
    box(iron, x, -0.103, 0, 0.085, 0.13, length);
    box(steel, x, -0.033, 0, 0.166, 0.066, length);
  }
  const count = Math.ceil(length / 0.83);
  for (let i = 0; i < count; i++) {
    const z = length * ((i + 0.5) / count - 0.5);
    box(i % 3 ? 0x704c39 : 0x503628, 0, -0.244, z, 3.49, 0.119, 0.302);
    for (const s of [-1, 1]) {
      box(iron, s * 1.34, -0.161, z, 0.55, 0.064, 0.24);
      box(steel, s * 1.13, -0.109, z, 0.086, 0.067, 0.086);
      box(steel, s * 1.55, -0.109, z, 0.086, 0.067, 0.086);
    }
  }
  bake();
  return { model, dispose };
}

export function train(parent) {
  const { model, keep, box, tube, part, cube, metal, glow, bake, dispose } = workshop(parent);
  // Boiler, handrails and brass bands.
  box(iron, 0, 0.946, 5, 2.44, 0.542, 9.88);
  box(red, 0, 1.385, 5, 3.26, 0.186, 10);
  box(enamel, 0, 1.55, 4.48, 2.63, 0.31, 8.79);
  tube(enamel, 0, 2.412, 3.57, 1.026, 7.04, 1.026, PI / 2);
  for (const z of [0.19, 0.49, 2.08, 3.72, 5.43, 6.82]) tube(gold, 0, 2.412, z, 1.069, 0.095, 1.069, PI / 2);
  tube(iron, 0, 2.412, 0.074, 1.075, 0.159, 1.075, PI / 2);
  tube(gold, 0, 2.412, -0.037, 0.872, 0.091, 0.872, PI / 2);
  tube(iron, 0, 2.412, -0.102, 0.786, 0.104, 0.786, PI / 2);
  for (let j = 0; j < 16; j++)
    tube(
      steel,
      0.957 * sin((j * PI) / 8),
      2.412 + 0.957 * cos((j * PI) / 8),
      -0.058,
      0.043,
      0.115,
      0.043,
      PI / 2,
    );
  tube(gold, 0, 2.45, -0.201, 0.408, 0.22, 0.408, PI / 2);
  tube(0xffe6a3, 0, 2.45, -0.322, 0.325, 0.039, 0.325, PI / 2, 0, 0, glow);
  const flare = keep(new T.CylinderGeometry(0.443, 0.268, 0.455, 22));
  part(flare, iron, 0, 3.678, 1.04, 1, 1, 1);
  tube(gold, 0, 3.944, 1.04, 0.464, 0.105, 0.464);
  tube(0x10161d, 0, 4.006, 1.04, 0.355, 0.032, 0.355);
  for (const z of [3.22, 5.43]) {
    tube(gold, 0, 3.47, z, 0.396, 0.46, 0.396);
    tube(iron, 0, 3.712, z, 0.42, 0.09, 0.42);
    tube(gold, 0, 3.841, z, 0.112, 0.21, 0.112);
  }
  // Cab and inset windows.
  box(enamel, 0, 2.047, 8.46, 3.1, 1.36, 3.02);
  box(0x1e3946, 0, 3.179, 8.46, 2.9, 1.09, 2.84);
  box(gold, 0, 2.689, 8.46, 3.21, 0.103, 3.1);
  box(iron, 0, 3.831, 8.46, 3.5, 0.237, 3.39);
  box(red, 0, 3.996, 8.46, 3.47, 0.113, 3.39);
  for (const s of [-1, 1]) {
    for (const z of [7.013, 8.47, 9.91]) box(enamel, s * 1.46, 3.19, z, 0.18, 1.18, 0.21);
    for (const z of [7.769, 9.2]) {
      box(gold, s * 1.468, 3.228, z, 0.108, 0.863, 1.114);
      box(0x80afbb, s * 1.526, 3.228, z, 0.037, 0.72, 0.968);
      box(0xbde8ed, s * 1.548, 3.478, z, 0.02, 0.099, 0.955);
    }
    box(0xff5530, s * 1.342, 1.92, 9.985, 0.245, 0.244, 0.089, 0, 0, 0, glow);
    box(steel, s * 1.538, 2.271, 8.513, 0.087, 0.078, 0.367);
    tube(gold, s * 1.067, 2.686, 3.484, 0.047, 6.81, 0.047, PI / 2);
    tube(red, s * 1.277, 1.937, 3.484, 0.126, 6.82, 0.126, PI / 2);
    for (let j = 0; j < 9; j++) box(steel, s * 1.583, 1.524, 0.48 + j * 0.724, 0.111, 0.154, 0.296);
    box(iron, s * 1.517, 0.702, 7.915, 0.127, 1.203, 0.116);
    box(iron, s * 1.517, 0.702, 8.65, 0.127, 1.203, 0.116);
    for (const y of [0.26, 0.61, 0.96]) box(steel, s * 1.519, y, 8.28, 0.212, 0.068, 0.89);
  }
  // Boardable scoop. The coping and tread all sit at or below the play surface.
  box(red, 0, 0.762, -1.477, 3.7, 0.375, 3.046);
  box(0x414e59, 0, 0.953, -1.496, 3.61, 0.094, 2.984);
  for (let j = -7; j <= 7; j++) {
    box(j % 2 ? gold : iron, j * 0.236, 0.774, -3.009, 0.199, 0.267, 0.044, 0, 0, -0.36);
    box(red, j * 0.227, 0.44, -2.767, 0.09, 0.754, 0.091, 0.52);
  }
  box(iron, 0, 0.153, -2.94, 3.55, 0.144, 0.127);
  for (const s of [-1, 1]) {
    box(gold, s * 1.736, 0.98, -1.49, 0.116, 0.04, 2.98);
    tube(gold, s * 1.344, 1.48, -0.046, 0.174, 0.216, 0.174, PI / 2);
    tube(0xffd375, s * 1.344, 1.48, -0.168, 0.136, 0.043, 0.136, PI / 2, 0, 0, glow);
  }
  bake();
  const lamp = new T.PointLight(0xffce85, 7, 5);
  lamp.position.set(0, 2.57, -0.684);
  model.add(lamp);
  // One shared wheel mesh per axle, animated radial spokes and coupled rods.
  const wheelRim = keep(new T.CylinderGeometry(1, 1, 1, 28));
  const axleZ = [0.79, 2.41, 4.011, 5.611, 7.113, 9.386];
  const rounds = keep(new T.InstancedMesh(wheelRim, metal, axleZ.length * 2 * 4));
  const spokes = keep(new T.InstancedMesh(cube, metal, axleZ.length * 2 * 6 + 2));
  rounds.frustumCulled = spokes.frustumCulled = false;
  model.add(rounds, spokes);
  const matrix = new T.Matrix4(),
    v = new T.Vector3();
  let initialized = false;
  function roll(distance) {
    let wheel = 0,
      bar = 0;
    for (const s of [-1, 1]) {
      const phase = s > 0 ? 0 : PI * 0.5;
      for (const [i, z] of axleZ.entries()) {
        const r = i >= 1 && i <= 3 ? 0.742 : 0.566;
        const a = phase - distance / r;
        const x = s * 1.34;
        if (!initialized) {
          for (const [t, size, width, c] of [
            [0, r, 0.304, iron],
            [0.151, r * 0.876, 0.066, steel],
            [0.189, r * 0.786, 0.03, red],
            [0.233, 0.186, 0.138, gold],
          ]) {
            matrix
              .makeRotationZ(PI / 2)
              .scale(v.set(size, width, size))
              .setPosition(x + s * t, r, z);
            rounds.setMatrixAt(wheel, matrix);
            rounds.setColorAt(wheel++, new T.Color(c));
          }
        }
        for (let j = 0; j < 6; j++) {
          matrix
            .makeRotationX(a + (j * PI) / 6)
            .scale(v.set(0.057, 1.56 * r, 0.06))
            .setPosition(x + s * 0.227, r, z);
          spokes.setMatrixAt(bar, matrix);
          if (!initialized) spokes.setColorAt(bar, new T.Color(iron));
          bar++;
        }
      }
      const a = phase - distance / 0.742;
      matrix
        .makeScale(0.097, 0.114, 3.372)
        .setPosition(s * 1.669, 0.742 + 0.318 * cos(a), 4.011 + 0.318 * sin(a));
      spokes.setMatrixAt(bar, matrix);
      if (!initialized) spokes.setColorAt(bar, new T.Color(steel));
      bar++;
    }
    spokes.instanceMatrix.needsUpdate = true;
    initialized = true;
  }
  roll(0);
  const debris = keep(new T.InstancedMesh(cube, metal, 57));
  const sparks = keep(new T.InstancedMesh(cube, glow, 39));
  for (const group of [debris, sparks]) {
    group.frustumCulled = false;
    group.visible = false;
    for (let i = 0; i < group.count; i++)
      group.setColorAt(
        i,
        new T.Color(
          group === sparks ? (i % 2 ? 0xff9726 : 0xfff8a5) : [gold, red, steel, iron, enamel][i % 5],
        ),
      );
    model.add(group);
  }
  function wreck(t) {
    for (const group of [debris, sparks]) {
      const hot = group === sparks;
      group.visible = t >= 0 && t < (hot ? 1.37 : 3.14);
      if (!group.visible) continue;
      for (let i = 0; i < group.count; i++) {
        const a = i * 2.39996,
          speed = 3 + (i % 8);
        const time = Math.max(0, t - (i % 6) * 0.027);
        const fade = 1 - T.MathUtils.smoothstep(time, hot ? 0.48 : 2, hot ? 1.15 : 2.95);
        const d = hot ? 0.042 : 0.087 + (i % 6) * 0.04;
        const x = sin(a) * (1.35 + speed * time);
        const y = Math.max(d * 0.52, 1.22 + (3 + (i % 10)) * time - 10 * time * time);
        const z = -2.46 + time * (cos(a) * speed - 4.78);
        matrix.makeRotationFromEuler(e.set(a + time * 7, a * 2 + time * 13, a + time * 6));
        matrix.scale(v.set(d * fade, d * 0.56 * fade, (hot ? 0.52 : d * 1.85) * fade)).setPosition(x, y, z);
        group.setMatrixAt(i, matrix);
      }
      group.instanceMatrix.needsUpdate = true;
    }
  }
  const e = new T.Euler();
  return { model, roll, wreck, dispose };
}
