import { followCamera } from './rhinoCamera';
import * as T from 'three';

const { PI, sin, cos } = Math;
const brass = 0xffb75b;
const books = [0xbc4c4b, 0x325e76, 0x548779, 0xf5ba75, 0x743e66, 0x6b8ac0, 0xb86d49, 0x874150];
const stacks = [
  [-4.3, 6, 14.4, 1.58],
  [10, 6, 3.1, 1.58],
  [5.2, -2, 12.6, 1.58],
  [-10, -2, 3.1, 1.58],
  [-4.7, -9.4, 13.6, 1.58],
  [10.3, -9.4, 2.5, 1.58],
];
const trail = [
  [0, 11],
  [5.5, 11],
  [5.5, 1.9],
  [-4.75, 1.9],
  [-4.75, -5.8],
  [5.4, -5.8],
  [5.4, -12.3],
];

export function keyRoom(scene, hero, camera, sound) {
  const room = new T.Group();
  scene.add(room);
  const resources = new Set(),
    colors = new Map();
  const keep = (o) => {
    resources.add(o);
    return o;
  };
  const cube = keep(new T.BoxGeometry()),
    ball = keep(new T.SphereGeometry(1, 18, 12));
  const bright = (color) => keep(new T.MeshBasicMaterial({ color }));
  function mesh(parent, geo, color, x, y, z, w = 1, h = 1, d = 1) {
    if (typeof color === 'number' && !colors.has(color))
      colors.set(color, keep(new T.MeshStandardMaterial({ color, roughness: 0.61 })));
    const obj = new T.Mesh(geo, colors.get(color) ?? color);
    obj.position.set(x, y, z);
    obj.scale.set(w, h, d);
    parent.add(obj);
    return obj;
  }
  // One batched mesh for the parquet, woodwork, book spines and gold leaf.
  const boxes = [];
  const box = (...args) => boxes.push(args);
  box(0x18102f, 0, -0.96, 0, 125, 0.34, 120);
  box(0x221c36, 0, -0.36, 0, 25, 0.66, 30);
  for (let j = 0; j < 24; j++)
    for (let i = 0; i < 10; i++) {
      box((i + j) % 2 ? 0x634139 : 0x503438, i * 2.4 - 10.8, -0.02, j * 1.25 - 14.375, 2.37, 0.04, 1.23);
    }
  for (const z of [11, 1.9, -5.8, -12.3]) {
    box(0xb17e4e, 0, 0.016, z, 22, 0.03, 4);
    box(0x59213f, 0, 0.035, z, 21.7, 0.03, 3.74);
    for (const s of [-1, 1]) box(0xc37d4c, 0, 0.052, z + s * 1.57, 21, 0.02, 0.06);
  }
  box(0x282542, 0, 4, -15.24, 25, 8, 0.55);
  for (const side of [-1, 1]) {
    box(0x302744, side * 12.2, 3.7, 0, 0.4, 7.4, 30);
    for (let i = -14; i < 15; i += 4) {
      box(0x5c3837, side * 11.85, 3.42, i, 0.58, 7, 0.64);
      for (const y of [0.4, 5.5, 6.3]) box(0xaa7346, side * 11.85, y, i, 0.72, 0.26, 0.75);
    }
    for (const x of [2.72, 7.18, 11.7]) box(0x4b3244, side * x, 4, -14.9, 0.62, 8, 0.55);
    for (let j = 0; j < 5; j++) box(0x593c42, side * 7, 1 + j * 1.26, -14.6, 8, 0.17, 0.74);
  }
  for (const [x, z, w, d] of stacks) {
    box(0x342339, x, 1.55, z, w, 3.1, d - 0.46);
    for (let row = 0; row < 3; row++) {
      box(0x744233, x, 0.19 + row, z, w, 0.2, d);
      for (let i = 0; i < Math.floor((w - 0.2) / 0.36); i++) {
        const h = 0.62 + 0.21 * Math.abs(sin(i * 31 + z + row));
        const xx = x - w / 2 + 0.29 + i * 0.36;
        box(books[(i * 5 + row * 3) % 8], xx, 0.28 + row + h / 2, z, 0.318, h, d - 0.12);
        box(0xe9b36a, xx, 0.42 + row, z, 0.272, 0.043, d - 0.087);
      }
    }
    for (const side of [-1, 1]) box(0x684133, x + side * (w / 2 - 0.09), 1.6, z, 0.18, 3.2, d);
    box(0x482b35, x, 3.2, z, w + 0.15, 0.24, d + 0.14);
    box(0xba7c42, x, 3.05, z, w + 0.075, 0.052, d + 0.05);
  }
  const batch = keep(new T.InstancedMesh(cube, keep(new T.MeshLambertMaterial()), boxes.length));
  const m = new T.Matrix4();
  boxes.forEach(([c, x, y, z, w, h, d], i) => {
    batch.setMatrixAt(i, m.makeScale(w, h, d).setPosition(x, y, z));
    batch.setColorAt(i, new T.Color(c));
  });
  room.add(batch);
  const moon = bright(0x9ccaff),
    star = bright(0xffffd8),
    fire = bright(0xffbf54),
    mint = bright(0x91ffdc);
  for (let i = -1; i <= 1; i++) {
    mesh(room, cube, moon, i * 1.56, 4, -14.85, 1.41, 5.6, 0.16);
    mesh(room, ball, moon, i * 1.56, 6.79, -14.85, 0.705, 0.82, 0.085);
  }
  mesh(room, ball, star, 0, 5.02, -14.63, 1.12, 1.12, 0.09);
  for (const side of [-1, 1])
    for (let i = -12; i <= 12; i += 4) {
      mesh(room, cube, brass, side * 11.48, 2.8, i, 0.42, 0.8, 0.42);
      mesh(room, ball, fire, side * 11.48, 3.46, i, 0.24, 0.52, 0.24);
    }
  const key = new T.Group();
  room.add(key);
  const gold = bright(0xffc01f);
  mesh(key, keep(new T.TorusGeometry(0.69, 0.19, 10, 36)), gold, 0, 0.99, 0);
  mesh(key, cube, gold, 0, -0.59, 0, 0.35, 2.05, 0.36);
  for (const y of [-0.72, -1.42]) mesh(key, cube, gold, 0.4, y, 0, 0.79, 0.3, 0.36);
  mesh(key, ball, star, 0, 0.99, 0, 0.24, 0.24, 0.24);
  const halo = mesh(room, keep(new T.TorusGeometry(1.59, 0.08, 8, 42)), gold, 5.4, 0.13, -12.3);
  halo.rotation.x = PI / 2;
  const lamp = new T.PointLight(0xffb532, 25, 8);
  room.add(lamp);
  lamp.position.set(5.4, 3.3, -12.3);
  const sprites = [];
  for (const side of [-1, 1]) {
    const sprite = new T.Group();
    room.add(sprite);
    mesh(sprite, ball, mint, 0, 0.27, 0, 0.66, 0.74, 0.56);
    mesh(sprite, cube, mint, 0, -0.13, 0, 1.29, 0.71, 0.88);
    for (let j = -1; j <= 1; j++) mesh(sprite, ball, mint, 0.43 * j, -0.51, 0, 0.22, 0.23, 0.44);
    for (const s of [-1, 1]) mesh(sprite, ball, 0x1d2244, s * 0.23, 0.32, 0.53, 0.083, 0.15, 0.051);
    sprites.push({ sprite, side });
  }
  const guides = [];
  for (let j = 1; j < trail.length; j++) {
    const [ax, az] = trail[j - 1],
      [bx, bz] = trail[j];
    const steps = Math.ceil(Math.hypot(bx - ax, bz - az) / 1.42);
    for (let i = 0; i < steps; i++) {
      const obj = mesh(
        room,
        ball,
        mint,
        ax + ((bx - ax) * i) / steps,
        0.16,
        az + ((bz - az) * i) / steps,
        0.116,
        0.124,
        0.116,
      );
      guides.push(obj);
    }
  }
  const pointer = new T.Group();
  room.add(pointer);
  for (const side of [-1, 1])
    mesh(pointer, cube, fire, side * 0.36, 0, 0, 0.29, 0.2, 1.04).rotation.y = side * 0.84;
  const pos = hero.position;
  let time, vy, won, best;
  const follow = followCamera();
  function reset() {
    follow.reset();
    pos.set(0, 0.08, 11);
    hero.rotation.set(0, 0, 0);
    time = vy = best = 0;
    won = false;
    key.visible = halo.visible = pointer.visible = true;
  }
  function blocked(x, z) {
    return stacks.some(
      ([sx, sz, w, d]) => Math.abs(x - sx) < w / 2 + 0.64 && Math.abs(z - sz) < d / 2 + 0.64,
    );
  }
  function step(dt, x, forward, jump) {
    time += dt;
    key.position.set(5.4, 2.67 + 0.23 * sin(time * 3), -12.3);
    key.rotation.set(-0.36, 0.74 * sin(time * 1.5), -0.45);
    sprites.forEach(({ sprite, side }) => {
      sprite.position.set(
        side * (9.35 + 0.43 * sin(time)),
        1.59 + 0.45 * sin(2 * time + side),
        side * 4 - 2 + sin(time * 0.78) * 1.21,
      );
      sprite.rotation.y = Math.atan2(pos.x - sprite.position.x, pos.z - sprite.position.z);
    });
    guides.forEach((g, i) => (g.position.y = 0.22 + 0.13 * sin(time * 4 - i * 0.76)));
    const mag = Math.hypot(x, forward);
    if (!won && mag > 0.09) {
      const delta = Math.atan2(-x, forward) - hero.rotation.y;
      hero.rotation.y += Math.atan2(sin(delta), cos(delta)) * (1 - Math.exp(-dt * 16));
      const speed = (dt * 7.25) / Math.max(1, mag);
      const nx = T.MathUtils.clamp(pos.x + speed * x, -11, 11),
        nz = T.MathUtils.clamp(pos.z - speed * forward, -13.8, 13.8);
      if (!blocked(nx, pos.z)) pos.x = nx;
      if (!blocked(pos.x, nz)) pos.z = nz;
    }
    if (!won && jump && pos.y <= 0.08) {
      vy = 7.2;
      sound.play('jump');
    }
    vy -= dt * 20;
    pos.y = Math.max(0.08, pos.y + vy * dt);
    if (pos.y === 0.08) vy = 0;
    const row = pos.z > 2.2 ? 0 : pos.z > -5.6 ? 1 : pos.z > -11.2 ? 2 : 3;
    const gap = [5.5, -4.75, 5.4, 5.4][row];
    const aligned = Math.abs(pos.x - gap) < 1.25;
    const aimX = aligned ? 0 : gap - pos.x,
      aimZ = aligned ? [-4, -12, -12.3, -12.3][row] - pos.z : 0;
    const turn = Math.atan2(-aimX, -aimZ);
    pointer.position.set(pos.x + 1.76 * -sin(turn), pos.y + 0.28, -1.76 * cos(turn) + pos.z);
    pointer.rotation.y = turn;
    if (!won && Math.hypot(pos.x - 5.4, pos.z + 12.3) < 1.72) {
      sound.play('finish');
      won = true;
      key.visible = halo.visible = pointer.visible = false;
    }
    best = Math.max(best, row * 25 + (aligned ? 14 : 0));
    const focus = follow.track(pos, dt);
    const far = Math.max(8.8, 6.7 / camera.aspect);
    const focusX = T.MathUtils.clamp(focus.x, -7, 7);
    const focusZ = T.MathUtils.clamp(focus.z, -9, camera.aspect < 0.8 ? 6.5 : 10);
    camera.position.set(focusX, far * 1.43, focusZ + far * 0.68);
    camera.lookAt(focusX, 0, focusZ - 1.32);
    const hint = won
      ? 'Golden key found!'
      : row === 3
        ? 'Pick up the golden key!'
        : aligned
          ? 'Go forward through the aisle'
          : aimX > 0
            ? 'Follow the lights to the right'
            : 'Follow the lights to the left';
    return { hint, progress: won ? 100 : best, won };
  }
  reset();
  step(0, 0, 0, false);
  return {
    step,
    reset,
    dispose() {
      room.removeFromParent();
      lamp.dispose();
      for (const r of resources) r.dispose();
    },
  };
}
