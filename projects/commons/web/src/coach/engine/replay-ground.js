import * as THREE from "three";

// Mesh.raycast allocates hit records and scans whole map batches. Index only
// walkable faces once per static tier, sharing the vertex buffers across cells.
const cell = value => Math.floor(value / 2);
const key = (x, z) => x * 65536 + z;

export function createGroundProbe() {
  const cells = new Map(), large = [];
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  const hit = new THREE.Vector3(), normal = new THREE.Vector3();
  const ray = new THREE.Ray(new THREE.Vector3(), new THREE.Vector3(0, -1, 0));
  let count = 0, revision = 0;

  function clear() {
    cells.clear();
    large.length = count = 0;
    revision++;
  }

  function triangle({ position, index, matrix }, i) {
    a.fromBufferAttribute(position, index ? index.getX(i) : i).applyMatrix4(matrix);
    b.fromBufferAttribute(position, index ? index.getX(i + 1) : i + 1).applyMatrix4(matrix);
    c.fromBufferAttribute(position, index ? index.getX(i + 2) : i + 2).applyMatrix4(matrix);
  }

  function indexWalls(walls) {
    if (count === walls.length) return;
    revision++;
    for (; count < walls.length; count++) {
      const mesh = walls[count];
      mesh.updateWorldMatrix(true, false);
      const { attributes: { position }, index, drawRange } = mesh.geometry;
      const end = Math.min(index?.count ?? position.count, drawRange.start + drawRange.count);
      for (let n = 0; n < (mesh.isInstancedMesh ? mesh.count : 1); n++) {
        const matrix = new THREE.Matrix4();
        if (mesh.isInstancedMesh) {
          mesh.getMatrixAt(n, matrix);
          matrix.premultiply(mesh.matrixWorld);
        } else matrix.copy(mesh.matrixWorld);
        const surface = { position, index, matrix };
        for (let i = drawRange.start; i + 2 < end; i += 3) {
          triangle(surface, i);
          THREE.Triangle.getNormal(a, b, c, normal);
          if (Math.abs(normal.y) < 0.6) continue;
          const x0 = cell(Math.min(a.x, b.x, c.x)), x1 = cell(Math.max(a.x, b.x, c.x));
          const z0 = cell(Math.min(a.z, b.z, c.z)), z1 = cell(Math.max(a.z, b.z, c.z));
          if ((x1 - x0 + 1) * (z1 - z0 + 1) > 256) {
            large.push(surface, i);
            continue;
          }
          for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) {
            const id = key(x, z);
            let bucket = cells.get(id);
            if (!bucket) cells.set(id, bucket = []);
            bucket.push(surface, i);
          }
        }
      }
    }
  }

  function nearest(bucket, y, best, out) {
    if (!bucket) return best;
    for (let i = 0; i < bucket.length; i += 2) {
      triangle(bucket[i], bucket[i + 1]);
      if (!ray.intersectTriangle(a, b, c, false, hit) || hit.y < y - 0.55 || hit.y <= best) continue;
      best = hit.y;
      THREE.Triangle.getNormal(a, b, c, out);
      if (out.y < 0) out.negate();
    }
    return best;
  }

  function sample(x, y, z, out) {
    ray.origin.set(x, y + 0.24, z);
    out.set(0, 1, 0);
    const best = nearest(cells.get(key(cell(x), cell(z))), y, -Infinity, out);
    const floor = nearest(large, y, best, out);
    return floor === -Infinity ? y : floor;
  }

  return { clear, indexWalls, sample, get revision() { return revision; } };
}
