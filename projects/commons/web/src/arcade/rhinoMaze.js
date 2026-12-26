import { dress } from './rhinoModels';
import { rigKito } from './rhinoKito';
import * as T from 'three';

const grid = [
  '###########',
  '#...#....E#',
  '#.#.#.###.#',
  '#.#.......#',
  '#.###.###.#',
  '#####F#####',
  '#...#...#.#',
  '#.#.#.#.#.#',
  '#.#...#...#',
  '#S..#...#.#',
  '###########',
];
const dirs = [
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
];
const tile = (x, z) => new T.Vector3((x - 5) * 3, 0, (z - 5) * 3);

// A periodic, jittered Voronoi coat. Both halves of every seam sample the same cells.
function coatMap() {
  const size = 512,
    cells = 10;
  let seed = 292;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const sites = Array.from({ length: cells * cells }, () => [
    0.1 + 0.8 * random(),
    0.1 + 0.8 * random(),
    random(),
  ]);
  const data = new Uint8Array(size * size * 4);
  const clamp = T.MathUtils.clamp;
  for (let i = 0; i < size * size; i++) {
    const v = ((i % size) * cells) / size,
      u = (Math.floor(i / size) * cells) / size;
    const x =
      v + 0.028 * Math.sin(Math.PI * (2.2 * u + 0.4 * v)) + 0.012 * Math.sin(Math.PI * (8 * v + 0.4 * u));
    const y = u + 0.034 * Math.sin(Math.PI * 2 * v) + 0.012 * Math.cos(Math.PI * (5.8 * u + 0.4 * v));
    let near = 9,
      next = 9,
      hue = 0;
    for (let a = Math.floor(x) - 1; a <= Math.floor(x) + 1; a++) {
      for (let b = Math.floor(y) - 1; b <= Math.floor(y) + 1; b++) {
        const p = sites[((a + cells) % cells) + cells * ((b + cells) % cells)];
        const d = (a + p[0] - x) ** 2 + (b + p[1] - y) ** 2;
        if (d < near) {
          next = near;
          near = d;
          hue = p[2];
        } else if (d < next) next = d;
      }
    }
    const edge = Math.sqrt(next) - Math.sqrt(near);
    const cream = clamp((0.148 - edge + random() * 0.045) / 0.07, 0, 1);
    const fiber = (random() - 0.5) * 23;
    const shade = 33 * hue + Math.min(1, near) * 18;
    data[i * 4] = T.MathUtils.lerp(138 + shade, 242, cream) + fiber;
    data[i * 4 + 1] = T.MathUtils.lerp(62 + shade * 0.82, 219, cream) + fiber;
    data[i * 4 + 2] = T.MathUtils.lerp(26 + shade * 0.62, 176, cream) + fiber;
    data[i * 4 + 3] = 255;
  }
  const map = new T.DataTexture(data, size, size);
  map.colorSpace = T.SRGBColorSpace;
  map.wrapS = map.wrapT = T.RepeatWrapping;
  map.generateMipmaps = true;
  map.minFilter = T.LinearMipmapLinearFilter;
  map.magFilter = T.LinearFilter;
  map.needsUpdate = true;
  return map;
}

export function giraffe(parent, shape) {
  const animal = new T.Group();
  parent.add(animal);
  const cache = shape.shapes ?? new Map(),
    paints = shape.paints ?? new Map();
  function kept(map, key, make) {
    const id = 'kito:' + key;
    if (!map.has(id)) map.set(id, make());
    return map.get(id);
  }
  function group(p, x = 0, y = 0, z = 0) {
    const g = new T.Group();
    p.add(g);
    g.position.set(x, y, z);
    return g;
  }
  const skin = kept(
    paints,
    'coat',
    () => new T.MeshStandardMaterial({ map: kept(paints, 'map', coatMap), roughness: 0.92 }),
  );
  function mesh(p, g, color) {
    const mat =
      color === skin
        ? skin
        : kept(
            paints,
            color,
            () => new T.MeshStandardMaterial({ color, roughness: color === 0x201610 ? 0.25 : 0.86 }),
          );
    const m = new T.Mesh(g, mat);
    p.add(m);
    m.castShadow = m.receiveShadow = true;
    return m;
  }
  function oval(p, color, x, y, z, w, h, d) {
    const m = mesh(
      p,
      kept(cache, 'oval', () => new T.SphereGeometry(1, 12, 8)),
      color,
    );
    m.position.set(x, y, z);
    m.scale.set(w, h, d);
    return m;
  }
  // Rings follow the animal's profile, from the haunch over the withers to the poll.
  // Each row supplies the two ends of a sagittal chord and its transverse radius.
  function loft(p, id, rows, material = skin, repeat = 1, length = 1) {
    const geometry = kept(cache, id, () => {
      const profile = [0, 1, 2, 3, 4].map(
        (k) => new T.SplineCurve(rows.map((r, i) => new T.Vector2(i, r[k]))),
      );
      const positions = [],
        uv = [],
        index = [],
        sides = id === 'body' || id === 'face' ? 24 : 14,
        n = (rows.length - 1) * 3;
      for (let i = 0; i <= n; i++) {
        const [y, z, b, c, w] = profile.map((s) => s.getPoint(i / n).y);
        for (let j = 0; j <= sides; j++) {
          const a = (j * Math.PI * 2) / sides,
            t = (1 + Math.cos(a)) * 0.5;
          positions.push(Math.max(0.001, w) * Math.sin(a), y * t + b * (1 - t), z * t + c * (1 - t));
          uv.push((j / sides) * repeat, (i / n) * length);
          if (i && j) {
            const k = i * (sides + 1) + j;
            index.push(k - sides - 2, k - 1, k, k - sides - 2, k, k - sides - 1);
          }
        }
      }
      const geo = new T.BufferGeometry();
      geo.setAttribute('position', new T.Float32BufferAttribute(positions, 3));
      geo.setAttribute('uv', new T.Float32BufferAttribute(uv, 2));
      if (['body', 'face', 'mane', 'ear'].includes(id)) index.reverse();
      geo.setIndex(index);
      geo.computeVertexNormals();
      const normal = geo.attributes.normal;
      for (let i = 0; i <= n; i++) {
        const a = i * (sides + 1),
          b = a + sides;
        const v = new T.Vector3()
          .fromBufferAttribute(normal, a)
          .add(new T.Vector3().fromBufferAttribute(normal, b))
          .normalize();
        normal.setXYZ(a, v.x, v.y, v.z);
        normal.setXYZ(b, v.x, v.y, v.z);
      }
      return geo;
    });
    return mesh(p, geometry, material);
  }
  const ivory = 0xf3dfb9,
    chestnut = 0x9b542e,
    dark = 0x452a1f,
    black = 0x201610;
  const trunk = group(animal);
  loft(
    trunk,
    'body',
    [
      [1.88, 0.95, 1.86, 0.95, 0.002],
      [2.09, 0.87, 1.57, 0.87, 0.21],
      [2.2, 0.66, 1.43, 0.7, 0.335],
      [2.23, 0.42, 1.38, 0.45, 0.35],
      [2.25, 0.14, 1.32, 0.21, 0.37],
      [2.31, -0.12, 1.29, -0.07, 0.39],
      [2.4, -0.29, 1.29, -0.39, 0.367],
      [2.5, -0.43, 1.39, -0.71, 0.315],
      [2.63, -0.53, 1.66, -0.9, 0.255],
      [2.8, -0.61, 2.04, -0.97, 0.212],
      [2.98, -0.69, 2.43, -1.04, 0.182],
      [3.19, -0.77, 2.78, -1.1, 0.162],
      [3.4, -0.85, 3.11, -1.19, 0.144],
      [3.65, -0.93, 3.4, -1.27, 0.132],
      [3.84, -1, 3.64, -1.36, 0.15],
      [3.91, -1.15, 3.77, -1.35, 0.09],
      [3.87, -1.28, 3.87, -1.28, 0.001],
    ],
    skin,
    0.7,
    1.53,
  );
  loft(
    trunk,
    'mane',
    [
      [2.32, -0.1, 2.31, -0.1, 0.001],
      [2.55, -0.35, 2.38, -0.45, 0.045],
      [2.85, -0.53, 2.73, -0.65, 0.041],
      [3.19, -0.67, 3.11, -0.8, 0.038],
      [3.6, -0.82, 3.52, -0.97, 0.036],
      [3.89, -1, 3.82, -1.1, 0.028],
      [3.91, -1.13, 3.91, -1.13, 0.001],
    ],
    dark,
  );
  const head = group(trunk, 0, 3.78, -1.23);
  loft(
    head,
    'face',
    [
      [0.02, 0.23, 0.01, 0.23, 0.002],
      [0.15, 0.16, -0.14, 0.16, 0.13],
      [0.225, 0.03, -0.23, 0.04, 0.187],
      [0.19, -0.11, -0.233, -0.11, 0.177],
      [0.1, -0.22, -0.24, -0.22, 0.14],
      [-0.035, -0.34, -0.27, -0.34, 0.112],
      [-0.115, -0.46, -0.32, -0.46, 0.103],
      [-0.19, -0.5, -0.26, -0.5, 0.01],
    ],
    skin,
    0.52,
    0.35,
  );
  oval(head, 0xd5a370, 0, -0.218, -0.478, 0.132, 0.121, 0.144);
  oval(head, 0x73422c, 0, -0.296, -0.478, 0.111, 0.065, 0.122);
  oval(head, 0xdaa777, 0, -0.324, -0.452, 0.096, 0.061, 0.116);
  const tail = group(trunk, 0, 2.01, 0.89);
  oval(tail, chestnut, 0, -0.38, 0.078, 0.027, 0.43, 0.027).rotation.x = -0.18;
  oval(tail, dark, 0, -0.91, 0.154, 0.061, 0.221, 0.057).rotation.x = -0.1;
  const legs = [];
  for (const side of [-1, 1]) {
    const ear = group(head, side * 0.132, 0.078, 0.072);
    ear.rotation.z = -side * 0.96;
    ear.rotation.x = 0.4;
    loft(
      ear,
      'ear',
      [
        [0, 0, 0, 0, 0.001],
        [0.077, 0.04, 0.077, -0.045, 0.064],
        [0.16, 0.04, 0.16, -0.038, 0.075],
        [0.239, 0.018, 0.239, -0.02, 0.038],
        [0.311, 0.011, 0.311, 0.011, 0.001],
      ],
      ivory,
    );
    oval(ear, 0x755041, 0, 0.145, -0.035, 0.05, 0.11, 0.016);
    const horn = group(head, side * 0.093, 0.156, 0.026);
    horn.rotation.z = -side * 0.146;
    oval(horn, chestnut, 0, 0.105, 0, 0.044, 0.157, 0.045);
    oval(horn, dark, 0, 0.229, 0, 0.053, 0.051, 0.053);
    oval(head, ivory, side * 0.157, 0.04, -0.113, 0.042, 0.083, 0.094);
    oval(head, black, side * 0.181, 0.036, -0.137, 0.04, 0.051, 0.058);
    oval(head, 0xfff6e3, side * 0.215, 0.058, -0.153, 0.009, 0.011, 0.011);
    oval(head, dark, side * 0.179, 0.079, -0.135, 0.032, 0.012, 0.065).rotation.x = 0.18;
    oval(head, dark, side * 0.089, -0.198, -0.558, 0.013, 0.023, 0.035).rotation.y = -side * 0.46;
    for (const front of [false, true]) {
      const hip = group(animal, side * 0.221, 1.83, front ? -0.545 : 0.59);
      const bend = front ? 0.015 : 0.105;
      const mid = group(hip, 0, -0.975, bend);
      const foot = group(mid, 0, -0.735, -0.049);
      legs.push({ hip, mid, foot, side, front });
      const sections = (rows) => rows.map(([y, z, w, r]) => [y, z + r, y, z - r, w]);
      loft(
        hip,
        front ? 'shoulder' : 'rump',
        sections([
          [0.285, 0, 0, 0],
          [0.14, 0, 0.12, 0.2],
          [-0.07, 0, 0.16, front ? 0.205 : 0.267],
          [-0.3, front ? 0.012 : -0.065, 0.143, front ? 0.173 : 0.226],
          [-0.516, front ? 0.05 : -0.064, 0.099, front ? 0.112 : 0.143],
          [-0.767, bend * 0.68, 0.064, 0.075],
          [-0.95, bend, 0.064, 0.076],
          [-1.016, bend, 0.027, 0.036],
        ]),
        skin,
        0.4,
        0.57,
      );
      loft(
        mid,
        'shin',
        sections([
          [0.065, 0, 0.014, 0.024],
          [0, 0, 0.069, 0.085],
          [-0.108, -0.006, 0.051, 0.056],
          [-0.44, -0.02, 0.038, 0.05],
          [-0.65, -0.023, 0.049, 0.066],
          [-0.737, -0.049, 0.049, 0.056],
          [-0.78, -0.049, 0.01, 0.015],
        ]),
        ivory,
      );
      for (const toe of [-1, 1]) {
        const hoof = loft(
          foot,
          'hoof',
          sections([
            [0.04, 0, 0.01, 0.01],
            [0, -0.011, 0.039, 0.074],
            [-0.09, -0.044, 0.048, 0.121],
            [-0.119, -0.043, 0.052, 0.122],
            [-0.119, -0.043, 0.001, 0.001],
          ]),
          0x392b25,
        );
        hoof.position.x = toe * 0.043;
      }
    }
  }
  const kito = dress(animal, 'kito', rigKito, [...animal.children]);
  paints.set(animal, kito);
  let previous = 0;
  animal.userData.flail = (t, fall = false) => {
    if (kito.rig) {
      const dt = t > previous ? Math.min(0.06, (t - previous) / 0.55) : 1 / 60;
      previous = t;
      kito.rig.animate(t / 0.55, t ? 1 : 0, 0, 0, false, dt, fall ? t : 0);
      return;
    }
    const phase = t * 14;
    trunk.position.y = t ? 0.032 * Math.sin(phase * 2) : 0;
    head.rotation.x = t ? 0.063 * Math.sin(phase * 2 - 0.4) : 0;
    tail.rotation.z = 0.18 + 0.2 * Math.sin(phase * 0.5);
    for (const { hip, mid, foot, side, front } of legs) {
      const a = phase + (side > 0 ? Math.PI : 0) + (front ? 1.08 : 0);
      const swing = t ? 0.28 * Math.sin(a) : 0,
        lift = t ? Math.max(0, Math.cos(a)) : 0;
      const bend = (front ? 1 : -1) * 0.68 * lift;
      hip.rotation.x = swing - 0.43 * bend;
      mid.rotation.x = bend;
      foot.rotation.x = -swing - 0.57 * bend;
      hip.position.y = 1.83 - 0.064 * Math.sin(a) ** 2 * (t ? 1 : 0) + 0.08 * lift;
    }
  };
  animal.userData.flail(0);
  return animal;
}
export function zooMaze(world, shape, landscape, hero, sound, alreadyFound) {
  world.clear();
  landscape.biome(0);
  const camera = new T.OrthographicCamera(-20, 20, 20, -20, 0.1, 128);
  camera.position.set(0, 55, 13);
  camera.lookAt(0, 0, 0);
  shape(world, 'round', 0xe2c594, 0, -0.35, 0, 35, 0.7, 35);
  for (const [z, row] of grid.entries())
    for (const [x, c] of [...row].entries()) {
      const p = tile(x, z);
      if (c === '#') {
        shape(world, 'round', 0x266849, p.x, 0.83, p.z, 3, 1.66, 3);
        shape(world, 'round', 0x619c52, p.x, 1.7, p.z, 2.94, 0.36, 2.94);
      }
      if (c === 'E') {
        shape(world, 'box', 0x21cc84, p.x, 0.11, p.z, 2.9, 0.2, 2.9);
        for (const s of [-1, 1])
          shape(world, 'box', 0xffed77, p.x + s * 0.39, 0.27, p.z, 0.34, 0.12, 1.35).rotation.y = s * 0.67;
      }
    }
  const foreground = world.children.filter((mesh) => mesh.position.x > 0 && Math.abs(mesh.position.z) < 6);
  const buddy = giraffe(world, shape);
  const marker = shape(world, 'cone', 0xffcb36, 0, 5.9, 0, 1.5, 1.3, 1.5);
  marker.rotation.z = Math.PI;
  buddy.scale.setScalar(1.23);
  marker.visible = buddy.visible = !alreadyFound;
  const refuge = shape(world, 'round', 0x96c852, 0, 0.035, 0, 2.82, 0.07, 2.82);
  const guards = [
    [1, 1],
    [9, 9],
  ].map(([x, z]) => {
    const model = new T.Group();
    world.add(model);
    shape(model, 'round', 0xaf2820, 0, 1, 0, 1.32, 1.7, 1.02);
    shape(model, 'ball', 0xbc8055, 0, 1.92, 0, 0.96, 0.96, 0.96);
    shape(model, 'round', 0xe53822, 0, 2.33, 0, 1.74, 0.47, 1.52);
    for (const s of [-1, 1]) shape(model, 'round', 0x302e35, s * 0.36, 0.37, 0, 0.37, 0.74, 0.5);
    model.position.copy(tile(x, z));
    return { model, x, z, target: null };
  });
  let x = 1,
    z = 9,
    target = null,
    active = false,
    phase = 'ready',
    grace = 0,
    found = alreadyFound;
  hero.position.copy(tile(x, z));
  hero.rotation.set(0, 0, 0);
  const open = (a, b) => grid[b]?.[a] && grid[b][a] !== '#';
  function nextGuard(a, b) {
    const queue = [{ a, b }],
      seen = new Set([b * 11 + a]);
    for (const cur of queue) {
      if (cur.a === x && cur.b === z) return cur.first;
      for (const [dx, dz] of dirs) {
        const nx = cur.a + dx,
          nz = cur.b + dz,
          key = nz * 11 + nx;
        if (open(nx, nz) && !seen.has(key)) {
          seen.add(key);
          queue.push({ a: nx, b: nz, first: cur.first ?? [nx, nz] });
        }
      }
    }
  }
  function move(model, dest, distance) {
    const p = tile(...dest);
    const delta = p.sub(model.position);
    model.rotation.y = Math.atan2(-delta.x, -delta.z);
    const remaining = delta.length();
    model.position.addScaledVector(delta, Math.min(1, distance / Math.max(0.001, remaining)));
    return remaining <= distance;
  }
  return {
    camera,
    meetingCamera(view, time) {
      buddy.rotation.x = 0.036 * Math.sin(time * 4);
      view.position.set(Math.max(7.7, 4.8 / view.aspect), 3.55, 0.02);
      view.lookAt(0, view.aspect > 1.5 ? 1.92 : 1.07, view.aspect > 1.5 ? -2.25 : 0);
    },
    resume() {
      for (const hedge of foreground) hedge.visible = true;
      buddy.visible = false;
      hero.position.copy(tile(x, z));
      hero.rotation.set(0, 0, 0);
      for (const guard of guards) guard.model.visible = true;
      phase = 'chase';
      grace = 2.5;
    },
    get phase() {
      return phase;
    },
    get found() {
      return found;
    },
    resize(aspect) {
      const h = Math.max(22, 18.8 / aspect);
      Object.assign(camera, { left: -h * aspect, right: h * aspect, top: h, bottom: -h });
      camera.updateProjectionMatrix();
    },
    step(dt, dx, dz, time) {
      if (phase === 'caught' || phase === 'exit') return;
      if (phase === 'meeting') return;
      grace = Math.max(0, grace - dt);
      buddy.rotation.y = 1.45 + 0.5 * Math.sin(time);
      marker.position.y = 6.4 + 0.36 * Math.sin(time * 4);
      buddy.position.y = refuge.position.y + 0.035;
      if (!target && Math.hypot(dx, dz) > 0.3) {
        const a = x + (Math.abs(dx) > Math.abs(dz) ? Math.sign(dx) : 0);
        const b = z + (a === x ? Math.sign(dz) : 0);
        if (open(a, b)) {
          target = [a, b];
          active = true;
          phase = 'chase';
        }
      }
      if (!active) return;
      if (target && move(hero, target, 9.6 * dt)) {
        [x, z] = target;
        target = null;
        if (!found && grid[z][x] === 'F') {
          found = true;
          phase = 'meeting';
          for (const hedge of foreground) hedge.visible = false;
          marker.visible = false;
          buddy.scale.setScalar(1);
          buddy.position.set(0, 0, -1.82);
          buddy.rotation.y = Math.PI - 0.24;
          hero.position.set(0, 0, 1.98);
          hero.rotation.y = -0.23;
          for (const guard of guards) guard.model.visible = false;
          sound.play('magic');
          return;
        }
        if (found && grid[z][x] === 'E') {
          phase = 'exit';
          sound.play('finish');
          return;
        }
      }
      if (grace > 0) return;
      for (const guard of guards) {
        guard.target ??= nextGuard(guard.x, guard.z);
        if (guard.target && move(guard.model, guard.target, 4.05 * dt)) {
          [guard.x, guard.z] = guard.target;
          guard.target = null;
        }
        if (guard.model.position.distanceTo(hero.position) < 1.19) {
          phase = 'caught';
          sound.play('catch');
          return;
        }
      }
      phase = 'chase';
    },
  };
}
