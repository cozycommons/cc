import * as T from 'three';

// Simplified from Grab3D Rhino (CC0 1.0), https://grab3d.com/models/animals/rhino/
export function rigBram(gltf) {
  let source;
  gltf.scene.traverse((node) => {
    if (node.isMesh) source = node;
  });
  const { geometry, material } = source;
  const model = new T.Group();
  const skin = new T.SkinnedMesh(geometry, material);
  skin.castShadow = skin.receiveShadow = true;
  skin.boundingSphere = new T.Sphere(new T.Vector3(0, 0.96, 0), 3.05);
  model.add(skin);
  const bones = [];
  function bone(parent, x, y, z) {
    const b = new T.Bone();
    b.position.set(x, y, z);
    if (parent) b.position.sub(parent.rest);
    b.rest = new T.Vector3(x, y, z);
    b.index = bones.push(b) - 1;
    (parent || skin).add(b);
    return b;
  }
  const body = bone(null, 0, 1, -0.52),
    neck = bone(body, 0, 1.19, 0.5),
    head = bone(neck, 0, 1.12, 0.9),
    tail = bone(body, 0, 1.36, -1.78);
  const mouth = new T.Object3D();
  mouth.position.set(0, -0.39, 0.84);
  head.add(mouth);
  const legs = [];
  for (const rear of [false, true])
    for (const side of [-1, 1]) {
      const upper = bone(null, side * (rear ? 0.27 : 0.21), 1, rear ? -1.39 : 0.19);
      const lower = bone(upper, side * (rear ? 0.24 : 0.2), 0.39, rear ? -1.58 : 0.22);
      const hoof = bone(lower, side * (rear ? 0.27 : 0.2), 0.16, rear ? -1.52 : 0.24);
      legs.push({ upper, lower, hoof, rear, side });
    }
  const p = geometry.attributes.position;
  const ids = new Uint16Array(p.count * 4),
    weights = new Float32Array(p.count * 4);
  const s = T.MathUtils.smoothstep;
  // Keep toes rigid while blending into the chest, inner thighs and shoulder blades.
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i),
      y = p.getY(i),
      z = p.getZ(i),
      a = Math.abs(x),
      j = i * 4;
    ids[j] = body.index;
    if (z > 0.62) {
      const n = s(z, 0.62, 0.93),
        h = s(z, 0.86, 1.13);
      ids[j + 1] = neck.index;
      ids[j + 2] = head.index;
      weights[j] = 1 - n;
      weights[j + 1] = n * (1 - h);
      weights[j + 2] = n * h;
    } else if (z < -1.78 && a < 0.078) {
      const t = (1 - s(y, 0.87, 1.36)) * (1 - s(a, 0.035, 0.078)) * (1 - s(z, -1.837, -1.78));
      ids[j + 1] = tail.index;
      weights[j] = 1 - t;
      weights[j + 1] = t;
    } else {
      const { upper, lower, hoof, rear } = legs[(z < -0.71 ? 2 : 0) + (x > 0 ? 1 : 0)];
      const mask = rear ? 1 - s(z, -1.23, -0.92) : s(z, -0.105, 0.034) * (1 - s(z, 0.45, 0.62));
      const leg = mask * (1 - s(y, 0.53, 1.29)) * (1 - s(y, 0.4, 0.74) * (1 - s(a, 0.015, 0.175)));
      const joint = 1 - s(y, 0.295, 0.545),
        toe = 1 - s(y, 0.105, 0.24);
      ids[j + 1] = upper.index;
      ids[j + 2] = lower.index;
      ids[j + 3] = hoof.index;
      weights[j] = 1 - leg;
      weights[j + 1] = leg * (1 - joint);
      weights[j + 2] = leg * joint * (1 - toe);
      weights[j + 3] = leg * joint * toe;
    }
  }
  geometry.setAttribute('skinIndex', new T.Uint16BufferAttribute(ids, 4));
  geometry.setAttribute('skinWeight', new T.Float32BufferAttribute(weights, 4));
  model.updateMatrixWorld(true);
  skin.bind(new T.Skeleton(bones));
  model.rotation.y = Math.PI;
  model.scale.set(1.15, 1.04, 1);
  let phase = 0,
    breath = 0;
  const { sin, cos } = Math;
  function animate(t, run, tuck, charge, fire, dt, fall = 0) {
    phase += Math.min(dt, 0.06) * (8 + run * 4 + charge * 3);
    breath = T.MathUtils.damp(breath, fire ? 1 : 0, 18, dt);
    const panic = s(fall, 0, 0.16),
      gait = run * (1 - tuck) * (1 - panic);
    const bounce = 0.044 * gait * sin(phase * 2 - 0.55);
    body.position.y = 1 + 0.009 * sin(t * 2.2) + bounce - 0.043 * charge;
    body.rotation.set(
      0.023 * gait * cos(phase * 2) + 0.051 * charge,
      0.019 * gait * cos(phase),
      0.025 * gait * sin(phase),
    );
    neck.rotation.set(
      0.024 * sin(t * 1.9) + 0.047 * gait * sin(phase * 2 - 0.73) + 0.115 * charge - 0.108 * breath,
      0.046 * sin(t * 1.27) * (1 - run),
      0,
    );
    head.rotation.set(
      -0.033 * sin(t * 1.65) + 0.082 * charge - 0.115 * breath - 0.16 * panic,
      0.026 * sin(t * 2.3),
      0.04 * sin(t * 1.62),
    );
    tail.rotation.z = 0.28 * sin(t * 2.6) + 0.13 * sin(phase) * run;
    tail.rotation.x = -0.2 * run;
    for (const { upper, lower, hoof, rear, side } of legs) {
      const a = phase + (rear ? 0.32 + Math.PI : 0) + (side < 0 ? Math.PI : 0);
      const lift = Math.max(0, cos(a)) * gait;
      const fold = (rear ? -1 : 1) * (0.68 * lift + 0.85 * tuck);
      const kick = sin(fall * 16 + a * 0.08 + side * 1.8 + (rear ? 2 : 0));
      const swing = -(0.44 + 0.13 * charge) * sin(a) * gait - 0.53 * fold + panic * 0.68 * kick;
      upper.rotation.x = swing;
      upper.rotation.z = side * (0.035 * lift + 0.21 * panic);
      lower.rotation.x = fold + 0.27 * panic * cos(fall * 15 + side);
      hoof.rotation.x = -0.88 * (swing + fold) + 0.28 * lift;
      upper.position.y =
        1 + 0.105 * lift + 0.085 * tuck - 0.77 * (1 - cos(swing)) + (rear ? -0.19 : 0.03) * sin(swing);
    }
  }
  return { model, animate, mouth };
}
