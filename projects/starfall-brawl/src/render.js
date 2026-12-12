// three.js renderer: stage, fighters, effects and camera. Reads the match, never mutates it.
import * as THREE from 'three';
import { buildRig, updateRig } from './rig.js';

const THEMES = {
  skyhold: { top: '#1b3f8f', mid: '#5aa0e6', low: '#ffd9a8', fog: '#7fb4ea', slab: '#d9dee8', under: '#5b6478', edge: '#7fe3ff', sun: '#fff1d0', amb: .95 },
  zenith: { top: '#05030f', mid: '#2a1458', low: '#b23a8a', fog: '#3a1c66', slab: '#2b2f45', under: '#15172a', edge: '#ff5ad2', sun: '#d7c8ff', amb: .8 },
  forge: { top: '#140606', mid: '#5a1a0c', low: '#ff8a2a', fog: '#6b240f', slab: '#4a4038', under: '#231c18', edge: '#ffb03a', sun: '#ffd0a0', amb: .8 },
};
const PCOL = ['#ff4b5c', '#3d9bff'];
const { min, max, sin, cos, PI, random } = Math;

function tex(draw, size = 128) {
  const c = document.createElement('canvas'); c.width = c.height = size;
  draw(c.getContext('2d'), size);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
}
const TEX = {};
function textures() {
  if (TEX.glow) return TEX;
  TEX.glow = tex((g, s) => { const r = g.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2); r.addColorStop(0, '#fff'); r.addColorStop(.25, 'rgba(255,255,255,.75)'); r.addColorStop(1, 'rgba(255,255,255,0)'); g.fillStyle = r; g.fillRect(0, 0, s, s); });
  TEX.ring = tex((g, s) => { g.strokeStyle = '#fff'; g.lineWidth = s * .06; g.shadowColor = '#fff'; g.shadowBlur = s * .08; g.beginPath(); g.arc(s / 2, s / 2, s * .38, 0, PI * 2); g.stroke(); });
  TEX.streak = tex((g, s) => { const r = g.createLinearGradient(0, 0, s, 0); r.addColorStop(0, 'rgba(255,255,255,0)'); r.addColorStop(.7, '#fff'); r.addColorStop(1, 'rgba(255,255,255,0)'); g.fillStyle = r; g.beginPath(); g.ellipse(s / 2, s / 2, s / 2, s * .07, 0, 0, PI * 2); g.fill(); });
  TEX.star = tex((g, s) => { g.fillStyle = '#fff'; g.translate(s / 2, s / 2); g.beginPath(); for (let i = 0; i < 8; i++) { const a = i * PI / 4, r = i % 2 ? s * .1 : s * .48; g.lineTo(cos(a) * r, sin(a) * r); } g.fill(); });
  TEX.smoke = tex((g, s) => { const r = g.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2); r.addColorStop(0, 'rgba(255,255,255,.55)'); r.addColorStop(.6, 'rgba(255,255,255,.25)'); r.addColorStop(1, 'rgba(255,255,255,0)'); g.fillStyle = r; g.fillRect(0, 0, s, s); });
  return TEX;
}

export function createRenderer(canvas) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance', desynchronized: true });
  renderer.setPixelRatio(min(devicePixelRatio, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.15;
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(34, 16 / 9, .5, 400);
  const T = textures();
  const stageGroup = new THREE.Group(), actors = new THREE.Group(), fx = new THREE.Group();
  scene.add(stageGroup, actors, fx);
  const hemi = new THREE.HemisphereLight('#ffffff', '#40354f', 1);
  const sun = new THREE.DirectionalLight('#ffffff', 2.4);
  sun.position.set(-8, 22, 14); sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  Object.assign(sun.shadow.camera, { left: -16, right: 16, top: 14, bottom: -6, near: 1, far: 60 });
  sun.shadow.bias = -.0005; sun.shadow.normalBias = .03;
  const rim = new THREE.DirectionalLight('#9fd0ff', 1.2); rim.position.set(6, 6, -12);
  const fill = new THREE.DirectionalLight('#ffffff', 1.1); fill.position.set(4, 5, 20);
  scene.add(hemi, sun, rim, fill);

  let match = null, rigs = [], shields = [], movers = [], bgMat = null, theme = THEMES.skyhold, deco = [];
  const cam = { x: 0, y: 3, d: 22, shake: 0, sx: 0, sy: 0, zoom: 0 };
  const projMeshes = new Map();

  // Particle pool
  const pool = [];
  for (let i = 0; i < 360; i++) {
    const m = new THREE.SpriteMaterial({ map: T.glow, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
    const s = new THREE.Sprite(m); s.visible = false; fx.add(s);
    pool.push({ s, life: 0 });
  }
  let poolI = 0;
  function emit(o) {
    const p = pool[poolI = (poolI + 1) % pool.length];
    Object.assign(p, { vx: 0, vy: 0, g: 0, drag: 1, s0: 1, s1: 0, a0: 1, sx: 1, rot: 0, spin: 0, z: .6, ...o, life: o.life, max: o.life });
    const m = p.s.material;
    m.map = T[o.tex || 'glow']; m.color.set(o.color || '#fff'); m.blending = o.normal ? THREE.NormalBlending : THREE.AdditiveBlending;
    m.rotation = p.rot; p.s.position.set(p.x, p.y, p.z); p.s.visible = true;
    return p;
  }
  function stepFx(dt) {
    const k = dt * 60;
    for (const p of pool) {
      if (p.life <= 0) continue;
      p.life -= k;
      if (p.life <= 0) { p.s.visible = false; continue; }
      const t = 1 - p.life / p.max;
      p.vy -= p.g * k; p.vx *= p.drag ** k; p.vy *= p.drag ** k;
      p.x += p.vx * k; p.y += p.vy * k;
      const sz = p.s0 + (p.s1 - p.s0) * (1 - (1 - t) * (1 - t));
      p.s.position.set(p.x, p.y, p.z); p.s.scale.set(sz * p.sx, sz, 1);
      p.s.material.opacity = p.a0 * (1 - t * t); p.s.material.rotation = p.rot += p.spin * k;
    }
  }

  function clear(group) {
    for (const child of group.children.slice()) {
      group.remove(child);
      child.traverse(o => o.geometry?.dispose());
    }
  }

  function buildStage(st) {
    clear(stageGroup); movers = []; deco = [];
    theme = THEMES[st.id];
    scene.fog = new THREE.Fog(theme.fog, 60, 230);
    hemi.intensity = theme.amb; sun.color.set(theme.sun);
    bgMat = new THREE.ShaderMaterial({ depthWrite: false, fog: false,
      uniforms: { top: { value: new THREE.Color(theme.top) }, mid: { value: new THREE.Color(theme.mid) }, low: { value: new THREE.Color(theme.low) }, t: { value: 0 }, flash: { value: 0 } },
      vertexShader: 'varying vec2 v; void main(){ v = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }',
      fragmentShader: `varying vec2 v; uniform vec3 top, mid, low; uniform float t, flash;
        float h(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
        void main(){ vec3 c = mix(low, mid, smoothstep(.12, .5, v.y)); c = mix(c, top, smoothstep(.45, 1., v.y));
          vec2 g = v * vec2(260., 130.); vec2 id = floor(g); float s = h(id);
          float tw = .5 + .5 * sin(t * 2. + s * 40.);
          c += step(.985, s) * smoothstep(.35, .0, length(fract(g) - .5)) * tw * smoothstep(.35, .9, v.y) * 1.4;
          float band = sin(v.y * 30. + sin(v.x * 9. + t * .15) * 2.) * .5 + .5;
          c += low * band * .06 * smoothstep(.6, .1, v.y);
          c = mix(c, vec3(.02, 0., .04), flash * .85);
          gl_FragColor = vec4(c, 1.); }` });
    const bg = new THREE.Mesh(new THREE.PlaneGeometry(700, 330), bgMat); bg.position.set(0, 30, -160); bg.renderOrder = -10; stageGroup.add(bg);
    const sunDisc = new THREE.Sprite(new THREE.SpriteMaterial({ map: T.glow, color: theme.sun, transparent: true, depthWrite: false, fog: false, blending: THREE.AdditiveBlending }));
    sunDisc.scale.setScalar(st.id === 'skyhold' ? 90 : 60); sunDisc.position.set(st.id === 'forge' ? 0 : -55, st.id === 'forge' ? -22 : 34, -150); stageGroup.add(sunDisc);

    const slabMat = new THREE.MeshStandardMaterial({ color: theme.slab, roughness: .55, metalness: .2 });
    const underMat = new THREE.MeshStandardMaterial({ color: theme.under, roughness: .8, flatShading: true });
    const edgeMat = new THREE.MeshStandardMaterial({ color: theme.edge, emissive: theme.edge, emissiveIntensity: 2 });
    for (const p of st.plats) {
      const w = p.r - p.l, g = new THREE.Group();
      g.position.set((p.l + p.r) / 2, p.y, 0);
      if (p.solid) {
        const top = new THREE.Mesh(new THREE.BoxGeometry(w, .5, 5.2), slabMat); top.position.y = -.25; top.receiveShadow = true; g.add(top);
        const depth = p.y - p.bottom - .5;
        const under = new THREE.Mesh(new THREE.CylinderGeometry(.5, .3, depth, 4, 1), underMat);
        under.rotation.y = PI / 4; under.scale.set(w * .98, 1, 6.6); under.position.y = -.5 - depth / 2; g.add(under);
        const core = new THREE.Mesh(new THREE.OctahedronGeometry(1.1), edgeMat); core.position.y = p.bottom - 1.4; core.scale.y = 1.6; g.add(core); deco.push({ m: core, spin: .6, bob: .25, y: core.position.y });
        for (const z of [2.61, -2.61]) { const e = new THREE.Mesh(new THREE.BoxGeometry(w + .04, .09, .06), edgeMat); e.position.set(0, -.06, z); g.add(e); }
        for (const x of [-w / 2, w / 2]) { const e = new THREE.Mesh(new THREE.BoxGeometry(.07, .1, 5.24), edgeMat); e.position.set(x, -.06, 0); g.add(e); }
        for (let i = -3; i <= 3; i++) { const l = new THREE.Mesh(new THREE.BoxGeometry(.05, .02, 5.2), underMat); l.position.set(i * w / 8, .005, 0); g.add(l); }
      } else {
        const top = new THREE.Mesh(new THREE.BoxGeometry(w, .16, 2.6), slabMat); top.position.y = -.08; top.receiveShadow = true; top.castShadow = true; g.add(top);
        const e = new THREE.Mesh(new THREE.BoxGeometry(w + .02, .05, 2.64), edgeMat); e.position.y = -.17; g.add(e);
        if (p.move) movers.push({ g, p });
      }
      stageGroup.add(g);
    }
    // Backdrop set pieces
    const far = new THREE.MeshStandardMaterial({ color: theme.under, roughness: 1, flatShading: true });
    const rnd = (() => { let s = st.id.length * 7919; return () => (s = (s * 16807) % 2147483647) / 2147483647; })();
    for (let i = 0; i < 16; i++) {
      const z = -50 - rnd() * 90, x = (rnd() - .5) * 220, big = 3 + rnd() * 9;
      let m;
      if (st.id === 'skyhold') { m = new THREE.Mesh(new THREE.ConeGeometry(big, big * 1.6, 6), far); m.rotation.x = PI; m.position.set(x, -6 + rnd() * 26, z);
        const cap = new THREE.Mesh(new THREE.CylinderGeometry(big, big, .6, 6), slabMat); cap.position.y = -big * .8 - .3; m.add(cap); deco.push({ m, bob: .6, y: m.position.y, ph: rnd() * 6 }); }
      else if (st.id === 'zenith') { m = new THREE.Mesh(new THREE.OctahedronGeometry(big * .5), i % 3 ? far : edgeMat); m.position.set(x, -10 + rnd() * 50, z); deco.push({ m, spin: .2 + rnd() * .4, bob: .8, y: m.position.y, ph: rnd() * 6 }); }
      else { m = new THREE.Mesh(new THREE.BoxGeometry(big * .8, 30 + rnd() * 40, big * .8), far); m.position.set(x, -18, z);
        const l = new THREE.Mesh(new THREE.BoxGeometry(big * .82, .5, big * .82), edgeMat); l.position.y = 6 + rnd() * 10; m.add(l); }
      stageGroup.add(m);
    }
    if (st.id === 'skyhold') for (let i = 0; i < 14; i++) {
      const c = new THREE.Sprite(new THREE.SpriteMaterial({ map: T.smoke, color: '#ffffff', transparent: true, opacity: .75, depthWrite: false }));
      c.scale.set(40 + rnd() * 50, 10 + rnd() * 8, 1); c.position.set((rnd() - .5) * 260, -14 + rnd() * 10, -30 - rnd() * 80); stageGroup.add(c); deco.push({ m: c, drift: .4 + rnd() });
    }
    if (st.id === 'forge') { const lava = new THREE.Mesh(new THREE.PlaneGeometry(600, 300), new THREE.MeshBasicMaterial({ color: '#ff5a14', fog: true })); lava.rotation.x = -PI / 2; lava.position.set(0, -24, -100); stageGroup.add(lava); }
  }

  function setMatch(m) {
    match = m;
    clear(actors); rigs = []; shields = [];
    for (const [, v] of projMeshes) fx.remove(v); projMeshes.clear();
    for (const p of pool) { p.life = 0; p.s.visible = false; }
    if (!m) return;
    buildStage(m.stage);
    for (const f of m.fighters) {
      const rig = buildRig(f.ch, f.alt); actors.add(rig.outer); rigs.push(rig);
      const sh = new THREE.Mesh(new THREE.SphereGeometry(1, 24, 16), new THREE.MeshStandardMaterial({ color: PCOL[f.id], emissive: PCOL[f.id], emissiveIntensity: .7, transparent: true, opacity: .42, roughness: .1, depthWrite: false }));
      sh.visible = false; actors.add(sh); shields.push(sh);
    }
    cam.x = 0; cam.y = 3; cam.d = 30; cam.shake = 0;
  }

  const burst = (x, y, n, color, speed, o = {}) => { for (let i = 0; i < n; i++) { const a = random() * PI * 2, v = speed * (.4 + random() * .8);
    emit({ x, y, vx: cos(a) * v, vy: sin(a) * v, life: 14 + random() * 14, s0: .35, s1: 0, color, drag: .9, ...o }); } };
  const dust = (x, y, n, dir = 0) => { for (let i = 0; i < n; i++) emit({ x: x + (random() - .5) * .5, y: y + .12, vx: (random() - .5) * .09 + dir * .05, vy: .01 + random() * .03, life: 18 + random() * 10, s0: .3, s1: 1.0, a0: .5, tex: 'smoke', color: '#e8edf5', normal: true, drag: .92 }); };

  function handleEvents(m) {
    for (const e of m.events) {
      const col = e.id != null ? m.fighters[e.id]?.ch.look.glow : '#fff';
      switch (e.type) {
        case 'hit': {
          if (rigs[e.tid]) rigs[e.tid].flash = 1;
          const p = min(1, e.kb / 170), a = e.ang ?? 0;
          emit({ x: e.x, y: e.y, life: 10 + p * 10, s0: .6, s1: 2.2 + p * 4, tex: 'ring', color: '#fff' });
          emit({ x: e.x, y: e.y, life: 7 + p * 6, s0: 1.6 + p * 3, s1: .4, tex: 'star', color: e.armor ? '#ffe9a0' : '#fff6d8', rot: random() * 3 });
          emit({ x: e.x, y: e.y, life: 9, s0: 2 + p * 4, s1: 3 + p * 5, color: col, a0: .8 });
          const n = 5 + Math.floor(p * 14);
          for (let i = 0; i < n; i++) { const b = a + (random() - .5) * (1.6 - p * .7), v = .12 + random() * (.25 + p * .4);
            emit({ x: e.x, y: e.y, vx: cos(b) * v, vy: sin(b) * v, life: 12 + random() * 12, s0: .9 + p, s1: .2, sx: 2.6, tex: 'streak', rot: b, color: i % 2 ? col : '#fff', drag: .86 }); }
          cam.shake = max(cam.shake, .08 + p * .55);
          if (e.final) cam.zoom = 1;
          break;
        }
        case 'shieldhit': emit({ x: e.x, y: e.y, life: 10, s0: .5, s1: 2.4, tex: 'ring', color: PCOL[e.tid] }); burst(e.x, e.y, 6, PCOL[e.tid], .12); cam.shake = max(cam.shake, .08); break;
        case 'jump': dust(e.x, e.y, 4); break;
        case 'djump': emit({ x: e.x, y: e.y, life: 14, s0: .4, s1: 2, sx: 1.8, tex: 'ring', color: col, a0: .8 }); break;
        case 'land': dust(e.x, e.y, e.hard ? 9 : 3); if (e.hard) cam.shake = max(cam.shake, .1); break;
        case 'dash': dust(e.x, e.y, 5, -e.dir); break;
        case 'skid': dust(e.x, e.y, 4); break;
        case 'dodge': emit({ x: e.x, y: e.y, life: 12, s0: 2.4, s1: .6, color: '#fff', a0: .5 }); break;
        case 'tech': emit({ x: e.x, y: e.y + .3, life: 12, s0: .4, s1: 2, tex: 'ring', color: '#9effc0' }); break;
        case 'ledge': burst(e.x, e.y, 5, '#fff', .07); break;
        case 'grab': emit({ x: e.x, y: e.y, life: 10, s0: .4, s1: 1.6, tex: 'ring', color: '#ffe27a' }); break;
        case 'charge': emit({ x: e.x + (random() - .5), y: e.y + (random() - .5), life: 14, s0: 1.2, s1: .1, tex: 'star', color: col }); break;
        case 'counter': emit({ x: e.x, y: e.y, life: 20, s0: 5, s1: .5, tex: 'star', color: '#fff' }); break;
        case 'break': burst(e.x, e.y, 26, PCOL[e.id], .3); emit({ x: e.x, y: e.y, life: 22, s0: 1, s1: 7, tex: 'ring', color: '#fff' }); cam.shake = max(cam.shake, .5); break;
        case 'quake': for (let i = -6; i <= 6; i++) emit({ x: e.x + i * .35, y: e.y + .1, vx: i * .03, vy: .08 + random() * .1, g: .008, life: 22, s0: .6, s1: .1, color: col }); dust(e.x, e.y, 12); cam.shake = max(cam.shake, .45); break;
        case 'shoot': emit({ x: e.x, y: e.y, life: 8, s0: .4, s1: 1.8, color: col }); break;
        case 'puff': burst(e.x, e.y, 7, e.kind === 'shard' ? '#c08bff' : '#ffb347', .1); break;
        case 'respawn': emit({ x: e.x, y: e.y - 2, life: 40, s0: 1, s1: 5, tex: 'ring', color: PCOL[e.id] }); break;
        case 'ko': {
          const a = Math.atan2(3 - e.y, -e.x), c = PCOL[e.id];
          for (let i = 0; i < 26; i++) { const d = i * 1.6, w = (random() - .5) * 2.4;
            emit({ x: e.x + cos(a) * d - sin(a) * w, y: e.y + sin(a) * d + cos(a) * w, vx: cos(a) * .25, vy: sin(a) * .25, life: 34 + random() * 22, s0: 7 - i * .15, s1: 1, color: i % 3 ? c : '#fff', a0: .9, z: 1 }); }
          for (let i = 0; i < 40; i++) { const b = a + (random() - .5) * 1.2, v = .3 + random() * .9;
            emit({ x: e.x, y: e.y, vx: cos(b) * v, vy: sin(b) * v, life: 30 + random() * 30, s0: 1.6, s1: .2, sx: 3, tex: 'streak', rot: b, color: i % 2 ? c : '#fff', drag: .95, z: 1 }); }
          cam.shake = 1.1;
          break;
        }
      }
    }
  }

  const v3 = new THREE.Vector3();
  function project(x, y) {
    v3.set(x, y, 0).project(camera);
    return [(v3.x * .5 + .5) * canvas.clientWidth, (-v3.y * .5 + .5) * canvas.clientHeight];
  }

  function resize() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    // Cap the drawing buffer near 1080p worth of pixels so 4K TVs and HiDPI laptops hold 60 fps.
    renderer.setPixelRatio(min(devicePixelRatio, 2, Math.sqrt(2.3e6 / (w * h))));
    renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix();
  }

  const smear = new THREE.Color();
  function draw(time, dt, mode = 'fight') {
    if (!match) { renderer.render(scene, camera); return; }
    const m = match;
    for (const { g, p } of movers) g.position.x = (p.l + p.r) / 2;
    for (const d of deco) { if (d.spin) d.m.rotation.y += d.spin * dt; if (d.bob) d.m.position.y = d.y + sin(time * .5 + (d.ph || 0)) * d.bob; if (d.drift) { d.m.position.x += d.drift * dt; if (d.m.position.x > 140) d.m.position.x = -140; } }
    bgMat.uniforms.t.value = time;
    bgMat.uniforms.flash.value += ((cam.zoom > .5 ? 1 : 0) - bgMat.uniforms.flash.value) * min(1, dt * 14);

    let l = 1e9, r = -1e9, b = 1e9, t = -1e9;
    m.fighters.forEach((f, i) => {
      updateRig(rigs[i], f, time, m.freeze > 0 && f.state === 'hitstun' ? 0 : dt);
      const rig = rigs[i], sh = shields[i];
      if (m.freeze > 0 && f.state === 'hitstun') {
        rig.outer.position.x += (random() - .5) * .22;
        rig.outer.position.y += (random() - .5) * .12;
      }
      const shielding = f.state === 'shield' || f.state === 'shieldstun';
      sh.visible = shielding;
      if (shielding) { const s = f.ch.h * (.32 + .34 * f.shieldHp / 50); sh.scale.setScalar(s); sh.position.set(f.x, f.y + f.ch.h * .5, 0); sh.material.opacity = .34 + .1 * sin(time * 30) * (f.state === 'shieldstun' ? 1 : .2); }
      if (f.state === 'attack' && m.freeze === 0) for (const h of f.move.hits) if (!h.grab && f.t >= h.s && f.t <= h.e) {
        smear.set(f.ch.look.glow);
        emit({ x: f.x + f.face * h.x, y: f.y + h.y, life: 7, s0: h.r * 2.6, s1: h.r * 1.2, color: f.ch.look.glow, a0: .55, z: .9 });
      }
      if (f.state === 'hitstun' && f.tumble && m.freeze === 0 && m.frame % 2 === 0) emit({ x: f.x, y: f.y + f.ch.h / 2, life: 22, s0: .9, s1: 2.2, a0: .5, tex: 'smoke', color: f.percent > 100 ? '#ff9a7a' : '#ffffff', normal: true });
      if (f.state === 'dizzy' && m.frame % 8 === 0) emit({ x: f.x + sin(time * 8) * .5, y: f.y + f.ch.h + .3, life: 20, s0: .5, s1: .1, tex: 'star', color: '#ffe27a' });
      if (f.state === 'dead' || f.state === 'out') return;
      const fx_ = max(-15, min(15, f.x)), fy = max(-4, min(13, f.y));
      l = min(l, fx_ - 2.2); r = max(r, fx_ + 2.2); b = min(b, fy - 2.8); t = max(t, fy + f.ch.h + 1.6);
    });
    // Projectiles
    const seen = new Set();
    for (const p of m.projs) {
      seen.add(p);
      let s = projMeshes.get(p);
      if (!s) { s = new THREE.Sprite(new THREE.SpriteMaterial({ map: T.glow, color: p.kind === 'shard' ? '#c9a0ff' : '#ffb347', transparent: true, depthWrite: false, blending: THREE.AdditiveBlending })); fx.add(s); projMeshes.set(p, s); }
      const sz = p.r * (p.kind === 'shard' ? 3.4 : 4.2) * (1 + .12 * sin(time * 40));
      s.position.set(p.x, p.y, .7); s.scale.set(sz * (p.kind === 'shard' ? 2 : 1), sz, 1);
      if (m.freeze === 0) emit({ x: p.x, y: p.y, life: 10, s0: p.r * 2, s1: .1, color: p.kind === 'shard' ? '#8b5cf6' : '#ff6a2a', a0: .7 });
    }
    for (const [p, s] of projMeshes) if (!seen.has(p)) { fx.remove(s); projMeshes.delete(p); }
    stepFx(m.freeze > 0 ? dt * .25 : dt);

    // Camera frames every fighter with padding.
    l = min(l, -5); r = max(r, 5); b = min(b, -2.2); t = max(t, 4.5);
    if (mode === 'menu') { l = -6.5; r = 6.5; b = -.5; t = 4.2; }
    let cx = (l + r) / 2, cy = (b + t) / 2;
    const vf = camera.fov * PI / 360, hf = Math.atan(Math.tan(vf) * camera.aspect);
    let d = max((r - l) / 2 / Math.tan(hf), (t - b) / 2 / Math.tan(vf), mode === 'menu' ? 10 : 17);
    d = min(d, 46);
    if (cam.zoom > 0) { cam.zoom = m.freeze > 6 ? cam.zoom : max(0, cam.zoom - dt * 2.5); d *= 1 - .3 * cam.zoom; }
    const sm = 1 - Math.pow(.004, dt);
    cam.x += (cx - cam.x) * sm; cam.y += (cy - cam.y) * sm; cam.d += (d - cam.d) * sm * .8;
    cam.shake = max(0, cam.shake - dt * 2.6);
    const s = cam.shake * cam.shake * 1.2;
    camera.position.set(cam.x + (random() - .5) * s + (mode === 'menu' ? sin(time * .25) * 1.5 : 0), cam.y + 1.2 + (random() - .5) * s, cam.d);
    camera.lookAt(cam.x, cam.y, 0);
    sun.target.position.set(0, 0, 0);
    renderer.render(scene, camera);
  }

  resize();
  return { setMatch, handleEvents, draw, project, resize, renderer, gl: () => { const g = renderer.getContext(); const e = g.getExtension('WEBGL_debug_renderer_info'); return e ? g.getParameter(e.UNMASKED_RENDERER_WEBGL) : 'unknown'; } };
}
