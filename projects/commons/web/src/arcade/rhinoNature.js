import { trail } from './rhinoTrail';
import { unicorn } from './rhinoUnicorn';
import { evergreen } from './rhinoEffects';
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
  const hide = material(0x958f87, 0.96, 0.012);
  // Bake ambient shading into the lofts once, keeping shared eyes and ears independent.
  const coatMaterials = new Map();
  const eyeLight = keep(new T.MeshBasicMaterial({ color: 0xffffed }));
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
  // Loft profiles in anatomical order. Limb profiles run from hip to hoof.
  function sculpt(parent, mat, sections, vertical = false) {
    const points = [],
      shading = [],
      uv = [],
      indices = [],
      count = 32;
    const rows = sections.length * 4;
    const curves = [0, 1, 2, 3].map((k) => new T.SplineCurve(sections.map((v, i) => new T.Vector2(i, v[k]))));
    for (let row = 0; row <= rows; row++) {
      const t = row / rows;
      const [depth, center, w, h] = curves.map((c) => c.getPoint(t).y);
      for (let i = 0; i <= count; i++) {
        const a = (i * 2 * PI) / count - PI / 2;
        const fold = mat === hide ? 1 + 0.009 * cos(105 * t + 3 * sin(a)) + 0.006 * sin(21 * a + 28 * t) : 1;
        const x = Math.max(0.003, w) * cos(a) * fold,
          y = center + Math.max(0.003, h) * sin(a) * fold;
        if (vertical) points.push(x, -depth, y);
        else points.push(x, y, depth);
        uv.push(i / count, t);
        const light = vertical ? 1 - t : (1 + sin(a)) * 0.5;
        const pattern = sin(11 * a + 17 * t) * sin(7 * a - 36 * t);
        const value = 0.52 + 0.61 * light + (mat === hide ? 0.09 : 0.034) * pattern;
        // Cool reflected light under the belly, warm along the crest.
        shading.push(value * (0.9 + 0.18 * light), value, value * (1.2 - 0.23 * light));
        if (!row || !i) continue;
        const b = row * (count + 1) + i,
          c = b - count - 1;
        indices.push(c - 1, c, b - 1, b - 1, c, b);
      }
    }
    const g = keep(new T.BufferGeometry());
    g.setAttribute('position', new T.Float32BufferAttribute(points, 3));
    g.setAttribute('color', new T.Float32BufferAttribute(shading, 3));
    g.setAttribute('uv', new T.Float32BufferAttribute(uv, 2));
    g.setIndex(indices);
    g.computeVertexNormals();
    if (!coatMaterials.has(mat)) {
      const coat = keep(mat.clone());
      coat.vertexColors = true;
      coatMaterials.set(mat, coat);
    }
    return mesh(parent, g, coatMaterials.get(mat));
  }
  const torso = joint(hero, 0, 0, 0);
  sculpt(torso, hide, [
    [-1.32, 1.12, 0.01, 0.01],
    [-1.2, 1.15, 0.42, 0.43],
    [-0.99, 1.21, 0.55, 0.55],
    [-0.94, 1.21, 0.52, 0.52],
    [-0.88, 1.21, 0.58, 0.59],
    [-0.69, 1.22, 0.69, 0.75],
    [-0.45, 1.18, 0.7, 0.69],
    [-0.28, 1.14, 0.69, 0.66],
    [-0.23, 1.14, 0.66, 0.63],
    [-0.16, 1.13, 0.7, 0.67],
    [0.17, 1.08, 0.73, 0.68],
    [0.49, 1.1, 0.68, 0.62],
    [0.78, 1.12, 0.665, 0.628],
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
    const patina = [];
    for (let i = 0; i < a.count; i++) {
      const t = a.getY(i) / size;
      const shade = 0.36 + 0.92 * Math.sqrt(t);
      patina.push(shade, shade * (0.8 + 0.3 * t), shade * (0.64 + 0.5 * t));
      a.setZ(i, a.getZ(i) + size * (0.47 * t * t - 0.68 * t));
    }
    g.computeVertexNormals();
    g.setAttribute('color', new T.Float32BufferAttribute(patina, 3));
    horn.vertexColors = true;
    mesh(head, g, horn, 0, y, z);
  }
  tusk(-1.01, -0.18, 1.1);
  tusk(-0.65, 0.07, 0.56);
  const legs = [],
    ears = [],
    eyes = [];
  for (const s of [-1, 1]) {
    oval(head, muzzle, s * 0.31, -0.39, -1.29, 0.105, 0.08, 0.097);
    oval(head, black, s * 0.33, -0.384, -1.34, 0.075, 0.049, 0.062);
    oval(head, folds, s * 0.406, -0.008, -0.456, 0.066, 0.1, 0.126);
    const eye = joint(head, s * 0.441, 0.01, -0.48);
    eyes.push(eye);
    oval(eye, black, 0, 0, 0, 0.054, 0.055, 0.077);
    oval(head, hide, s * 0.395, 0.099, -0.458, 0.081, 0.063, 0.18).rotation.x = 0.32;
    oval(eye, eyeLight, s * 0.036, 0.023, -0.044, 0.012, 0.012, 0.012);
    const ear = joint(head, s * 0.28, 0.33, -0.16);
    ear.rotation.z = -s * 0.49;
    oval(ear, hide, 0, 0.16, 0, 0.118, 0.236, 0.075);
    oval(ear, muzzle, 0, 0.19, -0.041, 0.084, 0.166, 0.046);
    ears.push(ear);
    for (const t of [-1, 1]) {
      const leg = joint(hero, s * 0.415, 1.07, t * 0.73);
      sculpt(
        leg,
        hide,
        [
          [-0.38, 0, 0.048, 0.06],
          [-0.19, 0, 0.2, 0.27],
          [0.02, 0, 0.259, 0.335],
          [0.24, 0.014 * t, 0.238, 0.32],
          [0.44, 0.06 * t, 0.187, 0.215],
          [0.55, 0.087 * t, 0.169, 0.187],
          [0.61, 0.085 * t, 0.181, 0.19],
          [0.78, 0.051 * t, 0.159, 0.16],
          [0.87, 0.02, 0.188, 0.196],
          [0.97, -0.02, 0.219, 0.242],
          [1.045, -0.035, 0.218, 0.237],
          [1.058, -0.035, 0.01, 0.01],
        ],
        true,
      );
      for (let j = -1; j <= 1; j++)
        oval(leg, nail, j * 0.119, -0.99, -0.176 + Math.abs(j) * 0.045, 0.081, 0.077, 0.095);
      legs.push(leg);
    }
  }
  const tail = joint(torso, 0, 1.41, 1.125);
  oval(tail, folds, 0, -0.36, 0.13, 0.042, 0.41, 0.045).rotation.x = -0.23;
  oval(tail, muzzle, 0, -0.74, 0.22, 0.068, 0.121, 0.06);
  const grassMeshes = new Set();
  const dust = trail(scene, keep);
  const wake = { value: new T.Vector4() };
  const wind = { value: 0 };
  const meadow = keep(new T.MeshLambertMaterial({ vertexColors: true, side: T.DoubleSide }));
  meadow.onBeforeCompile = (shader) => {
    shader.uniforms.breeze = wind;
    shader.uniforms.wake = wake;
    shader.vertexShader =
      'uniform vec4 wake; uniform float breeze;\n' +
      shader.vertexShader.replace(
        '#include <begin_vertex>',
        `
      vec3 transformed=position;
      float sway=sin(position.x*1.5+position.z*1.1+breeze*2.3)+.45*sin(position.z*4.0+breeze*3.6);
      transformed.x+=position.y*position.y*(.8+sway*1.3);
      transformed.z+=position.y*sway*.18;
      vec2 delta=(modelMatrix*vec4(position,1.)).xz-wake.xy;
      float push=(1.-smoothstep(.25,2.3,length(delta)))*length(wake.zw);
      transformed.xz+=position.y*push*(.8*delta+wake.zw*1.55);
      transformed.y*=1.-.8*push;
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
  const peaks = mesh(
    scene,
    mountain,
    keep(new T.MeshStandardMaterial({ vertexColors: true, flatShading: true })),
    0,
    0,
    -28,
  );
  peaks.castShadow = false;
  const original = coords.array.slice();
  const rockTint = mountain.attributes.color;
  const tint = new T.Color();
  let terrain = 0;
  function biome(index) {
    terrain = index;
    grassMeshes.clear();
    scene.fog.color.setHex([0xd3e1e5, 0xf3c297, 0xc9def4][index]);
    sun.color.setHex([0xffecd0, 0xffdaab, 0xf5f9ff][index]);
    for (let i = 0; i < coords.count; i++) {
      const h = original[i * 3 + 1];
      const elevation = index === 1 ? Math.floor(h / 4) * 3.15 : index === 2 ? h * 1.36 : h;
      coords.setY(i, elevation);
      if (!index) tint.fromArray(color, i * 3);
      else if (index === 1)
        tint.setHex([0x964632, 0xb76235, 0xd98852, 0x803726][Math.abs(Math.floor(h / 4)) % 4]);
      else tint.setHex(h > 2 ? 0xf9fcff : h > -4 ? 0x8c9eb2 : 0x536177);
      rockTint.setXYZ(i, tint.r, tint.g, tint.b);
    }
    rockTint.needsUpdate = coords.needsUpdate = true;
    mountain.computeVertexNormals();
    mountain.computeBoundingSphere();
    leaves.color.setHex(index === 2 ? 0xbddfea : 0xffffff);
  }
  const bark = material(0x654029);
  const leaves = keep(new T.MeshLambertMaterial({ vertexColors: true, side: T.DoubleSide }));
  const trunk = keep(new T.CylinderGeometry(0.035, 0.157, 3.96, 10));
  const pine = keep(evergreen());
  const snow = material(0xf7fbff);
  function tree(parent, x, y, z) {
    const tree = joint(parent, x, y, z);
    mesh(tree, trunk, bark, 0, 1.98, 0);
    mesh(tree, pine, leaves);
    if (terrain === 2) {
      for (let i = 0; i < 5; i++)
        oval(tree, snow, 0, 1.44 + i * 0.57, 0, 0.89 - i * 0.155, 0.18, 0.89 - i * 0.155);
    }
    tree.rotation.y = random() * PI;
    tree.scale.setScalar(0.85 + random() * 0.32);
  }
  const rhinoParts = [...hero.children];
  const pony = unicorn({ sculpt, hero, keep, mesh, joint, material, oval, black });
  const mouth = joint(head, 0, -0.51, -1.4);
  let stride = 0,
    run = 0,
    tuck = 0,
    charge = 0;
  const sunOffset = new T.Vector3(-8, 13, -5);
  return {
    overhead(on) {
      peaks.visible = !on;
      scene.fog.density = on ? 0.001 : 0.026;
    },
    biome,
    mouth,
    tip: pony.tip,
    hide() {
      pony.horse.visible = false;
      for (const part of rhinoParts) part.visible = false;
    },
    flail(t) {
      if (pony.horse.visible) pony.flail(t);
      else
        legs.forEach((leg, i) => {
          leg.rotation.x = 0.74 * sin(17 * t + i * 2.23);
        });
    },
    together() {
      pony.horse.position.x = 2.35;
      pony.horse.visible = true;
      for (const part of rhinoParts) part.visible = true;
    },
    select(magic) {
      pony.horse.position.x = 0;
      pony.horse.visible = magic;
      for (const part of rhinoParts) part.visible = !magic;
    },
    grass,
    tree,
    textures,
    animate(time, walking, air, boost, fire, dt, speed, angle, tickled) {
      const force = boost ? speed / 16 : 0;
      const ease = 1 - Math.exp(-dt * (boost ? 22 : 5));
      wake.value.x = hero.position.x;
      wake.value.y = hero.position.z;
      wake.value.z += (force * sin(angle) - wake.value.z) * ease;
      wake.value.w += (force * cos(angle) - wake.value.w) * ease;
      dust(dt, hero.position, angle, air ? 0 : force * 16, terrain);
      // Integrate cadence so acceleration never jumps to a different step.
      const response = 1 - Math.exp(-17 * dt);
      run += (Number(!!(walking || boost)) - run) * response;
      tuck += (Number(!!air) - tuck) * response;
      charge += (Number(!!boost) - charge) * response;
      stride += dt * (12 + 7 * charge) * (0.45 + 0.55 * run);
      const ground = run * (1 - tuck);
      const blink = 1 - 0.92 * Math.pow(Math.max(0, cos(time * 1.73 + 0.51 * sin(time))), 128);
      for (const eye of eyes) eye.scale.y = blink;
      torso.rotation.x = -0.115 * charge + 0.014 * ground * sin(stride * 2);
      torso.rotation.z = 0.029 * ground * sin(stride);
      wind.value = time;
      if (pony.horse.visible) pony.animate(time, run, tuck, stride, blink);
      for (const m of grassMeshes) m.visible = Math.abs(m.position.z - hero.position.z) < 19;
      legs.forEach((leg, i) => {
        const phase = stride + (i === 0 || i === 3 ? 0 : PI);
        const swing = 0.415 * ground * sin(phase);
        leg.rotation.x = (i % 2 ? 0.48 : -0.48) * tuck + swing;
        leg.position.y = 1.07 * cos(swing) + 0.14 * ground * Math.max(0, cos(phase));
      });
      torso.position.y =
        -0.09 * charge + 0.043 * ground * sin(stride * 2) + 0.015 * (1 - run) * sin(time * 2.5);
      head.rotation.x = boost
        ? -0.17
        : fire
          ? 0.24
          : 0.09 * ground * sin(stride) + 0.055 * (1 - run) * sin(time * 1.9);
      head.rotation.y = 0.057 * (1 - run) * (fire ? 0 : sin(time * 1.2));
      tail.rotation.z = tickled ? 0.95 * sin(time * 32) : 0.34 * sin(time * 3.8);
      ears[0].rotation.x = 0.16 * sin(time * 4) - 0.38 * charge;
      ears[1].rotation.x = 0.18 * cos(time * 3) - 0.38 * charge;
      sun.target.position.copy(hero.position);
      sun.position.copy(hero.position).add(sunOffset);
      dome.position.copy(hero.position);
    },
    dispose() {
      sun.shadow.dispose();
      for (const item of resources) item.dispose();
    },
  };
}
