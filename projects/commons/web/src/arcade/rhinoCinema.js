import { batchScenery } from './rhinoBatches';
import * as T from 'three';
import { village } from './rhinoStory';

export function sign(parent, text, x, y, z, width, height) {
  const sheet = document.createElement('canvas');
  sheet.width = 512;
  sheet.height = 128;
  const ctx = sheet.getContext('2d');
  ctx.fillStyle = '#153832';
  ctx.fillRect(0, 0, 512, 128);
  ctx.fillStyle = '#fff7d5';
  ctx.textAlign = 'center';
  ctx.font = 'bold 70px system-ui';
  ctx.fillText(text, 256, 88, 480);
  const map = new T.CanvasTexture(sheet);
  map.colorSpace = T.SRGBColorSpace;
  const panel = new T.Mesh(new T.PlaneGeometry(width, height), new T.MeshBasicMaterial({ map }));
  panel.position.set(x, y, z);
  parent.add(panel);
  return () => {
    map.dispose();
    panel.material.dispose();
    panel.geometry.dispose();
  };
}

export function captureScene({ exit, world, shape, landscape, sound, report, hero, camera }) {
  const { frame: cage, bars } = exit;
  world.clear();
  cage.position.set(0, 0, 0);
  world.add(cage);
  shape(world, 'round', 0x6e8341, 0, -0.3, 0, 28, 0.6, 28);
  const terrain = shape(world, 'round', 0x586b40, 0, -0.71, -28, 62, 1, 119);
  const sunset = new T.PointLight(0xffb13b, 23, 8);
  sunset.position.set(0, 2.62, -3);
  cage.add(sunset);
  const workers = [];
  for (const side of [-1, 1]) {
    const actor = new T.Group();
    village(actor, shape, side === 1 ? 1 : 3, 0, 0, 0);
    actor.position.set(side * 3.67, 0, -3.25);
    actor.rotation.y = Math.PI + side * 0.29;
    const jacket = shape(actor, 'round', 0x365241, 0, 1, 0, 0.7, 0.8, 0.51);
    const badge = shape(actor, 'box', 0xffd642, 0.14, 1.18, 0.28, 0.21, 0.19, 0.05);
    const id = shape(actor, 'box', 0xf5fff0, -0.14, 1.05, 0.28, 0.18, 0.24, 0.04);
    jacket.visible = badge.visible = id.visible = false;
    workers.push({ actor, jacket, badge, id });
    world.add(actor);
  }
  const rear = [];
  for (let i = -5; i <= 5; i++) rear.push(shape(cage, 'box', 0x455563, 0.55 * i, 2, 3.6, 0.098, 4, 0.14));
  const latch = shape(cage, 'round', 0xe5a729, 0, 1.47, -3.8, 0.5, 0.49, 0.18);
  const truck = new T.Group();
  world.add(truck);
  const box = (color, x, y, z, w, h, d) => shape(truck, 'round', color, x, y, z, w, h, d);
  box(0x323c43, 0, 1, 0, 6, 0.47, 8.8);
  box(0x205447, 0, 2.24, -5.9, 5.29, 3.36, 3.1);
  box(0x254454, 0, 2.95, -6, 5.34, 1.32, 3.12);
  box(0xb7bfac, 0, 0.74, -7.6, 5.5, 0.41, 0.38);
  for (let i = 0; i < 5; i++) box(0x19202b, 0, 1.1 + i * 0.17, -7.48, 2.91, 0.09, 0.08);
  const wheels = [];
  const tyre = new T.CylinderGeometry(0.91, 0.91, 0.67, 24);
  const tread = new T.MeshStandardMaterial({ color: 0x17191b });
  for (const side of [-1, 1]) {
    box(0xfff190, side * 2, 1.54, -7.45, 0.77, 0.49, 0.18);
    box(0x759384, side * 2.66, 3, -5.9, 0.14, 1.64, 0.22);
    for (const z of [-6, -2, 2.64]) {
      const wheel = new T.Mesh(tyre, tread);
      wheel.rotation.z = Math.PI / 2;
      wheel.position.set(side * 2.52, 0.86, z);
      truck.add(wheel);
      const hub = box(0xacb5ac, side * 2.88, 0.86, z, 0.16, 0.89, 0.89);
      wheels.push(hub);
    }
  }
  shape(world, 'box', 0x55565b, 0, -0.026, -25, 9, 0.05, 95);
  for (let i = 0; i < 19; i++) {
    for (const side of [-1, 1]) landscape.tree(world, side * (side > 0 ? 23 : 7 + (i % 5)), 0, 12 - i * 5);
    shape(world, 'box', 0xe3c57a, 0, 0.01, 9 - i * 5, 0.17, 0.02, 2);
  }
  batchScenery(world);
  const entry = new T.Group();
  entry.position.z = -53;
  world.add(entry);
  const removeSign = sign(entry, 'CITY ZOO', 0, 7.48, 0.38, 9, 2);
  const gate = [];
  for (const side of [-1, 1]) {
    shape(entry, 'round', 0x945034, side * 6, 3.8, 0, 1.52, 7.6, 1.72);
    shape(entry, 'round', 0x393f3f, side * 13, 2.55, 0, 13, 5.1, 0.59);
    const wing = new T.Group();
    entry.add(wing);
    for (let j = 0; j < 10; j++) shape(wing, 'box', 0x293232, side * (0.28 + j * 0.55), 3, 0, 0.13, 6, 0.13);
    gate.push({ wing, side });
  }
  const captions = [
    [0, 'Neri', 'Bram, Lyra… stay right there.', 'step'],
    [2.46, 'Lyra', 'The gate! Neri, let us out!', 'step'],
    [5.4, 'Lark', 'We work for the zoo. Those lanterns were bait.', 'catch'],
    [8.72, 'Neri', 'Both animals secured. Take them to the zoo.', 'engine'],
    [12.55, 'Bram', 'Lyra, stay close. We’re getting out together.', 'gate'],
    [15.78, 'Chapter Two', 'Escape the Zoo', 'birds'],
  ];
  let last = -1,
    t = 0;
  const smooth = (v) => T.MathUtils.smoothstep(v, 0, 1);
  return {
    step(dt) {
      if (t < 0.94 && t + dt >= 0.94) sound.play('lock');
      t += dt;
      const index = captions.findLastIndex(([at]) => at <= t);
      if (index !== last) {
        const [, speaker, line, cue] = captions[index];
        report({ ending: true, speaker, line });
        sound.say(speaker, line);
        sound.play(cue);
        last = index;
      }
      const walk = smooth(t / 0.72),
        drop = smooth((t - 0.21) / 0.75);
      const driving = t >= 8.55;
      const distance = driving ? 64 * smooth((t - 8.55) / 9.7) : 0;
      truck.visible = driving;
      truck.position.z = cage.position.z = -distance;
      cage.position.y = driving ? 1.29 + 0.034 * Math.sin(t * 21) : 0;
      hero.position.set(-1.175, cage.position.y, 0.18 - 0.08 * walk - distance);
      for (const { mesh, y } of bars) mesh.position.y = y + 4 * (1 - drop);
      for (const mesh of rear) mesh.position.y = 2 + 4 * (1 - drop);
      latch.visible = drop === 1;
      for (const { actor, jacket, badge, id } of workers) {
        actor.visible = !driving;
        jacket.visible = badge.visible = id.visible = t >= 5.4;
        actor.children[9].rotation.z = -0.55 + 0.3 * Math.sin(t * 6);
      }
      for (const hub of wheels) hub.rotation.x = -distance;
      for (const { wing, side } of gate) wing.position.x = side * 6 * smooth((t - 12.55) / 2.2);
      landscape.animate(t, walk < 1, false, false, false, dt, 0, 0, false);
      const narrow = camera.aspect < 0.86;
      if (t < 5.4) {
        camera.position.set(2.5 * (1 - walk), 2.35, (narrow ? 13 : 9.8) - 1.25 * walk);
        camera.lookAt(0, 1.65, 0);
      } else if (!driving) {
        camera.position.set(-3.76 + 0.21 * (t - 5.4), 1.66, -(narrow ? 7.8 : 6.3));
        camera.lookAt(-3.4, 1.37, -3.2);
      } else if (t < 12.55) {
        camera.position.set(narrow ? 21 : 12, 4.4, -distance - 7 + Math.sin(t) * 1.5);
        camera.lookAt(0, 2.54, -distance - 2);
      } else {
        camera.position.set(narrow ? 3.2 : 6, 6.2, -distance + (narrow ? 15 : 11));
        camera.lookAt(0, 4.6, -distance - 9);
      }
      return t >= 17.6;
    },
    dispose() {
      removeSign();
      tyre.dispose();
      tread.dispose();
      sunset.dispose();
      terrain.removeFromParent();
    },
  };
}
