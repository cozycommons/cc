import { train, tracks } from './rhinoTrain';
import { parlour } from './rhinoManor';
import { cues } from './rhinoVoices';

const clamp = (t) => Math.min(1, Math.max(0, t));
const words = Object.keys(cues.Vesper);
export function crossing(scene, house, mansion, hero, landscape, camera, sound) {
  const engine = train(house),
    rail = tracks(house, 95),
    room = parlour(scene);
  const { woman, pot } = mansion;
  room.model.visible = false;
  rail.model.position.set(-7, 0.12, 38);
  let line = -2,
    hit = false,
    crashed = false,
    revealed = false;
  const move = (x, y, z, a, b, c) => {
    camera.position.set(x, y, z);
    camera.lookAt(a, b, c);
  };
  function play(t, dt, started) {
    const wide = camera.aspect < 0.85 ? 1.65 : 1;
    const voice = t < 8.6 ? -1 : t < 13.48 ? 0 : t < 16.56 ? 1 : t < 19.08 ? 2 : 3;
    if (started && line !== voice) {
      line = voice;
      if (line === -1) {
        sound.say('Rail', 'whistle');
        sound.play('engine');
      } else sound.say('Vesper', words[line]);
    }
    const scoop = clamp((t - 2.4) * 2.7);
    const derail = clamp((t - 4.1) / 2.3);
    const x = -7 + 7 * derail * derail;
    const z = 61 - 10 * Math.min(t, 6.4) - 2 * clamp((t - 6.4) * 3);
    engine.model.position.set(x, 0.12 + 0.33 * Math.sin(derail * Math.PI), z);
    engine.model.rotation.set(0, -0.43 * derail, -0.31 * derail);
    engine.roll(61 - z);
    engine.wreck(t - 6.4);
    if (!hit && t >= 2.4) {
      hit = true;
      sound.play('impact');
    }
    if (!crashed && t >= 6.4) {
      crashed = true;
      mansion.damage();
      sound.play('break');
      sound.play('down');
    }
    woman.visible = t >= 8.3;
    mansion.animate(t);
    if (t < 8.6) {
      hero.scale.setScalar(0.57);
      hero.position.set(
        x + 0.6 * derail,
        0.1 + scoop + 1.1 * Math.sin(scoop * Math.PI),
        Math.min(34.5, z - 1.95),
      );
      hero.rotation.set(
        -0.23 * Math.sin(scoop * Math.PI),
        1.57 * (1 - scoop) - derail * 0.43,
        -derail * 0.24,
      );
      if (t < 2.4) move(-7 + 7 * wide, 3.8, 31 - 3 * wide, -7, 1.7, 36);
      else if (t < 4.1) move(-7 - 7 * wide, 3.6, z - 5 * wide, -7, 1.6, z + 1);
      else if (t < 6.4) move(x + 8 * wide, 7, z + 12 * wide, x + 1, 1.1, z - 7);
      else {
        const j = Math.sin(68 * t) * 0.36 * Math.exp(-3 * (t - 6.4));
        move(9 * wide + j, 4 + j, 8 * wide, 0, 2, -3);
      }
    } else if (t < 16.56) {
      const rise = clamp((t - 8.6) / 3.5);
      hero.scale.setScalar(0.7);
      hero.position.set(-3.3, 0.1, -2.4);
      hero.rotation.set(0, 0, -0.3 * (1 - rise));
      woman.position.set(-3.3, 0.1, -4.55);
      woman.rotation.x = 0.38 * (1 - rise);
      if (t < 13.48) move(-3.3 - 5.5 * wide, 3.3, -4.7, -3.3, 1.4, -3.5);
      else move(-4.7, 1.9, -4.55 + 2.7 * wide, -3.3, 1.65, -4.55);
    } else {
      if (!room.model.visible) {
        house.visible = false;
        room.model.visible = true;
        room.model.add(woman, pot);
        pot.visible = true;
        pot.scale.setScalar(0.68);
        pot.position.set(0, 0, -1);
        woman.rotation.set(0, Math.PI, 0);
      }
      const lean = clamp((t - 16.6) / 1.8);
      const push = clamp((t - 18.6) * 2.1);
      const fall = clamp((t - 19.13) / 2.7);
      hero.rotation.set(-0.25 * lean + 0.9 * fall, 0, 0.28 * Math.sin(fall * 14));
      hero.scale.setScalar(0.74 - 0.49 * fall);
      hero.position.set(0, 0.58 + 2.2 * Math.sin(fall * Math.PI), 3.9 - 1.1 * lean - 3.8 * fall);
      woman.position.set(0, 0, 5.25 - 0.75 * push);
      mansion.push(push);
      if (!revealed && fall > 0) {
        mansion.transform();
        revealed = true;
        sound.music('night');
        sound.play('magic');
      }
      if (t < 19.13) move(6.2 * wide, 3.7, 1.3, 0, 1.5, 2.1);
      else if (t < 20.45) move(-4.5 * wide, 3.65, -1.9 * wide, 0, 1.95, 2.25);
      else move(2.4, 8.3, 2, 0, 1.5, -0.55);
    }
    landscape.animate(t, false, t > 2.4 && t < 2.75, false, false, dt, 2, 0, false);
    return {
      speaker: t >= 19.13 ? 'Vesper the witch' : t >= 8.6 ? 'Vesper' : 'Midnight Crossing',
      hint:
        voice >= 0
          ? words[voice]
          : t < 2.4
            ? 'The midnight express!'
            : t < 4.1
              ? 'Scooped up!'
              : t < 6.4
                ? 'Off the rails!'
                : 'The front door!',
    };
  }
  return {
    play,
    dispose() {
      engine.dispose();
      rail.dispose();
      room.dispose();
      pot.removeFromParent();
    },
  };
}
