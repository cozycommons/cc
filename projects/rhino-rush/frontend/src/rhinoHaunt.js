import { crossing } from './rhinoCrossing';
import { dragon, rescue } from './rhinoDragon';
import { keyRoom } from './rhinoKey';
import * as T from 'three';
import { manor } from './rhinoManor';
import { cauldron } from './rhinoPot';
import { stairs } from './rhinoStairs';
import { gameSound } from './rhinoSound';
import { giraffe } from './rhinoMaze';

export function haunt(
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
    sharedStick,
    sharedSound,
  },
  route,
) {
  const keys = new Set(),
    stick = sharedStick ?? { x: 0, y: 0 },
    sound = sharedSound ?? gameSound();
  sound.music(false);
  landscape.overhead(true, true);
  landscape.light('manor');
  scene.fog.density = 0.032;
  const house = new T.Group();
  scene.add(house);
  const mansion = manor(house);
  let kito, drake;
  let stage =
    route === 'manor' || route === 'crash' ? 0 : route === 'pot' ? 1 : route === '12' ? 2 : Number(route);
  let hasKey = stage === 2,
    freed = stage >= 13;
  if (!stage) {
    kito = giraffe(hero, shape);
    kito.position.x = -2.4;
    landscape.together();
  }
  let movie = stage ? null : crossing(scene, house, mansion, hero, landscape, camera, sound);
  let started = route === 'crash',
    elapsed = 0,
    last = 0,
    jump = false,
    spit = false,
    active,
    character = 0,
    previous = '',
    complete = false,
    air = 0;
  function select() {
    landscape.select(character === 1);
    if (character === 2) kito ??= giraffe(hero, shape);
    if (character === 3) drake ??= dragon(hero);
    if (kito) {
      kito.visible = character === 2;
      kito.position.x = 0;
    }
    if (drake) drake.model.visible = character === 3;
    if (character >= 2) landscape.hide();
  }
  function begin(n) {
    active?.dispose();
    movie?.dispose();
    movie = null;
    sound.silence();
    sound.music('night');
    stage = n;
    landscape.light(n === 13 ? 'flight' : 'manor');
    scene.fog.density = n === 13 ? 0.021 : 0.032;
    house.visible = false;
    hero.position.set(0, 0, 0);
    hero.rotation.set(0, 0, 0);
    hero.scale.setScalar(1);
    select();
    keys.clear();
    jump = false;
    stick.x = stick.y = 0;
    mansion.woman.visible = false;
    mansion.woman.rotation.set(0, 0, 0);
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
    if (elapsed >= 22.7) {
      begin(1);
      sound.play('impact');
      return;
    }
    show(movie.play(elapsed, dt, started));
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
    if (character === 3) drake.animate(elapsed, state.flying || air > 0, Math.hypot(x, forward) > 0.1);
    jump = false;
    landscape.animate(elapsed, Math.hypot(x, forward) > 0.1, air > 0, false, false, dt, 7, 0, false);
    if (kito?.visible) kito.userData.flail(Math.hypot(x, forward) > 0.1 ? elapsed * 0.55 : 0);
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
  if (!sharedSound) quality.loop(frame);
  return {
    step,
    cinematic() {
      return !stage;
    },
    action,
    stick,
    sound,
    look() {},
    snapshot() {
      return null;
    },
    dispose() {
      if (!sharedSound) quality.dispose();
      ob.disconnect();
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', blur);
      active?.dispose();
      movie?.dispose();
      drake?.dispose();
      mansion.dispose();
      if (sharedSound) return;
      landscape.dispose();
      sound.dispose();
      for (const r of [...shapes.values(), ...paints.values()]) r.dispose();
      renderer.dispose();
    },
  };
}
