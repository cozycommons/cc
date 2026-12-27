import { followCamera } from './rhinoCamera';
import { haunt } from './rhinoHaunt';
import { tracks } from './rhinoTrain';
import { cutout } from './rhinoCutout';
import { giraffe } from './rhinoMaze';
import { makeVehicle, disposeVehicles } from './rhinoVehicle';
import * as T from 'three';
import { highway } from './rhinoHighway';
import { sign } from './rhinoCinema';
import { createEffects } from './rhinoEffects';
import { gameSound } from './rhinoSound';

export function rush({
  finalJump,
  level,
  scene,
  hero,
  landscape,
  shape,
  camera,
  renderer,
  quality,
  canvas,
  report,
  world,
  shapes,
  paints,
}) {
  const sound = gameSound(),
    effects = createEffects(scene, landscape.mouth, landscape.tip, landscape.environment);
  landscape.overhead(true);
  landscape.light('rush');
  landscape.select(false);
  scene.fog.density = 0.014;
  camera.far = 270;
  const street = new T.Group();
  world.add(street);
  const city = highway(street, shape);
  const keys = new Set(),
    stick = { x: 0, y: 0 },
    pos = hero.position,
    labels = [];
  const tyres = new T.CylinderGeometry(0.55, 0.55, 0.45, 12),
    rubber = new T.MeshLambertMaterial({ color: 0x182030 });
  const fleet = [];
  const car = (...args) => makeVehicle({ world, fleet, tyres, rubber }, ...args);
  const roofs = [
    car(0, 0, 0xe38820, true),
    car(0, -13, 0x15b69a),
    car(0, -26, 0x2376be, true),
    car(0, -40, 0xebb532, true),
    car(0, -67, 0x299b82, true),
    car(0, -80, 0xb33b60),
    car(0, -93, 0x3d71ce, true),
  ];
  for (const [i, c] of roofs.entries()) {
    c.rate = i * 0.037;
  }
  for (const x of level === 7 ? [-10, -5, 5, 10] : [-11, -6, 6, 11])
    for (let i = 0; i < 9; i++)
      car(
        x,
        30 - i * 21 + (x % 3) * 3,
        [0xe15039, 0x307995, 0x46505c, 0xe4d3b1, 0x438f9f][(i + Math.abs(x) / 5) % 5],
        i % 4 === 0,
        x < 0 ? 7 : -5,
      );
  const bridge = new T.Group();
  world.add(bridge);
  for (let i = 0; i < 20; i++)
    shape(bridge, 'box', i % 2 ? 0xbba1ff : 0x80ecff, 0, 3.3, -44 - i * 1.06, 4.4, 0.12, 0.97);
  if (level > 7) {
    scene.background = new T.Color(level === 8 ? 0xffbc8c : 0x514584);
    scene.fog.color.copy(scene.background);
    for (const i of [1, 2, 5]) {
      const c = roofs[i];
      c.x = c.node.position.x = (i === 5 ? -1 : 1) * (level === 8 ? 1.15 : 1.7);
    }
  }
  const signs = (
    level === 9 ? [-70, -142, -221, -288] : level === 8 ? [-86, -155, -245] : [-76, -166, -251]
  ).map((z) => {
    const frame = new T.Group();
    world.add(frame);
    for (const s of [-1, 1]) shape(frame, 'box', 0x43596b, s * 14, 5, 0, 0.5, 10, 0.5);
    shape(frame, 'box', 0x43596b, 0, 9.3, 0, 28, 0.44, 0.6);
    const panel = new T.Group();
    frame.add(panel);
    shape(panel, 'box', 0x86e8ff, 0, 6.42, 0, 27, 5.42, 0.39);
    labels.push(sign(panel, 'ICE   ᐧ   LOW CLEARANCE', 0, 6.42, 0.24, 15, 3.45));
    return { frame, panel, z, broken: false, warned: false };
  });
  const finish = roofs.at(-1);
  let kito;
  const portal = cutout(world, -40);
  let passed = false;
  let continuation;
  const crossing = level === 9 ? tracks(world, 46) : null;
  if (crossing) {
    crossing.model.position.set(0, 3.35, -105);
    crossing.model.rotation.y = Math.PI / 2;
    shape(world, 'box', 0x4c505d, 0, 3, -105, 46, 0.39, 6);
    for (const x of [-5, 5]) {
      shape(world, 'box', 0x272739, x, 5.2, -105, 0.24, 4, 0.24);
      shape(world, 'ball', 0xff4728, x, 7.3, -105, 0.75, 0.75, 0.75);
    }
    labels.push(sign(world, 'RAIL CROSSING', 0, 7.3, -109, 7.2, 1.6));
  } else labels.push(sign(finish.node, 'EXIT  0' + level, 0, 6, -5, 6, 1.6));
  let t,
    started,
    magic,
    ySpeed,
    ground,
    dash,
    fire,
    jump,
    bridgeOn,
    won,
    dead,
    phrase,
    until,
    last = 0,
    prev = '',
    yaw = 0;
  const speech = [
    ['Hang on!', 'Jump!', 'Whoa, that was close!', 'Low sign! I’ll melt it!'],
    ['Here we go!', 'Up and over!', 'That was close!', 'Bram, melt that sign!', 'Moonbridge!'],
  ];
  function speak(index, priority = false) {
    if (kito?.visible) return;
    if (!priority && t < until) return;
    phrase = speech[+magic][index];
    until = t + (index > 1 ? 1.85 : 1.2);
    sound.say(magic ? 'LyraRoad' : 'BramRoad', phrase);
  }
  const follow = followCamera();
  function reset() {
    follow.reset();
    sound.silence();
    passed = false;
    if (kito) kito.visible = false;
    portal.model.visible = true;
    t = ySpeed = jump = dash = fire = until = dead = 0;
    started = magic = won = bridgeOn = bridge.visible = false;
    landscape.select(false);
    ground = roofs[0];
    pos.set(0, ground.h, 2);
    hero.rotation.set(0, 0, 0);
    yaw = 0;
    for (const s of signs) {
      s.broken = s.warned = false;
      s.panel.visible = true;
      s.panel.scale.setScalar(1);
    }
    if (finalJump) {
      passed = true;
      portal.model.visible = false;
      ground = finish;
      pos.set(0, finish.h, finish.z);
      for (const s of signs) {
        s.broken = true;
        s.panel.visible = false;
      }
    }
    prev = '';
  }
  reset();
  function start() {
    if (continuation) return;
    if (!started) {
      started = true;
      speak(0);
    }
  }
  function action(code) {
    if (continuation) return continuation.action(code);
    if (won && code === 'Enter') {
      location.assign('?scene=' + (level + 1));
      return;
    }
    if (code === 'KeyR') {
      reset();
      return;
    }
    if (dead || won) return;
    start();
    if (code === 'KeyQ') {
      fire = 0;
      if (magic) {
        kito ??= giraffe(hero, shape);
        kito.visible = true;
        magic = false;
        landscape.hide();
      } else {
        magic = !kito?.visible;
        if (kito) kito.visible = false;
        landscape.select(magic);
      }
      sound.play('magic');
    }
    if (code === 'Space') jump = 0.18;
    if (code === 'ShiftLeft') dash = 0.26;
    if (code === 'KeyF' && !kito?.visible) {
      fire = magic ? 0.95 : 2.25;
      sound.play(magic ? 'magic' : 'fire');
      if (magic) {
        bridge.visible = bridgeOn = true;
        speak(4, true);
      }
    }
  }
  function down(e) {
    if (
      e.metaKey ||
      e.ctrlKey ||
      ![
        'KeyW',
        'KeyA',
        'KeyS',
        'KeyD',
        'KeyF',
        'KeyQ',
        'KeyR',
        'ShiftLeft',
        'Space',
        'Enter',
        'ArrowUp',
        'ArrowDown',
        'ArrowLeft',
        'ArrowRight',
      ].includes(e.code)
    )
      return;
    e.preventDefault();
    keys.add(e.code);
    if (!e.repeat) action(e.code);
  }
  function up(e) {
    keys.delete(e.code);
  }
  function blur() {
    keys.clear();
    stick.x = stick.y = 0;
  }
  window.addEventListener('keydown', down);
  window.addEventListener('keyup', up);
  window.addEventListener('blur', blur);
  canvas.parentElement.addEventListener('pointerdown', start);
  function step(dt) {
    if (continuation) return continuation.step(dt);
    if (dead) {
      dead -= dt;
      if (pos.y < 0.38) {
        landscape.flail(1.45 - dead);
        hero.rotation.z = 0.51 * Math.sin((1.45 - dead) * 2.1);
        pos.y -= dt * 1.65;
      }
      if (dead <= 0) reset();
      return;
    }
    if (won) return;
    const key = (k, a) => Number(keys.has(k) || keys.has(a));
    const x = stick.x + key('KeyD', 'ArrowRight') - key('KeyA', 'ArrowLeft'),
      z = stick.y + key('KeyS', 'ArrowDown') - key('KeyW', 'ArrowUp');
    if (Math.hypot(x, z) > 0.1) start();
    const waiting = !passed && pos.z <= -37.99 && !kito?.visible;
    if (started && !waiting) t += dt;
    street.position.z = (t * 13) % 120;
    city.step(dt, t);
    for (const c of fleet) {
      const offset =
        c.rate > 1 || c.rate < -1
          ? ((c.z + c.rate * t + 165 + 1890) % 189) - 165
          : c.z + Math.sin(1.7 * t + c.rate * 12) * c.rate * 4;
      if (ground === c) pos.z += offset - c.node.position.z;
      c.node.position.z = offset;
      c.node.visible = Math.abs(pos.z - offset) < 92;
    }
    if (jump > 0 && ground) {
      ySpeed = 11.4;
      ground = null;
      jump = 0;
      sound.play('jump');
      speak(1);
    }
    const pace = dash > 0 ? 16 : 9.8;
    pos.x = T.MathUtils.clamp(pos.x + x * pace * dt, -13, 13);
    pos.z += (dash > 0 && z === 0 ? -1 : z) * pace * dt;
    if (!passed) {
      if (!kito?.visible || Math.abs(pos.x) > 1.2) pos.z = Math.max(-38, pos.z);
      else if (pos.z <= -40) {
        passed = true;
        portal.model.visible = false;
        sound.play('magic');
      }
    }
    const old = pos.y;
    ySpeed -= 25 * dt;
    pos.y += ySpeed * dt;
    ground = null;
    for (const c of fleet)
      if (
        Math.abs(pos.x - c.x) < c.w / 2 + 0.1 &&
        Math.abs(pos.z - c.node.position.z) < c.length / 2 + 0.1 &&
        old >= c.h - 0.001 &&
        pos.y <= c.h
      ) {
        pos.y = c.h;
        ySpeed = 0;
        ground = c;
      }
    if (
      bridgeOn &&
      Math.abs(pos.x) < 2.25 &&
      pos.z <= -43.4 &&
      pos.z >= -65 &&
      old >= 3.345 &&
      pos.y <= 3.35
    ) {
      ground = true;
      pos.y = 3.35;
      ySpeed = 0;
    }
    if (keys.has('KeyF') && !magic && !kito?.visible) fire = Math.max(fire, 0.4);
    let danger = false;
    for (const s of signs) {
      s.frame.position.z = s.z + t * 13;
      const gap = pos.z - s.frame.position.z;
      if (s.broken) {
        s.panel.scale.y = Math.max(0.01, s.panel.scale.y - dt * 4);
        s.panel.visible = s.panel.scale.y > 0.01;
        continue;
      }
      if (gap < 46 && gap > 0) {
        danger = true;
        if (!s.warned) {
          speak(3, true);
          s.warned = true;
        }
      }
      if (gap <= 21 && gap >= 0 && fire > 0 && !magic) {
        s.broken = true;
        sound.play('ice');
        speak(2, true);
      } else if (Math.abs(gap) < 0.65 && pos.y > 1.15) {
        dead = 0.9;
        sound.play('impact');
        canvas.parentElement.querySelector('.damage-glow')?.animate([{ opacity: 1 }, { opacity: 0 }], 420);
      }
    }
    if (pos.y < 0.38) {
      dead = 1.45;
      sound.play('fall');
      if (!kito?.visible) sound.say(magic ? 'Lyra' : 'Bram', 'Nooo!');
      phrase = 'Nooo!';
      until = t + 1.45;
    }
    if (crossing && !dead && pos.z <= -102 && pos.z >= -108 && old >= 3.35 && pos.y <= 3.35 && ySpeed < 0) {
      world.visible = false;
      if (kito) kito.visible = false;
      hero.rotation.set(0, 0, 0);
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      sound.silence();
      continuation = haunt(
        {
          scene,
          hero,
          landscape,
          shape,
          camera,
          renderer,
          quality,
          canvas,
          report,
          shapes,
          paints,
          sharedSound: sound,
          sharedStick: stick,
        },
        'crash',
      );
      continuation.step(dt);
      return;
    }
    if (ground === finish && crossing) {
      finalJump = true;
      for (const s of signs) {
        s.broken = true;
        s.panel.visible = false;
      }
    }
    if (!crossing && ground === finish && pos.z < finish.node.position.z + 1) {
      won = true;
      sound.play('finish');
    }
    dash -= dt;
    fire -= dt;
    jump -= dt;
    hero.rotation.y = -x * 0.72;
    landscape.animate(t, Math.hypot(x, z) > 0.1, !ground, dash > 0, fire > 0, dt, pace, 0, false);
    effects.animate(dt, t, fire > 0, canvas.height, 0, magic);
    if (kito?.visible) kito.userData.flail(Math.hypot(x, z) > 0.1 ? t * 0.55 : 0);
    const hint =
      crossing && pos.z < -89 && !danger && !dead
        ? 'Run to the roof edge · Jump to the tracks'
        : !passed && pos.z < -22 && !dead && (!danger || pos.z <= -35)
          ? kito?.visible
            ? 'Line up with the giraffe · Go through'
            : 'Giraffe gate · Switch to Kito'
          : dead
            ? 'Missed it! Retrying…'
            : won
              ? 'Exit reached!'
              : !started
                ? 'Move to ride · Jump between roofs'
                : danger
                  ? magic || kito?.visible
                    ? 'Switch to Bram · Fire at the sign'
                    : 'Fire now to melt the sign'
                  : !bridgeOn && pos.z < -29 && pos.z > -65
                    ? magic
                      ? 'Cast Moonbridge · F or Bridge'
                      : 'Switch to Lyra · Cast Moonbridge'
                    : 'Jump from the arrows · Reach the blue truck';
    const caption = !won && t < until ? phrase : '';
    const progress = Math.max(0, Math.min(100, Math.round((-pos.z / (crossing ? 105 : 92)) * 100)));
    const token = [hint, kito?.visible, magic, caption, progress].join();
    if (token !== prev) {
      prev = token;
      report({
        rush: true,
        unlocked: true,
        giraffe: !!kito?.visible,
        level,
        won,
        magic,
        hint,
        caption,
        progress,
      });
    }
  }
  function frame(now) {
    let delta = Math.min(continuation?.cinematic() ? 0.5 : 0.09, (now - last) / 1000);
    const frameTime = delta;
    last = now;
    while (delta > 0) {
      const dt = Math.min(delta, 1 / 60);
      step(dt);
      delta -= dt;
    }
    if (continuation) {
      renderer.render(scene, camera);
      return;
    }
    const focus = follow.track(pos, frameTime);
    const far = camera.aspect < 0.8 ? 12 : 9;
    camera.position.set(
      focus.x + Math.sin(yaw) * far,
      7.85 + Math.max(0, focus.y - 3) * 0.56,
      focus.z + far * Math.cos(yaw),
    );
    camera.lookAt(focus.x, 3, focus.z - 4);
    renderer.render(scene, camera);
  }
  const ob = new ResizeObserver(() => {
    camera.aspect = canvas.clientWidth / canvas.clientHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(canvas.clientWidth, canvas.clientHeight, false);
  });
  ob.observe(canvas);
  quality.loop(frame);
  return {
    sound,
    action,
    stick,
    look(dx) {
      yaw = T.MathUtils.clamp(yaw - dx * 0.003, -0.6, 0.6);
    },
    snapshot() {
      return continuation?.snapshot() ?? null;
    },
    dispose() {
      quality.dispose();
      ob.disconnect();
      canvas.parentElement?.removeEventListener('pointerdown', start);
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', blur);
      crossing?.dispose();
      continuation?.dispose();
      portal.dispose();
      city.dispose();
      sound.dispose();
      effects.dispose();
      landscape.dispose();
      disposeVehicles(fleet);
      tyres.dispose();
      rubber.dispose();
      for (const f of labels) f();
      for (const r of [...shapes.values(), ...paints.values()]) r.dispose();
      renderer.dispose();
    },
  };
}
