import * as T from 'three';
import { sign } from './rhinoCinema';

export const habitats = { 6: 'Penguin Pier', 7: 'Savanna Walk', 9: 'Glacier Gardens', 10: 'West Exit' };

// Batch the static paths, pens and railings into a single draw call.
export function zooCourse(world, shape, pads, level, sound) {
  const boxes = [];
  const block = (color, x, y, z, w, h, d) => boxes.push({ color, x, y, z, w, h, d });
  const length = 12 - pads.at(-1).z;
  block(0x447e52, 0, -5.6, 6 - length / 2, 70, 1, length);
  const removeSigns = [];
  const traps = [],
    shooters = [];
  const light = level === 6 || level === 9 ? 0xc2edf1 : 0xb9be65;
  for (const side of [-1, 1]) {
    block(0xc39665, side * 11, -2, 6 - length / 2, 5, 1, length);
    for (let i = 0; i < length; i += 20) {
      const z = -i;
      block(light, side * 22, -1.68, z, 17, 0.8, 19.8);
      block(0x317d94, side * 19, -1.21, z, 6, 0.14, 6);
      block(0x9e5437, side * 26, 1, z, 7, 5, 6);
      block(0x3b5346, side * 26, 3.6, z, 8, 0.5, 7);
      block(0x182f37, side * 22.46, 0.23, z, 0.12, 3, 2.45);
      for (const y of [0, 2.6]) {
        block(0x3d4847, side * 13, y, z, 0.23, 0.14, 20);
        block(0x3d4847, side * 22, y, z + 10, 18, 0.15, 0.22);
      }
      for (let j = 0; j < 20; j++) {
        block(0x405453, side * 13, 0.68, z - 10 + j, 0.1, 4.4, 0.1);
        block(0x405453, side * (13 + j * 0.91), 0.68, z + 10, 0.1, 4.4, 0.1);
      }
      block(0xf5ca65, side * 10, -1.47, z, 0.28, 0.05, 7);
      if (i % 40 === 0) {
        block(0x34483d, side * 9.2, 1, z - 6, 0.21, 5, 0.21);
        block(0xffe2a0, side * 9.2, 3.43, z - 6, 0.7, 0.69, 0.7);
      }
    }
  }
  for (const i of [0, Math.floor(pads.length / 2), pads.length - 2]) {
    const p = pads[i];
    const x = p.x + 5.9;
    block(0x695036, x, p.y + 0.6, p.z - 3, 0.25, 5.8, 0.25);
    removeSigns.push(
      sign(
        world,
        i === 0 ? 'CITY ZOO' : i === pads.length - 2 ? 'EXIT ↑' : habitats[level],
        x,
        p.y + 3.3,
        p.z - 3,
        5.1,
        1.32,
      ),
    );
  }
  for (let i = 0; i < pads.length - 1; i++) {
    const pad = pads[i];
    if (i === 0 || i === 3 || i === 5 || (i > 6 && i % 3 === 1)) {
      const trap = new T.Group();
      world.add(trap);
      trap.position.set(pad.x + (i % 2 ? 1 : -1) * 1.58, pad.y + 0.18, pad.z - (i === 0 ? 2 : 0));
      shape(trap, 'round', 0x302e2e, 0, 0, 0, 1.78, 0.18, 1.5);
      shape(trap, 'round', 0xff4a1e, 0, 0.13, 0, 0.84, 0.14, 0.72);
      const jaws = [];
      for (const s of [-1, 1]) {
        const jaw = new T.Group();
        trap.add(jaw);
        shape(jaw, 'box', 0xfba61e, 0, 0.15, s * 0.65, 1.7, 0.17, 0.21);
        for (let k = -2; k <= 2; k++) shape(jaw, 'cone', 0xfde6ac, k * 0.32, 0.43, s * 0.65, 0.34, 0.54, 0.3);
        jaws.push({ jaw, s });
      }
      traps.push({ trap, jaws, sprung: false });
    }
    if (i === 2 || i === 4 || (i > 6 && i % 3 === 2)) {
      const side = i % 4 === 0 ? 1 : -1;
      const keeper = new T.Group();
      world.add(keeper);
      keeper.position.set(pad.x + side * 6, pad.y, pad.z + 1.8);
      keeper.rotation.y = (-side * Math.PI) / 2;
      const part = (...args) => shape(keeper, ...args);
      part('round', 0x965c42, 0, -0.38, 0, 3, 0.74, 3);
      part('round', 0x315844, 0, 1.16, 0, 0.94, 0.98, 0.59);
      part('box', 0xffd76c, 0.24, 1.4, 0.32, 0.19, 0.24, 0.03);
      part('ball', 0xc78a69, 0, 1.96, 0, 0.77, 0.81, 0.72);
      part('round', 0x47614a, 0, 2.31, 0, 1.09, 0.26, 1.2);
      for (const s of [-1, 1]) {
        part('round', 0x313c47, s * 0.23, 0.43, 0, 0.34, 0.86, 0.44);
        part('round', 0x536e49, s * 0.4, 1.19, 0.45, 0.28, 0.28, 1.01);
      }
      part('round', 0xd35b27, 0, 1.32, 0.83, 0.62, 0.61, 1.16);
      part('round', 0x163748, 0, 1.32, 1.43, 0.47, 0.49, 0.08);
      const beam = shape(world, 'box', 0xff3939, pad.x, pad.y + 0.44, pad.z + 1.8, pad.w, 0.1, 0.14);
      const ball = shape(world, 'ball', 0xff782d, 0, 0, 0, 0.86, 0.86, 0.86);
      beam.visible = ball.visible = false;
      shooters.push({ keeper, beam, ball, side, pad, clock: 0, cooldown: 0 });
    }
  }
  const geo = new T.BoxGeometry(),
    mat = new T.MeshLambertMaterial();
  const rails = new T.InstancedMesh(geo, mat, boxes.length);
  const m = new T.Matrix4();
  boxes.forEach(({ color, x, y, z, w, h, d }, i) => {
    rails.setMatrixAt(i, m.makeScale(w, h, d).setPosition(x, y, z));
    rails.setColorAt(i, new T.Color(color));
  });
  world.add(rails);
  let slow = 0,
    message = '';
  function reset() {
    slow = 0;
    for (const a of shooters) {
      a.clock = a.cooldown = 0;
      a.beam.visible = a.ball.visible = false;
    }
    for (const t of traps) {
      t.sprung = false;
      for (const { jaw } of t.jaws) jaw.rotation.x = 0;
    }
  }
  return {
    reset,
    get slowed() {
      return slow > 0;
    },
    step(dt, pos) {
      slow = Math.max(0, slow - dt);
      let warning = '';
      for (const t of traps) {
        if (t.sprung) continue;
        const p = t.trap.position;
        if (Math.abs(pos.x - p.x) < 1 && Math.abs(pos.z - p.z) < 0.87 && Math.abs(pos.y - p.y) < 0.55) {
          t.sprung = true;
          for (const { jaw, s } of t.jaws) jaw.rotation.x = -s * 0.91;
          slow = 1.35;
          message = 'Trap! Slowed briefly';
          sound.play('lock');
        } else if (pos.z > p.z && pos.z - p.z < 6) warning = 'Bear trap · steer around or jump';
      }
      for (const a of shooters) {
        const { keeper, beam, ball, side, pad } = a;
        const dz = pos.z - keeper.position.z;
        a.cooldown -= dt;
        if (a.cooldown <= 0 && a.clock === 0 && dz < 9 && dz > -1.5) {
          a.cooldown = 4.5;
          a.clock = 1.85;
          sound.play('tap');
        }
        if (a.clock === 0) continue;
        const prev = a.clock;
        a.clock = Math.max(0, a.clock - dt);
        beam.visible = a.clock > 1;
        beam.scale.y = 0.12 + 0.08 * Math.sin(a.clock * 27);
        if (beam.visible) warning = 'Keeper aiming · dodge the red line';
        if (prev > 1 && a.clock <= 1) sound.play('charge');
        ball.visible = a.clock > 0 && a.clock <= 1;
        if (ball.visible) {
          ball.position.set(pad.x + side * (10 * a.clock - 5.4), pad.y + 0.84, keeper.position.z);
          if (
            Math.abs(dz) < 0.92 &&
            Math.abs(ball.position.x - pos.x) < 1.13 &&
            Math.abs(pos.y - pad.y) < 1.18
          ) {
            slow = 1.1;
            message = 'Foam hit · slowed briefly';
            sound.play('catch');
            ball.visible = false;
            a.clock = 0;
          }
        }
      }
      return slow ? message : warning;
    },
    dispose() {
      geo.dispose();
      mat.dispose();
      rails.dispose();
      removeSigns.forEach((remove) => remove());
    },
  };
}
