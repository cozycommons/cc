import * as T from 'three';

const { PI, sin, cos, min, max } = Math;
export function hazards(scene) {
  const g = new T.PlaneGeometry(64, 2.35, 60, 6);
  const mat = new T.MeshBasicMaterial({ transparent: true, opacity: 0.78, side: T.DoubleSide });
  const wave = new T.Mesh(g, mat);
  wave.visible = false;
  scene.add(wave);
  let delay = 0,
    remaining = 0,
    active = false,
    startZ = 0,
    result = '',
    after = 0;
  function reset() {
    delay = 8 + Math.random() * 7;
    after = remaining = 0;
    wave.visible = active = false;
  }
  return {
    reset,
    get active() {
      return remaining > 0;
    },
    step(dt, pos, level, moving, sound) {
      active ||= moving;
      if (!active) return '';
      const biome = (level - 1) % 3;
      if (after > 0) {
        after -= dt;
        return result;
      }
      if (!remaining) {
        delay -= dt;
        if (delay > 0) return '';
        remaining = 6;
        startZ = pos.z;
        mat.color.setHex([0x22bbf5, 0xde8c39, 0xf8fcff][biome]);
        sound.play('charge');
        wave.visible = true;
      }
      remaining = max(0, remaining - dt);
      wave.position.set(pos.x, pos.y + 0.23, startZ + 12 - (6 - remaining) * 3.33);
      for (let i = 0; i < g.attributes.position.count; i++) {
        const x = g.attributes.position.getX(i);
        g.attributes.position.setZ(i, 0.36 * sin(x * 2 + remaining * 6) + 0.23 * cos(i * 3 + remaining * 9));
      }
      g.attributes.position.needsUpdate = true;
      const distance = pos.z - startZ + 8;
      if (distance <= 0 || !remaining) {
        after = 1.35;
        remaining = 0;
        delay = 14 + Math.random() * 10;
        wave.visible = false;
        result = distance <= 0 ? 'Escaped!' : 'Swept back to checkpoint';
        return result;
      }
      return (
        ['Flood', 'Sandstorm', 'Avalanche'][biome] +
        '! Run ' +
        Math.ceil(distance) +
        ' m ahead in ' +
        Math.ceil(remaining) +
        's'
      );
    },
    dispose() {
      g.dispose();
      mat.dispose();
    },
  };
}

export function orchard(world, landscape, shape, level) {
  world.clear();
  landscape.biome(0);
  shape(world, 'round', 0x80a348, 0, -0.6, 0, 48, 1.2, 48);
  const apples = [];
  const required = min(20, 10 + 2 * (level / 3 - 1));
  for (let i = 0; i < 42; i++) {
    const a = i * 2.39996;
    const radius = i < 25 ? 22 + Math.random() * 2 : 5 + Math.random() * 15;
    const x = radius * sin(a),
      z = radius * cos(a);
    landscape.tree(world, x, 0, z);
    shape(world, 'ball', 0x838278, x + 0.8, 0.19, z, 0.9, 0.62, 0.89);
    if (i < 14) landscape.grass(world, x * 0.75, 0, z * 0.75, 5, 5);
  }
  for (let i = 0; i < required + 8; i++) {
    const angle = i * 2.39996 + level;
    const radius = 4 + 15 * Math.sqrt(i / (required + 8));
    const apple = new T.Group();
    apple.position.set(sin(angle) * radius, 1, cos(angle) * radius);
    world.add(apple);
    for (const sign of [-1, 1]) shape(apple, 'ball', 0xed3124, sign * 0.12, 0, 0, 0.61, 0.78, 0.71);
    shape(apple, 'box', 0x66341b, 0, 0.41, 0, 0.06, 0.31, 0.06).rotation.z = -0.28;
    shape(apple, 'ball', 0xb1ec50, 0.17, 0.5, 0, 0.39, 0.16, 0.19).rotation.z = 0.38;
    apples.push(apple);
  }
  let count = 0,
    seconds = required === 10 ? 30 : 70 + required,
    phase = 'ready';
  return {
    get phase() {
      return phase;
    },
    begin() {
      phase = 'running';
    },
    step(dt, pos, yaw, time, sound) {
      let nearest = Infinity,
        bearing = 0;
      pos.x = Math.min(22, Math.max(-22, pos.x));
      pos.z = Math.min(22, Math.max(-22, pos.z));
      for (const [i, fruit] of apples.entries()) {
        if (!fruit.visible) continue;
        fruit.position.y = 1 + 0.14 * sin(time * 3 + i);
        fruit.rotation.y = time;
        const dx = fruit.position.x - pos.x,
          dz = fruit.position.z - pos.z;
        const distance = Math.hypot(dx, dz);
        if (distance < 1.48 && phase === 'running') {
          fruit.visible = false;
          count++;
          sound.play('magic');
        } else if (distance < nearest) {
          nearest = distance;
          bearing = Math.atan2(dx, -dz) + yaw;
        }
      }
      if (phase === 'running') {
        seconds = Math.max(0, seconds - dt);
        if (count >= required) {
          phase = 'won';
          sound.play('finish');
        } else if (seconds < 1e-8) {
          seconds = 0;
          phase = 'lost';
        }
      }
      return { count, required, phase, seconds: Math.ceil(seconds), bearing: Math.round(bearing * 10) / 10 };
    },
  };
}
