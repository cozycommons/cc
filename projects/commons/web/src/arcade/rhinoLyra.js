import * as T from 'three';

// “Arabian Horse” by vinish.dev · https://vinish.dev/free-3d-models/horses
// CC BY 4.0 · https://creativecommons.org/licenses/by/4.0/
// The GLB is compressed and keeps three of its six clips (see rhinoModels.md). Lyra adds a spiral horn, spell light and blended motion.
export function rigLyra(gltf) {
  const model = new T.Group();
  const horse = gltf.scene;
  const head = horse.getObjectByName('Head');
  model.add(horse);
  horse.rotation.y = Math.PI;
  horse.scale.setScalar(1.2);
  horse.position.z = 0.055;
  horse.traverse((child) => {
    if (!child.isMesh) return;
    child.castShadow = child.receiveShadow = true;
    if (child.isSkinnedMesh) child.frustumCulled = false;
  });
  const horn = new T.Group();
  head.add(horn);
  horn.position.set(0, -0.037, 0.112);
  horn.rotation.x = 0.66;
  // Spiral flutes in a single continuous tapered shell.
  const vertices = [],
    indices = [],
    colors = [];
  const height = 0.704,
    steps = 126,
    sides = 22;
  const ivory = new T.Color(0xfff9eb),
    bronze = new T.Color(0xb87737);
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    for (let j = 0; j < sides; j++) {
      const a = (j * Math.PI * 2) / sides;
      const flute = (0.5 + 0.5 * Math.cos(a - t * 48)) ** 2;
      const radius = 0.065 * (1 - t) ** 0.84 * (1 - 0.188 * flute);
      vertices.push(radius * Math.sin(a), height * t, radius * Math.cos(a));
      const c = ivory.clone().lerp(bronze, 0.13 + 0.79 * flute);
      colors.push(c.r, c.g, c.b);
      if (i) {
        const k = i * sides + j,
          l = i * sides + ((j + 1) % sides);
        indices.push(k - sides, l - sides, k, k, l - sides, l);
      }
    }
  }
  const shape = new T.BufferGeometry();
  shape.setAttribute('position', new T.Float32BufferAttribute(vertices, 3));
  shape.setAttribute('color', new T.Float32BufferAttribute(colors, 3));
  shape.setIndex(indices);
  shape.computeVertexNormals();
  const enamel = new T.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.3,
    metalness: 0.37,
    emissive: 0xffbd61,
  });
  horn.add(new T.Mesh(shape, enamel));
  const crown = new T.Mesh(new T.TorusGeometry(0.061, 0.01, 8, 24), enamel);
  crown.rotation.x = Math.PI / 2;
  crown.position.y = 0.043;
  horn.add(crown);
  const tip = new T.Group();
  tip.position.y = height;
  horn.add(tip);
  const spark = new T.Mesh(new T.SphereGeometry(0.031, 12, 8), new T.MeshBasicMaterial({ color: 0xc5f6ff }));
  tip.add(spark);
  const mixer = new T.AnimationMixer(horse);
  const play = (name) => mixer.clipAction(T.AnimationClip.findByName(gltf.animations, name)).play();
  const idle = play('Idle'),
    trot = play('Trot'),
    gallop = play('Gallop');
  let flash = 0;
  function animate(t, run, tuck, charge, fire, dt, fall) {
    flash = fire ? 1 : Math.max(0, flash - 3 * dt);
    enamel.emissiveIntensity = 0.115 + flash * 0.8 + 0.035 * Math.sin(t * 4);
    spark.visible = flash > 0;
    spark.scale.setScalar(flash * (1.8 + 0.3 * Math.sin(t * 20)));
    const motion = Math.max(run, charge, tuck, fall ? 1 : 0);
    const fast = Math.max(tuck, charge, T.MathUtils.smoothstep(run, 0.54, 1), fall ? 1 : 0);
    idle.setEffectiveWeight(1 - motion);
    trot.setEffectiveWeight(motion * (1 - fast));
    gallop.setEffectiveWeight(motion * fast);
    gallop.timeScale = fall ? 1.68 : (0.92 + 0.33 * charge) * (1 - 0.71 * tuck);
    mixer.update(dt);
  }
  animate(0, 0, 0, 0, false, 0, 0);
  return { model, animate, tip };
}
