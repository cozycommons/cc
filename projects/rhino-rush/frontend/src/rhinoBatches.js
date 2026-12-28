import * as T from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';

function instances(parent, geometry, material, count) {
  const mesh = new T.InstancedMesh(geometry, material, count);
  mesh.addEventListener('removed', () => mesh.dispose());
  parent.add(mesh);
  return mesh;
}

export function batchScenery(parent) {
  const batches = new Map();
  for (const child of parent.children) {
    const tree = child.name === 'evergreen';
    if (!tree && (!child.userData.scenery || child.material.transparent)) continue;
    child.updateMatrix();
    for (const part of tree ? child.children : [child]) {
      const key = [part.geometry.id, part.material.id, Math.floor(child.position.z / (tree ? 20 : 40))].join();
      if (!batches.has(key)) batches.set(key, []);
      batches.get(key).push(part);
    }
  }
  for (const parts of batches.values()) {
    if (parts.length < 2) continue;
    const first = parts[0];
    const mesh = instances(parent, first.geometry, first.material, parts.length);
    mesh.castShadow = first.castShadow;
    mesh.receiveShadow = first.receiveShadow;
    const matrix = new T.Matrix4();
    parts.forEach((part, i) => {
      const root = part.parent;
      part.updateMatrix();
      mesh.setMatrixAt(i, root === parent ? part.matrix : matrix.multiplyMatrices(root.matrix, part.matrix));
      part.removeFromParent();
      if (root !== parent && !root.children.length) root.removeFromParent();
    });
  }
}

const count = 36;
export function breakableWall(parent, shapes, material, x, y, z, frozen) {
  if (!shapes.has('brick')) shapes.set('brick', new RoundedBoxGeometry(0.87, 0.91, 0.72, 1, 0.022));
  const mesh = instances(parent, shapes.get('brick'), material, count);
  mesh.castShadow = mesh.receiveShadow = true;
  mesh.position.set(x, y, z);
  const transform = new T.Object3D();
  const velocity = new Float32Array(count * 3);
  let age = 0;
  function place(i) {
    transform.position.set((Math.floor(i / 4) - 4) * 0.88, 0.46 + (i % 4) * 0.92, 0);
  }
  for (let i = 0; i < count; i++) {
    place(i);
    transform.updateMatrix();
    mesh.setMatrixAt(i, transform.matrix);
  }
  return {
    broken: false,
    clear() {
      this.broken = true;
      mesh.visible = false;
    },
    burst() {
      this.broken = true;
      const key = frozen ? 'cone' : 'box';
      if (!shapes.has(key)) shapes.set(key, frozen ? new T.ConeGeometry(0.5, 1, 8) : new T.BoxGeometry());
      mesh.geometry = shapes.get(key);
      mesh.frustumCulled = false;
      for (let i = 0; i < velocity.length; i += 3) {
        velocity[i] = Math.random() * 8 - 4;
        velocity[i + 1] = Math.random() * 6;
        velocity[i + 2] = Math.random() * 7 - 6.5;
      }
    },
    step(dt) {
      if (!this.broken || !mesh.visible) return;
      age += dt;
      const life = 0.88 - age;
      if (life <= 0) {
        mesh.visible = false;
        return;
      }
      transform.scale.set(life * 0.67, life * 0.45, life * 0.28);
      for (let i = 0; i < count; i++) {
        place(i);
        const vx = velocity[i * 3];
        transform.position.x += vx * age;
        transform.position.y += (velocity[i * 3 + 1] - 10 * age) * age;
        transform.position.z += velocity[i * 3 + 2] * age;
        transform.rotation.set(vx * age, 0, age * 6);
        transform.updateMatrix();
        mesh.setMatrixAt(i, transform.matrix);
      }
      mesh.instanceMatrix.needsUpdate = true;
    },
  };
}
