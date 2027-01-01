import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import * as T from 'three';
import bram from './rhinoBram.glb?url';
import lyra from './rhinoLyra.glb?url';
import kito from './rhinoKito.glb?url';
import dragon from './rhinoDragon.glb?url';

const models = { bram, lyra, kito, dragon };
const loader = new GLTFLoader();
// Embedded GLB textures become blob URLs. The page CSP permits these for images
// but excludes them from fetch, which Three's ImageBitmapLoader normally uses.
loader.register((parser) => {
  parser.textureLoader = new T.TextureLoader(parser.options.manager);
  return { name: 'CommonsEmbeddedTextures' };
});

// The files store positions as 16-bit steps with the real size on the node. The rigs read
// and rewrite positions in model units, so restore floats before rigging. Skinned meshes
// keep the packed form because their bind matrices already include the size.
export function unpackPositions(root) {
  root.traverse((node) => {
    if (!node.isMesh || node.isSkinnedMesh) return;
    const { geometry } = node;
    const packed = geometry.getAttribute('position');
    if (packed.array instanceof Float32Array) return;
    const position = new T.BufferAttribute(new Float32Array(packed.count * 3), 3);
    for (let i = 0; i < packed.count; i++) position.setXYZ(i, packed.getX(i), packed.getY(i), packed.getZ(i));
    node.updateMatrix();
    geometry.setAttribute('position', position.applyMatrix4(node.matrix));
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();
    node.position.set(0, 0, 0);
    node.quaternion.identity();
    node.scale.set(1, 1, 1);
  });
}

// Keep a playable lightweight representation on slow connections and handle
// scene changes during decoding without reattaching a disposed model.
export function dress(parent, name, rig, fallback, environment) {
  const host = new T.Group();
  parent.add(host);
  let gone = false,
    animal;
  const owned = new Set();
  function collect(root) {
    root.traverse((node) => {
      if (!node.isMesh) return;
      owned.add(node.geometry);
      if (node.skeleton) owned.add(node.skeleton);
      node.castShadow = true;
      node.receiveShadow = true;
      for (const mat of [node.material].flat()) {
        owned.add(mat);
        if (environment && mat.isMeshStandardMaterial && mat.envMap !== environment) {
          mat.envMap = environment;
          mat.envMapIntensity = 0.27;
          mat.roughness = Math.max(0.55, mat.roughness * 0.84);
        }
        for (const texture of Object.values(mat))
          if (texture?.isTexture && texture !== environment) owned.add(texture);
      }
    });
  }
  function release() {
    for (const resource of owned) resource.dispose();
    owned.clear();
  }
  loader
    .loadAsync(models[name])
    .then((gltf) => {
      collect(gltf.scene);
      if (gone) {
        release();
        return;
      }
      unpackPositions(gltf.scene);
      animal = rig(gltf);
      collect(animal.model);
      animal.model.name = name;
      host.add(animal.model);
      for (const part of fallback) part.visible = false;
      host.userData.ready = true;
    })
    .catch((error) => {
      console.warn('Using local fallback for ' + name, error);
    });
  return {
    host,
    get rig() {
      return animal;
    },
    dispose() {
      gone = true;
      host.removeFromParent();
      animal?.dispose?.();
      release();
    },
  };
}

// Morph poses are calculated once. The GPU interpolates the ribbed sails,
// legs and tail during flight, leaving the torso and skull rigid.
export function rigDragon({ scene }) {
  const model = new T.Group();
  model.add(scene);
  scene.rotation.y = Math.PI;
  scene.position.set(0, 1.34, 0.29);
  scene.scale.setScalar(2.11);
  const mesh = scene.children[0],
    geo = mesh.geometry,
    pos = geo.attributes.position;
  const poses = [];
  const { sin, cos, abs } = Math,
    smooth = T.MathUtils.smoothstep;
  for (const pose of ['up', 'down', 'step']) {
    const data = new Float32Array(pos.count * 3);
    for (let i = 0; i < pos.count; i++) {
      let x = pos.getX(i),
        y = pos.getY(i),
        z = pos.getZ(i);
      const side = Math.sign(x);
      const wing = smooth(abs(x), 0.125, 0.27) * smooth(y, -0.13, 0.07) * smooth(z, -0.5, -0.16);
      if (pose !== 'step') {
        const a = wing * (pose === 'up' ? 0.56 : -0.87);
        const dx = abs(x) - 0.13,
          dy = y - 0.14;
        x = side * (0.13 + cos(a) * dx - sin(a) * dy);
        y = 0.14 + dx * sin(a) + dy * cos(a);
      } else {
        const leg = (1 - smooth(y, -0.44, -0.18)) * smooth(z, -0.19, 0.07) * side * (z > 0.42 ? 1 : -1);
        x += 0.15 * (1 - smooth(z, -0.68, -0.12));
        z += 0.136 * leg;
      }
      data.set([x, y, z], i * 3);
    }
    poses.push(new T.BufferAttribute(data, 3));
  }
  geo.morphAttributes.position = poses;
  mesh.updateMorphTargets();
  return {
    model,
    animate(t, flying, walking) {
      const beat = sin(7.8 * t),
        factor = flying ? 1 : 0.085;
      const morph = mesh.morphTargetInfluences;
      morph[0] = Math.max(0, beat) * factor;
      morph[1] = Math.max(0, -beat) * factor;
      morph[2] = (walking && !flying ? 1 : 0.23) * sin(t * (walking ? 12 : 3));
      scene.position.y =
        1.34 + (flying ? 0.105 * beat : walking ? 0.031 * abs(sin(12 * t)) : 0.007 * sin(t * 3));
    },
  };
}
