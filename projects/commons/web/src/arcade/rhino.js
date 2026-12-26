import { kitoGate } from './rhinoStairs';
import { haunt } from './rhinoHaunt';
import { rush } from './rhinoRush';
import { zooCourse, habitats } from './rhinoZoo';
import { destination } from './rhinoExit';
import { captureScene } from './rhinoCinema';
import { giraffe, zooMaze } from './rhinoMaze';
import { conversation, quests, village, resumeStage } from './rhinoStory';
import { hazards, orchard } from './rhinoChallenge';
import { gameSound } from './rhinoSound';
import { createEffects } from './rhinoEffects';
import { createChase } from './rhinoChase';
import { nature } from './rhinoNature';
import * as T from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';

const { sin, cos, min, max, PI } = Math;
const grass = 0x749541;
const stone = 0x897766;
const coral = 0xe05944;
const ice = 0x70ecff;

export function startRhino(canvas, report, saved) {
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
          ? new RoundedBoxGeometry(w, h, d, 1, w < 1 ? 0.022 : 0.13)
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
  shape.shapes = shapes;
  shape.paints = paints;
  const world = new T.Group();
  const hero = new T.Group();
  scene.add(hero, world);
  const landscape = nature(scene, hero, sun, renderer);
  const route = new URLSearchParams(location.search).get('scene');
  if (['manor', 'pot', '10', '11', '12', '13', '14'].includes(route))
    return haunt({ scene, hero, landscape, shape, camera, renderer, canvas, report, shapes, paints }, route);
  if (['rush', '8', '9', 'train'].includes(route))
    return rush({
      level: route === 'rush' ? 7 : route === 'train' ? 9 : Number(route),
      finalJump: route === 'train',
      scene,
      hero,
      landscape,
      shape,
      camera,
      renderer,
      canvas,
      report,
      world,
      shapes,
      paints,
    });
  let level = resumeStage(saved);
  let preview;
  if (import.meta.env.DEV && !saved) {
    const query = new URLSearchParams(location.search);
    preview = query.get('scene');
    const n = Number(query.get('level'));
    if (preview === 'kito' || n === 8) level = 5;
    else if (preview === 'apples') level = 2;
    else if (preview === 'cage') level = 3;
    else if (Number.isInteger(n) && n > 0 && n <= 6) level = n;
  }
  if (saved && (saved.level !== level || (saved.hunt && level !== 2))) saved = null;

  let lock,
    spit = false,
    lockOpen = false;
  let zoo, pads, walls, gate, checkpoint, jump, boost, fuel, grace, yaw, pitch;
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
  const pursuit = new T.Group();
  scene.add(pursuit);
  const chase = createChase(pursuit);
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let shake = 0;
  function impact() {
    sound.play('impact');
    shake = reduced.matches ? 0 : 0.27;
    canvas.parentElement
      .querySelector('.damage-glow')
      ?.animate([{ opacity: 0 }, { opacity: 1, offset: 0.14 }, { opacity: 0 }], 460);
  }
  const sound = gameSound();
  const disaster = hazards(scene);
  let villager,
    arm,
    dialogue = [],
    line = 0,
    lastTurn = -Infinity,
    met = false,
    finishedTrail = false;
  let hunt,
    journal = false;
  function startHunt() {
    sound.music(false);
    disaster.reset();
    blur();
    chase.reset(pos);
    hunt = orchard(world, landscape, shape);
    pos.set(0, 0, 0);
    grace = boost = jump = fuel = speedY = yaw = heading = 0;
    pitch = 0.44;
    intro = false;
    hero.rotation.set(0, 0, 0);
    wake.visible = false;
    particles.length = 0;
    previous = '';
  }
  function huntAction() {
    if (hunt.phase === 'won') continueRun(1000);
    else if (hunt.phase === 'lost') {
      startHunt();
      hunt.begin();
    } else if (hunt.phase === 'ready') hunt.begin();
  }
  const friend = giraffe(hero, shape);
  friend.visible = false;
  let loss = null,
    finale = null,
    maze,
    unlocked = saved?.unlocked ?? level >= 6;
  function selectAnimal(asMagic, asGiraffe = false) {
    magic = asMagic;
    landscape.select(asMagic);
    friend.visible = asGiraffe;
    if (asGiraffe) landscape.hide();
  }
  function startMaze() {
    blur();
    level = 5;
    bonus = false;
    hero.rotation.set(0, 0, 0);
    selectAnimal(false);
    wake.visible = false;
    landscape.overhead(true);
    maze = zooMaze(world, shape, landscape, hero, sound, unlocked);
    maze.resize(camera.aspect);
    sound.music(true);
    previous = '';
  }
  function ending(dt) {
    if (finale.step(dt)) {
      finale.dispose();
      finale = null;
      continueRun(0, true);
    } else renderer.render(scene, camera);
  }
  function continueRun(points, finished = false) {
    sound.silence();
    sound.music('park');
    if (bonus) {
      bonus = false;
      score += points;
      previous = '';
      blur();
      fuel = jump = boost = 0;
      renderer.setAnimationLoop(render);
      return;
    }
    if (!finished && hunt?.phase !== 'won') return;
    bonus = false;
    hunt = null;
    score += points;

    if (level === 6) {
      level = 1;
      score = 0;
      unlocked = false;
    } else level++;
    blur();
    selectAnimal(false);
    victory = 1.45;
    previous = '';
    gate.dispose();
    build();
    if (level === 5) startMaze();
    renderer.setAnimationLoop(render);
  }
  const drift = new T.Vector2();
  let bonus = saved?.bonus ?? false,
    score = saved?.score ?? 0,
    footTime = 0,
    fireTime = 0;
  const pools = [];
  const wake = new T.Group();
  hero.add(wake);
  const air = new T.MeshBasicMaterial({ color: 0xebffff, transparent: true, depthWrite: false });
  for (const s of [-1, 1])
    for (let j = 0; j < 5; j++) {
      const h = 0.84 + j * 0.23;
      const curve = new T.CatmullRomCurve3([
        new T.Vector3(s * 0.08, h + 0.28, -2.79),
        new T.Vector3(s * 0.52, h + 0.37, -1.78),
        new T.Vector3(s * (0.81 + j * 0.076), h + 0.19, -0.6),
        new T.Vector3(s * 1.28, h - 0.11, 0.56),
        new T.Vector3(s * (1.24 + j * 0.13), h + 0.12, 1.75 + j * 0.28),
      ]);
      const tube = new T.TubeGeometry(curve, 30, 0.018 + j * 0.002, 4);
      shapes.set('wind' + s + j, tube);
      wake.add(new T.Mesh(tube, air));
    }
  let gust = 0;
  const effects = createEffects(scene, landscape.mouth, landscape.tip);
  let magic = false;
  landscape.select(false);
  let heading = 0,
    respawn = 0;
  function reset() {
    zoo?.reset();
    disaster.reset();
    const p = pads[checkpoint];
    pos.set(p.x, p.y, p.z + 1);
    speedY = grace = boost = fuel = jump = yaw = 0;
    pitch = 0.39;
    chase.reset(pos);
    drift.set(0, 0);
    heading = 0;
    intro = checkpoint === 0;
    hero.rotation.y = 0;
    hero.rotation.x = 0;
  }
  function build() {
    lock?.dispose();
    lock = null;
    lockOpen = spit = false;
    zoo?.dispose();
    zoo = null;
    landscape.overhead(false);
    world.clear();
    pools.length = 0;
    const biome = (level - 1) % 3;
    landscape.biome(biome);
    particles.length = 0;
    walls = [];
    checkpoint = 0;
    const side = level % 2 ? 1 : -1;
    const offset = min(4, level + 1);
    const route = [
      [0, 0, 0, 9, 11],
      [0, 0.45, -10, 7, 6],
      [offset, 1, -19, 8, 8],
      [offset, 0.5, -29, 6, 6],
      [0, 1, -38, 8, 8],
      [-offset, 1.5, -48, 7, 7],
      [-offset, 2, -58, 9, 9],
    ];
    const extra = level === 1 ? 0 : min(12, (level - 1) * 3) + Math.max(0, level - 5);
    for (let n = 0; n < extra; n++) {
      const [x, y, z, , d] = route.at(-1);
      const launch = n % 3 === 0;
      const depth = launch ? 7 : 6;
      const nextX = launch ? x : Math.max(-5, min(5, x + (n % 2 ? 3.2 : -3.8)));
      route.push([
        nextX,
        launch ? y : y + (n % 2 ? 0.42 : -0.42),
        z - d / 2 - depth / 2 - (launch ? 8.45 : 3.5),
        launch ? 7 : 5.5,
        depth,
      ]);
    }
    pads = route.map(([x, y, z, w, d], i) => {
      x *= side;
      if (level > 1 && i === 1) x -= side * 1.25;
      shape(world, 'round', [stone, 0xae5430, 0x66748b][biome], x, y - 1.52, z, w - 0.3, 2.7, d - 0.3);
      shape(world, 'round', [grass, 0xe3a05f, 0xf8fdff][biome], x, y - 0.23, z, w, 0.46, d);
      shape(world, 'cone', 0x53483d, x, y - 4, z, w - 0.3, 3, d - 0.3).rotation.x = PI;
      for (const s of [-1, 1]) {
        shape(
          world,
          'box',
          biome ? 0x234c72 : 0xffefad,
          x + s * 0.28,
          y + 0.095,
          z - d / 2 + 1,
          0.23,
          0.05,
          0.85,
        ).rotation.y = s * 0.75;
        if (i % 2 === 0) {
          const tx = x + s * (w / 2 - 0.5);
          if (biome === 1) {
            for (let j = 0; j < 4; j++)
              shape(
                world,
                'round',
                j % 2 ? 0xa65536 : 0xbf6942,
                tx,
                y + 0.29 + j * 0.56,
                z + 1,
                1.2 - j * 0.15,
                0.61,
                1.24 - j * 0.19,
              ).rotation.y = j * 0.14;
          } else landscape.tree(world, tx, y, z + 1);
        }
      }
      if (biome === 0 && i === 3) {
        if (!shapes.has('log')) shapes.set('log', new T.CylinderGeometry(0.37, 0.37, 6, 12));
        for (let j = 0; j < 8; j++) {
          const log = shape(
            world,
            'log',
            j % 2 ? 0xaf7340 : 0x8d5532,
            x - 2.63 + j * 0.75,
            y - 0.28,
            z,
            1,
            1,
            1,
          );
          log.rotation.x = PI / 2;
        }
      }
      if (biome === 1 && (i === 1 || i === 3 || i === 5)) {
        const pool = new T.Group();
        pool.position.set(x, y + 0.015, z);
        world.add(pool);
        pools.push(pool);
        if (!shapes.has('sand')) shapes.set('sand', new T.CylinderGeometry(1, 1, 0.025, 36));
        for (let j = 0; j < 8; j++) {
          const r = 1.82 - j * 0.22;
          shape(pool, 'sand', j % 2 ? 0xb5601f : 0x874621, j * 0.016, j * 0.007, 0, r, 1, r);
        }
      }
      if (biome === 2 && i % 2 === 1) {
        const patch = shape(world, 'round', 0x8cdafb, x, y - 0.079, z, w - 0.45, 0.185, d - 0.2);
        patch.material = effects.ice;
      }
      const launch = i >= 6 && i % 3 === 0 && i < route.length - 1;
      if (launch) {
        for (const offset of [0, 0.44, 0.88]) {
          shape(world, 'box', 0xffa619, x, y + 0.08, z - d / 2 + 0.25 + offset, w - 0.55, 0.08, 0.22);
        }
      }
      if (i === 3 || launch) {
        shape(world, 'box', 0xfff3cc, x + 2.4, y + 1.45, z, 0.12, 2.9, 0.12);
        shape(world, 'box', 0xff4d35, x + 1.85, y + 2.53, z, 1, 0.67, 0.1);
      }
      if (!biome && i !== 3) landscape.grass(world, x, y, z, w, d);
      else
        for (let j = 0; j < 16; j++) {
          const tx = x + (j % 2 ? 1 : -1) * (w / 2 - 0.21 - ((j * 0.79) % 1.06));
          shape(
            world,
            'ball',
            biome === 1 ? 0xb9653a : 0xe6eeff,
            tx,
            y,
            z + (((j * 0.37) % 1) - 0.5) * (d - 0.4),
            0.31 + j * 0.018,
            biome === 1 ? 0.24 : 0.38,
            0.44,
          );
        }
      if (i === 2 || i === 4 || i === 6) {
        const arcane = i === 6;
        const frozen = !arcane && (i === 4) === (level % 2 === 1);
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
        for (const block of blocks)
          block.material = arcane ? effects.barrier : frozen ? effects.ice : effects.brick;
        walls.push({ i, blocks, frozen, arcane, x, z: z - 0.6 });
      }
      return { x, y, z, w, d, launch };
    });
    if (level === 6) lock = kitoGate(world, 0, 0, -3.8, sound);
    met = false;
    villager = null;
    if (level <= 3) {
      villager = new T.Group();
      village(villager, shape, level, 0, 0, 0);
      villager.position.set(-2.42, 0, -1.66);
      world.add(villager);
      arm = villager.children.at(-4);
    }
    const end = pads.at(-1);
    gate = destination(world, shape, end, level === 3);
    if (habitats[level]) zoo = zooCourse(world, shape, pads, level, sound);
    reset();
  }
  build();
  if (saved) {
    if (lock && (saved.lockOpen || saved.position[2] < -1.1)) {
      lock.dispose();
      lock = null;
      lockOpen = true;
    }
    met = !!saved.met;
    checkpoint = saved.checkpoint;
    selectAnimal(saved.magic, saved.giraffe);
    pos.fromArray(saved.position);
    ({ heading, yaw, pitch, speedY, intro } = saved);
    hero.rotation.y = heading;
    chase.reset(pos, saved.hp);
    for (const wall of walls) {
      if (saved.cleared.includes(wall.i)) {
        world.remove(...wall.blocks);
        wall.blocks = [];
      }
    }
  }
  if (level === 2 && (saved?.hunt || preview === 'apples')) startHunt();
  if (preview === 'cage') {
    met = true;
    checkpoint = pads.length - 1;
    for (const wall of walls) {
      world.remove(...wall.blocks);
      wall.blocks = [];
    }
    pos.set(gate.frame.position.x, gate.frame.position.y, gate.frame.position.z + 6.6);
    intro = false;
    chase.reset(pos);
  }
  if (level === 5) startMaze();
  if (bonus) sound.music(false);
  function burst(block, frozen) {
    const mesh = shape(
      world,
      frozen ? 'cone' : 'box',
      frozen ? ice : coral,
      ...block.position.toArray(),
      1,
      1,
      1,
    );
    mesh.material = block.material;
    const rand = () => Math.random() - 0.5;
    const v = new T.Vector3(rand() * 8, Math.random() * 6, -3 + rand() * 7);
    particles.push({ mesh, v, life: 0.88 });
  }
  function lose(kind) {
    blur();
    fuel = boost = jump = 0;
    wake.visible = false;
    if (kind === 'fall') sound.say(friend.visible ? 'Kito' : magic ? 'Lyra' : 'Bram', 'Nooo!');
    pursuit.visible = false;
    loss = { kind, elapsed: 0, start: pos.clone() };
    sound.play(kind === 'fall' ? 'fall' : 'down');
    report({
      ending: true,
      speaker: kind === 'fall' ? 'Lost footing' : kind === 'wave' ? 'Swept away' : 'Caught!',
      line: maze ? 'Back to the maze entrance…' : 'Back to the checkpoint…',
    });
  }
  function returnToSafety(dt) {
    loss.elapsed += dt;
    const t = loss.elapsed / 1.55;
    if (t >= 1) {
      sound.silence();
      loss = null;
      pursuit.visible = true;
      friend.userData.flail(0);
      hero.rotation.set(0, 0, 0);
      previous = '';
      if (maze) {
        const selected = [magic, friend.visible];
        startMaze();
        selectAnimal(...selected);
      } else {
        reset();
        chase.protect();
        respawn = 1.4;
      }
      return;
    }
    const falling = loss.kind === 'fall';
    if (falling) {
      if (friend.visible) friend.userData.flail(loss.elapsed, true);
      else landscape.flail(loss.elapsed);
    }
    const bend = T.MathUtils.smoothstep(t, 0, 0.69);
    hero.rotation.x = falling ? -0.55 * bend : 0.22 * bend;
    hero.rotation.z = (falling ? 0.29 : 0.88) * bend;
    pos.y = loss.start.y - (falling ? 6.2 * t * t : 0.38 * bend);
    const distance = (camera.aspect < 0.8 ? 8 : 5.2) + 1.6 * t + (friend.visible ? 1.4 : 0);
    const sweep = hero.rotation.y + 1.35 + t * 1.2;
    camera.position.set(pos.x + distance * sin(sweep), pos.y + 2.7 + t * 1.8, pos.z + distance * cos(sweep));
    camera.lookAt(pos.x, pos.y + (friend.visible ? 2 : 1), pos.z);
  }
  function action(code) {
    if (loss || finishedTrail || bonus || journal || finale) return;
    if (maze && code === 'KeyR') {
      startMaze();
      return;
    }
    if (maze && code !== 'KeyQ') return;
    if (hunt && code === 'KeyR') {
      startHunt();
      hunt.begin();
      return;
    }
    if (code === 'KeyQ') {
      sound.play('magic');
      selectAnimal(!magic && !friend.visible, magic && unlocked);
      fuel = boost = 0;
      return;
    }
    if (intro) {
      hero.rotation.y = yaw;
      intro = false;
      heading = yaw;
    }
    if (code === 'Space') jump = 0.16;
    if (code === 'ShiftLeft' && boost <= 0) {
      boost = 0.215;
      sound.play('charge');
    }
    if (code === 'KeyF' && friend.visible) spit = true;
    if (code === 'KeyF' && !friend.visible) fuel = 0.52;
    if (code === 'KeyR' && pos.y >= -1) reset();
  }
  function toggleJournal() {
    if (loss) return;
    if (maze?.phase === 'meeting') {
      if (line !== dialogue.length - 1) return;
      journal = false;
      sound.silence();
      blur();
      maze.resume();
      sound.music(true);
      previous = '';
      selectAnimal(false, true);
      return;
    }
    if (bonus || hunt || maze || finale || !villager) return;
    journal = !journal;
    pursuit.visible = !journal;
    if (!journal) sound.silence();
    if (journal) {
      hero.rotation.y = Math.atan2(pos.x - villager.position.x, pos.z - villager.position.z);
      met = true;
      line = 0;
      dialogue = conversation(level, !walls[quests[level - 1].wall].blocks.length);
      lastTurn = performance.now();
      sound.say(...dialogue[line]);
    }
    blur();
    if (!journal) {
      hero.rotation.y = heading;
      chase.protect();
    }
    report((prev) => ({ ...prev, journal, dialogue, line }));
  }
  function nextLine() {
    if (!journal || performance.now() - lastTurn < 260) return;
    lastTurn = performance.now();
    if (line + 1 === dialogue.length) {
      toggleJournal();
      return;
    }
    line++;
    sound.say(...dialogue[line]);
    sound.play('tap');
    report((prev) => ({ ...prev, line }));
  }
  function replay() {
    if (finishedTrail) {
      finishedTrail = false;
      continueRun(0, true);
    }
  }
  function down(e) {
    if (finishedTrail) {
      if (!e.repeat && e.code === 'Enter') replay();
      return;
    }
    if (finale || loss) return;
    if (journal) {
      e.preventDefault();
      if (!e.repeat) {
        if (e.code === 'Escape') toggleJournal();
        else if (['Enter', 'Space', 'KeyE', 'KeyH'].includes(e.code)) nextLine();
      }
      return;
    }
    if (villager && !bonus && !hunt && ['KeyH', 'KeyE'].includes(e.code) && !e.repeat) {
      e.preventDefault();
      toggleJournal();
      return;
    }
    if (bonus) return;
    if (hunt && hunt.phase !== 'running') {
      if (!e.repeat && (e.code === 'Enter' || e.code === 'Space')) {
        e.preventDefault();
        huntAction();
      }
      return;
    }
    if (
      ![
        'Space',
        'ShiftLeft',
        'KeyF',
        'KeyR',
        'KeyQ',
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
    if (loss) {
      returnToSafety(dt);
      return;
    }
    if (loss || finishedTrail || bonus || journal || finale) return;
    if (villager && !met && !hunt && !maze && pos.z < 0) {
      toggleJournal();
      return;
    }
    time += dt;
    let x = stick.x + held('KeyD', 'ArrowRight') - held('KeyA', 'ArrowLeft');
    let z = stick.y + held('KeyS', 'ArrowDown') - held('KeyW', 'ArrowUp');
    if (maze) {
      maze.step(dt, x, z, time);
      unlocked = maze.found;
      if (maze.phase === 'caught') {
        lose('caught');
        return;
      }
      if (maze.phase === 'meeting') {
        journal = true;
        line = 0;
        blur();
        lastTurn = performance.now();
        sound.music(false);
        dialogue = [
          [
            'Kito',
            'I’m Kito. I’ve spent three rainy seasons behind these hedges. Every morning I watched my herd walk past the far hill.',
          ],
          [
            magic ? 'Lyra' : 'Bram',
            'We followed a trail of lanterns and woke up here. Do you know a way out?',
          ],
          [
            'Kito',
            'I can see over the hedges. I counted the turns when the keepers took the hay cart out. North, then east to the green gate.',
          ],
          ['Kito', 'I want to see my family again. Let me come with you. I’ll lead the way!'],
        ];
        sound.say(...dialogue[0]);
        report({ maze: 'meeting', level, unlocked, journal, dialogue, line });
        return;
      }
      if (maze.phase === 'exit') {
        maze = null;
        sound.music(false);
        continueRun(0, true);
        return;
      }
      const token = [maze.phase, magic, friend.visible].join();
      if (previous !== token) {
        previous = token;
        report({ maze: maze.phase, magic, giraffe: friend.visible, unlocked, level });
      }
      if (friend.visible) friend.userData.flail(x || z ? time * 0.55 : 0);
      landscape.animate(time, !!(x || z), false, false, false, dt, 0, 0, false);
      return;
    }
    const mag = Math.hypot(x, z);
    const walking = mag > 0.1;
    if (walking && intro) {
      hero.rotation.y = yaw;
      intro = false;
    }
    if (intro) hero.rotation.y = -2.38;
    if (walking && boost <= 0) heading = yaw + Math.atan2(-x, -z);
    const turn = heading - hero.rotation.y;
    if (!intro) hero.rotation.y += Math.atan2(sin(turn), cos(turn)) * (1 - Math.exp(-16 * dt));
    if (Math.abs(turn) < 0.005 && !intro) hero.rotation.y = heading;
    const angle = heading;
    for (const pool of pools) pool.rotation.y = time * 1.9;
    if (hunt) {
      if (hunt.phase === 'running') {
        const pace = boost > 0 ? 15 : walking ? 8 * min(1, mag) : 0;
        pos.x -= sin(angle) * pace * dt;
        pos.z -= cos(angle) * pace * dt;
        if (jump > 0 && pos.y === 0) {
          speedY = 11;
          sound.play('jump');
          jump = 0;
        }
        speedY -= 25 * dt;
        pos.y = max(0, pos.y + speedY * dt);
        if (!pos.y) speedY = 0;
        if (walking && time > footTime) {
          footTime = time + 0.26;
          sound.play('step');
        }
      }
      const stats = hunt.step(dt, pos, yaw, time, sound);
      const msg = JSON.stringify(stats);
      if (msg !== previous) {
        previous = msg;
        report({ hunt: stats, level, magic, score, giraffe: friend.visible, unlocked });
      }
      landscape.animate(time, walking, pos.y > 0, boost > 0, false, dt, 8, angle, false);
      effects.animate(dt, time, false, canvas.height, hero.rotation.y, magic);
      boost -= dt;
      jump -= dt;
      return;
    }
    const launchPad = pads.find((p) => p.launch && Math.abs(pos.z - p.z) < p.d / 2 + 0.35);
    const sand = grace > 0 && jump <= 0 && pools.some((pool) => pool.position.distanceTo(pos) < 1.82);
    const slick =
      level % 3 === 0 && grace > 0 && pads.some((p, i) => i % 2 === 1 && Math.abs(p.z - pos.z) < p.d / 2);
    const speed =
      (sand ? 0.34 : 1) *
      (boost > 0 ? 16 : walking ? 8 * min(1, mag) : 0) *
      (chase.slowed || (zoo?.slowed && grace > 0 && boost <= 0) ? 0.57 : 1);
    if (jump > 0 && grace > 0) {
      sound.play('jump');
      speedY = launchPad && boost > 0 ? 12.8 : 11;
      grace = jump = 0;
    }
    const before = pos.clone();
    const traction = slick && boost <= 0 ? 1 - Math.exp(-dt * 6) : 1;
    drift.x += (-sin(angle) * speed - drift.x) * traction;
    drift.y += (-cos(angle) * speed - drift.y) * traction;
    pos.x += drift.x * dt;
    pos.z += drift.y * dt;
    if (walking && grace > 0 && time > footTime) {
      footTime = time + 0.24;
      sound.play('step');
    }
    gust = boost > 0 ? 1 : max(0, gust - dt * 4);
    wake.visible = gust > 0;
    air.opacity = gust * 0.86;
    wake.children.forEach((m, i) => {
      m.rotation.z = 0.078 * sin(time * 26 + i);
      m.position.z = 0.21 * sin(i + time * 30);
    });
    speedY -= 25 * dt;
    pos.y += speedY * dt;
    if (!friend.visible && keys.has('KeyF')) fuel = 0.45;
    if (fuel > 0 && time >= fireTime) {
      fireTime = time + 0.34;
      sound.play(magic ? 'magic' : 'fire');
    }
    for (const wall of walls) {
      if (!wall.blocks.length) continue;
      const gap = pos.z - wall.z;
      const hit = Math.abs(gap) < 1.6 && Math.abs(pos.x - wall.x) < 4.5;
      const rangedHit =
        fuel > 0 &&
        gap > 0 &&
        gap < 7 &&
        cos(angle) > 0.35 &&
        Math.abs(pos.x - gap * Math.tan(angle) - wall.x) < 4.4;
      if (
        wall.arcane
          ? magic && rangedHit
          : wall.frozen
            ? !magic && rangedHit
            : !magic && !friend.visible && hit && boost > 0 && cos(angle) > 0.35
      ) {
        sound.play(wall.arcane ? 'magic' : wall.frozen ? 'ice' : 'break');
        for (const block of wall.blocks) {
          burst(block, wall.frozen);
          world.remove(block);
        }
        wall.blocks = [];
      } else if (gap < 1.6 && before.z >= wall.z) pos.z = wall.z + 1.6;
    }

    for (const [i, p] of pads.entries()) {
      if (Math.abs(pos.x - p.x) > p.w / 2 + 0.12 || Math.abs(pos.z - p.z) > p.d / 2 + 0.12) continue;
      if (before.y >= p.y && pos.y <= p.y && speedY <= 0) {
        pos.y = p.y;
        speedY = 0;
        grace = 0.11;
        if ((i === 3 || p.launch) && checkpoint < i) {
          checkpoint = i;
          victory = 1.3;
        }
      }
    }
    const latch = lock?.step(dt, hero, friend.visible, spit);
    spit = false;
    if (latch) {
      lockOpen = latch.open;
      if (!lockOpen) pos.z = max(-1, pos.z);
    }
    const zooHint = !latch?.blocked && zoo?.step(dt, pos);
    const previousHp = chase.hp;
    const weather = !latch?.blocked && disaster.step(dt, pos, level, walking || boost > 0, sound);
    if (!latch?.blocked && !disaster.active)
      chase.step(dt, pos, pads, level, walking || boost > 0, hero.rotation.y);
    shake = max(0, shake - dt);
    if (chase.hp < previousHp) impact();
    if (pos.y < -1.65 || !chase.hp || weather === 'Swept back to checkpoint') {
      lose(pos.y < -1.65 ? 'fall' : !chase.hp ? 'caught' : 'wave');
      return;
    }
    if (chase.consumeHit()) {
      sound.music(false);
      bonus = true;
      blur();
      sound.play('catch');
      report({ bonus, level, score });
      return;
    }

    respawn -= dt;
    if (friend.visible) friend.userData.flail(walking ? time * 0.55 : 0);
    landscape.animate(
      time,
      walking || boost > 0,
      speedY !== 0,
      boost > 0,
      fuel > 0,
      dt,
      speed,
      angle,
      chase.tickled,
    );
    hero.rotation.z = chase.tickled ? 0.067 * sin(time * 35) : 0;
    effects.animate(dt, time, fuel > 0, canvas.height, hero.rotation.y, magic);
    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.life -= dt;
      p.mesh.position.addScaledVector(p.v, dt);
      p.v.y -= 20 * dt;
      p.mesh.rotation.x += p.v.x * dt;
      p.mesh.rotation.z += dt * 6;
      p.mesh.scale.set(p.life * 0.67, p.life * 0.45, p.life * 0.28);
      if (p.life <= 0) {
        world.remove(p.mesh);
        particles.splice(i, 1);
      }
    }
    gate.animate(time);
    if (walls.every((w) => !w.blocks.length) && gate.cross(pos, before, gate.frame.position)) {
      if (level === 2) {
        startHunt();
        sound.play('finish');
        return;
      }
      if (level === 3) {
        blur();
        hero.rotation.set(0, 0, 0);
        wake.visible = friend.visible = false;
        disaster.reset();
        chase.reset(pos);
        effects.animate(1, time, false, canvas.height, 0, false);
        landscape.together();
        sound.music(false);
        finale = captureScene({ exit: gate, world, shape, landscape, sound, report, hero, camera });
        return;
      }

      sound.play('finish');
      if (level === 6) {
        sound.music(false);
        finishedTrail = true;
        blur();
        report({ finishedTrail, score, level });
        return;
      }
      continueRun(0, true);
      return;
    }
    boost -= dt;
    grace -= dt;
    jump -= dt;
    fuel -= dt;
    victory -= dt;
    const next = walls.find((w) => w.blocks.length);
    const goal =
      victory > 0
        ? checkpoint
          ? 'Checkpoint reached!'
          : habitats[level]
            ? habitats[level]
            : ['Meadow logs', 'Desert quicksand', 'Alpine ice'][(level - 1) % 3]
        : !next
          ? level === 3
            ? 'Walk inside to the last lantern'
            : 'Walk through the glowing doorway'
          : pos.z - next.z > 12
            ? 'Jump across the islands'
            : next.arcane
              ? magic
                ? 'Cast a spell on the violet wall'
                : 'Switch to Unicorn for the violet wall'
              : next.frozen
                ? magic || friend.visible
                  ? 'Switch to Rhino and breathe fire'
                  : 'Breathe fire to melt the ice'
                : magic || friend.visible
                  ? 'Switch to Rhino for the bricks'
                  : 'Charge through the bricks';
    const hint =
      respawn > 0
        ? 'Back in action!'
        : latch?.hint ||
          (chase.tickled && chase.message) ||
          weather ||
          zooHint ||
          chase.message ||
          (launchPad && !walls.some((w) => w.blocks.length)
            ? 'Dash + jump at the gold stripes'
            : sand
              ? 'Quicksand! Jump to escape'
              : slick
                ? 'Slippery ice! Brake early'
                : goal);
    const quest = quests[level - 1];
    const complete = quest && !walls[quest.wall].blocks.length;
    const story = complete ? quest.clue : quest?.task;
    const msg = [
      friend.visible,
      bonus,
      complete,
      level,
      magic,
      hint,
      chase.hp,
      checkpoint,
      walls.filter((w) => !w.blocks.length).length,
    ].join();
    if (previous !== msg) {
      previous = msg;
      report({
        giraffe: friend.visible,
        unlocked,
        story,
        complete,
        bonus,
        score,
        level,
        magic,
        hp: chase.hp,
        hint,
        checkpoint,
        broken: walls.filter((w) => !w.blocks.length).length,
      });
    }
  }
  let samples = 0,
    elapsed = 0;
  function render(ms) {
    if (finale) {
      ending(min(0.12, (ms - last) / 1000));
      last = ms;
      return;
    }
    if (bonus) {
      last = ms;
      report({ bonus, score, level });
      renderer.setAnimationLoop(null);
      return;
    }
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
    if (loss) {
      // Keep the animal visible even below the ledges or behind a maze hedge.
      const background = scene.background;
      const scenery = scene.children.filter((item) => item.visible && item !== hero && !item.isLight);
      hero.visible = false;
      renderer.render(scene, camera);
      hero.visible = true;
      for (const item of scenery) item.visible = false;
      scene.background = null;
      renderer.autoClear = false;
      renderer.clearDepth();
      renderer.render(scene, camera);
      renderer.autoClear = true;
      scene.background = background;
      for (const item of scenery) item.visible = true;
      return;
    }
    if (maze?.phase === 'meeting') {
      maze.meetingCamera(camera, ms * 0.001);
      renderer.render(scene, camera);
      return;
    }
    if (maze) {
      renderer.render(scene, maze.camera);
      return;
    }
    if (villager && !hunt) {
      const talk = journal && line === 0;
      const facing = Math.atan2(pos.x - villager.position.x, pos.z - villager.position.z);
      const turn = facing - villager.rotation.y;
      villager.rotation.y += Math.atan2(sin(turn), cos(turn)) * 0.12;
      arm.rotation.z = -0.48 + (talk ? 0.51 : 0.27) * sin(ms * 0.006);
      arm.rotation.x = journal ? 0.53 * sin(ms * 0.008) : 0.2;
      if (journal) {
        const mid = pos.clone().lerp(villager.position, 0.5);
        const radius = Math.max(4.8, 3.4 / camera.aspect, pos.distanceTo(villager.position) * 0.9);
        camera.position.set(mid.x - radius * 0.32, mid.y + radius * 0.46, mid.z + radius * 0.92);
        camera.lookAt(mid.x + (canvas.clientHeight <= 480 ? radius * 0.39 : 0), mid.y + 0.22, mid.z);
        renderer.render(scene, camera);
        return;
      }
    }
    const radius = (camera.aspect < 0.8 ? 9 : 7) + (friend.visible ? 1.6 : 0);
    camera.position.set(
      pos.x + sin(yaw) * radius * cos(pitch),
      pos.y + 1.1 + radius * sin(pitch),
      pos.z + cos(yaw) * radius * cos(pitch),
    );
    if (shake > 0) {
      camera.position.x += shake * 0.59 * sin(time * 109);
      camera.position.y += shake * 0.4 * cos(time * 78);
    }
    camera.lookAt(pos.x, pos.y + 1, pos.z);
    renderer.render(scene, camera);
  }
  const observer = new ResizeObserver(() => {
    camera.aspect = canvas.clientWidth / canvas.clientHeight;
    camera.updateProjectionMatrix();
    maze?.resize(camera.aspect);
    renderer.setSize(canvas.clientWidth, canvas.clientHeight, false);
  });
  observer.observe(canvas);
  renderer.setAnimationLoop(render);
  return {
    snapshot() {
      return {
        chapterSize: 3,
        met,
        maze: !!maze,
        unlocked,
        giraffe: friend.visible,
        hunt: !!hunt,
        bonus,
        score,
        level,
        checkpoint,
        magic,
        position: pos.toArray(),
        heading,
        yaw,
        pitch,
        speedY,
        intro,
        hp: chase.hp,
        lockOpen,
        cleared: walls.filter((w) => !w.blocks.length).map((w) => w.i),
      };
    },
    replay,
    toggleJournal,
    nextLine,
    continueRun,
    huntAction,
    sound,
    action,
    stick,
    look(dx, dy) {
      if (loss || journal || finale) return;
      yaw -= dx * 0.006;
      pitch = min(1, max(0.1, pitch + dy * 0.005));
    },
    dispose() {
      lock?.dispose();
      finale?.dispose();
      observer.disconnect();
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', blur);
      renderer.setAnimationLoop(null);
      zoo?.dispose();
      gate.dispose();
      for (const resource of [...shapes.values(), ...paints.values()]) resource.dispose();
      disaster.dispose();
      air.dispose();
      sound.dispose();
      effects.dispose();
      chase.dispose();
      landscape.dispose();
      renderer.dispose();
    },
  };
}
