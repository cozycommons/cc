import * as T from 'three';

export function unicorn({ sculpt, hero, keep, mesh, joint, material, oval, black }) {
  const horse = joint(hero, 0, 0, 0);
  const pearl = material(0xfff8fe, 0.5, 0.003);
  const grey = material(0xaba3be);
  const mane = [material(0x9677ed), material(0x66e5ee), material(0xf397d9)];
  const gold = keep(new T.MeshStandardMaterial({ color: 0xffdf85, metalness: 0.24, emissive: 0x875000 }));
  const body = joint(horse, 0, 1.31, 0);
  sculpt(body, pearl, [
    [-1.09, 0.14, 0.028, 0.03],
    [-1.03, 0.13, 0.23, 0.32],
    [-0.9, 0.12, 0.355, 0.49],
    [-0.67, 0.1, 0.444, 0.58],
    [-0.47, 0.06, 0.479, 0.55],
    [-0.13, -0.018, 0.48, 0.49],
    [0.18, -0.014, 0.451, 0.444],
    [0.39, 0.037, 0.42, 0.425],
    [0.64, 0.068, 0.478, 0.525],
    [0.84, 0.055, 0.47, 0.508],
    [1.02, 0.08, 0.373, 0.392],
    [1.145, 0.06, 0.16, 0.25],
    [1.17, 0.1, 0.015, 0.04],
  ]);
  sculpt(
    body,
    pearl,
    [
      [-1.315, -1.18, 0.13, 0.194],
      [-1.2, -1.138, 0.191, 0.247],
      [-0.94, -1.035, 0.231, 0.28],
      [-0.7, -0.927, 0.269, 0.322],
      [-0.43, -0.809, 0.306, 0.402],
      [-0.19, -0.766, 0.359, 0.34],
      [-0.03, -0.687, 0.194, 0.19],
    ],
    true,
  );
  const face = joint(body, 0, 1.09, -1.2);
  sculpt(face, pearl, [
    [-0.785, -0.396, 0.04, 0.06],
    [-0.72, -0.36, 0.176, 0.144],
    [-0.53, -0.276, 0.191, 0.197],
    [-0.392, -0.187, 0.182, 0.224],
    [-0.21, -0.084, 0.232, 0.302],
    [-0.052, -0.034, 0.282, 0.36],
    [0.081, -0.013, 0.273, 0.345],
    [0.206, 0.018, 0.218, 0.263],
    [0.291, 0.04, 0.045, 0.044],
  ]);
  sculpt(face, grey, [
    [-0.83, -0.397, 0.06, 0.03],
    [-0.798, -0.394, 0.158, 0.134],
    [-0.705, -0.391, 0.208, 0.18],
    [-0.619, -0.366, 0.206, 0.172],
    [-0.53, -0.325, 0.13, 0.114],
  ]);
  const spiral = [];
  for (let i = 0; i < 80; i++) {
    const t = i / 79,
      r = 0.106 * (1 - t);
    spiral.push(new T.Vector3(r * Math.cos(t * 32), t * 0.85, r * Math.sin(t * 32)));
  }
  const spike = joint(face, 0, 0.205, -0.211);
  spike.rotation.x = -0.51;
  mesh(spike, keep(new T.ConeGeometry(0.115, 0.89, 16)), gold, 0, 0.443, 0);
  mesh(spike, keep(new T.TubeGeometry(new T.CatmullRomCurve3(spiral), 80, 0.021, 6)), pearl);
  const tip = joint(spike, 0, 0.88, 0);
  const legs = [],
    eyes = [];
  const light = keep(new T.MeshBasicMaterial({ color: 0xffffff }));
  const hoof = keep(new T.CylinderGeometry(0.092, 0.129, 0.14, 12));
  for (const s of [-1, 1]) {
    oval(face, pearl, s * 0.155, 0.337, 0.12, 0.071, 0.213, 0.081).rotation.z = -s * 0.26;
    const eye = joint(face, s * 0.245, 0.032, -0.14);
    eyes.push(eye);
    oval(eye, black, 0, 0, 0, 0.051, 0.064, 0.073);
    oval(face, black, s * 0.14, -0.354, -0.769, 0.044, 0.042, 0.035);
    oval(eye, light, s * 0.038, 0.023, -0.026, 0.012, 0.014, 0.012);
    oval(face, pearl, s * 0.218, 0.103, -0.16, 0.075, 0.053, 0.112);
    oval(face, grey, s * 0.15, 0.359, 0.073, 0.043, 0.14, 0.044).rotation.z = -s * 0.26;

    for (const t of [-1, 1]) {
      const leg = joint(horse, s * 0.254, 1.34, t * 0.672);
      sculpt(
        leg,
        pearl,
        [
          [-0.31, 0, 0.045, 0.05],
          [-0.12, 0, 0.169, 0.22],
          [0.087, 0, 0.214, 0.267],
          [0.235, 0.013 * t, 0.201, 0.239],
          [0.403, 0.023 * t, 0.156, 0.188],
          [0.523, 0.044 * t, 0.107, 0.116],
          [0.649, 0.07 * t, 0.096, 0.102],
          [0.707, 0.072 * t, 0.048, 0.058],
        ],
        true,
      );
      const knee = joint(leg, 0, -0.64, 0.07 * t);
      sculpt(
        knee,
        pearl,
        [
          [-0.104, 0, 0.039, 0.042],
          [0, 0, 0.097, 0.105],
          [0.115, -0.02 * t, 0.073, 0.091],
          [0.317, -0.044 * t, 0.062, 0.079],
          [0.419, -0.046 * t, 0.086, 0.091],
          [0.522, -0.054 * t, 0.088, 0.096],
          [0.606, -0.06 * t, 0.067, 0.074],
        ],
        true,
      );
      mesh(knee, hoof, grey, 0, -0.62, -0.052 * t - 0.031);
      oval(knee, gold, 0, -0.525, -0.052 * t, 0.108, 0.061, 0.11);
      legs.push({ leg, knee, t });
    }
  }
  const tail = joint(body, 0, 0.25, 1.02);
  function lockGeometry(path, radius) {
    const tube = keep(new T.TubeGeometry(path, 9, radius, 5));
    const position = tube.attributes.position;
    const point = new T.Vector3();
    for (let row = 0; row <= 9; row++) {
      const t = row / 9;
      const center = path.getPointAt(t);
      for (let j = 0; j <= 5; j++) {
        const i = row * 6 + j;
        point.fromBufferAttribute(position, i).lerp(center, 0.94 * t ** 3);
        position.setXYZ(i, point.x, point.y, point.z);
      }
    }
    return tube;
  }
  // Taper the locks along the crest and fan the tail out behind the hindquarters.
  for (let i = 0; i < 15; i++) {
    const t = i / 14;
    const flick = Math.sin(i * 5.18);
    const lock = new T.CatmullRomCurve3([
      new T.Vector3(0, 1.24 - t * 0.82, -1 + t * 0.52),
      new T.Vector3(0.16, 1.31 - t * 0.82, -0.91 + t * 0.55),
      new T.Vector3(0.31, 1.1 - t * 0.82, -0.8 + t * 0.6),
      new T.Vector3(0.347, 0.88 - t * 0.72 + flick * 0.07, -0.75 + t * 0.64),
    ]);
    mesh(body, lockGeometry(lock, 0.068), mane[i % 3]);
    const strand = new T.CatmullRomCurve3([
      new T.Vector3(0, 0, 0),
      new T.Vector3(0.13 * flick, -0.06, 0.27),
      new T.Vector3(0.165 * flick, -0.58, 0.4 + t * 0.16),
      new T.Vector3(0.19 * flick, -1.21 + t * 0.23, 0.55 + t * 0.31),
    ]);
    mesh(tail, lockGeometry(strand, 0.076), mane[i % 3]);
  }
  return {
    horse,
    tip,
    flail(time) {
      legs.forEach(({ leg, knee }, i) => {
        leg.rotation.x = 0.89 * Math.sin(time * 20 + i * 2.41);
        knee.rotation.x = 0.48 + 0.53 * Math.cos(time * 20 + i * 2.41);
      });
    },
    animate(time, run, tuck, pace, blink) {
      const ground = run * (1 - tuck);
      for (const eye of eyes) eye.scale.y = blink;
      legs.forEach(({ leg, knee, t }, i) => {
        const phase = pace + (i === 1 || i === 2 ? 0 : Math.PI);
        const swing = 0.53 * ground * Math.sin(phase);
        leg.rotation.x = (t === 1 ? 0.64 : -0.94) * tuck + swing;
        knee.rotation.x = 0.59 * tuck + 0.78 * ground * Math.max(0, Math.cos(phase));
        leg.position.y = 1.34 * Math.cos(swing);
      });
      body.position.y = 1.31 + 0.07 * ground * Math.sin(pace * 2) + 0.016 * (1 - run) * Math.sin(time * 3);
      face.rotation.x = 0.094 * ground * Math.cos(pace) + 0.04 * (1 - run) * Math.sin(time * 1.7);
      tail.rotation.x = -0.35 * run - 0.08 * ground * Math.sin(pace);
      tail.rotation.z = 0.3 * Math.sin(time * 4);
    },
  };
}
