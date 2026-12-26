import * as T from 'three';

const { PI, sin, cos } = Math;

function workshop(scene) {
  const assets = new Set();
  function keep(resource) {
    assets.add(resource);
    return resource;
  }
  function group(parent, x = 0, y = 0, z = 0) {
    const g = new T.Group();
    parent.add(g);
    g.position.set(x, y, z);
    return g;
  }
  const root = group(scene);
  const cube = keep(new T.BoxGeometry());
  const orb = keep(new T.SphereGeometry(1, 14, 10));
  const cylinder = keep(new T.CylinderGeometry(1, 1, 1, 12));
  const cone = keep(new T.ConeGeometry(1, 1, 12));
  const shade = keep(new T.MeshLambertMaterial());
  const lit = keep(new T.MeshBasicMaterial());
  // Every static set is batched by geometry and surface, including the two costumes.
  const sets = new Map();
  const matrix = new T.Matrix4(),
    p = new T.Vector3(),
    scale = new T.Vector3(),
    q = new T.Quaternion(),
    e = new T.Euler();
  function part(parent, geo, color, x, y, z, w, h, d, rx = 0, ry = 0, rz = 0, mat = shade) {
    if (!sets.has(parent)) sets.set(parent, new Map());
    const list = sets.get(parent),
      key = geo.id + '-' + mat.id;
    if (!list.has(key)) list.set(key, { geo, mat, items: [] });
    q.setFromEuler(e.set(rx, ry, rz));
    matrix.compose(p.set(x, y, z), q, scale.set(w, h, d));
    list.get(key).items.push([matrix.clone(), color]);
  }
  function batch() {
    for (const [parent, list] of sets)
      for (const { geo, mat, items } of list.values()) {
        const inst = keep(new T.InstancedMesh(geo, mat, items.length));
        items.forEach(([m, c], i) => {
          inst.setMatrixAt(i, m);
          inst.setColorAt(i, new T.Color(c));
        });
        parent.add(inst);
      }
    sets.clear();
  }
  function mesh(parent, geo, mat, x, y, z) {
    const m = new T.Mesh(geo, mat);
    parent.add(m);
    m.position.set(x, y, z);
    return m;
  }
  function light(parent, color, power, range, x, y, z) {
    const l = new T.PointLight(color, power, range);
    l.position.set(x, y, z);
    parent.add(l);
    return l;
  }
  const box = (...args) => part(root, cube, ...args);
  const glow = (parent, geo, color, x, y, z, w, h, d) =>
    part(parent, geo, color, x, y, z, w, h, d, 0, 0, 0, lit);
  let seed = 731;
  const rand = () => (seed = (1664525 * seed + 1013904223) >>> 0) / 4294967296;
  return {
    assets,
    keep,
    group,
    root,
    cube,
    orb,
    cone,
    cylinder,
    part,
    batch,
    mesh,
    light,
    box,
    glow,
    rand,
    matrix,
    lit,
  };
}

export function manor(scene) {
  const {
    assets,
    keep,
    group,
    root,
    cube,
    orb,
    cone,
    cylinder,
    part,
    batch,
    mesh,
    light,
    box,
    glow,
    rand,
    matrix,
    lit,
  } = workshop(scene);
  const night = keep(new T.SphereGeometry(102, 32, 22));
  const skyColors = [];
  for (let i = 0; i < night.attributes.position.count; i++) {
    const y = night.attributes.position.getY(i);
    const c = new T.Color(0x63567b).lerp(new T.Color(0x090f31), T.MathUtils.smoothstep(y, -12, 41));
    skyColors.push(c.r, c.g, c.b);
  }
  night.setAttribute('color', new T.Float32BufferAttribute(skyColors, 3));
  mesh(
    root,
    night,
    keep(
      new T.MeshBasicMaterial({
        vertexColors: true,
        fog: false,
        side: T.BackSide,
      }),
    ),
    0,
    0,
    0,
  );
  const starlight = keep(new T.MeshBasicMaterial({ color: 0xfffadc, fog: false }));
  mesh(root, orb, starlight, -49, 29, -53).scale.setScalar(5.2);
  const stars = [];
  for (let i = 0; i < 980; i++) {
    const a = rand() * 2 * PI,
      b = rand() * 1.46;
    stars.push(82 * cos(a) * cos(b), 82 * sin(b), 82 * sin(a) * cos(b));
  }
  const sky = keep(new T.BufferGeometry());
  sky.setAttribute('position', new T.Float32BufferAttribute(stars, 3));
  root.add(new T.Points(sky, keep(new T.PointsMaterial({ size: 0.16, color: 0xd8ecff, fog: false }))));
  const moon = new T.DirectionalLight(0xa4c5ff, 1.15);
  moon.position.set(-10, 18, -13);
  root.add(moon);
  root.add(new T.HemisphereLight(0x8497e5, 0x462a3e, 0.85));
  const stone = 0x394056,
    trim = 0x65738b,
    slate = 0x202036,
    beam = 0x281f31,
    brass = 0xce9448;
  box(0x193b37, 0, -0.27, 0, 145, 0.54, 145);
  for (let j = 0; j < 18; j++) {
    box(j % 2 ? 0x525269 : 0x48455d, 0, 0.016, -5.3 + j * 1.22, 4.25, 0.038, 1.18);
    for (const s of [-1, 1]) {
      box(trim, s * 2.24, 0.063, -5.3 + j * 1.22, 0.2, 0.14, 1.19);
      const x = s * (3.6 + rand() * 2);
      if (s < 0) continue;
      part(root, orb, j % 3 ? 0x142f34 : 0x234038, x, 0.21, -5 + j * 1.37, 1.17, 0.47 + rand() * 0.31, 1);
    }
  }
  for (let i = 0; i < 66; i++) {
    const a = rand() * PI * 2,
      r = 20 + rand() * 36;
    const x = r * cos(a),
      z = r * sin(a),
      h = 5 + rand() * 16;
    if (z > 0 && x > -25 && x < 14) continue;
    part(root, cylinder, beam, x, h * 0.29, z, 0.37, h * 0.58, 0.37);
    for (let k = 0; k < 3; k++)
      part(root, cone, 0x112632, x, h * (0.42 + 0.22 * k), z, 3.5 - k * 0.81, h * 0.6, 3.5 - k * 0.81);
  }
  // Slate towers, gold panes, stone string courses and steep central gable.
  function windowAt(x, y, z, w, h) {
    box(beam, x, y, z, w + 0.3, h + 0.36, 0.25);
    glow(root, cube, rand() < 0.18 ? 0x526086 : 0xffbf68, x, y, z + 0.14, w, h, 0.06);
    box(beam, x, y, z + 0.2, 0.091, h, 0.08);
    for (const dy of [-0.18, 0.22]) box(beam, x, y + h * dy, z + 0.2, w, 0.072, 0.09);
    box(trim, x, y - h * 0.5 - 0.14, z + 0.1, w + 0.62, 0.18, 0.54);
    for (const s of [-1, 1])
      box(trim, x + s * w * 0.31, y + h * 0.5 + 0.22, z + 0.06, w * 0.78, 0.16, 0.32, 0, 0, -s * 0.46);
  }
  // Leave the entry tunnel clear for the locomotive.
  const doors = group(root),
    wreck = group(root);
  wreck.visible = false;
  const door = (...args) => part(doors, cube, ...args);
  for (const side of [-1, 1]) {
    box(stone, side * 6.95, 5.27, -12, 9.1, 10.54, 10);
    box(trim, side * 7.075, 0.44, -12, 9.35, 0.28, 10.45);
    box(0x454057, side * 2.725, 2.41, -7.92, 0.65, 4.82, 3.47);
    door(0x454057, side * 2.1, 2.41, -7.92, 0.6, 4.82, 3.47);
    for (let i = 0; i < 8; i++) {
      const x = side * (1.83 + 0.13 * sin(i * 4));
      part(wreck, cube, trim, x, 0.31 + i * 0.56, -5.96, 0.48, 0.52, 0.57, 0, 0, side * 0.27);
      part(
        wreck,
        cube,
        0x834429,
        side * (2 + i * 0.17),
        0.18,
        -4.8 + i * 0.46,
        0.25,
        0.2,
        1.65,
        0.07,
        i * 1.37,
      );
      part(
        wreck,
        cube,
        stone,
        side * (2.26 + 0.61 * cos(i)),
        0.14,
        -4.18 + i * 0.57,
        0.48,
        0.31,
        0.53,
        i * 0.23,
        i * 0.94,
      );
    }
    part(wreck, cube, 0x70352e, side * 2.38, 1.24, -5.45, 0.92, 2.86, 0.24, 0.31, side * 0.3, -side * 0.38);
    for (let i = 0; i < 5; i++)
      part(
        wreck,
        cone,
        0xdda564,
        side * (2.1 + i * 0.12),
        2.67,
        -5.83,
        0.14,
        0.55 + 0.36 * sin(i),
        0.1,
        0.31,
        0,
        side * 0.33,
      );
  }
  box(stone, 0, 7.68, -12, 4.8, 5.72, 10);
  box(0x27182b, 0, 2.41, -15.9, 4.8, 4.82, 0.25);
  box(0x66362b, 0, 0.03, -11, 4.8, 0.06, 10);
  for (const y of [8.4, 10.44]) box(trim, 0, y, -12, 23.5, 0.28, 10.45);
  box(slate, 0, 11.28, -9.25, 24, 0.44, 7.4, -0.61);
  box(slate, 0, 11.28, -14.78, 24, 0.44, 7.4, 0.61);
  for (const side of [-1, 1]) {
    for (const x of [3.85, 6.29, 10])
      for (const y of [2.54, 6.44, 9.4]) windowAt(side * x, y, -6.91, 1.18, y === 9.4 ? 1.22 : 2.21);
    const x = side * 9.07;
    part(root, cylinder, stone, x, 6, -7.8, 2.53, 12, 2.53);
    for (const y of [0.52, 4.4, 8.45, 11.89]) part(root, cylinder, trim, x, y, -7.8, 2.68, 0.29, 2.68);
    part(root, cone, slate, x, 15.35, -7.8, 3.04, 6.84, 3.04);
    part(root, cylinder, brass, x, 18.73, -7.8, 0.071, 1.72, 0.071);
    part(root, orb, brass, x, 19.6, -7.8, 0.21, 0.21, 0.21);
    for (const y of [2.55, 6.48, 10.1]) windowAt(x, y, -5.27, 1.43, 2.09);
    box(0x522f37, side * 5.21, 13.5, -13.4, 1.14, 4, 1.52);
    box(trim, side * 5.21, 15.52, -13.4, 1.45, 0.35, 1.85);
  }
  box(0x454057, 0, 7.23, -7.92, 6.1, 4.82, 3.47);
  for (let j = 0; j < 36; j++) box(stone, 0, 9.64 + 0.13 * j, -7.92, 6.12 * (1 - j / 36), 0.14, 3.46);
  for (const s of [-1, 1]) {
    box(slate, s * 1.65, 11.79, -7.92, 0.47, 6.65, 5.42, 0, 0, s * 0.98 * 0.594);
    box(trim, s * 1.65, 11.79, -5.19, 0.21, 6.71, 0.29, 0, 0, s * 0.98 * 0.594);
    box(trim, s * 2.82, 4.62, -6, 0.27, 9.28, 0.55);
    windowAt(s * 1.05, 7.18, -6.07, 1.27, 2.32);
  }
  const clock = keep(new T.CylinderGeometry(1, 1, 1, 40));
  part(root, clock, brass, 0, 10.45, -6.14, 1.31, 0.21, 1.31, PI / 2);
  part(root, clock, 0xffda8a, 0, 10.45, -6, 1.11, 0.08, 1.11, PI / 2, 0, 0, lit);
  for (let i = 0; i < 12; i++)
    box(
      beam,
      0.95 * sin((i * PI) / 6),
      10.45 + 0.95 * cos((i * PI) / 6),
      -5.92,
      0.085,
      0.18,
      0.05,
      0,
      0,
      (-i * PI) / 6,
    );
  box(beam, 0.17, 10.67, -5.9, 0.095, 0.66, 0.09, 0, 0, -0.68);
  box(beam, -0.13, 10.84, -5.88, 0.08, 0.88, 0.076, 0, 0, 0.31);
  // Pointed entrance with inset double doors.
  door(0x454057, 0, 4.35, -7.92, 3.62, 0.94, 3.47);
  door(beam, 0, 1.89, -6.02, 3.65, 3.78, 0.34);
  for (let i = 0; i < 16; i++) door(beam, 0, 3.78 + i * 0.096, -6.02, 3.65 * (1 - i / 16), 0.12, 0.34);
  for (const s of [-1, 1]) {
    door(0x693528, s * 0.766, 1.8, -5.82, 1.49, 3.58, 0.17);
    for (const y of [0.88, 2.6]) door(0x422530, s * 0.766, y, -5.711, 1.19, 1.31, 0.09);
    for (let i = 0; i < 7; i++) door(trim, s * 1.86, 0.28 + i * 0.536, -5.83, 0.43, 0.51, 0.64);
    door(trim, s * 0.932, 4.43, -5.84, 2.76, 0.32, 0.6, 0, 0, -s * 0.706);
    part(doors, orb, brass, s * 0.26, 1.76, -5.55, 0.122, 0.122, 0.122);
    part(root, cylinder, beam, s * 2.46, 2.73, -5.74, 0.29, 0.76, 0.29);
    glow(root, cylinder, 0xffc66b, s * 2.46, 2.73, -5.45, 0.226, 0.58, 0.226);
    part(root, cone, brass, s * 2.46, 3.19, -5.45, 0.39, 0.35, 0.39);
  }
  const hearth = light(root, 0xff9641, 18, 11, 0, 3.45, -4.24);
  const woman = group(root, 1, 0, -3),
    body = group(woman),
    head = group(body, 0, 1.976, 0);
  const friendly = group(body),
    witch = group(body),
    hat = group(head);
  const skin = 0xb97154,
    hair = 0x4b2025,
    plum = 0x461952;
  const shoulders = [];
  const skirt = keep(new T.CylinderGeometry(0.29, 0.61, 1.18, 24));
  const tunic = keep(new T.CylinderGeometry(0.366, 0.273, 0.57, 18));
  for (const [dress, color] of [
    [friendly, 0x568bb6],
    [witch, plum],
  ]) {
    part(dress, skirt, color, 0, 0.65, 0, 1, 1, 0.83);
    part(dress, tunic, color, 0, 1.41, 0, 1, 1, 0.72);
    part(dress, cylinder, brass, 0, 1.16, 0, 0.311, 0.078, 0.231);
    for (const s of [-1, 1]) {
      const shoulder = group(dress, s * 0.32, 1.63, 0),
        elbow = group(shoulder, s * 0.15, -0.41, 0.03);
      part(shoulder, orb, color, s * 0.075, -0.19, 0, 0.167, 0.28, 0.157, 0, 0, s * 0.36);
      part(elbow, orb, color, s * 0.023, -0.12, 0.14, 0.114, 0.126, 0.24, 0.72);
      part(elbow, orb, skin, s * 0.05, -0.21, 0.31, 0.112, 0.137, 0.096);
      if (dress === friendly) shoulders.push({ shoulder, elbow });
    }
  }
  part(friendly, orb, 0xffe2ba, 0, 0.677, 0.328, 0.383, 0.544, 0.137, -0.261);
  part(friendly, orb, 0xffedcd, 0, 1.62, 0.21, 0.31, 0.112, 0.071);
  part(body, cylinder, skin, 0, 1.736, 0, 0.143, 0.28, 0.14);
  part(head, orb, skin, 0, 0, 0, 0.299, 0.356, 0.275);
  part(head, orb, hair, 0, 0.11, -0.088, 0.349, 0.322, 0.316);
  part(head, orb, hair, 0, 0.285, -0.29, 0.236, 0.25, 0.204);
  part(head, orb, hair, -0.091, 0.244, 0.178, 0.242, 0.083, 0.091, 0, 0, 0.34);
  part(head, orb, skin, 0, -0.035, 0.262, 0.052, 0.063, 0.071);
  for (const s of [-1, 1]) {
    part(head, orb, hair, s * 0.292, 0.02, -0.01, 0.073, 0.205, 0.136);
    part(head, orb, brass, s * 0.299, -0.13, 0.049, 0.03, 0.052, 0.031);
    part(head, orb, 0x221428, s * 0.118, 0.031, 0.248, 0.034, 0.05, 0.032);
    glow(head, orb, 0xfffaf0, s * 0.124, 0.046, 0.277, 0.009, 0.011, 0.011);
    part(head, cube, hair, s * 0.119, 0.109, 0.244, 0.109, 0.019, 0.035, 0, 0, -s * 0.19);
    part(head, cube, 0x893649, s * 0.043, -0.135, 0.259, 0.094, 0.024, 0.025, 0, 0, s * 0.28);
    glow(hat, orb, 0x9bff87, s * 0.118, 0.034, 0.276, 0.03, 0.039, 0.018);
    part(hat, cube, 0x28152d, s * 0.123, 0.089, 0.276, 0.155, 0.033, 0.039, 0, 0, s * 0.44);
  }
  const bent = keep(new T.ConeGeometry(0.457, 1.18, 24, 12));
  const points = bent.attributes.position;
  for (let i = 0; i < points.count; i++)
    points.setX(i, points.getX(i) - 0.47 * ((points.getY(i) + 0.59) / 1.18) ** 3);
  bent.computeVertexNormals();
  part(hat, cylinder, 0x231633, 0, 0.303, 0, 0.721, 0.08, 0.643, 0, 0, -0.09);
  part(hat, bent, 0x29153f, 0, 0.911, 0, 1, 1, 1);
  part(hat, cylinder, 0x932e66, 0, 0.449, 0, 0.436, 0.17, 0.431);
  part(hat, cube, brass, 0, 0.459, 0.436, 0.144, 0.144, 0.053, 0, 0, 0.785);
  part(witch, cylinder, 0x562f26, 0.533, 1.19, 0.35, 0.048, 2.38, 0.048);
  part(witch, cone, brass, 0.533, 2.39, 0.35, 0.184, 0.252, 0.184, PI);
  glow(witch, orb, 0x96ff8a, 0.533, 2.617, 0.35, 0.152, 0.213, 0.152);
  light(friendly, 0xffdcba, 8, 5, -1.12, 2.65, 1.57);
  const spell = light(witch, 0x64ff88, 3.5, 4, 0.53, 2.62, 0.42);
  witch.visible = hat.visible = false;
  const pot = group(root, 0, 0, -1);
  pot.visible = false;
  const iron = keep(
    new T.MeshStandardMaterial({
      color: 0x202336,
      roughness: 0.44,
      metalness: 0.38,
      side: T.DoubleSide,
    }),
  );
  const profile = [
    [0, 0.09],
    [1.88, 0.09],
    [2.4, 0.26],
    [2.89, 0.77],
    [3.17, 1.5],
    [3.11, 1.92],
    [2.89, 2.36],
    [3, 2.48],
    [2.84, 2.5],
    [2.66, 2.24],
    [2.65, 1.5],
  ];
  mesh(
    pot,
    keep(
      new T.LatheGeometry(
        profile.map((v) => new T.Vector2(...v)),
        56,
      ),
    ),
    iron,
    0,
    0,
    0,
  );
  const rim = keep(new T.TorusGeometry(2.93, 0.112, 9, 56));
  mesh(pot, rim, iron, 0, 2.446, 0).rotation.x = PI / 2;
  const handle = keep(new T.TorusGeometry(0.51, 0.096, 9, 24));
  for (const s of [-1, 1]) mesh(pot, handle, iron, s * 3.21, 1.92, 0);
  for (let i = 0; i < 22; i++)
    part(pot, orb, brass, 3.152 * sin(i * 0.2856), 1.72, 3.152 * cos(i * 0.2856), 0.073, 0.073, 0.073);
  const broth = keep(new T.MeshBasicMaterial({ color: 0x4ae69a }));
  mesh(pot, keep(new T.CylinderGeometry(2.768, 2.65, 0.2, 52)), broth, 0, 2.13, 0);
  const boil = light(pot, 0x5aff97, 27, 8, 0, 3.18, 0);
  const bubble = keep(
    new T.InstancedMesh(
      orb,
      keep(
        new T.MeshPhongMaterial({
          color: 0x78ffc2,
          emissive: 0x247f55,
          shininess: 95,
        }),
      ),
      48,
    ),
  );
  pot.add(bubble);
  bubble.frustumCulled = false;
  batch();
  function damage() {
    doors.visible = false;
    wreck.visible = true;
  }
  function push(t) {
    const reach = friendly.visible ? T.MathUtils.smoothstep(t, 0, 1) : 0;
    body.rotation.x = 0.16 * reach;
    for (const { shoulder, elbow } of shoulders) {
      shoulder.rotation.x = -1.31 * reach;
      elbow.rotation.x = 0.85 * reach;
    }
  }
  function transform() {
    push(0);
    friendly.visible = false;
    hat.visible = witch.visible = true;
  }
  function animate(t) {
    head.rotation.y = 0.095 * sin(t * 1.5);
    head.rotation.x = 0.046 * cos(t * 2.15);
    body.position.y = 0.012 * sin(2.7 * t);
    hearth.intensity = 18 + 1.4 * sin(t * 7.61) + sin(11 * t);
    if (witch.visible) spell.intensity = 3.6 + 0.77 * sin(t * 4);
    if (!pot.visible) return;
    boil.intensity = 27 + 6 * sin(t * 6.71) + 3 * sin(t * 8);
    for (let i = 0; i < 48; i++) {
      const a = i * 2.4,
        r = 2.49 * Math.sqrt((i + 0.5) / 48);
      const f = (t * (0.61 + (i % 7) * 0.114) + i * 0.37) % 1;
      const size = (0.078 + (i % 4) * 0.038) * sin(f * PI);
      matrix
        .makeScale(size, size, size)
        .setPosition(r * sin(a) + 0.08 * sin(t * 3 + i), 2.15 + f * f * (i % 3 ? 1.31 : 2.39), r * cos(a));
      bubble.setMatrixAt(i, matrix);
    }
    bubble.instanceMatrix.needsUpdate = true;
  }
  return {
    woman,
    pot,
    transform,
    damage,
    push,
    animate,
    dispose() {
      root.removeFromParent();
      woman.removeFromParent();
      pot.removeFromParent();
      for (const resource of assets) resource.dispose();
    },
  };
}

// The open fourth wall lets the camera follow the cast in from the entrance.
export function parlour(parent) {
  const { assets, root, cube, orb, cylinder, part, box, glow, light, rand, batch } = workshop(parent);
  const walnut = 0x492435,
    oak = 0x985134,
    plum = 0x792b44,
    gold = 0xf7bd62,
    ink = 0x291b2e;
  const round = (...args) => part(root, cylinder, ...args);
  box(walnut, 0, 5, 10.5, 22, 10, 0.36);
  for (let i = -5; i <= 5; i++) box(oak, i * 2, 5, 10.25, 0.24, 10, 0.22);
  box(oak, 0, 0.28, 3.35, 5.25, 0.56, 3.5);
  const ball = (...args) => part(root, orb, ...args);
  function candle(x, y, z, h = 0.57) {
    round(gold, x, y + 0.04, z, 0.21, 0.08, 0.21);
    round(0xffdc9a, x, y + 0.08 + h / 2, z, 0.107, h, 0.107);
    glow(root, orb, 0xff982d, x, y + h + 0.25, z, 0.097, 0.21, 0.095);
    glow(root, orb, 0xfff4b9, x, y + h + 0.216, z + 0.038, 0.079, 0.142, 0.078);
  }
  // Staggered chestnut floorboards, parapet and a bordered woven runner.
  box(ink, 0, -0.15, 0, 22, 0.15, 20);
  for (let i = 0; i < 25; i++)
    for (let j = -3; j <= 3; j++) {
      const x = j * 4 + (i % 2) * 2;
      box(
        [0x9d5032, 0xae603b, 0x92472d, 0xb46b45][Math.floor(rand() * 4)],
        x,
        -0.05,
        i * 0.8 - 9.6,
        3.98,
        0.1,
        0.787,
      );
    }
  for (const [w, d, c, y] of [
    [8.6, 16, plum, 0.01],
    [8.21, 15.6, gold, 0.018],
    [8.08, 15.48, 0x592337, 0.026],
    [7.71, 15.18, 0xa53340, 0.033],
  ])
    box(c, 0, y, 0, w, 0.014, d);
  for (let j = -7; j <= 7; j++)
    for (const s of [-1, 1]) {
      box(gold, s * 3.61, 0.045, j, 0.24, 0.012, 0.24, 0, PI / 4);
      box(walnut, s * 3.61, 0.055, j, 0.12, 0.01, 0.12, 0, PI / 4);
    }
  box(0x82404a, 0, 5, -9.75, 22, 10, 0.51);
  box(ink, 0, 10, 0, 22, 0.4, 20);
  for (let i = -2; i <= 2; i++) box(walnut, 0, 9.4, i * 4, 22, 0.86, 0.57);
  for (const h of [0.25, 2.38, 8.52, 9.42]) box(walnut, 0, h, -9.34, 22, 0.32, 0.55);
  for (let i = -5; i <= 5; i++) box(walnut, i * 2, 4.83, -9.4, 0.2, 9.7, 0.31);
  const bindings = [0x9b3843, 0x33736a, 0xd58a31, 0x4e435c, 0x7e3935, 0x43718a];
  for (const s of [-1, 1]) {
    box(0x773641, s * 10.7, 5, 0, 0.45, 10, 20);
    for (let i = -2; i <= 2; i++) {
      box(walnut, s * 10.34, 4.75, i * 4, 0.57, 9.5, 0.66);
      box(walnut, s * 9.25, 8.41, i * 4, 3.56, 0.41, 0.42, 0, 0, -s * 0.75);
    }
    // Tall blue moonlit windows behind the preparation counter.
    const wx = s * 3.91;
    box(ink, wx, 5.55, -9.22, 3.43, 5.57, 0.38);
    for (let i = -1; i <= 1; i++)
      for (let j = 0; j < 4; j++)
        glow(
          root,
          cube,
          [0x635a9d, 0x6676b3, 0x5579ad, 0x365593][j],
          wx + i,
          3.69 + j * 1.25,
          -8.99,
          0.9,
          1.15,
          0.09,
        );
    for (const side of [-1, 1]) {
      const edge = wx + side * 1.68;
      ball(plum, edge, 6.4, -8.68, 0.53, 2.14, 0.36, 0, 0, -side * 0.15);
      ball(plum, edge + side * 0.26, 3.76, -8.68, 0.41, 1.03, 0.35);
      round(gold, edge + side * 0.24, 4.69, -8.68, 0.37, 0.27, 0.31);
    }
    box(oak, wx, 2.75, -8.9, 3.96, 0.22, 1.17);
    candle(wx, 2.86, -8.56);
    // Gilded books, inlaid cabinetry and glazed bottles.
    const sx = s * 8.09;
    box(ink, sx, 4.13, -8.94, 3.8, 8.26, 0.82);
    for (const side of [-1, 1]) box(oak, sx + side * 1.84, 4.12, -8.41, 0.22, 8.23, 0.8);
    for (let r = 0; r <= 5; r++) {
      const y = 2.12 + r * 1.18;
      box(oak, sx, y, -8.42, 3.81, 0.16, 0.91);
      if (r === 5) break;
      for (let j = -5; j <= 5; j++) {
        const h = 0.53 + rand() * 0.45,
          x = sx + j * 0.31;
        box(bindings[Math.floor(rand() * bindings.length)], x, y + 0.08 + h / 2, -8.45, 0.295, h, 0.74);
        for (const d of [0.16, h - 0.04]) box(gold, x, y + d, -8.064, 0.236, 0.039, 0.045);
      }
    }
    box(oak, s * 6.2, 1, -7.51, 7.3, 2, 1.72);
    box(walnut, s * 6.2, 2.02, -7.45, 7.54, 0.21, 2.02);
    for (let i = 0; i < 5; i++) {
      const x = s * (3.32 + i * 1.44);
      box(walnut, x, 1, -6.62, 1.34, 1.72, 0.09);
      box(oak, x, 1, -6.54, 1.13, 1.48, 0.1);
      ball(gold, x, 1.55, -6.43, 0.095, 0.095, 0.084);
      if (i === 0 || i === 4) candle(x, 2.13, -6.94, 0.79);
      else {
        const c = [0x5ca489, 0x4c8497, 0xc35738][i - 1];
        ball(c, x, 2.5, -7, 0.33, 0.42, 0.33);
        round(c, x, 2.96, -7, 0.16, 0.36, 0.16);
        round(gold, x, 3.17, -7, 0.17, 0.09, 0.17);
      }
    }
    for (const z of [-6, 0, 6]) {
      box(oak, s * 9.91, 4.03, z, 1.3, 0.16, 0.75);
      for (const d of [-0.25, 0.25]) candle(s * 9.62, 4.12, z + d, 0.93 + d);
    }
  }
  // Brick hearth and copper hood at the far end of the kitchen.
  box(ink, 0, 3.3, -8.92, 4.65, 6.6, 1.56);
  for (let i = 0; i < 13; i++) {
    for (let j = -2; j <= 2; j++) {
      if (i < 6 && Math.abs(j) < 2) continue;
      box(i % 2 ? 0x98443a : 0x863b31, j * 0.94, i * 0.5 + 0.26, -8.08, 0.91, 0.47, 0.31);
    }
  }
  box(walnut, 0, 3.36, -7.88, 5.37, 0.38, 1.25);
  box(gold, 0, 3.52, -7.22, 5.09, 0.07, 0.05);
  for (const s of [-1, 1])
    for (let i = 0; i < 3; i++) candle(s * (1.08 + i * 0.48), 3.55, -7.51, 0.47 + i * 0.23);
  for (let i = -4; i <= 4; i++) {
    const h = 0.7 + rand() * 1.68;
    glow(root, orb, 0xff6422, i * 0.3, 0.3 + h * 0.45, -7.99, 0.34, h * 0.5, 0.32);
    glow(root, orb, 0xffcf4f, i * 0.29, 0.24 + h * 0.3, -7.73, 0.24, h * 0.34, 0.28);
  }
  for (const s of [-1, 1]) part(root, cylinder, walnut, 0, 0.44, -7.42, 0.21, 2.82, 0.21, 0.13, 0, s * 1.39);
  box(oak, 0, 8.23, -8.61, 3.19, 3.46, 1.94);
  root.add(new T.HemisphereLight(0xffe1be, 0xb15a45, 1.44));
  light(root, 0xff8c3c, 67, 14, 0, 2.24, -5.84);
  light(root, 0xffc17f, 105, 19, -2.51, 7.72, 3.54);
  batch();
  return {
    model: root,
    dispose() {
      root.removeFromParent();
      for (const asset of assets) asset.dispose();
    },
  };
}
