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

export function giraffe(parent, shape) {
  const animal = new T.Group();
  parent.add(animal);
  const legs = [];
  const fur = 0xeaa74b,
    spot = 0x7d421f;
  const part = (color, x, y, z, w, h, d) => shape(animal, 'ball', color, x, y, z, w, h, d);
  part(fur, 0, 1.44, 0, 0.98, 1.14, 1.89);
  part(fur, 0, 2.53, -0.88, 0.48, 2.55, 0.62).rotation.x = -0.29;
  part(fur, 0, 3.74, -1.35, 0.69, 0.69, 1.16);
  part(0xffdfa4, 0, 3.56, -1.83, 0.65, 0.44, 0.54);
  for (const side of [-1, 1]) {
    part(spot, side * 0.156, 4.11, -1.24, 0.094, 0.41, 0.094);
    part(spot, side * 0.156, 4.32, -1.24, 0.16, 0.15, 0.16);
    part(fur, side * 0.35, 3.98, -1.13, 0.46, 0.21, 0.21).rotation.z = side * 0.38;
    part(0x15100c, side * 0.277, 3.83, -1.56, 0.135, 0.14, 0.12);
    for (const end of [-1, 1]) {
      const limb = new T.Group();
      limb.position.set(side * 0.29, 1.49, end * 0.57);
      animal.add(limb);
      legs.push(limb);
      shape(limb, 'ball', fur, 0, -0.739, 0, 0.212, 1.58, 0.22);
      shape(limb, 'ball', spot, 0, -1.39, 0, 0.23, 0.21, 0.26);
    }
    for (let i = 0; i < 6; i++) {
      const y = 1.94 + i * 0.28;
      part(spot, side * 0.19, y, -0.72 - i * 0.079, 0.119, 0.211, 0.234);
      part(spot, side * 0.414, 1.48 + (i % 2 ? 0.14 : -0.14), -0.57 + i * 0.22, 0.17, 0.27, 0.31);
    }
  }
  animal.userData.flail = (t) =>
    legs.forEach((limb, i) => {
      limb.rotation.x = t ? 0.81 * Math.sin(14 * t + i * 2.6) : 0;
    });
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
