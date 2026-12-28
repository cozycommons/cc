import * as T from 'three';

const { sin, cos, PI, abs, max, min, sqrt } = Math;
const smooth = T.MathUtils.smoothstep;

// Shape one continuous outer skin around the ribcage, crest, skull and muscle
// groups. The surface net only needs one vertex per cell crossed by the skin.
function coat() {
  const dx = 0.032,
    nx = 37,
    ny = 91,
    layer = nx * ny,
    nz = 115,
    size = nz * layer;
  const field = new Float32Array(size).fill(1);
  function mass(x, y, z, w, h, d, a = 0, blend = 0.05) {
    const c = cos(a),
      s = sin(a);
    const radius = min(w, h, d);
    const span = Math.ceil(((max(h, d) + blend) * 1.15) / dx);
    const left = max(0, Math.floor((x - w - blend) / dx + 18));
    const right = min(nx - 1, Math.ceil((x + w + blend) / dx + 18));
    const bottom = max(0, Math.round(y / dx) - span);
    const top = min(ny - 1, Math.round(y / dx) + span);
    for (
      let k = max(0, Math.round(z / dx + 71) - span);
      k <= min(nz - 1, Math.round(z / dx + 71) + span);
      k++
    ) {
      const Z = (k - 71) * dx - z;
      for (let j = bottom; j <= top; j++) {
        const Y = j * dx - y;
        const v = ((Y * c + Z * s) / h) ** 2 + ((Z * c - Y * s) / d) ** 2;
        for (let i = left; i <= right; i++) {
          const f = (sqrt((((i - 18) * dx - x) / w) ** 2 + v) - 1) * radius;
          const n = i + j * nx + k * layer,
            b = field[n];
          field[n] = min(b, f) - max(0, blend - abs(b - f)) ** 2 / (4 * blend);
        }
      }
    }
  }
  mass(0, 1.383, -0.134, 0.432, 0.46, 0.916, 0.09);
  mass(0, 1.487, 0.47, 0.352, 0.341, 0.551, 0.11, 0.115);
  mass(0, 1.445, -0.688, 0.352, 0.484, 0.379, -0.21, 0.105);
  mass(0, 1.68, -0.525, 0.233, 0.247, 0.337, -0.26, 0.065);
  mass(0, 1.91, -0.922, 0.283, 0.652, 0.337, -0.552, 0.116);
  mass(0, 2.187, -1.113, 0.212, 0.518, 0.253, -0.828, 0.09);
  mass(0, 2.417, -1.351, 0.184, 0.206, 0.284, 0.2, 0.072);
  mass(0, 2.228, -1.453, 0.188, 0.228, 0.219, 0.23, 0.034);
  mass(0, 2.137, -1.632, 0.152, 0.41, 0.165, 0.571, 0.049);
  mass(0, 1.891, -1.777, 0.151, 0.166, 0.166, -0.415, 0.034);
  mass(0, 1.784, -1.753, 0.116, 0.088, 0.125, 0, 0.022);
  for (const side of [-1, 1]) {
    const x = side * 0.22;
    mass(side * 0.148, 2.37, -1.533, 0.061, 0.063, 0.116, -0.57, 0.026);
    mass(side * 0.099, 1.927, -1.858, 0.073, 0.072, 0.075, 0, 0.023);
    // Gluteus, hamstrings, stifle, gaskin and the rear-facing hock.
    mass(side * 0.19, 1.472, 0.753, 0.252, 0.411, 0.417, 0.13, 0.078);
    mass(x, 1.255, 0.826, 0.185, 0.466, 0.26, -0.316, 0.067);
    mass(x, 1.189, 0.639, 0.178, 0.391, 0.226, 0.312, 0.065);
    mass(x, 0.861, 0.789, 0.103, 0.37, 0.138, -0.598, 0.045);
    mass(x, 0.665, 0.922, 0.074, 0.123, 0.104, -0.203, 0.035);
    // Scapula, elbow, extensor and knee.
    mass(x, 1.397, -0.671, 0.184, 0.449, 0.246, -0.375, 0.047);
    mass(x, 1.112, -0.648, 0.133, 0.258, 0.163, 0.26, 0.047);
    mass(x, 0.883, -0.703, 0.087, 0.326, 0.091, 0.22, 0.038);
    mass(x, 0.642, -0.75, 0.075, 0.098, 0.087, 0, 0.023);
    for (const z of [-0.75, 0.924]) {
      mass(x, 0.466, z, 0.051, 0.237, 0.064, 0, 0.027);
      mass(x, 0.44, z + 0.045, 0.04, 0.214, 0.034, 0, 0.013);
      mass(x, 0.266, z, 0.077, 0.092, 0.091, 0, 0.019);
      mass(x, 0.177, z - 0.049, 0.071, 0.127, 0.07, 0.562, 0.023);
    }
  }
  const offsets = [0, 1, nx, nx + 1, layer, layer + 1, layer + nx, layer + nx + 1],
    ids = new Uint32Array(size);
  const vertices = [],
    colors = [],
    uv = [],
    faces = [],
    bones = [],
    weights = [];
  function quad(n, u, v, reverse) {
    const a = ids[n],
      b = ids[n - u],
      c = ids[n - u - v],
      d = ids[n - v];
    if (reverse) faces.push(a, d, c, c, b, a);
    else faces.push(a, b, c, c, d, a);
  }
  for (let k = 0; k < nz - 1; k++)
    for (let j = 0; j < ny - 1; j++)
      for (let i = 0; i < nx - 1; i++) {
        const n = i + j * nx + k * layer;
        let mask = 0;
        for (let b = 0; b < 8; b++) if (field[n + offsets[b]] < 0) mask |= 1 << b;
        if (!mask || mask === 255) continue;
        let X = 0,
          Y = 0,
          Z = 0,
          count = 0;
        for (let a = 0; a < 7; a++)
          for (let bit = 1; bit <= 4; bit *= 2) {
            if (a & bit || !(((mask >> a) ^ (mask >> (a + bit))) & 1)) continue;
            const va = field[n + offsets[a]],
              vb = field[n + offsets[a + bit]],
              mix = va / (va - vb);
            X += (a & 1) + (bit === 1 ? mix : 0);
            Y += ((a >> 1) & 1) + (bit === 2 ? mix : 0);
            Z += (a >> 2) + (bit === 4 ? mix : 0);
            count++;
          }
        const x = (i + X / count - 18) * dx,
          y = (j + Y / count) * dx,
          z = (k + Z / count - 71) * dx;
        ids[n] = vertices.length / 3;
        vertices.push(x, y, z);
        const outside = !(mask & 1);
        if (((mask >> 1) ^ mask) & 1) quad(n, nx, layer, outside);
        if (((mask >> 2) ^ mask) & 1) quad(n, layer, 1, outside);
        if (((mask >> 4) ^ mask) & 1) quad(n, 1, nx, outside);
        const muzzle = smooth(-z, 1.68, 1.87);
        const shade =
          0.949 -
          0.3 * (1 - smooth(y, 0.58, 1.56)) -
          0.49 * muzzle -
          0.16 * (1 - smooth(y, 0.96, 1.24)) * (1 - smooth(abs(z), 0.28, 0.71));
        const mottle =
          0.086 * sin(x * 58 + sin(y * 43)) * sin(y * 58 + cos(z * 63)) * cos(z * 46) +
          0.047 * cos(17 * y + sin(23 * z) + x * 36);
        colors.push(shade + mottle - 0.04, shade + mottle - 0.017, shade + mottle + 0.027);
        uv.push((z + 0.51 * x) * 1.1, y - 0.24 * x);
        const head = smooth(y * 0.51 - z, 2.28, 2.65) * smooth(-z, 0.94, 1.37);
        const upper = (1 - smooth(y, 1.02, 1.69)) * smooth(abs(z), 0.33, 0.62) * smooth(abs(x), 0.028, 0.155);
        const lower = 1 - smooth(y, 0.53, 0.765);
        const leg = 2 + (z > 0 ? 2 : 0) + (x > 0 ? 4 : 0);
        bones.push(0, 1, leg, leg + 1);
        weights.push(1 - upper - head, head, upper * (1 - lower), upper * lower);
      }
  const shape = new T.BufferGeometry();
  for (const [name, data, len] of [
    ['position', vertices, 3],
    ['color', colors, 3],
    ['uv', uv, 2],
    ['skinWeight', weights, 4],
  ])
    shape.setAttribute(name, new T.Float32BufferAttribute(data, len));
  shape.setAttribute('skinIndex', new T.Uint16BufferAttribute(bones, 4));
  shape.setIndex(faces);
  shape.computeVertexNormals();
  return shape;
}

export function unicorn({ hero, keep, mesh, joint, material, oval, black }) {
  const horse = joint(hero, 0, 0, 0),
    body = joint(horse, 0, 0, 0);
  const bones = [];
  function bone(parent, x, y, z) {
    const b = new T.Bone();
    parent.add(b);
    b.position.set(x, y, z);
    bones.push(b);
    return b;
  }
  const spine = bone(body, 0, 0, 0),
    face = bone(spine, 0, 2.41, -1.334);
  const pearl = material(0xfffbfe, 0.74, 0.0018);
  pearl.vertexColors = true;
  const grey = material(0x8f899a, 0.69, 0.002);
  const white = material(0xeee9fa, 0.71, 0.002);
  const ebony = material(0x3c3540, 0.43, 0.001);
  const hoof = keep(new T.CylinderGeometry(0.085, 0.11, 0.128, 14));
  const legs = [],
    ears = [],
    eyes = [];
  const gold = keep(
    new T.MeshStandardMaterial({
      color: 0xffda86,
      metalness: 0.45,
      roughness: 0.31,
      emissive: 0x603005,
    }),
  );
  const gleam = keep(new T.MeshBasicMaterial({ color: 0xfff6e3 }));
  for (const side of [-1, 1]) {
    const ear = joint(face, side * 0.117, 0.133, 0.001);
    ears.push(ear);
    const shell = keep(new T.ConeGeometry(0.067, 0.245, 12, 6));
    const p = shell.attributes.position;
    for (let i = 0; i < p.count; i++) {
      const t = p.getY(i) / 0.245 + 0.5;
      p.setXYZ(i, p.getX(i) * (1 + t * 1.95), p.getY(i), p.getZ(i) * (1 + t) * 0.74 - 0.044 * t * t);
    }
    shell.computeVertexNormals();
    mesh(ear, shell, white, 0, 0.11, 0);
    oval(ear, grey, 0, 0.094, -0.047, 0.037, 0.093, 0.016).rotation.x = -0.14;
    const eye = joint(face, side * 0.185, -0.087, -0.221);
    eyes.push(eye);
    eye.rotation.y = side * 0.39;
    oval(eye, grey, 0, 0, 0, 0.019, 0.046, 0.066);
    oval(eye, black, side * 0.009, 0, -0.006, 0.025, 0.033, 0.05);
    oval(eye, gleam, side * 0.031, 0.012, -0.017, 0.006, 0.008, 0.009);
    oval(face, black, side * 0.129, -0.483, -0.555, 0.016, 0.029, 0.041).rotation.x = 0.54;
    oval(face, ebony, side * 0.076, -0.617, -0.475, 0.056, 0.008, 0.095).rotation.x = -0.04;
    for (const rear of [false, true]) {
      const z = rear ? 0.924 : -0.75;
      const leg = bone(spine, side * 0.22, 1.383, rear ? 0.728 : -0.668);
      const knee = bone(leg, 0, 0.649 - leg.position.y, z - leg.position.z);
      const foot = joint(knee, 0, -0.58, -0.089);
      mesh(foot, hoof, ebony).scale.z = 1.24;
      oval(foot, grey, 0, 0.058, -0.005, 0.09, 0.026, 0.11);
      legs.push({ leg, knee, foot, rear });
    }
  }
  const skin = new T.SkinnedMesh(keep(coat()), pearl);
  body.add(skin);
  body.updateWorldMatrix(true, true);
  skin.bind(keep(new T.Skeleton(bones)));
  skin.castShadow = skin.receiveShadow = true;
  skin.frustumCulled = false;
  const spike = joint(face, 0, 0.115, -0.16);
  spike.rotation.x = -0.52;
  mesh(spike, keep(new T.ConeGeometry(0.085, 0.837, 20)), gold, 0, 0.418, 0);
  const spiral = [];
  for (let i = 0; i < 92; i++) {
    const t = i / 91,
      r = 0.083 * (1 - t);
    spiral.push(new T.Vector3(r * cos(t * 38), t * 0.79, r * sin(t * 38)));
  }
  mesh(spike, keep(new T.TubeGeometry(new T.CatmullRomCurve3(spiral), 100, 0.009, 5)), gleam);
  const tip = joint(spike, 0, 0.848, 0);
  // Flattened tapered fibres share a draw call per plume. Long wavy locks
  // carry the silhouette, fine guard hairs break up the edges.
  let seed = 3782;
  const random = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  const silk = keep(
    new T.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.47,
      side: T.DoubleSide,
    }),
  );
  const tail = joint(spine, 0, 1.685, 1.027);
  const mane = joint(spine, 0, 2.51, -1.19);
  function plume(parent, num, kind) {
    const vertices = [],
      colors = [],
      indices = [];
    for (let i = 0; i < num; i++) {
      const fine = i >= num * 0.59;
      const a = random() * PI * 2,
        r = sqrt(random()),
        u = sin(a) * r,
        v = cos(a) * r;
      const t = random(),
        length = 0.78 + 0.24 * random();
      const start = new T.Color(0x665a78).lerp(new T.Color(0xc9bded), random() * 0.77 + 0.12);
      const end = new T.Color([0x9295da, 0xbbaceb, 0xbad9e9, 0xffead4, 0xe2c3e0][i % 5]);
      const shade = 0.74 + random() * 0.47;
      const n = kind === 2 ? 8 : 17;
      const radius = (fine ? 0.0055 : 0.031) * (0.63 + 0.55 * random()) * (kind === 2 ? 0.52 : 1);
      for (let j = 0; j <= n; j++) {
        const f = j / n,
          l = f * length;
        let x, y, z;
        if (kind === 0) {
          x = u * (0.106 + 0.156 * l) + 0.058 * sin(10 * l + u * 1.3) * l + 0.109 * l * l;
          y = 0.012 - 1.39 * l * (1 - Math.exp(-5 * l)) + 0.063 * v;
          z = 0.32 * (1 - Math.exp(-10 * l)) + 0.224 * l + 0.151 * v * l + 0.033 * sin(l * 13 + v) + 0.015;
        } else if (kind === 1) {
          const sign = i % 6 === 0 ? -1 : 1;
          x = sign * ((0.266 + t * 0.086) * sin(l * 2.28) + 0.049 * u + 0.111 * l * l);
          y = 0.077 - 0.3 * t - 0.446 * t * t + 0.072 * sin(l * 4) - 0.549 * l * l + 0.043 * v;
          z = 0.59 * t + 0.04 * v + 0.051 * sin(6 * l + t * 5) * l + 0.26 * l;
        } else {
          x = 0.091 * u + 0.061 * sin(5 * l + v) * l + 0.065;
          y = 0.167 + 0.061 * sin(4 * l) - 0.365 * l * l + 0.05 * v;
          z = -0.037 - 0.334 * l + 0.051 * v;
        }
        const rad = radius * (1.12 - 0.76 * f * f - 0.35 * f ** 8);
        const c = start
          .clone()
          .lerp(end, 0.22 + 0.76 * f)
          .multiplyScalar(shade);
        const base = vertices.length / 3;
        for (let k = 0; k < 4; k++) {
          const b = (k * PI) / 2 + a * 0.42;
          vertices.push(x + cos(b) * rad, y + sin(b) * rad * (1 - f) * 0.71, z + sin(b) * rad * 0.68);
          colors.push(c.r, c.g, c.b);
          if (j) {
            const q = base + k,
              p = base + ((k + 1) % 4);
            indices.push(q - 4, p - 4, q, q, p - 4, p);
          }
        }
      }
    }
    const g = keep(new T.BufferGeometry());
    g.setAttribute('position', new T.Float32BufferAttribute(vertices, 3));
    g.setAttribute('color', new T.Float32BufferAttribute(colors, 3));
    g.setIndex(indices);
    g.computeVertexNormals();
    mesh(parent, g, silk);
  }
  plume(tail, 118, 0);
  plume(mane, 140, 1);
  plume(face, 23, 2);
  return {
    horse,
    tip,
    flail(time) {
      legs.forEach(({ leg, knee, rear }, i) => {
        leg.rotation.x = 0.79 * sin(time * 17 + i * 2.41);
        knee.rotation.x = (rear ? 1 : -1) * (0.52 + 0.53 * cos(time * 17 + i * 2.41));
      });
    },
    animate(time, run, tuck, pace, blink) {
      const ground = run * (1 - tuck);
      for (const eye of eyes) eye.scale.y = blink;
      ears.forEach((ear, i) => {
        ear.rotation.z = (i ? -1 : 1) * (0.21 + 0.08 * sin(3 * time + 2 * i));
        ear.rotation.x = 0.18 * run - 0.07 + 0.09 * cos(3 * time + i);
      });
      body.position.y = 0.053 * ground * cos(pace * 2) + 0.005 * (1 - run) * sin(time * 2.6);
      spine.rotation.z = 0.018 * ground * sin(pace);
      face.rotation.x = 0.078 * ground * cos(pace * 2 - 0.5) + 0.029 * (1 - run) * sin(time * 1.7);
      legs.forEach(({ leg, knee, foot, rear }, i) => {
        const phase = pace + (i === 1 || i === 2 ? 0 : PI);
        const lift = max(0, cos(phase));
        const swing = 0.492 * ground * sin(phase);
        const bend = ground * lift ** 1.3;
        leg.rotation.x = swing + (rear ? -0.35 : 0.5) * bend + (rear ? -0.57 : 0.93) * tuck;
        knee.rotation.x = (rear ? 0.87 : -1.16) * bend + (rear ? 0.39 : -1.53) * tuck;
        foot.rotation.x = -(leg.rotation.x + knee.rotation.x) * (0.85 - 0.61 * lift * run);
        const extension =
          -knee.position.y * cos(leg.rotation.x) +
          knee.position.z * sin(leg.rotation.x) +
          0.58 * cos(leg.rotation.x + knee.rotation.x) -
          0.089 * sin(leg.rotation.x + knee.rotation.x);
        leg.position.y =
          1.383 + (extension + 0.069 - 1.383 - body.position.y) * ground * (1 - lift) + bend * 0.112;
      });
      tail.rotation.x = -0.341 * run - 0.09 * ground * sin(pace) - 0.057 * cos(2 * time);
      tail.rotation.z = 0.17 * sin(time * 2.4) + 0.19 * ground * sin(pace * 0.5);
      tail.rotation.y = 0.19 * sin(time * 3.8);
      mane.rotation.x = -0.049 * run + 0.04 * ground * sin(pace);
      mane.rotation.z = 0.085 * ground * cos(pace) + 0.026 * sin(time * 3);
    },
  };
}
