import { nature } from './rhinoNature';
import * as T from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';

const { sin, cos, min, max, PI } = Math;
const grass = 0x749541;
const stone = 0x897766;
const coral = 0xe05944;
const ice = 0x70ecff;

export function startRhino(canvas, report) {
  const renderer = new T.WebGLRenderer({ canvas, antialias: !matchMedia('(pointer: coarse)').matches });
  renderer.setPixelRatio(min(1.5, window.devicePixelRatio));
  const scene = new T.Scene();
  scene.background = new T.Color(0x99e2ff);
  scene.fog = new T.FogExp2(0xd3e1e5, 0.026);
  const camera = new T.PerspectiveCamera(60, 1, 0.1, 180);
  const sun = new T.DirectionalLight(0xffecd0, 2.55);
  sun.position.set(8, 14, 6);
  scene.add(new T.HemisphereLight(0xe7f3ff, 0xffdfc0, 1.65), sun);
  const shapes = new Map();
  const paints = new Map();
  function shape(parent, type, color, x, y, z, w, h, d) {
    if (!paints.has(color))
      paints.set(
        color,
        type === 'ball'
          ? new T.MeshBasicMaterial({ color })
          : new T.MeshLambertMaterial({ color, map: landscape.textures }),
      );
    const key = type === 'round' ? [w, h, d].join() : type;
    if (!shapes.has(key)) {
      shapes.set(
        key,
        type === 'round'
          ? new RoundedBoxGeometry(w, h, d, 1, 0.13)
          : type === 'cone'
            ? new T.ConeGeometry(0.5, 1, 8)
            : type === 'ball'
              ? new T.DodecahedronGeometry(0.5)
              : new T.BoxGeometry(),
      );
    }
    const mesh = new T.Mesh(shapes.get(key), paints.get(color));
    if (type !== 'round') mesh.scale.set(w, h, d);
    mesh.position.set(x, y, z);
    mesh.receiveShadow = mesh.castShadow = type !== 'ball';
    parent.add(mesh);
    return mesh;
  }
  const world = new T.Group();
  const hero = new T.Group();
  scene.add(hero, world);
  const landscape = nature(scene, hero, sun, renderer);
  let level = 1,
    pads,
    walls,
    gate,
    checkpoint,
    jump,
    boost,
    fuel,
    grace,
    yaw,
    pitch;
  let intro,
    speedY,
    time = 0,
    last = 0,
    previous = '',
    victory = 0;
  const particles = [];
  const keys = new Set();
  const stick = { x: 0, y: 0 };
  const pos = hero.position;
  function reset() {
    const p = pads[checkpoint];
    pos.set(p.x, p.y, p.z + 1);
    speedY = grace = boost = fuel = jump = yaw = 0;
    pitch = 0.39;
    intro = checkpoint === 0;
    hero.rotation.y = 0;
    hero.rotation.x = 0;
  }
  function build() {
    world.clear();
    particles.length = 0;
    walls = [];
    checkpoint = 0;
    const side = level % 2 ? 1 : -1;
    const offset = min(4, level + 1);
    pads = [
      [0, 0, 0, 9, 11],
      [0, 0.45, -10, 7, 6],
      [offset, 1, -19, 8, 8],
      [offset, 0.5, -29, 6, 6],
      [0, 1, -38, 8, 8],
      [-offset, 1.5, -48, 7, 7],
      [-offset, 2, -58, 9, 9],
    ].map(([x, y, z, w, d], i) => {
      x *= side;
      if (level > 1 && i === 1) x -= side * 1.25;
      shape(world, 'round', stone, x, y - 1.52, z, w - 0.3, 2.7, d - 0.3);
      shape(world, 'round', grass, x, y - 0.23, z, w, 0.46, d);
      shape(world, 'cone', 0x53483d, x, y - 4, z, w - 0.3, 3, d - 0.3).rotation.x = PI;
      for (const s of [-1, 1]) {
        shape(world, 'box', 0xffefad, x + s * 0.28, y + 0.095, z - d / 2 + 1, 0.23, 0.05, 0.85).rotation.y =
          s * 0.75;
        if (i % 2 === 0) {
          const tx = x + s * (w / 2 - 0.5);
          landscape.tree(world, tx, y, z + 1);
        }
      }
      if (i === 3) {
        shape(world, 'box', 0xfff3cc, x + 2.4, y + 1.45, z, 0.12, 2.9, 0.12);
        shape(world, 'box', 0xff4d35, x + 1.85, y + 2.53, z, 1, 0.67, 0.1);
      }
      landscape.grass(world, x, y, z, w, d);
      if (i === 2 || i === 4) {
        const frozen = (i === 4) === (level % 2 === 1);
        const blocks = [];
        for (let a = -4; a <= 4; a++)
          for (let b = 0; b < 4; b++) {
            blocks.push(
              shape(
                world,
                'round',
                frozen ? (b % 2 ? ice : 0x43bcee) : b % 2 ? coral : 0xf88c55,
                x + a * 0.88,
                y + 0.46 + b * 0.92,
                z - 0.6,
                0.87,
                0.91,
                0.72,
              ),
            );
          }
        walls.push({ i, blocks, frozen, x, z: z - 0.6 });
      }
      return { x, y, z, w, d };
    });
    const end = pads.at(-1);
    gate = new T.Mesh(new T.TorusGeometry(1.95, 0.23, 8, 32), new T.MeshBasicMaterial({ color: 0xffdb45 }));
    gate.position.set(end.x, end.y + 2, end.z);
    world.add(gate);
    reset();
  }
  build();
  function burst(x, y, z, color, fire = false) {
    const mesh = shape(world, 'ball', color, x, y, z, 0.44, 0.44, 0.44);
    const rand = () => Math.random() - 0.5;
    const v = new T.Vector3(rand() * 9, Math.random() * 8, rand() * 9);
    if (fire)
      v.set(rand() * 3, rand() * 3 + 2.3, -17).applyAxisAngle(new T.Vector3(0, 1, 0), hero.rotation.y);
    particles.push({ mesh, v, fire, life: fire ? 0.36 : 0.85 });
  }
  function action(code) {
    if (intro) {
      intro = false;
      hero.rotation.y = 0;
    }
    if (code === 'Space') jump = 0.16;
    if (code === 'ShiftLeft' && boost <= 0) boost = 0.215;
    if (code === 'KeyF') fuel = 0.52;
    if (code === 'KeyR') reset();
  }
  function down(e) {
    if (
      ![
        'Space',
        'ShiftLeft',
        'KeyF',
        'KeyR',
        'KeyW',
        'KeyA',
        'KeyS',
        'KeyD',
        'ArrowUp',
        'ArrowDown',
        'ArrowLeft',
        'ArrowRight',
      ].includes(e.code)
    )
      return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    e.preventDefault();
    keys.add(e.code);
    if (!e.repeat) action(e.code);
  }
  const up = (e) => keys.delete(e.code);
  function blur() {
    keys.clear();
    stick.x = stick.y = 0;
  }
  window.addEventListener('keydown', down);
  window.addEventListener('keyup', up);
  window.addEventListener('blur', blur);
  const held = (a, b) => Number(keys.has(a) || keys.has(b));
  function step(dt) {
    time += dt;
    let x = stick.x + held('KeyD', 'ArrowRight') - held('KeyA', 'ArrowLeft');
    let z = stick.y + held('KeyS', 'ArrowDown') - held('KeyW', 'ArrowUp');
    const mag = Math.hypot(x, z);
    const walking = mag > 0.1;
    if (walking) intro = false;
    if (intro) hero.rotation.y = -2.38;
    if (walking && boost <= 0) hero.rotation.y = yaw + Math.atan2(-x, -z);
    const angle = hero.rotation.y;
    const speed = boost > 0 ? 16 : walking ? 8 * min(1, mag) : 0;
    if (jump > 0 && grace > 0) {
      speedY = 11;
      grace = jump = 0;
    }
    const before = pos.clone();
    pos.x -= sin(angle) * speed * dt;
    pos.z -= cos(angle) * speed * dt;
    speedY -= 25 * dt;
    pos.y += speedY * dt;
    if (keys.has('KeyF')) fuel = 0.45;
    if (fuel > 0) {
      for (let j = 0; j < 2; j++)
        burst(
          pos.x - 2 * sin(angle),
          pos.y + 0.97,
          pos.z - 2 * cos(angle),
          Math.random() > 0.5 ? 0xff5219 : 0xffd32f,
          true,
        );
    }
    for (const wall of walls) {
      if (!wall.blocks.length) continue;
      const gap = pos.z - wall.z;
      const hit = Math.abs(gap) < 1.6 && Math.abs(pos.x - wall.x) < 4.5;
      const melt =
        fuel > 0 &&
        gap > 0 &&
        gap < 7 &&
        cos(angle) > 0.35 &&
        Math.abs(pos.x - gap * Math.tan(angle) - wall.x) < 4.4;
      if (wall.frozen ? melt : hit && boost > 0 && cos(angle) > 0.35) {
        for (const block of wall.blocks) {
          burst(...block.position.toArray(), wall.frozen ? ice : coral);
          world.remove(block);
        }
        wall.blocks = [];
      } else if (hit && before.z >= wall.z) pos.z = wall.z + 1.6;
    }

    for (const [i, p] of pads.entries()) {
      if (Math.abs(pos.x - p.x) > p.w / 2 + 0.12 || Math.abs(pos.z - p.z) > p.d / 2 + 0.12) continue;
      if (before.y >= p.y && pos.y <= p.y && speedY <= 0) {
        pos.y = p.y;
        speedY = 0;
        grace = 0.11;
        if (i === 3 && !checkpoint) {
          checkpoint = 3;
          victory = 1.3;
        }
      }
    }
    if (pos.y < -6) reset();
    landscape.animate(time, walking || boost > 0, speedY !== 0, boost > 0, fuel > 0);
    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.life -= dt;
      p.mesh.position.addScaledVector(p.v, dt);
      if (!p.fire) p.v.y -= 20 * dt;
      p.mesh.scale.setScalar(p.fire ? min(0.85, p.life * 4) : p.life * 0.8);
      if (p.life <= 0) {
        world.remove(p.mesh);
        particles.splice(i, 1);
      }
    }
    if (
      pos.z <= gate.position.z + 0.45 &&
      Math.abs(pos.x - gate.position.x) < 2.1 &&
      pos.y >= 2 &&
      walls.every((w) => !w.blocks.length)
    ) {
      level++;
      victory = 2;
      gate.geometry.dispose();
      gate.material.dispose();
      build();
    }
    boost -= dt;
    grace -= dt;
    jump -= dt;
    fuel -= dt;
    victory -= dt;
    const next = walls.find((w) => w.blocks.length);
    const hint =
      victory > 0
        ? checkpoint
          ? 'Checkpoint reached!'
          : 'Level cleared!'
        : !next
          ? 'Reach the gold ring'
          : pos.z - next.z > 12
            ? 'Jump across the islands'
            : next.frozen
              ? 'Breathe fire to melt the ice'
              : 'Charge through the bricks';
    const msg = [level, hint, checkpoint, walls.filter((w) => !w.blocks.length).length].join();
    if (previous !== msg) {
      previous = msg;
      report({ level, hint, checkpoint, broken: walls.filter((w) => !w.blocks.length).length });
    }
  }
  let samples = 0,
    elapsed = 0;
  function render(ms) {
    if (last && samples < 45) {
      elapsed += ms - last;
      if (++samples === 45 && elapsed > 1500) renderer.setPixelRatio(min(0.85, renderer.getPixelRatio()));
    }
    let delta = min(0.1, (ms - last) / 1000);
    last = ms;
    while (delta > 0) {
      const dt = min(delta, 1 / 60);
      step(dt);
      delta -= dt;
    }
    const radius = camera.aspect < 0.8 ? 9 : 7;
    camera.position.set(
      pos.x + sin(yaw) * radius * cos(pitch),
      pos.y + 1.1 + radius * sin(pitch),
      pos.z + cos(yaw) * radius * cos(pitch),
    );
    camera.lookAt(pos.x, pos.y + 1, pos.z);
    renderer.render(scene, camera);
  }
  const observer = new ResizeObserver(() => {
    camera.aspect = canvas.clientWidth / canvas.clientHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(canvas.clientWidth, canvas.clientHeight, false);
  });
  observer.observe(canvas);
  renderer.setAnimationLoop(render);
  return {
    action,
    stick,
    look(dx, dy) {
      yaw -= dx * 0.006;
      pitch = min(1, max(0.1, pitch + dy * 0.005));
    },
    dispose() {
      observer.disconnect();
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', blur);
      renderer.setAnimationLoop(null);
      gate.geometry.dispose();
      gate.material.dispose();
      for (const resource of [...shapes.values(), ...paints.values()]) resource.dispose();
      landscape.dispose();
      renderer.dispose();
    },
  };
}
