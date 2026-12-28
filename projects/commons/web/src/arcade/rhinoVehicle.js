import * as T from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';

const garages = new WeakMap();

export function disposeVehicles(fleet) {
  const garage = garages.get(fleet);
  if (!garage) return;
  for (const geometry of garage.models.values()) geometry.dispose();
  garage.material.dispose();
  garage.cube.dispose();
  garage.round.dispose();
  garages.delete(fleet);
}

// Bake the nonmoving parts together so each visible vehicle costs a single draw call.
function bodywork(garage, tyres, rubber, paint, lorry, path, length, w, h) {
  const xyz = [],
    normals = [],
    colors = [],
    indices = [];
  const matrix = new T.Matrix4(),
    normalMatrix = new T.Matrix3(),
    temp = new T.Vector3();
  const tint = new T.Color();
  function add(geometry, color, x, y, z, sx, sy, sz, ry = 0, rz = 0) {
    matrix.makeRotationY(ry);
    if (rz) matrix.multiply(new T.Matrix4().makeRotationZ(rz));
    matrix.scale(temp.set(sx, sy, sz)).setPosition(x, y, z);
    normalMatrix.getNormalMatrix(matrix);
    const { position, normal } = geometry.attributes;
    const offset = xyz.length / 3;
    tint.set(color);
    for (let i = 0; i < position.count; i++) {
      temp.fromBufferAttribute(position, i).applyMatrix4(matrix);
      xyz.push(temp.x, temp.y, temp.z);
      temp.fromBufferAttribute(normal, i).applyNormalMatrix(normalMatrix);
      normals.push(temp.x, temp.y, temp.z);
      colors.push(tint.r, tint.g, tint.b);
    }
    const ix = geometry.index;
    for (let i = 0; i < (ix?.count ?? position.count); i++) indices.push(offset + (ix ? ix.getX(i) : i));
  }
  const box = (...args) => add(garage.cube, ...args);
  const rounded = (...args) => add(garage.round, ...args);
  const panel = new T.Color(paint);
  const shade = panel.clone().multiplyScalar(0.49);
  const accent = panel.clone().lerp(new T.Color(0xffffff), 0.27);
  const frame = 0x1e2d39,
    glass = 0x27495e,
    chrome = 0xafc1cb,
    black = 0x141e27;
  const headlight = new T.Color(2.5, 2.4, 1.7),
    stop = new T.Color(1.9, 0.025, 0.018);
  const end = length / 2;
  const axles = lorry ? [-4.54, 2.91, 4.55] : [-2.28, 2.28];
  box(black, 0, 0.55, 0, w - 0.54, 0.55, length - 0.26);
  rounded(panel, 0, 1.07, 0, w, 0.94, length - 0.12);
  // A continuous cabin and structural pillars carry the full jump surface.
  const front = -end + 0.1,
    rear = lorry ? -3.16 : end - 0.1;
  const depth = rear - front,
    middle = (front + rear) * 0.5;
  const upper = h - 0.2;
  const sill = lorry ? 1.71 : 1.41;
  const center = (upper + sill) * 0.5;
  const windowHeight = upper - sill;
  rounded(panel, 0, center, middle, w - 0.12, windowHeight + 0.22, depth);
  for (const direction of [-1, 1]) {
    const z = direction === 1 ? rear : front;
    if (lorry && direction === 1) continue;
    box(frame, 0, center, z, w - 0.42, windowHeight + 0.01, 0.055);
    box(glass, 0, center, z + direction * 0.035, w - 0.61, windowHeight - 0.09, 0.036);
    box(0x5992aa, 0, upper - 0.14, z + direction * 0.06, w - 0.68, 0.073, 0.022);
  }
  rounded(frame, 0, 0.65, -end + 0.065, w - 0.12, 0.36, 0.28);
  rounded(frame, 0, 0.62, end - 0.065, w - 0.12, 0.31, 0.28);
  box(black, 0, 1.1, -end + 0.025, w * 0.53, 0.58, 0.1);
  for (let k = 0; k < 4; k++) box(0x899ba6, 0, 0.91 + k * 0.12, -end - 0.036, w * 0.48, 0.035, 0.045);
  box(chrome, 0, 1.12, -end - 0.075, 0.26, 0.23, 0.06);
  box(0xf5d68d, 0, 0.7, end + 0.1, 0.76, 0.23, 0.045);
  if (lorry) {
    // Corrugated cargo box, reflective conspicuity tape and lockable double doors.
    rounded(panel, 0, 2.0, 1.43, w, 2.41, 9.14);
    box(0x4f6574, 0, 2.04, end, w - 0.19, 2.36, 0.08);
    for (const s of [-1, 1]) {
      box(0xc4d1d6, s * 0.96, 2.07, end + 0.06, 1.86, 2.17, 0.068);
      box(0x536675, s * 0.46, 2.06, end + 0.115, 0.073, 2.06, 0.069);
      box(0x354653, s * 0.62, 1.69, end + 0.167, 0.39, 0.084, 0.08);
      for (const y of [1.2, 2.02, 2.9]) box(0x667786, s * 1.75, y, end + 0.125, 0.4, 0.09, 0.067);
      for (let j = 0; j < 9; j++) box(shade, s * (w / 2), 2.28, -2.79 + j * 1.02, 0.034, 1.68, 0.046);
      box(accent, s * (w / 2 + 0.028), 1.57, 1.43, 0.037, 0.25, 9.02);
    }
    for (let i = 0; i < 10; i++)
      box(i % 2 ? 0xffcf5f : 0xd8422a, (i - 4.5) * 0.371, 0.92, end + 0.125, 0.37, 0.11, 0.058);
  } else {
    box(shade, 0, 1.01, end - 0.019, w - 0.27, 0.48, 0.1);
    box(chrome, 0, 1.32, end + 0.047, w - 1.2, 0.05, 0.066);
    box(frame, 0, 1.18, end + 0.045, 0.46, 0.093, 0.08);
    box(stop, 0, upper - 0.014, end - 0.005, 0.69, 0.077, 0.059);
  }
  for (const s of [-1, 1]) {
    // Tires are tangent to the road at y=0; inset alloy hubs sit on their outer faces.
    for (const axle of axles) {
      const axleX = s * (w * 0.5 - 0.105);
      add(tyres, rubber.color, axleX, 0.55, axle, 1, 1, 1, 0, Math.PI / 2);
      add(tyres, chrome, axleX + s * 0.22, 0.55, axle, 0.59, 0.09, 0.59, 0, Math.PI / 2);
      add(tyres, 0x344856, axleX + s * 0.248, 0.55, axle, 0.33, 0.065, 0.33, 0, Math.PI / 2);
    }
    const side = s * (w * 0.5 - 0.05);
    box(frame, side, center, middle, 0.053, windowHeight, depth - 0.31);
    const count = lorry ? 1 : 3;
    const interval = (depth - 0.36) / count;
    for (let j = 0; j < count; j++) {
      const z = front + 0.18 + (j + 0.5) * interval;
      box(glass, side + s * 0.033, center, z, 0.035, windowHeight - 0.11, interval - 0.14);
      box(0x5691aa, side + s * 0.057, upper - 0.14, z, 0.02, 0.073, interval - 0.18);
      box(frame, s * w * 0.5, sill - 0.16, z + interval * 0.3, 0.05, 0.069, 0.34);
    }
    const lampX = s * (w * 0.5 - 0.46);
    box(frame, lampX, 1.18, -end + 0.007, 0.74, 0.34, 0.086);
    box(headlight, lampX, 1.2, -end - 0.049, 0.59, 0.184, 0.081);
    box(0xffad38, lampX + s * 0.292, 1.2, -end - 0.065, 0.112, 0.214, 0.066);
    const lampY = lorry ? 0.65 : 1.12;
    box(black, lampX, lampY, end + 0.09, 0.69, 0.32, 0.09);
    box(stop, lampX, lampY, end + 0.147, 0.57, 0.211, 0.062);
    box(0xffbc53, lampX + s * 0.221, lampY, end + 0.19, 0.104, 0.174, 0.04);
    box(frame, s * (w / 2 + 0.052), center, front + 0.59, 0.34, 0.14, 0.22);
    rounded(panel, s * (w / 2 + 0.19), center + 0.044, front + 0.59, 0.27, 0.26, 0.33);
    box(0x9bb8c5, s * (w / 2 + 0.19), center + 0.044, front + 0.76, 0.216, 0.2, 0.02);
  }
  rounded(panel, 0, h - 0.11, 0, w, 0.22, length);
  // Only the route vehicles have forward chevrons. Their apex points down -Z.
  if (path) {
    for (const s of [-1, 1]) {
      box(0xfff3bf, s * (w * 0.5 - 0.17), h + 0.011, 0, 0.102, 0.023, length - 0.21);
      for (const dz of [1.16, 1.97])
        box(0xfff9cf, s * 0.42, h + 0.023, -end + dz, 0.225, 0.045, 1.19, s * 0.83);
    }
  } else if (!lorry) {
    rounded(frame, 0, h + 0.009, -0.63, w - 0.72, 0.038, 3.8);
    box(glass, 0, h + 0.036, -0.63, w - 0.9, 0.018, 3.57);
    box(frame, 0, h + 0.048, -0.43, w - 0.74, 0.028, 0.135);
    box(0x53829a, 0, h + 0.047, -2.31, w - 0.94, 0.023, 0.134);
  } else {
    for (let i = 0; i < 8; i++) box(accent, 0, h + 0.015, -2.57 + i * 1.13, w - 0.42, 0.033, 0.06);
  }
  const geometry = new T.BufferGeometry();
  for (const [name, arr] of [
    ['position', xyz],
    ['normal', normals],
    ['color', colors],
  ])
    geometry.setAttribute(name, new T.Float32BufferAttribute(arr, 3));
  geometry.setIndex(indices);
  geometry.computeBoundingSphere();
  return geometry;
}

export function makeVehicle({ world, fleet, tyres, rubber }, x, z, paint, lorry = false, rate = 0) {
  let garage = garages.get(fleet);
  if (!garage) {
    garage = {
      models: new Map(),
      cube: new T.BoxGeometry(),
      round: new RoundedBoxGeometry(1, 1, 1, 1, 0.061),
      material: new T.MeshPhongMaterial({ vertexColors: true, specular: 0x243342, shininess: 34 }),
    };
    garages.set(fleet, garage);
  }
  const length = lorry ? 12 : 7,
    h = lorry ? 3.35 : 2.36,
    w = lorry ? 4.25 : 3.72;
  const key = [paint, lorry, rate === 0].join('/');
  if (!garage.models.has(key))
    garage.models.set(key, bodywork(garage, tyres, rubber, paint, lorry, rate === 0, length, w, h));
  const node = new T.Group();
  const shell = new T.Mesh(garage.models.get(key), garage.material);
  shell.castShadow = shell.receiveShadow = true;
  node.add(shell);
  node.position.set(x, 0, z);
  world.add(node);
  const c = { node, x, z, h, length, w, rate };
  fleet.push(c);
  return c;
}
