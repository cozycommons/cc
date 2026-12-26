import { dragon, rescue } from './rhinoDragon';
import { keyRoom } from './rhinoKey';
import * as T from 'three';
import { manor } from './rhinoManor';
import { cauldron } from './rhinoPot';
import { stairs } from './rhinoStairs';
import { gameSound } from './rhinoSound';
import { giraffe } from './rhinoMaze';

const lines = [
  "Come inside, all three of you! There's a warm supper waiting.",
  "Oh, did I forget to mention? I'm a witch!",
  'Bubble and brew, into the pot with you!',
];
export function haunt(
  { scene, hero, landscape, shape, camera, renderer, canvas, report, shapes, paints },
  route,
) {
  const keys = new Set(),
    stick = { x: 0, y: 0 },
    sound = gameSound();
  sound.music('night');
  landscape.overhead(true);
  scene.background = new T.Color(0x1a1333);
  scene.fog = new T.FogExp2(0x261736, 0.032);
  const house = new T.Group();
  scene.add(house);
  const mansion = manor(house);
  const kito = giraffe(hero, shape);
  const drake = dragon(hero);
  drake.model.visible = false;
  kito.position.x = -2.4;
  landscape.together();
  let stage = route === 'manor' ? 0 : route === 'pot' ? 1 : route === '12' ? 2 : Number(route);
  let hasKey = stage === 2,
    freed = stage >= 13;
  let started = false,
    elapsed = 0,
    last = 0,
    line = -1,
    jump = false,
    spit = false,
    active,
    character = 0,
    previous = '',
    complete = false,
    air = 0;
  const clamp = (t) => Math.max(0, Math.min(1, t));
  function select() {
    landscape.select(character === 1);
    kito.visible = character === 2;
    drake.model.visible = character === 3;
    if (kito.visible || drake.model.visible) landscape.hide();
    kito.position.x = 0;
  }
  function begin(n) {
    active?.dispose();
    sound.silence();
    stage = n;
    house.visible = false;
    hero.position.set(0, 0, 0);
    hero.rotation.set(0, 0, 0);
    hero.scale.setScalar(1);
    select();
    keys.clear();
    jump = false;
    stick.x = stick.y = 0;
    mansion.woman.visible = false;
    if (n === 2 && hasKey) active = rescue(scene, hero, camera, sound);
    else if (n === 11) active = keyRoom(scene, hero, camera, sound);
    else if (n === 1) active = cauldron(scene, hero, camera, sound);
    else {
      mansion.woman.visible = true;
      mansion.transform();
      scene.add(mansion.woman);
      active = stairs(scene, hero, camera, sound, mansion.woman, n);
    }
  }
  if (stage) begin(stage);
  function action(code) {
    if (complete) {
      if (code === 'Enter' || code === 'KeyR') {
        complete = false;
        freed = hasKey = false;
        character = 0;
        begin(10);
      }
      return;
    }
    if (!stage) {
      if (started && code === 'Enter' && elapsed > 0.5) begin(1);
      else started = true;
      return;
    }
    if (code === 'KeyF' && character === 2) spit = true;
    if (code === 'Space') jump = true;
    if (code === 'KeyR') active.reset();
    if (code === 'KeyQ') {
      character = (character + 1) % (freed ? 4 : 3);
      select();
      sound.play('magic');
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
        'ArrowLeft',
        'ArrowRight',
        'ArrowDown',
        'ArrowUp',
        'Enter',
        'Space',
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
    jump = false;
  }
  function show(info) {
    const hud = {
      haunt: true,
      level: stage,
      freed,
      hasKey,
      dragon: character === 3,
      magic: character === 1,
      giraffe: character === 2,
      unlocked: true,
      complete,
      started,
      ...info,
    };
    const token = JSON.stringify(hud);
    if (token !== previous) {
      report(hud);
      previous = token;
    }
  }
  function film(dt) {
    if (started) elapsed += dt;
    const t = elapsed;
    const next = t < 5.15 ? 0 : t < 9.9 ? 1 : 2;
    if (started && line !== next) {
      line = next;
      sound.say('Vesper', lines[line]);
    }
    if (t >= 14.4) {
      begin(1);
      sound.play('impact');
      return;
    }
    const reveal = clamp((t - 9.25) * 2);
    const lift = clamp((t - 10) / 4.35);
    if (t > 7.8 && !mansion.pot.visible) {
      mansion.transform();
      mansion.pot.visible = true;
      sound.play('magic');
    }
    mansion.animate(t);
    mansion.pot.position.y = -3.2 * (1 - reveal);
    mansion.woman.position.x = 1 + reveal * 2.65;
    mansion.woman.position.z = -3 + reveal * 2;
    hero.position.set(0, 5.4 * Math.sin(lift * Math.PI) + 0.3 * lift, 6.7 - 2 * clamp(t / 5) - 5.7 * lift);
    hero.scale.setScalar(1 - 0.67 * lift);
    hero.rotation.z = 0.14 * Math.sin(lift * 16);
    landscape.animate(t, t > 0 && t < 5, lift > 0, false, false, dt, 2, 0, false);
    const wide = camera.aspect < 0.85 ? 1.95 : 1.1;
    if (t < 5.15) {
      camera.position.set(-6 * wide, 4.4, 9 * wide - t * 0.38);
      camera.lookAt(0, 1.5, 1);
    } else if (t < 9.25) {
      camera.position.set(1, 1.8, 0.58 * wide);
      camera.lookAt(1, 1.6, -3);
    } else {
      camera.position.set(-5 * wide, 7 + lift * 6, 11 * wide - 6 * lift);
      camera.lookAt(0, 2 + Math.sin(lift * Math.PI) * 1.6, 0);
    }
    show({
      hint: started ? lines[next] : 'A light in the window',
      speaker: t < 8 ? 'Vesper' : 'Vesper the witch',
    });
  }
  function step(dt) {
    if (!stage) {
      film(dt);
      return;
    }
    if (complete) return;
    elapsed += dt;
    const key = (a, b) => Number(keys.has(a) || keys.has(b));
    const x = stick.x + key('KeyD', 'ArrowRight') - key('KeyA', 'ArrowLeft');
    const forward = -stick.y + key('KeyW', 'ArrowUp') - key('KeyS', 'ArrowDown');
    if (jump) air = 0.52;
    air -= dt;
    const state = active.step(dt, x, forward, jump, character === 3, character === 2, spit);
    spit = false;
    if (character === 3) drake.animate(elapsed, state.flying || air > 0);
    jump = false;
    landscape.animate(elapsed, Math.hypot(x, forward) > 0.1, air > 0, false, false, dt, 7, 0, false);
    if (kito.visible) kito.userData.flail(Math.hypot(x, forward) > 0.1 ? elapsed * 0.55 : 0);
    if (state.won) {
      sound.play('finish');
      if (stage === 11) {
        hasKey = true;
        begin(2);
        return;
      }
      if (stage === 2) {
        hasKey = false;
        freed = true;
        character = 3;
        begin(12);
        return;
      }
      if (stage !== 14) {
        begin(stage === 1 ? 10 : stage + 1);
        return;
      }
      complete = true;
    }
    show({ ...state, progress: Math.round(state.progress) });
  }
  function frame(now) {
    let delta = Math.min(stage ? 0.1 : 0.5, (now - last) / 1000);
    last = now;
    while (delta > 0) {
      const dt = Math.min(delta, 1 / 60);
      step(dt);
      delta -= dt;
    }
    renderer.render(scene, camera);
  }
  const ob = new ResizeObserver(() => {
    camera.aspect = canvas.clientWidth / canvas.clientHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(canvas.clientWidth, canvas.clientHeight, false);
  });
  ob.observe(canvas);
  window.addEventListener('keydown', down);
  window.addEventListener('keyup', up);
  window.addEventListener('blur', blur);
  renderer.setAnimationLoop(frame);
  return {
    action,
    stick,
    sound,
    look() {},
    snapshot() {
      return null;
    },
    dispose() {
      renderer.setAnimationLoop(null);
      ob.disconnect();
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', blur);
      active?.dispose();
      drake.dispose();
      mansion.dispose();
      landscape.dispose();
      sound.dispose();
      for (const r of [...shapes.values(), ...paints.values()]) r.dispose();
      renderer.dispose();
    },
  };
}
