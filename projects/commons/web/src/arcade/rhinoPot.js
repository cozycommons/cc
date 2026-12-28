import { followCamera } from './rhinoCamera';
import * as T from 'three';

const { PI, sin, cos } = Math;
const tau = PI * 2;

// The ingredient tops are the collision planes. Art and collision share the same bob.
export function cauldron(scene, hero, camera, sound) {
  const pot = new T.Group();
  scene.add(pot);
  const resources = new Set(),
    paints = new Map();
  function keep(item) {
    resources.add(item);
    return item;
  }
  const sphere = keep(new T.SphereGeometry(1, 16, 10)),
    disc = keep(new T.CylinderGeometry(1, 1, 1, 40)),
    cube = keep(new T.BoxGeometry());
  function paint(color) {
    if (!paints.has(color)) paints.set(color, keep(new T.MeshStandardMaterial({ color, roughness: 0.52 })));
    return paints.get(color);
  }
  function make(parent, geometry, color, x, y, z, w = 1, h = 1, d = 1) {
    const item = new T.Mesh(geometry, typeof color === 'number' ? paint(color) : color);
    item.position.set(x, y, z);
    item.scale.set(w, h, d);
    parent.add(item);
    return item;
  }
  const wall = keep(
    new T.MeshStandardMaterial({ color: 0x3c5260, metalness: 0.28, roughness: 0.52, side: T.BackSide }),
  );
  const copper = keep(new T.MeshStandardMaterial({ color: 0xd58245, metalness: 0.38, roughness: 0.32 }));
  const steel = keep(new T.MeshStandardMaterial({ color: 0xb2d5dd, metalness: 0.33, roughness: 0.26 }));
  make(pot, keep(new T.CylinderGeometry(20, 19.3, 11, 80, 1, true)), wall, 0, 4.6, 0);
  // Leave the near side clear for the chase camera.
  for (const [y, r, tube, mat] of [
    [10.1, 20, 0.48, copper],
    [9.38, 19.96, 0.15, steel],
    [1, 19.4, 0.16, copper],
  ]) {
    make(pot, keep(new T.TorusGeometry(r, tube, 10, 72, PI * 1.32)), mat, 0, y, 0).rotation.set(
      -PI / 2,
      0,
      -PI * 0.16,
    );
  }
  for (let i = 0; i <= 24; i++) {
    const angle = (i - 12) * 0.151;
    make(pot, sphere, copper, 19.68 * sin(angle), 8.55, -19.68 * cos(angle), 0.23, 0.23, 0.23);
  }
  const heat = new T.PointLight(0xffa353, 115, 27);
  heat.position.set(0, 3, 0);
  pot.add(heat);
  const soupMat = keep(
    new T.ShaderMaterial({
      uniforms: { time: { value: 0 } },
      vertexShader: `varying vec2 v;uniform float time;
    void main(){v=position.xy;vec3 p=position;
    p.z=.09*sin(v.x*1.33+time)*cos(v.y*1.2+time);
    gl_Position=projectionMatrix*modelViewMatrix*vec4(p,1.);}`,
      fragmentShader: `varying vec2 v;uniform float time;
    void main(){
      float a=sin(v.x*.63+time*.62+cos(v.y*.7-time*.45));
      float b=sin(v.y*.59-time*.39+a*1.5);
      float foam=.5+.5*cos(7.*(a+b)+time);
      vec3 col=mix(vec3(.65,.14,.04),vec3(1.,.47,.08),.5+.5*b);
      col+=vec3(.28,.29,.12)*pow(foam,8.);
      gl_FragColor=vec4(col*(1.-smoothstep(16.,21.,length(v))*.48),1.);
    }`,
    }),
  );
  make(pot, keep(new T.CircleGeometry(19.6, 80, 0, tau)), soupMat, 0, 0, 0).rotation.x = -PI / 2;
  const bubbles = keep(new T.InstancedMesh(sphere, paint(0xffcb4e), 84));
  const matrix = new T.Matrix4();
  bubbles.frustumCulled = false;
  pot.add(bubbles);
  const garnish = keep(new T.InstancedMesh(sphere, paint(0x85b737), 50));
  for (let i = 0; i < 50; i++) {
    const r = 18 * Math.sqrt((i + 0.5) / 50);
    matrix
      .makeRotationY(i * 1.75)
      .scale(new T.Vector3(0.48, 0.16, 0.21))
      .setPosition(r * cos(i * 2.4), 0.09, r * sin(i * 2.4));
    garnish.setMatrixAt(i, matrix);
  }
  pot.add(garnish);
  // Googly-eyed floaters watch the climb from the broth.
  const eyes = [];
  for (let i = 0; i < 8; i++) {
    const eye = new T.Group();
    pot.add(eye);
    eye.position.set((i % 2 ? 1 : -1) * (4.4 + (i % 3)), 0.37, 12 - 3.6 * i);
    const iris = i % 2 ? 0x27b098 : 0x8395fa;
    make(eye, sphere, 0xfff3d9, 0, 0, 0, 1, 1, 1);
    make(eye, sphere, iris, 0, 0.61, 0.61, 0.67, 0.47, 0.47);
    make(eye, sphere, 0x211f43, 0, 0.83, 0.83, 0.38, 0.28, 0.28);
    make(eye, sphere, 0xffffff, 0.14, 1.01, 0.97, 0.12, 0.12, 0.12);
    eyes.push(eye);
  }
  const route = [
    [0, 14, 'Carrot', 0xff7925, 0xffaf38, 0xff8b2d],
    [0, 9, 'Cucumber', 0x368755, 0xe4eda5, 0x94c755],
    [1.55, 4, 'Tomato', 0xbb3621, 0xff7041, 0xffad48],
    [0.35, -1, 'Lemon', 0xffbc17, 0xfff4bc, 0xffde36],
    [-1.5, -6, 'Mushroom', 0xbc5739, 0xe2a46a, 0xffefd2],
    [-0.6, -11, 'Googly Eye', 0xfff1df, 0xfffaf1, 0x17b09e],
    [0.9, -16, 'Carrot', 0xff7925, 0xffaf38, 0xff8b2d],
    [0, -21, 'Ladle', steel, steel, steel],
  ];
  const pads = route.map(([x, z, name, skin, core, detail], i) => {
    const node = new T.Group();
    pot.add(node);
    const radius = i === 0 || i === 7 ? 2.85 : 2.23;
    const y = 1.04 + 1.46 * i;
    node.position.set(x, y, z);
    make(node, disc, skin, 0, -0.35, 0, radius, 0.63, radius);
    make(node, disc, core, 0, -0.06, 0, radius - 0.16, 0.14, radius - 0.16);
    if (name === 'Googly Eye') {
      make(node, sphere, skin, 0, -0.52, 0, 2.22, 0.54, 2.22);
      make(node, disc, detail, 0, 0.04, 0, 1.48, 0.06, 1.48);
      make(node, disc, 0x182450, 0.1, 0.08, 0.15, 0.84, 0.045, 0.84);
      make(node, disc, 0xffffff, -0.32, 0.11, 0.39, 0.26, 0.04, 0.26);
      make(node, disc, 0xffffff, -0.04, 0.11, 0.72, 0.1, 0.04, 0.1);
    } else if (name === 'Ladle') {
      make(node, sphere, steel, 0, -0.55, 0, 2.82, 0.6, 2.82);
      make(node, disc, 0x91f1cd, 0, 0.07, 0, 2.17, 0.16, 2.17);
      make(node, cube, steel, 0, 0.15, -6, 1.86, 0.45, 8.5).rotation.x = 0.05;
      make(node, cube, 0x923c22, 0, 0.43, -10, 2.05, 0.67, 6);
    } else if (name === 'Mushroom') {
      make(node, sphere, 0xedd3a5, 0, -0.81, 0, 1.25, 1.27, 1.25);
      for (let j = 0; j < 7; j++)
        make(
          node,
          disc,
          detail,
          1.38 * sin((j * tau) / 7),
          0.018,
          1.38 * cos((j * tau) / 7),
          0.29,
          0.036,
          0.3,
        );
    } else if (name === 'Lemon') {
      const wedge = keep(new T.CylinderGeometry(1.82, 1.82, 0.055, 9, 1, false, 0, tau / 8 - 0.074));
      for (let j = 0; j < 8; j++) make(node, wedge, detail, 0, 0.03, 0).rotation.y = (j * tau) / 8;
      make(node, disc, core, 0, 0.062, 0, 0.27, 0.04, 0.27);
    } else if (name === 'Carrot') {
      make(node, disc, detail, 0, 0.017, 0, 1.06, 0.045, 1.06);
      for (let j = 0; j < 12; j++)
        make(
          node,
          cube,
          skin,
          1.5 * sin((j * tau) / 12),
          0.021,
          1.5 * cos((j * tau) / 12),
          0.104,
          0.027,
          0.58,
        ).rotation.y = (j * tau) / 12;
    } else {
      for (let j = 0; j < 3; j++) {
        const a = (j * tau) / 3;
        make(node, sphere, detail, 1.11 * sin(a), 0.005, 1.11 * cos(a), 0.51, 0.08, 0.91).rotation.y = a;
        for (const s of [-1, 1])
          make(
            node,
            sphere,
            0xfff7d6,
            1.13 * sin(a + s * 0.19),
            0.085,
            1.13 * cos(a + s * 0.19),
            0.104,
            0.034,
            0.24,
          ).rotation.y = a + s * 0.3;
      }
    }
    return { node, y, radius, name };
  });
  const target = new T.Group();
  pot.add(target);
  const gold = keep(new T.MeshBasicMaterial({ color: 0xffed76 }));
  for (const s of [-1, 1]) {
    make(target, cube, 0x853316, s * 0.42, 0.06, -0.068, 0.39, 1.3, 0.25).rotation.z = -s * 0.87;
    make(target, cube, gold, s * 0.42, 0.06, 0.078, 0.26, 1.2, 0.25).rotation.z = -s * 0.87;
  }
  const ring = make(pot, keep(new T.TorusGeometry(2.12, 0.074, 7, 48)), gold, 0, 0, 0);
  ring.rotation.x = -PI / 2;
  const shadow = make(
    pot,
    disc,
    keep(new T.MeshBasicMaterial({ color: 0x472607, opacity: 0.26, transparent: true, depthWrite: false })),
    0,
    0,
    0,
    0.72,
    0.01,
    1.08,
  );
  const pos = hero.position;
  let time, checkpoint, ground, vy, grace, buffer, retry, won;
  const follow = followCamera();
  function place() {
    follow.reset();
    ground = pads[checkpoint];
    pos.copy(ground.node.position);
    hero.rotation.set(0, 0, 0);
    vy = buffer = 0;
    grace = 0.12;
  }
  function reset() {
    checkpoint = time = retry = 0;
    won = false;
    for (const p of pads) p.node.position.y = p.y;
    place();
  }
  function step(dt, x, forward, jump) {
    time += dt;
    soupMat.uniforms.time.value = time;
    eyes.forEach((eye, i) => {
      eye.rotation.y = Math.atan2(pos.x - eye.position.x, pos.z - eye.position.z);
      eye.rotation.x = -0.18 - 0.12 * cos(i + time * 2);
      eye.position.y = 0.37 + 0.18 * sin(i + time * 2);
    });
    for (let i = 0; i < bubbles.count; i++) {
      const r = 18.8 * Math.sqrt((i + 0.5) / bubbles.count);
      const u = (i * 0.61 + time * 0.67) % 1;
      const size = (0.14 + (i % 6) * 0.061) * sin(u * PI);
      matrix
        .makeScale(size, size * 0.8, size)
        .setPosition(r * cos(i * 2.4), 0.04 + 0.58 * u * u, r * sin(i * 2.4));
      bubbles.setMatrixAt(i, matrix);
    }
    bubbles.instanceMatrix.needsUpdate = true;
    for (const [i, p] of pads.entries()) {
      p.node.position.y = p.y + (i === 7 ? 0 : 0.096 * sin(time * 1.8 + i * 0.56));
    }
    if (!won) {
      if (ground) pos.y = ground.node.position.y;
      if (jump) buffer = 0.18;
      if (grace > 0 && buffer > 0) {
        vy = 11;
        ground = null;
        buffer = grace = 0;
        sound.play('jump');
      }
      buffer -= dt;
      grace -= dt;
      retry -= dt;
      const mag = Math.hypot(x, forward);
      if (mag > 0.09) {
        const h = Math.atan2(-x, forward) - hero.rotation.y;
        hero.rotation.y += Math.atan2(sin(h), cos(h)) * (1 - Math.exp(-15 * dt));
        const speed = (6.62 * dt) / Math.max(1, mag);
        pos.x += x * speed;
        pos.z -= forward * speed;
      }
      const old = pos.y;
      vy -= 24 * dt;
      pos.y += vy * dt;
      ground = null;
      for (const [i, p] of pads.entries()) {
        const c = p.node.position;
        if (
          vy > 0 ||
          old < c.y - 0.02 ||
          pos.y > c.y ||
          Math.hypot(c.x - pos.x, c.z - pos.z) > p.radius + 0.08
        )
          continue;
        pos.y = c.y;
        vy = 0;
        ground = p;
        grace = 0.12;
        if (i > checkpoint) {
          checkpoint = i;
          retry = 0;
          won = i === pads.length - 1;
          sound.play(won ? 'finish' : 'magic');
        }
        break;
      }
      if (pos.y < Math.max(0.36, pads[checkpoint].y - 3.2)) {
        sound.play('fall');
        place();
        retry = 1.12;
      }
    }
    const next = pads[Math.min(checkpoint + 1, pads.length - 1)],
      c = next.node.position;
    target.position.set(c.x, c.y + 2.07 + 0.24 * sin(4 * time), c.z);
    ring.position.set(c.x, c.y + 0.14, c.z);
    target.visible = ring.visible = !won;
    shadow.visible = !!ground;
    shadow.position.set(pos.x, pos.y + 0.16, pos.z);
    const focus = follow.track(pos, dt);
    const far = Math.max(7.1, 4.65 / camera.aspect);
    const camY = pads[checkpoint].y + Math.max(0, focus.y - pads[checkpoint].y) * 0.48;
    camera.position.set(focus.x * 0.72, camY + far * 0.99, focus.z + far);
    camera.lookAt(focus.x * 0.71, camY + 1.18, focus.z - 2.85);
    return {
      won,
      progress: Math.round((100 * checkpoint) / (pads.length - 1)),
      hint: won
        ? 'Out of the soup!'
        : retry > 0
          ? 'Back on the ' + pads[checkpoint].name.toLowerCase() + '!'
          : next.name === 'Ladle'
            ? 'Jump onto the ladle to escape!'
            : 'Jump to the ' + next.name.toLowerCase(),
    };
  }
  reset();
  step(0, 0, 0, false);
  return {
    step,
    reset,
    dispose() {
      pot.removeFromParent();
      for (const r of resources) r.dispose();
      heat.dispose();
    },
  };
}
