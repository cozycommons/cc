import { lighting, reflections } from './rhinoLighting';
import { dress } from './rhinoModels';
import { rigBram } from './rhinoBram';
import { rigLyra } from './rhinoLyra';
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
  for (const size of [32, 8, 3]) {
    for (let i = 0; i < 380000 / (size * size); i++) {
      ctx.fillStyle = random() > 0.5 ? '#fff6' : '#34260e26';
      ctx.fillRect(random() * 512, random() * 512, size * random(), size * random());
    }
  }
  const pixels = ctx.getImageData(0, 0, 512, 512);
  const data = pixels.data;
  for (let i = 0; i < data.length; i += 4) {
    const grain = (random() - 0.5) * 32;
    data[i] += grain;
    data[i + 1] += grain;
    data[i + 2] += grain;
  }
  ctx.putImageData(pixels, 0, 0);
  const map = new T.CanvasTexture(canvas);
  map.wrapS = map.wrapT = T.RepeatWrapping;
  return map;
}

export function nature(scene, hero, sun, renderer, bounce) {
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
  const environment = keep(reflections());
  const hide = material(0xa79e8d, 0.96, 0.012);
  // Bake ambient shading into the lofts once, keeping shared eyes and ears independent.
  const coatMaterials = new Map();
  const eyeLight = keep(new T.MeshBasicMaterial({ color: 0xffffed }));
  const folds = material(0x716c69);
  const muzzle = material(0x696360);
  const horn = material(0xc1ad8d, 0.62, 0.012);
  const black = material(0x241e1a, 0.22, 0);
  const nail = material(0x9f9587);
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
  // Sample a fused anatomical volume once, then skin its surface to the jaw,
  // shoulder girdle, hips and lower limbs. There are no rigid seams at the joints.
  function skinMap() {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 512;
    const ctx = canvas.getContext('2d');
    let seed = 57091;
    const rng = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
    ctx.fillStyle = '#d9d7d4';
    ctx.fillRect(0, 0, 512, 512);
    for (let i = 0; i < 3200; i++) {
      ctx.fillStyle = rng() > 0.51 ? '#fff8e817' : '#37291914';
      ctx.beginPath();
      ctx.ellipse(rng() * 512, rng() * 512, rng() * 14, 1 + 8 * rng(), rng() * PI, 0, 2 * PI);
      ctx.fill();
    }
    // Small irregular skin plates broken up by long, forked folds.
    for (let i = 0; i < 22000; i++) {
      const x = 512 * rng(),
        y = 512 * rng(),
        r = 0.58 + 2.9 * rng();
      ctx.fillStyle = rng() > 0.3 ? '#fdf5e64f' : '#78686140';
      ctx.beginPath();
      ctx.ellipse(x, y, r, r * (0.37 + 0.58 * rng()), rng() * PI, 0, 2 * PI);
      ctx.fill();
      ctx.strokeStyle = '#2a263036';
      ctx.lineWidth = 0.55;
      ctx.stroke();
    }
    for (let j = 0; j < 370; j++) {
      const x = 512 * rng(),
        y = 512 * rng(),
        w = 7 + 27 * rng(),
        dy = (rng() - 0.5) * 0.54;
      ctx.beginPath();
      ctx.moveTo(x, y);
      for (let k = 1; k <= 8; k++) ctx.lineTo(x + (w * k) / 8, y + k * dy + sin(k * 0.5) + rng());
      ctx.strokeStyle = '#30252039';
      ctx.lineWidth = 0.33 + rng();
      ctx.stroke();
    }
    const map = keep(new T.CanvasTexture(canvas));
    map.wrapS = map.wrapT = T.RepeatWrapping;
    map.anisotropy = 2;
    return map;
  }
  const leather = skinMap();
  hide.map = hide.bumpMap = leather;
  hide.bumpScale = 0.026;
  hide.envMap = environment;
  hide.envMapIntensity = 0.22;
  const legs = [],
    hocks = [],
    ears = [],
    eyes = [];
  function bone(parent, x, y, z) {
    const b = new T.Bone();
    b.position.set(x, y, z);
    parent.add(b);
    return b;
  }
  const torso = bone(hero, 0, 0, 0);
  const head = bone(torso, 0, 1.23, -1);
  for (const s of [-1, 1])
    for (const end of [-1, 1]) {
      const pivot = bone(hero, 0.373 * s, 1.07, end * 0.785);
      legs.push(pivot);
      hocks.push(bone(pivot, 0, -0.585, end * 0.08));
    }
  function anatomy() {
    const unit = 0.039;
    const nx = 48,
      ny = 60,
      nz = 103,
      plane = nx * ny;
    const x0 = -0.936,
      y0 = -0.117,
      z0 = -2.496;
    const field = new Float32Array(plane * nz).fill(1);
    function form(x, y, z, w, h, d, blend = 0.094, shear = 0) {
      const rx = (x - x0) / unit,
        ry = (y - y0) / unit,
        rz = (z - z0) / unit;
      const extent = (r) => Math.ceil((r + 0.14) / unit);
      const xMin = Math.max(0, Math.floor(rx) - extent(w)),
        xMax = Math.min(nx - 1, Math.ceil(rx) + extent(w));
      const yMin = Math.max(0, Math.floor(ry) - extent(h)),
        yMax = Math.min(ny - 1, Math.ceil(ry) + extent(h));
      const zMin = Math.max(0, Math.floor(rz) - extent(d + h * Math.abs(shear))),
        zMax = Math.min(nz - 1, Math.ceil(rz) + extent(d + h * Math.abs(shear)));
      const r = Math.min(w, h, d);
      for (let k = zMin; k <= zMax; k++)
        for (let j = yMin; j <= yMax; j++) {
          const side = (((j - ry) * unit) / h) ** 2 + (((k - rz - (j - ry) * shear) * unit) / d) ** 2;
          for (let i = xMin; i <= xMax; i++) {
            const index = k * plane + j * nx + i;
            const a = field[index],
              b = (Math.sqrt(side + (((i - rx) * unit) / w) ** 2) - 1) * r;
            const overlap = Math.max(0, blend - Math.abs(a - b));
            field[index] = Math.min(a, b) - (0.25 * overlap * overlap) / blend;
          }
        }
    }
    // Heavy barrel, sloping spine, withers, pelvic girdle, neck and square snout.
    form(0, 1.124, -0.05, 0.681, 0.65, 1.092);
    form(0, 1.278, -0.66, 0.624, 0.704, 0.558, 0.19, -0.1);
    form(0, 1.61, -0.682, 0.36, 0.446, 0.379, 0.09, -0.12);
    form(0, 1.264, 0.703, 0.569, 0.591, 0.613, 0.165);
    form(0, 1.141, -1.006, 0.565, 0.623, 0.54, 0.145);
    form(0, 1.115, -1.333, 0.445, 0.55, 0.505, 0.068, 0.25);
    form(0, 0.943, -1.659, 0.394, 0.438, 0.437, 0.09, 0.21);
    form(0, 0.777, -1.946, 0.393, 0.347, 0.336, 0.119, 0.12);
    form(0, 0.671, -2.114, 0.405, 0.241, 0.245, 0.079);
    for (const s of [-1, 1]) {
      form(s * 0.348, 1.147, 0.804, 0.335, 0.566, 0.505, 0.093, -0.134);
      form(s * 0.376, 0.932, 0.822, 0.282, 0.426, 0.365, 0.097, -0.072);
      form(s * 0.373, 0.616, 0.829, 0.194, 0.309, 0.202, 0.088, -0.49);
      form(s * 0.369, 0.395, 0.901, 0.151, 0.199, 0.16, 0.068, 0.24);
      form(s * 0.371, 0.227, 0.851, 0.156, 0.178, 0.167, 0.064, 0.246);
      form(s * 0.368, 1.122, -0.693, 0.298, 0.513, 0.398, 0.109, 0.16);
      form(s * 0.366, 0.733, -0.681, 0.231, 0.342, 0.22, 0.085, 0.24);
      form(s * 0.37, 0.446, -0.76, 0.17, 0.213, 0.173, 0.068, 0.074);
      form(s * 0.373, 0.246, -0.762, 0.159, 0.191, 0.169, 0.068, 0.13);
      for (const z of [-0.801, 0.823]) form(s * 0.373, 0.112, z, 0.202, 0.148, 0.216, 0.055, 0.21);
      form(s * 0.233, 0.685, -2.186, 0.171, 0.208, 0.164, 0.042);
    }
    form(0, 0.613, -1.692, 0.335, 0.214, 0.514, 0.11, 0.17);
    // Rounded cuboid section across the upper lip, with a shallow chin below.
    for (let k = 1; k < 21; k++)
      for (let j = 8; j < 33; j++)
        for (let i = 10; i < 39; i++) {
          const x = Math.abs(x0 + i * unit) - 0.273;
          const y = Math.abs(y0 + j * unit - 0.728) - 0.163;
          const z = Math.abs(z0 + k * unit + 2.081) - 0.118;
          const index = k * plane + j * nx + i;
          const box =
            Math.hypot(Math.max(0, x), Math.max(0, y), Math.max(0, z)) +
            Math.min(0, Math.max(x, y, z)) -
            0.134;
          const a = field[index];
          field[index] = Math.min(a, box) - (0.25 * Math.max(0, 0.097 - Math.abs(a - box)) ** 2) / 0.097;
        }
    const offsets = [0, 1, nx, nx + 1, plane, plane + 1, plane + nx, plane + nx + 1];
    const axes = [1, nx, plane],
      cells = new Int32Array(field.length);
    const xyz = [],
      uv = [],
      shading = [],
      triangles = [],
      joints = [],
      weights = [];
    const step = T.MathUtils.smoothstep;
    const groove = (x, w) => Math.exp(-(x * x) / (w * w));
    for (let k = 0; k < nz - 1; k++)
      for (let j = 0; j < ny - 1; j++)
        for (let i = 0; i < nx - 1; i++) {
          const n = i + j * nx + k * plane;
          let mask = 0;
          for (let a = 0; a < 8; a++) if (field[n + offsets[a]] < 0) mask |= 1 << a;
          if (mask === 0 || mask === 255) continue;
          let X = 0,
            Y = 0,
            Z = 0,
            crossings = 0;
          for (let a = 0; a < 7; a++)
            for (let axis = 0; axis < 3; axis++) {
              const bit = 1 << axis;
              if (a & bit) continue;
              const b = a | bit;
              const va = field[n + offsets[a]],
                vb = field[n + offsets[b]];
              const inward = va < 0;
              if (inward ? vb < 0 : vb >= 0) continue;
              const f = va / (va - vb);
              X += (a & 1) + (axis === 0 ? f : 0);
              Y += ((a >> 1) & 1) + (axis === 1 ? f : 0);
              Z += (a >> 2) + (axis === 2 ? f : 0);
              crossings++;
            }
          let x = x0 + unit * (i + X / crossings),
            y = Math.max(0.006, y0 + unit * (j + Y / crossings)),
            z = z0 + unit * (k + Z / crossings);
          // Flatten the grazing lip into a wide rounded rectangle.
          if (z < -2.14) z += (-2.316 - z) * step(-z, 2.14, 2.35) * 0.78;
          const side = Math.abs(x),
            flank = step(side, 0.18, 0.59);
          const a = z + 1.08 + 0.145 * (y - 1.18) + 0.047 * sin(y * 6.2);
          const b = z - 0.496 - 0.19 * cos(y * 4.26);
          const crease =
            groove(a, 0.039) +
            0.43 * groove(a - 0.084, 0.023) +
            0.66 * groove(b, 0.036) * step(y, 0.62, 1.2) +
            0.62 * groove(z + 0.41 - 0.12 * cos(y * 4), 0.037);
          const wrinkle = sin(81 * y + 6 * sin(z * 6 + x) + 1.1 * cos(x * 18)) * (1 - step(y, 0.54, 0.97));
          x *= 1 - 0.063 * crease + 0.006 * wrinkle;
          y -= 0.042 * crease * step(y, 1.56, 1.96);
          const scar =
            groove(y - 1.331 + 0.44 * (z - 0.6) + 0.011 * sin(z * 38), 0.019) *
            groove(z - 0.63, 0.154) *
            flank;
          const hockWrinkles =
            groove(y - 0.527 - 0.073 * cos(x * 12), 0.174) *
            (0.57 + 0.43 * sin(72 * y + 4 * sin(z * 6) + cos(17 * x)));
          const neckWrinkles = groove(a, 0.204) * (0.53 + 0.47 * sin(92 * a + 1.3 * cos(9 * y)));
          const haunch =
            step(z, 0.775, 1.12) *
            (1 - step(y, 0.731, 1.24)) *
            (0.48 + 0.52 * sin(74 * y + 4 * cos(x * 8.73) + sin(13 * z)));
          const occlusion = step(side, 0.086, 0.355) * (1 - step(y, 0.42, 1.133));
          let brightness = 0.429 + 0.814 * step(y, 0.16, 1.82) + 0.09 * occlusion;
          brightness *=
            1 -
            0.5 * crease -
            0.217 * neckWrinkles -
            0.132 * hockWrinkles -
            0.14 * haunch +
            0.052 * wrinkle +
            0.6 * scar +
            0.045 * sin(18 * x + 4 * cos(y * 9)) * sin(16 * z + 5 * x);
          brightness *= 1 - 0.5 * (1 - step(side, 0, 0.33)) * (1 - step(y, 0.54, 1.26));
          brightness *= 1 - 0.56 * groove(x, 0.086) * step(z, 1.07, 1.25);
          const mud = 1 - step(y + 0.05 * sin(19 * z), 0.08, 0.473);
          shading.push(
            brightness * (0.98 + 0.13 * mud),
            brightness * (1 - 0.11 * mud),
            brightness * (1.04 - 0.24 * mud),
          );
          const leg = (x > 0 ? 2 : 0) + (z > 0 ? 1 : 0);
          const toe = 1 - step(y, 0.363, 0.629);
          const limb =
            (1 - step(y, 0.66, 1.515)) *
            step(side, 0.088, 0.274) *
            step(Math.abs(z), 0.29, 0.639) *
            (1 - step(-z, 1.04, 1.27));
          const skull = step(-z, 0.953, 1.312);
          joints.push(0, 1, leg + 2, leg + 6);
          weights.push((1 - limb) * (1 - skull), (1 - limb) * skull, limb * (1 - toe), limb * toe);
          const id = xyz.length / 3;
          cells[n] = id;
          xyz.push(x, y, z);
          uv.push((Math.atan2(x, z * 0.59) + PI) * 0.326, y * 0.56 + z * 0.099);
          for (let axis = 0; axis < 3; axis++) {
            const neighbor = field[n + axes[axis]];
            if (field[n] < 0 ? neighbor < 0 : neighbor >= 0) continue;
            const u = axes[(axis + 1) % 3],
              v = axes[(axis + 2) % 3];
            const A = cells[n - u],
              B = cells[n - u - v],
              C = cells[n - v];
            if (field[n] < 0) triangles.push(id, A, B, id, B, C);
            else triangles.push(id, C, B, id, B, A);
          }
        }
    const skin = keep(new T.BufferGeometry());
    skin.setAttribute('position', new T.Float32BufferAttribute(xyz, 3));
    skin.setAttribute('uv', new T.Float32BufferAttribute(uv, 2));
    skin.setAttribute('color', new T.Float32BufferAttribute(shading, 3));
    skin.setAttribute('skinIndex', new T.Uint16BufferAttribute(joints, 4));
    skin.setAttribute('skinWeight', new T.Float32BufferAttribute(weights, 4));
    skin.setIndex(triangles);
    skin.computeVertexNormals();
    const skinMat = keep(hide.clone());
    skinMat.vertexColors = true;
    const shell = new T.SkinnedMesh(skin, skinMat);
    hero.add(shell);
    shell.castShadow = shell.receiveShadow = true;
    hero.updateMatrixWorld(true);
    const rig = keep(new T.Skeleton([torso, head, ...legs, ...hocks]));
    shell.bind(rig);
    shell.boundingSphere = new T.Sphere(new T.Vector3(0, 1, -0.3), 3.2);
  }
  anatomy();
  function strand(parent, mat, path, radius, taper = 0.86) {
    const curve = new T.CatmullRomCurve3(path.map((point) => new T.Vector3(...point)));
    const g = keep(new T.TubeGeometry(curve, 14, radius, 7));
    const a = g.attributes.position,
      v = new T.Vector3();
    for (let i = 0; i <= 14; i++) {
      const t = i / 14,
        c = curve.getPointAt(t);
      for (let j = 0; j < 8; j++) {
        const n = i * 8 + j;
        v.fromBufferAttribute(a, n).lerp(c, t * taper);
        a.setXYZ(n, v.x, v.y, v.z);
      }
    }
    return mesh(parent, g, mat);
  }
  function tusk(z, y, size) {
    const profile = [
      [0.212, -0.058],
      [0.244, 0.022],
      [0.218, 0.06],
      [0.201, 0.138],
      [0.132, 0.32],
      [0.077, 0.51],
      [0.041, 0.668],
      [0.014, 0.79],
      [0.002, 0.825],
    ];
    const g = keep(
      new T.LatheGeometry(
        profile.map(([r, h]) => new T.Vector2(r * Math.min(1.09, size), h * size)),
        32,
      ),
    );
    const a = g.attributes.position,
      colors = [];
    for (let i = 0; i < a.count; i++) {
      const t = a.getY(i) / size;
      const shade = 0.25 + 1.18 * Math.sqrt(Math.max(0, t)) + 0.084 * sin(i * 0.69);
      colors.push(shade, shade * (0.87 + 0.13 * t), shade * (0.81 + 0.121 * t));
      a.setZ(i, a.getZ(i) + size * (0.515 * t * t - 0.545 * t));
    }
    g.computeVertexNormals();
    g.setAttribute('color', new T.Float32BufferAttribute(colors, 3));
    horn.vertexColors = true;
    mesh(head, g, horn, 0, y, z);
  }
  tusk(-1.036, -0.245, 0.99);
  tusk(-0.626, -0.007, 0.6);
  const lip = material(0x37302d);
  for (const s of [-1, 1]) {
    oval(head, muzzle, s * 0.372, -0.473, -1.207, 0.086, 0.068, 0.099).rotation.y = -s * 0.41;
    oval(head, lip, s * 0.398, -0.471, -1.224, 0.048, 0.049, 0.074).rotation.x = -0.24;
    strand(
      head,
      lip,
      [
        [0, -0.624, -1.331],
        [s * 0.246, -0.627, -1.323],
        [s * 0.368, -0.64, -1.262],
        [s * 0.406, -0.632, -1.079],
        [s * 0.381, -0.62, -0.935],
      ],
      0.012,
      0.48,
    );
    oval(head, folds, s * 0.401, -0.097, -0.466, 0.063, 0.093, 0.132);
    const eye = joint(head, s * 0.437, -0.099, -0.49);
    eyes.push(eye);
    oval(eye, black, 0, 0, 0, 0.035, 0.04, 0.061);
    oval(eye, eyeLight, s * 0.027, 0.013, -0.026, 0.009, 0.009, 0.009);
    strand(
      head,
      hide,
      [
        [s * 0.418, -0.118, -0.612],
        [s * 0.442, -0.056, -0.506],
        [s * 0.429, -0.061, -0.412],
        [s * 0.417, -0.066, -0.359],
      ],
      0.027,
      0.29,
    );
    const ear = joint(head, s * 0.328, 0.324, -0.25);
    ear.rotation.z = -s * 0.45;
    ear.scale.set(0.82, 0.94, 0.74);
    sculpt(
      ear,
      hide,
      [
        [-0.423, 0.015, 0.009, 0.008],
        [-0.381, 0.012, 0.072, 0.044],
        [-0.293, 0.028, 0.124, 0.081],
        [-0.171, 0.043, 0.108, 0.08],
        [-0.075, 0.021, 0.056, 0.053],
        [0.02, 0, 0.062, 0.054],
      ],
      true,
    );
    oval(ear, lip, 0, 0.27, -0.057, 0.073, 0.116, 0.027).rotation.x = -0.112;
    strand(
      ear,
      folds,
      [
        [s * 0.02, 0.124, -0.006],
        [s * 0.103, 0.24, -0.009],
        [s * 0.085, 0.353, -0.005],
        [0, 0.411, 0.003],
      ],
      0.016,
      0.24,
    );
    ears.push(ear);
  }
  for (let i = 0; i < hocks.length; i++) {
    const foot = hocks[i],
      rear = i % 2;
    for (let j = -1; j <= 1; j++) {
      const toe = oval(
        foot,
        nail,
        j * 0.114,
        -0.401,
        (rear ? -0.211 : -0.117) + Math.abs(j) * 0.042,
        0.079,
        0.077,
        0.065,
      );
      toe.rotation.set(-0.17, -0.51 * j, 0);
    }
  }
  const tail = joint(torso, 0, 1.51, 1.201);
  strand(
    tail,
    folds,
    [
      [0, 0, 0],
      [0, -0.145, 0.105],
      [0.01, -0.37, 0.122],
      [0.011, -0.658, 0.118],
      [-0.026, -0.826, 0.15],
    ],
    0.071,
    0.721,
  );
  for (let i = 0; i < 6; i++)
    strand(
      tail,
      lip,
      [
        [-0.011, -0.716, 0.123],
        [0.013 * cos(i * 3) - 0.022, -0.827, 0.15],
        [0.035 * sin(i) - 0.039, -0.911, 0.171],
        [-0.065 + 0.061 * cos(i), -0.987 + 0.033 * sin(i), 0.168 + 0.072 * sin(i)],
      ],
      0.017,
      0.968,
    );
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
  renderer.shadowMap.type = T.PCFShadowMap;
  sun.castShadow = true;
  Object.assign(sun.shadow.camera, { left: -8, right: 8, top: 8, bottom: -8, near: 0.5, far: 44 });
  sun.shadow.camera.updateProjectionMatrix();
  sun.shadow.bias = -0.0003;
  sun.shadow.normalBias = 0.025;
  scene.add(sun.target);
  const sky = keep(new T.SphereGeometry(132, 32, 24));
  const { light, track } = lighting(scene, sun, bounce, sky);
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
    light(['trail', 'canyon', 'snow'][index]);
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
  const bark = material(0x69412d, 0.9, 0.044);
  const leaves = keep(new T.MeshStandardMaterial({ vertexColors: true, side: T.DoubleSide, roughness: 0.74 }));
  const trunk = keep(new T.CylinderGeometry(0.035, 0.157, 3.96, 10));
  const pine = keep(evergreen());
  const snow = material(0xf7fbff, 0.69, 0.008);
  function tree(parent, x, y, z) {
    const tree = joint(parent, x, y, z);
    tree.name = 'evergreen';
    mesh(tree, trunk, bark, 0, 1.98, 0);
    mesh(tree, pine, leaves);
    if (terrain === 2) {
      for (let i = 0; i < 5; i++)
        oval(tree, snow, 0, 1.44 + i * 0.57, 0, 0.89 - i * 0.155, 0.18, 0.89 - i * 0.155);
    }
    tree.rotation.y = random() * PI;
    tree.scale.setScalar(0.85 + random() * 0.32);
  }
  const shade = document.createElement('canvas');
  shade.width = shade.height = 96;
  const context = shade.getContext('2d');
  const gradient = context.createRadialGradient(48, 48, 0, 48, 48, 48);
  gradient.addColorStop(0, '#150e0acc');
  gradient.addColorStop(0.62, '#150e0a61');
  gradient.addColorStop(1, '#150e0a00');
  context.fillStyle = gradient;
  context.fillRect(0, 0, 96, 96);
  const shadeMat = keep(
    new T.MeshBasicMaterial({
      map: keep(new T.CanvasTexture(shade)),
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
    }),
  );
  const plane = keep(new T.PlaneGeometry(1, 1));
  const contacts = legs.map((l) => {
    const blob = new T.Mesh(plane, shadeMat);
    blob.position.set(l.position.x, 0.019, l.position.z);
    blob.rotation.x = -PI / 2;
    blob.scale.set(0.73, 0.85, 1);
    hero.add(blob);
    return blob;
  });
  const bellyShadow = new T.Mesh(plane, shadeMat);
  bellyShadow.rotation.x = -PI / 2;
  bellyShadow.scale.set(1.96, 3.58, 1);
  bellyShadow.position.set(0, 0.014, -0.15);
  hero.add(bellyShadow);
  const body = joint(hero, 0, 0, 0);
  const fallback = joint(body, 0, 0, 0);
  for (const part of hero.children.slice())
    if (part !== body) (part === bellyShadow || contacts.includes(part) ? body : fallback).add(part);
  const bram = keep(dress(body, 'bram', rigBram, [fallback], environment));
  let pony, lyra;
  function ensureLyra() {
    if (pony) return;
    pony = unicorn({ hero, keep, mesh, joint, material, oval, black });
    lyra = keep(dress(pony.horse, 'lyra', rigLyra, [...pony.horse.children], environment));
    const hoofShade = bellyShadow.clone();
    hoofShade.scale.set(1.3, 2.85, 1);
    pony.horse.add(hoofShade);
  }
  const mouth = joint(head, 0, -0.608, -1.328);
  let stride = 0,
    run = 0,
    tuck = 0,
    charge = 0;

  return {
    overhead(on, indoors = false) {
      dome.visible = !indoors;
      peaks.visible = !on;
      scene.fog.density = on ? 0.001 : 0.026;
    },
    biome,
    light,
    environment,
    mouth: {
      getWorldPosition(target) {
        return (bram.rig?.mouth ?? mouth).getWorldPosition(target);
      },
    },
    tip: {
      getWorldPosition(target) {
        return (lyra.rig?.tip ?? pony.tip).getWorldPosition(target);
      },
    },
    hide() {
      if (pony) pony.horse.visible = false;
      body.visible = false;
    },
    flail(t) {
      const rig = pony?.horse.visible ? lyra.rig : bram.rig;
      if (rig) rig.animate(t, 0, 1, 0, false, 1 / 60, t);
      else if (pony?.horse.visible) pony.flail(t);
      else
        legs.forEach((leg, i) => {
          leg.rotation.x = 0.74 * sin(17 * t + i * 2.23);
        });
    },
    together() {
      ensureLyra();
      pony.horse.position.x = 2.35;
      pony.horse.visible = true;
      body.visible = true;
    },
    select(magic) {
      if (magic) ensureLyra();
      if (pony) {
        pony.horse.position.x = 0;
        pony.horse.visible = magic;
      }
      body.visible = !magic;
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
      if (body.visible) bram.rig?.animate(time, run, tuck, charge, fire, dt, 0);
      if (pony?.horse.visible && lyra.rig) lyra.rig.animate(time, run, tuck, charge, fire, dt, 0);
      else if (pony?.horse.visible) pony.animate(time, run, tuck, stride, blink);
      for (const m of grassMeshes) m.visible = Math.abs(m.position.z - hero.position.z) < 19;
      legs.forEach((leg, i) => {
        const phase = stride + (i === 0 || i === 3 ? 0 : PI) + (i % 2 ? 0.34 : 0);
        const swing = 0.425 * ground * sin(phase);
        const lift = Math.max(0, cos(phase));
        const bend = (i % 2 ? -0.41 : 0.486) * ground * lift + 0.41 * tuck;
        hocks[i].rotation.x = bend;
        leg.rotation.x = (i % 2 ? 0.46 : -0.53) * tuck + swing - 0.37 * bend;
        const ankle = leg.rotation.x + bend;
        const end = i % 2 ? 1 : -1;
        contacts[i].position.z = leg.position.z - 0.585 * sin(leg.rotation.x) - 0.485 * sin(ankle);
        shadeMat.opacity = air ? 0 : 0.75;
        const planted =
          0.585 * cos(leg.rotation.x) +
          end * 0.08 * sin(leg.rotation.x) +
          0.461 * cos(ankle) +
          0.135 * Math.abs(sin(ankle));
        leg.position.y = T.MathUtils.lerp(planted, 1.07, tuck) + 0.121 * ground * lift;
      });
      torso.position.y =
        -0.09 * charge + 0.043 * ground * sin(stride * 2) + 0.015 * (1 - run) * sin(time * 2.5);
      head.rotation.x = boost
        ? -0.17
        : fire
          ? 0.24
          : 0.09 * ground * sin(stride) + 0.055 * (1 - run) * sin(time * 1.9);
      head.rotation.y = 0.057 * (1 - run) * (fire ? 0 : sin(time * 1.2));
      tail.rotation.z = tickled
        ? 0.95 * sin(time * 32)
        : 0.195 * sin(time * 3.8) + 0.23 * Math.pow(Math.max(0, sin(time * 1.724)), 6);
      ears[0].rotation.x = 0.27 * sin(time * 4) - 0.38 * charge;
      ears[1].rotation.x = 0.24 * cos(time * 3) - 0.38 * charge;
      track(hero.position);
      dome.position.copy(hero.position);
    },
    dispose() {
      sun.shadow.dispose();
      for (const item of resources) item.dispose();
    },
  };
}
