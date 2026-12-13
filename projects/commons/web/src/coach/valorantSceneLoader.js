import * as THREE from 'three';
import { fetchPrivateMapAsset } from './coachApi';

const DOOR_COLOR = 0xf08a24;

// Unreal world cm (x, y, z-up) <-> Three.js viewer metres (x, z-up -> y, y -> z).
export function toViewPos(xCm, yCm, zCm) {
  return new THREE.Vector3(xCm * 0.01, zCm * 0.01, yCm * 0.01);
}

export function fromViewPos(vec) {
  return [vec.x * 100, vec.z * 100, vec.y * 100];
}

// Convert Three.js camera forward vector back to Unreal yaw/pitch degrees for flash_sim.
export function cameraToUnrealAngles(camera) {
  const dir = new THREE.Vector3();
  camera.getWorldDirection(dir);
  // Three (dx, dy, dz) -> Unreal (dx, dz, dy)
  const ux = dir.x;
  const uy = dir.z;
  const uz = dir.y;
  const yawDeg = (Math.atan2(uy, ux) * 180) / Math.PI;
  const horiz = Math.hypot(ux, uy);
  const pitchDeg = (Math.atan2(uz, Math.max(horiz, 1e-6)) * 180) / Math.PI;
  return { yawDeg, pitchDeg };
}

function createSkyDome() {
  const skyEye = new THREE.Vector3();
  const geo = new THREE.SphereGeometry(900, 24, 16);
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    depthTest: false,
    fog: false,
    uniforms: {
      uTop: { value: new THREE.Color(0x3a73b8) },
      uMid: { value: new THREE.Color(0x88b3d6) },
      uHorizon: { value: new THREE.Color(0xdcd3c6) },
      uGround: { value: new THREE.Color(0x525d6c) },
    },
    vertexShader: `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform vec3 uTop;
      uniform vec3 uMid;
      uniform vec3 uHorizon;
      uniform vec3 uGround;
      varying vec3 vDir;
      void main() {
        float h = clamp(vDir.y, -1.0, 1.0);
        vec3 col;
        if (h >= 0.0) {
          vec3 lower = mix(uHorizon, uMid, smoothstep(0.0, 0.28, h));
          col = mix(lower, uTop, smoothstep(0.18, 0.85, h));
        } else {
          col = mix(uHorizon, uGround, smoothstep(0.0, 0.35, -h));
        }
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.renderOrder = -2;
  mesh.frustumCulled = false;
  mesh.onBeforeRender = (_renderer, _scene, cam) => {
    mesh.matrixWorld.setPosition(cam.getWorldPosition(skyEye));
  };
  return mesh;
}

function buildGeometry(m, buf, reflectX) {
  let o = m.off;
  const q = new Uint16Array(buf, o, m.verts * 3);
  o += Math.ceil((m.verts * 6) / 4) * 4;
  const t = new Uint16Array(buf, o, m.verts * 2);
  o += m.verts * 4;
  const index = m.wide ? new Uint32Array(buf, o, m.indices) : new Uint16Array(buf, o, m.indices);
  const pos = new Float32Array(m.verts * 3);
  const uv = new Float32Array(m.verts * 2);
  for (let i = 0; i < pos.length; i++) {
    const k = i % 3;
    pos[i] = m.lo[k] + (q[i] / 65535) * (m.hi[k] - m.lo[k]);
  }
  for (let i = 0; i < uv.length; i++) {
    const k = i & 1;
    uv[i] = m.uvlo[k] + (t[i] / 65535) * (m.uvhi[k] - m.uvlo[k]);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  if (reflectX) {
    for (let i = 0; i < pos.length; i += 3) pos[i] = -pos[i];
  }
  const tri = index.slice();
  if (!reflectX) {
    for (let i = 0; i < tri.length; i += 3) {
      const b = tri[i + 1];
      tri[i + 1] = tri[i + 2];
      tri[i + 2] = b;
    }
  }
  g.setIndex(new THREE.BufferAttribute(tri, 1));
  g.computeVertexNormals();
  for (const [first, count, slot] of m.sections) {
    g.addGroup(first, count, slot);
  }
  return g;
}

/**
 * Progressive textured VALORANT map loader backed by Cozy Commons private /coach/assets/v/... endpoints.
 * Streams Tier 0 structure first, then Tier 1 detail meshes, then chunked JPEG textures.
 */
export async function loadValorantScene({
  getToken,
  mapMeta,
  scene,
  renderer,
  sun,
  signal,
  isCancelled,
  onStatus,
}) {
  const { display_name: displayName, asset_root: assetRoot, files = [] } = mapMeta;
  const fileSet = new Set(files);
  const getPart = (suffix) => fetchPrivateMapAsset(getToken(), assetRoot, `${displayName}.${suffix}`, { signal });

  onStatus?.('Loading map manifest…');
  const sceneDoc = await (await getPart('scene.json.gz')).json();
  if (isCancelled()) return null;

  const group = new THREE.Group();
  group.name = `map:${displayName}`;
  scene.add(group);

  const srgb = (c) => new THREE.Color().setRGB(c[0] / 255, c[1] / 255, c[2] / 255, THREE.SRGBColorSpace);
  const materials = sceneDoc.materials.map(
    (m) =>
      new THREE.MeshLambertMaterial({
        name: m.name,
        color: srgb(m.color),
        side: THREE.DoubleSide,
        transparent: m.blend === 'translucent',
        opacity: m.blend === 'translucent' ? 0.3 : 1,
        depthWrite: m.blend !== 'translucent',
      }),
  );
  const doorMaterial = new THREE.MeshLambertMaterial({ color: DOOR_COLOR, side: THREE.DoubleSide });
  const fallback = new THREE.MeshLambertMaterial({ color: 0x8a8f99, side: THREE.DoubleSide });
  const toView = new THREE.Matrix4().set(0.01, 0, 0, 0, 0, 0, 0.01, 0, 0, 0.01, 0, 0, 0, 0, 0, 1);

  const play = sceneDoc.play || [-5000, -5000, -1000, 5000, 5000, 1000];
  const lo = toViewPos(play[0], play[1], play[2]);
  const hi = toViewPos(play[3], play[4], play[5]);
  const playBox = new THREE.Box3().setFromPoints([lo, hi]);
  const center = lo.clone().add(hi).multiplyScalar(0.5);
  const reach = lo.distanceTo(hi) / 2;

  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.08;
  scene.background = new THREE.Color(0x9fb4c8);
  scene.fog = new THREE.FogExp2(0x9fb4c8, 0.0045);
  group.add(createSkyDome());

  sun.target.position.copy(center);
  sun.position.copy(center).add(new THREE.Vector3(0.45, 1, 0.3).normalize().multiplyScalar(reach * 1.5));
  sun.castShadow = true;
  Object.assign(sun.shadow.camera, { left: -reach, right: reach, top: reach, bottom: -reach, near: 1, far: reach * 4 });
  sun.shadow.camera.updateProjectionMatrix();
  sun.shadow.mapSize.set(1024, 1024);
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.03;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.shadowMap.autoUpdate = false;

  async function loadTier(n) {
    const fname = `${displayName}.scene${n}.bin.gz`;
    if (!fileSet.has(fname)) return;
    const buf = await (await getPart(`scene${n}.bin.gz`)).arrayBuffer();
    if (isCancelled()) return;
    const geometries = new Map();
    const reflect = new THREE.Matrix4().makeScale(-1, 1, 1);
    const raw = new THREE.Matrix4();

    for (const g of sceneDoc.groups) {
      if (g.tier !== n) continue;
      const slots = Math.max(g.mats.length, ...sceneDoc.meshes[g.mesh].sections.map((s) => s[2] + 1));
      const mats = Array.from({ length: slots }, (_, s) => (g.actor ? doorMaterial : materials[g.mats[s]] ?? fallback));
      const batches = [[], []];
      const f = new Float32Array(buf, g.off, g.n * 12);
      for (let i = 0; i < g.n; i++) {
        const a = f.subarray(i * 12, i * 12 + 12);
        raw.set(a[0], a[1], a[2], a[3], a[4], a[5], a[6], a[7], a[8], a[9], a[10], a[11], 0, 0, 0, 1);
        raw.premultiply(toView);
        const mirrored = raw.determinant() < 0;
        if (mirrored) raw.multiply(reflect);
        batches[Number(mirrored)].push(raw.clone());
      }
      for (const [sign, matrices] of batches.entries()) {
        if (!matrices.length) continue;
        const key = g.mesh * 2 + sign;
        if (!geometries.has(key)) geometries.set(key, buildGeometry(sceneDoc.meshes[g.mesh], buf, sign === 1));
        const mesh = new THREE.InstancedMesh(geometries.get(key), mats, matrices.length);
        mesh.name = sceneDoc.meshes[g.mesh].name;
        matrices.forEach((matrix, idx) => mesh.setMatrixAt(idx, matrix));
        mesh.computeBoundingSphere();
        if (!g.actor && (/Vista|MountainCard|_For_Volumes/i.test(mesh.name) || !playBox.intersectsSphere(mesh.boundingSphere))) {
          continue;
        }
        mesh.castShadow = !mats.some((m) => m.transparent) && playBox.intersectsSphere(mesh.boundingSphere);
        mesh.receiveShadow = true;
        group.add(mesh);
      }
    }
    renderer.shadowMap.needsUpdate = true;
  }

  onStatus?.('Loading play-area geometry…');
  await loadTier(0);
  if (isCancelled()) return null;

  onStatus?.('');

  // Load Tier 1 + textures asynchronously in frame-yielding chunks so camera feels instant.
  const detailsPromise = (async () => {
    await loadTier(1);
    if (isCancelled() || !fileSet.has(`${displayName}.tex.bin`)) return;
    const texBuf = await (await getPart('tex.bin')).arrayBuffer();
    if (isCancelled()) return;
    const aniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    const matsByTex = new Map();
    sceneDoc.materials.forEach((m, i) => {
      if (m.tex < 0) return;
      const list = matsByTex.get(m.tex) || [];
      list.push(i);
      matsByTex.set(m.tex, list);
    });
    const CHUNK = 12;
    const nextFrame = () => new Promise((r) => requestAnimationFrame(r));
    for (let start = 0; start < sceneDoc.textures.length; start += CHUNK) {
      if (isCancelled()) return;
      const end = Math.min(start + CHUNK, sceneDoc.textures.length);
      const batch = [];
      for (let idx = start; idx < end; idx++) {
        const t = sceneDoc.textures[idx];
        batch.push(
          createImageBitmap(new Blob([new Uint8Array(texBuf, t.off, t.len)], { type: 'image/jpeg' })).then((bitmap) => {
            const texture = new THREE.Texture(bitmap);
            Object.assign(texture, {
              flipY: false,
              colorSpace: THREE.SRGBColorSpace,
              wrapS: THREE.RepeatWrapping,
              wrapT: THREE.RepeatWrapping,
              anisotropy: aniso,
            });
            texture.needsUpdate = true;
            return { idx, texture };
          }),
        );
      }
      const decoded = await Promise.all(batch);
      if (isCancelled()) {
        for (const { texture } of decoded) texture.dispose();
        return;
      }
      for (const { idx, texture } of decoded) {
        const list = matsByTex.get(idx);
        if (!list) continue;
        for (const mi of list) {
          materials[mi].map = texture;
          materials[mi].color = srgb(sceneDoc.materials[mi].tint);
          materials[mi].needsUpdate = true;
        }
      }
      if (end < sceneDoc.textures.length) await nextFrame();
    }
  })().catch((err) => {
    if (err?.name !== 'AbortError') {
      console.warn('Cozy Coach detail load warning:', err);
    }
  });

  return { group, center, reach, detailsPromise };
}
