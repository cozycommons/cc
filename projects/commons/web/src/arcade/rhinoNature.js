import * as T from 'three';

const { sin, cos, PI, random } = Math;

function grain() {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 512;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ddd';
  ctx.fillRect(0, 0, 512, 512);
  for (const size of [32, 8, 3, 1]) {
    for (let i = 0; i < 380000 / (size * size); i++) {
      ctx.fillStyle = random() > 0.5 ? '#fff6' : '#34260e26';
      ctx.fillRect(random() * 512, random() * 512, size * random(), size * random());
    }
  }
  const map = new T.CanvasTexture(canvas);
  map.wrapS = map.wrapT = T.RepeatWrapping;
  return map;
}

export function nature(scene, hero, sun, renderer) {
  const textures = grain();
  const resources = new Set([textures]);
  const keep = (item) => {
    resources.add(item);
    return item;
  };
  function material(color, roughness = 0.85, bumpScale = 0.016) {
    return keep(
      new T.MeshStandardMaterial({ color, roughness, map: textures, bumpMap: textures, bumpScale }),
    );
  }
  const hide = material(0x88827e);
  const folds = material(0x716c69);
  const muzzle = material(0x696360);
  const horn = material(0xe4c898, 0.62, 0.012);
  const black = material(0x241e1a, 0.22, 0);
  const nail = material(0xbeb09c);
  const sphere = keep(new T.SphereGeometry(1, 16, 12));
  function mesh(parent, geometry, mat, x = 0, y = 0, z = 0) {
    const m = new T.Mesh(geometry, mat);
    m.position.set(x, y, z);
    m.castShadow = m.receiveShadow = true;
    parent.add(m);
    return m;
  }
  function oval(parent, mat, x, y, z, w, h, d) {
    const m = mesh(parent, sphere, mat, x, y, z);
    m.scale.set(w, h, d);
    return m;
  }
  function joint(parent, x, y, z) {
    const group = new T.Group();
    group.position.set(x, y, z);
    parent.add(group);
    return group;
  }
  // Successive elliptical cross sections follow the spine from muzzle to rump.
  function sculpt(parent, mat, sections) {
    const points = [],
      indices = [];
    const count = 32;
    sections.forEach(([z, y, w, h], row) => {
      for (let i = 0; i < count; i++) {
        const a = (i * 2 * PI) / count;
        points.push(w * cos(a), y + h * sin(a), z);
        if (!row) continue;
        const b = row * count + i,
          c = row * count + ((i + 1) % count);
        indices.push(b - count, c - count, b, b, c - count, c);
      }
    });
    const g = keep(new T.BufferGeometry());
    g.setAttribute('position', new T.Float32BufferAttribute(points, 3));
    g.setIndex(indices);
    g.computeVertexNormals();
    return mesh(parent, g, mat);
  }
  const torso = joint(hero, 0, 0, 0);
  sculpt(torso, hide, [
    [-1.32, 1.12, 0.01, 0.01],
    [-1.2, 1.15, 0.42, 0.43],
    [-0.99, 1.21, 0.55, 0.55],
    [-0.94, 1.21, 0.52, 0.52],
    [-0.88, 1.21, 0.58, 0.59],
    [-0.69, 1.22, 0.66, 0.68],
    [-0.45, 1.18, 0.7, 0.69],
    [-0.28, 1.14, 0.69, 0.66],
    [-0.23, 1.14, 0.66, 0.63],
    [-0.16, 1.13, 0.7, 0.67],
    [0.17, 1.08, 0.73, 0.68],
    [0.49, 1.1, 0.68, 0.62],
    [0.78, 1.12, 0.63, 0.6],
    [1, 1.12, 0.52, 0.52],
    [1.15, 1.13, 0.35, 0.36],
    [1.23, 1.12, 0.01, 0.01],
  ]);
  const head = joint(torso, 0, 1.23, -1);
  sculpt(head, hide, [
    [-1.33, -0.45, 0.03, 0.03],
    [-1.29, -0.44, 0.29, 0.19],
    [-1.15, -0.42, 0.39, 0.29],
    [-0.95, -0.39, 0.38, 0.32],
    [-0.73, -0.3, 0.34, 0.34],
    [-0.55, -0.15, 0.38, 0.41],
    [-0.34, -0.03, 0.46, 0.48],
    [-0.08, 0.01, 0.45, 0.49],
    [0.14, 0.02, 0.1, 0.12],
  ]);
  oval(head, muzzle, 0, -0.56, -1.1, 0.385, 0.17, 0.29);
  oval(head, folds, 0, -0.425, -1.14, 0.407, 0.19, 0.295);
  function tusk(z, y, size) {
    const profile = [
      [0.24, 0],
      [0.245, 0.05],
      [0.195, 0.14],
      [0.134, 0.32],
      [0.081, 0.51],
      [0.039, 0.68],
      [0.005, 0.81],
    ];
    const g = keep(
      new T.LatheGeometry(
        profile.map(([r, h]) => new T.Vector2(r * size, h * size)),
        24,
      ),
    );
    const a = g.attributes.position;
    for (let i = 0; i < a.count; i++) {
      const t = a.getY(i) / size;
      a.setZ(i, a.getZ(i) + size * (0.47 * t * t - 0.68 * t));
    }
    g.computeVertexNormals();
    mesh(head, g, horn, 0, y, z);
  }
  tusk(-1.01, -0.18, 1.1);
  tusk(-0.65, 0.07, 0.56);
  const legs = [],
    ears = [];
  for (const s of [-1, 1]) {
    oval(head, muzzle, s * 0.31, -0.39, -1.29, 0.105, 0.08, 0.097);
    oval(head, black, s * 0.33, -0.384, -1.34, 0.075, 0.049, 0.062);
    oval(head, folds, s * 0.406, -0.008, -0.456, 0.066, 0.1, 0.126);
    oval(head, black, s * 0.441, 0.01, -0.48, 0.054, 0.055, 0.077);
    oval(head, hide, s * 0.395, 0.099, -0.458, 0.081, 0.063, 0.18).rotation.x = 0.32;
    const ear = joint(head, s * 0.28, 0.33, -0.16);
    ear.rotation.z = -s * 0.49;
    oval(ear, hide, 0, 0.16, 0, 0.118, 0.236, 0.075);
    oval(ear, muzzle, 0, 0.19, -0.041, 0.084, 0.166, 0.046);
    ears.push(ear);
    for (const t of [-1, 1]) {
      const leg = joint(hero, s * 0.415, 1.07, t * 0.73);
      oval(leg, hide, 0, -0.11, 0, 0.266, 0.535, 0.344);
      oval(leg, folds, 0, -0.584, t * 0.05, 0.187, 0.4, 0.184).rotation.x = t * 0.15;
      oval(leg, hide, 0, -0.858, 0, 0.205, 0.185, 0.227);
      for (let j = -1; j <= 1; j++)
        oval(leg, nail, j * 0.119, -0.99, -0.176 + Math.abs(j) * 0.045, 0.081, 0.077, 0.095);
      legs.push(leg);
    }
  }
  const tail = joint(torso, 0, 1.41, 1.125);
  oval(tail, folds, 0, -0.36, 0.13, 0.042, 0.41, 0.045).rotation.x = -0.23;
  oval(tail, muzzle, 0, -0.74, 0.22, 0.068, 0.121, 0.06);
  const grassMeshes = new Set();
  const wind = { value: 0 };
  const meadow = keep(new T.MeshLambertMaterial({ vertexColors: true, side: T.DoubleSide }));
  meadow.onBeforeCompile = (shader) => {
    shader.uniforms.breeze = wind;
    shader.vertexShader =
      'uniform float breeze;\n' +
      shader.vertexShader.replace(
        '#include <begin_vertex>',
        `
      vec3 transformed=position;
      float sway=sin(position.x*1.5+position.z*1.1+breeze*2.3)+.45*sin(position.z*4.0+breeze*3.6);
      transformed.x+=position.y*position.y*(.8+sway*1.3);
      transformed.z+=position.y*sway*.18;
    `,
      );
  };
  const patches = new Map();
  function grass(parent, x, y, z, w, d) {
    if (!parent.children.some((child) => grassMeshes.has(child))) grassMeshes.clear();
    const key = w + 'x' + d;
    if (!patches.has(key)) {
      const points = [],
        colors = [],
        indices = [];
      const tint = new T.Color();
      const density = matchMedia('(pointer: coarse)').matches ? 82 : 158;
      for (let i = 0; i < w * d * density; i++) {
        const a = (random() - 0.5) * (w - 0.24),
          b = (random() - 0.5) * (d - 0.24);
        const h = (0.07 + 0.19 * random()) * (Math.abs(a) < 1.36 ? 0.58 : 1.14);
        const angle = random() * PI * 2;
        const dx = 0.019 * cos(angle),
          dz = 0.019 * sin(angle);
        const base = points.length / 3;
        points.push(a - dx, 0, b - dz, a + dx, 0, b + dz, a + dz * 2, h, b + dx * 2);
        indices.push(base, base + 1, base + 2);
        tint.setHSL(0.226 + 0.038 * random(), 0.52, 0.2 + 0.08 * random() + 0.04 * sin(a * 3 + b));
        colors.push(
          tint.r,
          tint.g,
          tint.b,
          tint.r,
          tint.g,
          tint.b,
          tint.r * 3.6,
          tint.g * 2.45,
          tint.b * 1.72,
        );
      }
      const g = keep(new T.BufferGeometry());
      g.setAttribute('position', new T.Float32BufferAttribute(points, 3));
      g.setAttribute('color', new T.Float32BufferAttribute(colors, 3));
      g.setIndex(indices);
      g.computeVertexNormals();
      patches.set(key, g);
    }
    const m = mesh(parent, patches.get(key), meadow, x, y, z);
    m.castShadow = false;
    m.receiveShadow = false;
    grassMeshes.add(m);
  }
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = T.BasicShadowMap;
  sun.castShadow = true;
  sun.shadow.mapSize.set(768, 768);
  Object.assign(sun.shadow.camera, { left: -8, right: 8, top: 8, bottom: -8, near: 0.5, far: 44 });
  sun.shadow.camera.updateProjectionMatrix();
  sun.shadow.bias = -0.0003;
  sun.shadow.normalBias = 0.025;
  scene.add(sun.target);
  const sky = keep(new T.SphereGeometry(132, 32, 24));
  const skyColors = [];
  for (let i = 0; i < sky.attributes.position.count; i++) {
    const t = T.MathUtils.clamp(sky.attributes.position.getY(i) / 95, 0, 1);
    const c = new T.Color(0xfff0cd).lerp(new T.Color(0x559fe0), Math.sqrt(t));
    skyColors.push(c.r, c.g, c.b);
  }
  sky.setAttribute('color', new T.Float32BufferAttribute(skyColors, 3));
  const dome = mesh(
    scene,
    sky,
    keep(new T.MeshBasicMaterial({ vertexColors: true, side: T.BackSide, fog: false })),
  );
  dome.castShadow = false;
  const mountain = keep(new T.PlaneGeometry(210, 210, 92, 92));
  mountain.rotateX(-PI / 2);
  const coords = mountain.attributes.position;
  const color = [];
  for (let i = 0; i < coords.count; i++) {
    const x = coords.getX(i),
      z = coords.getZ(i);
    const height =
      -19 +
      Math.min(1, Math.abs(x) / 26) *
        (27 + 8 * sin(x * 0.18 + z * 0.24) + 6 * cos(x * 0.33 - z * 0.11) + 4 * random());
    coords.setY(i, height);
    const c = new T.Color(height > 15 ? 0xfffafa : height > 7 ? 0x706d68 : 0x345844);
    color.push(c.r, c.g, c.b);
  }
  mountain.setAttribute('color', new T.Float32BufferAttribute(color, 3));
  mountain.computeVertexNormals();
  mesh(
    scene,
    mountain,
    keep(new T.MeshStandardMaterial({ vertexColors: true, flatShading: true })),
    0,
    0,
    -28,
  ).castShadow = false;
  const bark = material(0x654029);
  const leaves = [material(0x225f3d), material(0x438343), material(0x649a45)];
  const trunk = keep(new T.CylinderGeometry(0.09, 0.18, 2, 8));
  const pine = keep(new T.ConeGeometry(1, 1.8, 25, 6));
  const verts = pine.attributes.position;
  for (let i = 0; i < verts.count; i++) {
    const scale = 0.98 + 0.16 * sin(verts.getX(i) * 33 + verts.getZ(i) * 12);
    verts.setXYZ(i, verts.getX(i) * scale, verts.getY(i) + scale * 0.34 - 0.28, verts.getZ(i) * scale);
  }
  pine.computeVertexNormals();
  function tree(parent, x, y, z) {
    mesh(parent, trunk, bark, x, y + 1, z);
    leaves.forEach((mat, i) =>
      mesh(parent, pine, mat, x, y + 1.53 + i * 0.59, z).scale.setScalar(1 - i * 0.154),
    );
  }
  return {
    grass,
    tree,
    textures,
    animate(time, walking, air, boost, fire) {
      wind.value = time;
      for (const m of grassMeshes) m.visible = Math.abs(m.position.z - hero.position.z) < 19;
      const stride = time * (boost ? 22 : 15);
      legs.forEach((leg, i) => {
        const phase = stride + (i === 0 || i === 3 ? 0 : PI);
        leg.rotation.x = air ? (i % 2 ? 0.48 : -0.48) : walking ? 0.53 * sin(phase) : 0;
        leg.position.y = 1.07 + (walking ? 0.16 * Math.max(0, cos(phase)) : 0);
      });
      torso.position.y = walking ? 0.047 * sin(stride * 2) : 0.015 * sin(time * 2.5);
      head.rotation.x = boost ? -0.31 : fire ? 0.24 : walking ? 0.09 * sin(stride) : 0.055 * sin(time * 1.9);
      tail.rotation.z = 0.34 * sin(time * 3.8);
      ears[0].rotation.x = 0.16 * sin(time * 4);
      ears[1].rotation.x = 0.18 * cos(time * 3);
      sun.target.position.copy(hero.position);
      sun.position.copy(hero.position).add(new T.Vector3(-8, 13, -5));
      dome.position.copy(hero.position);
    },
    dispose() {
      sun.shadow.dispose();
      for (const item of resources) item.dispose();
    },
  };
}
