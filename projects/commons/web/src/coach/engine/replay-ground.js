import * as THREE from "three";

// Share the static triangle grid between grounding and camera collision.
// Keep steep faces separate so foot probes never scan walls.
const cell = value => Math.floor(value / 2);
const key = (x, z) => x * 65536 + z;
const bucket = () => ({ floor: [], steep: [] });

export function createGroundProbe() {
  const cells = new Map(), large = bucket();
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  const hit = new THREE.Vector3(), normal = new THREE.Vector3();
  const ray = new THREE.Ray(new THREE.Vector3(), new THREE.Vector3(0, -1, 0));
  let count = 0, revision = 0;

  function clear() {
    cells.clear();
    large.floor.length = large.steep.length = count = 0;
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
          const kind = Math.abs(normal.y) < 0.6 ? "steep" : "floor";
          const x0 = cell(Math.min(a.x, b.x, c.x)), x1 = cell(Math.max(a.x, b.x, c.x));
          const z0 = cell(Math.min(a.z, b.z, c.z)), z1 = cell(Math.max(a.z, b.z, c.z));
          if ((x1 - x0 + 1) * (z1 - z0 + 1) > 256) {
            large[kind].push(surface, i);
            continue;
          }
          for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) {
            const id = key(x, z);
            let faces = cells.get(id);
            if (!faces) cells.set(id, faces = bucket());
            faces[kind].push(surface, i);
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
    const best = nearest(cells.get(key(cell(x), cell(z)))?.floor, y, -Infinity, out);
    const floor = nearest(large.floor, y, best, out);
    return floor === -Infinity ? y : floor;
  }

  function distance(faces, probe, best) {
    for (let i = 0; i < faces.length; i += 2) {
      triangle(faces[i], faces[i + 1]);
      if (probe.intersectTriangle(a, b, c, false, hit)) best = Math.min(best, probe.origin.distanceTo(hit));
    }
    return best;
  }

  // Walk only the cells crossed by this ray, stopping at the first blocked cell.
  function rayDistance(probe, limit) {
    const { origin, direction } = probe;
    let x = cell(origin.x), z = cell(origin.z);
    const dx = Math.sign(direction.x), dz = Math.sign(direction.z);
    const stepX = Math.abs(2 / direction.x), stepZ = Math.abs(2 / direction.z);
    let nextX = dx ? (2 * (dx > 0 ? x + 1 : x) - origin.x) / direction.x : Infinity;
    let nextZ = dz ? (2 * (dz > 0 ? z + 1 : z) - origin.z) / direction.z : Infinity;
    let best = distance(large.floor, probe, distance(large.steep, probe, limit));
    for (;;) {
      const faces = cells.get(key(x, z));
      if (faces) best = distance(faces.floor, probe, distance(faces.steep, probe, best));
      if (!(Math.min(nextX, nextZ) < best)) return best;
      if (nextX < nextZ) { x += dx; nextX += stepX; }
      else { z += dz; nextZ += stepZ; }
    }
  }

  return { clear, indexWalls, sample, rayDistance, get revision() { return revision; } };
}
