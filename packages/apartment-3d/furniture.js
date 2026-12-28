import { CylinderGeometry, Group, Mesh, SphereGeometry } from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { worldUVs } from './textures.js';
import { box, floorTop } from './materials.js';

const heights = {
  bed: 0.98, sofa: 0.82, sectional: 0.82, desk: 0.75, chair: 0.86, table: 0.76, dining: 0.92, coffee: 0.42,
  counter: 0.91, cabinet: 0.89, fridge: 1.82, stove: 0.96, sink: 0.94, vanity: 0.9,
  tub: 0.58, shower: 1.92, rug: 0.014, media: 1.22, plant: 0.8, monitor: 0.38,
};

function family(kind) {
  const name = String(kind).toLowerCase().replace(/[_-]/g, ' ');
  if (/couch/.test(name)) return 'sofa';
  if (/dining set/.test(name)) return 'dining';
  if (/coffee/.test(name)) return 'coffee';
  if (/storage|dishwasher|cabinet|dresser/.test(name)) return 'cabinet';
  if (/refrigerator/.test(name)) return 'fridge';
  return Object.keys(heights).find((key) => name.includes(key)) ?? 'generic';
}

export function buildFurniture(item, materials, refs = {}, detailed = true) {
  const kind = family(item.kind);
  const height = item.height >= 0.15 && Number.isFinite(item.height) ? item.height : heights[kind] ?? 0.7;
  const lift = item.elevation >= 0.15 && Number.isFinite(item.elevation) ? item.elevation : 0;
  const root = new Group();
  root.userData = { elementId: item.id, kind, height };
  root.position.set(item.x, floorTop + lift + (kind === 'rug' ? 0.003 : 0), item.z);
  root.rotation.y = item.rotation ?? 0;
  root.scale.set(item.width, height, item.depth);
  const part = (mat, w, h, d, x, y, z) => box(root, materials, mat, w, h, d, x, y, z);
  if (!detailed) {
    part(kind === 'rug' ? 'rug' : 'cabinet', 1, 1, 1, 0, 0.5, 0);
    return root;
  }
  function cushion(mat, w, h, d, x, y, z) {
    const geometry = new RoundedBoxGeometry(w * item.width, h * height, d * item.depth, 2, 0.045);
    worldUVs(geometry, materials[mat].userData.surface);
    const mesh = new Mesh(geometry, materials[mat]);
    mesh.scale.set(1 / item.width, 1 / height, 1 / item.depth);
    mesh.position.set(x, y, z);
    mesh.castShadow = mesh.receiveShadow = true;
    root.add(mesh);
  }
  const legs = (h) => {
    for (const x of [-0.42, 0.42]) for (const z of [-0.41, 0.41]) part('darkMetal', 0.055, h, 0.065, x, h / 2, z);
  };
  switch (kind) {
    case 'bed':
      legs(0.13);
      part('walnut', 1, 0.15, 1, 0, 0.205, 0);
      part('walnut', 1, 0.72, 0.055, 0, 0.64, -0.4725);
      cushion('slate', 0.94, 0.57, 0.045, 0, 0.66, -0.4225);
      cushion('bedding', 0.97, 0.25, 0.89, 0, 0.405, 0.045);
      cushion('fabric', 0.99, 0.115, 0.64, 0, 0.57, 0.18);
      cushion('slate', 0.995, 0.05, 0.18, 0, 0.64, 0.36);
      for (const x of [-0.23, 0.23]) cushion('bedding', 0.41, 0.14, 0.2, x, 0.6, -0.28);
      break;
    case 'sofa':
    case 'sectional': {
      const depth = kind === 'sectional' ? 0.6 : 1;
      for (const x of [-0.44, 0.44]) {
        for (const z of [-0.45, depth - 0.55]) part('darkMetal', 0.035, 0.13, 0.05, x, 0.065, z);
        cushion('slate', 0.12, 0.59, depth, x, 0.425, depth / 2 - 0.5);
      }
      part('slate', 0.76, 0.2, depth, 0, 0.23, depth / 2 - 0.5);
      cushion('slate', 0.76, 0.58, 0.1, 0, 0.62, -0.45);
      if (kind === 'sectional') {
        part('slate', 0.25, 0.2, 0.4, 0.255, 0.23, 0.3);
        part('darkMetal', 0.04, 0.13, 0.05, 0.34, 0.065, 0.45);
      }
      for (const x of [-0.255, 0, 0.255]) {
        const d = (x > 0 ? 1 : depth) - 0.1;
        cushion('fabric', 0.25, 0.22, d, x, 0.44, d / 2 - 0.4);
        cushion('fabric', 0.25, 0.45, 0.14, x, 0.775, -0.33);
      }
      break;
    }
    case 'chair':
      legs(0.46);
      cushion('slate', 1, 0.12, 1, 0, 0.52, 0);
      for (const x of [-0.42, 0.42]) part('walnut', 0.06, 0.32, 0.06, x, 0.72, -0.425);
      cushion('fabric', 1, 0.25, 0.15, 0, 0.875, -0.425);
      break;
    case 'dining':
      for (const side of [-1, 1]) for (const x of [-0.27, 0.27]) {
        part('darkMetal', 0.036, 0.77, 0.034, x, 0.385, side * 0.17);
        part('darkMetal', 0.17, 0.44, 0.15, x, 0.22, side * 0.365);
        cushion('slate', 0.31, 0.085, 0.25, x, 0.48, side * 0.37);
        cushion('slate', 0.31, 0.48, 0.04, x, 0.76, side * 0.48);
      }
      part('oak', 1, 0.06, 0.53, 0, 0.8, 0);
      break;
    case 'desk':
    case 'coffee':
    case 'table':
      legs(0.93);
      part(kind === 'coffee' ? 'walnut' : 'oak', 1, 0.07, 1, 0, 0.965, 0);
      if (kind === 'desk') {
        part('walnut', 0.88, 0.12, 0.72, 0, 0.87, 0);
        for (const x of [-0.22, 0.22]) part('cabinet', 0.43, 0.105, 0.035, x, 0.87, 0.375);
      }
      break;
    case 'fridge':
      part('steel', 1, 1, 0.94, 0, 0.5, -0.03);
      for (const x of [-0.25, 0.25]) part('whiteCeramic', 0.485, 0.68, 0.06, x, 0.65, 0.47);
      break;
    case 'stove':
    case 'vanity':
    case 'sink':
    case 'counter':
    case 'cabinet':
      part('darkMetal', 0.89, 0.1, 0.8, 0, 0.05, -0.06);
      part('walnut', 0.96, 0.825, 0.89, 0, 0.5125, -0.042);
      for (const x of [-0.239, 0.239]) {
        part(kind === 'cabinet' ? 'oak' : 'cabinet', 0.467, 0.8, 0.045, x, 0.51, 0.425);
        part('darkMetal', 0.23, 0.022, 0.032, x, 0.84, 0.461);
      }
      part(kind === 'stove' ? 'darkMetal' : 'countertop', 1, 0.055, 1, 0, 0.9525, 0);
      if (kind === 'stove') {
        for (const x of [-0.24, 0.24]) for (const z of [-0.22, 0.22]) {
          const burner = new Mesh(new CylinderGeometry(0.16, 0.16, 0.02, 20), materials.burnerIdle);
          burner.position.set(x, 0.99, z);
          root.add(burner);
          refs.burners?.push(burner);
        }
      } else if (kind === 'sink' || kind === 'vanity') {
        part('steel', 0.72, 0.012, 0.74, 0, 0.986, 0);
        part('whiteCeramic', 0.61, 0.008, 0.6, 0, 0.996, 0);
        part('steel', 0.035, 0.21, 0.055, 0, 1.085, -0.39);
        part('steel', 0.035, 0.035, 0.23, 0, 1.18, -0.27);
        if (kind === 'vanity') {
          part('darkMetal', 0.8, 0.83, 0.035, 0, 1.69, -0.48);
          part('mirror', 0.77, 0.79, 0.018, 0, 1.69, -0.455);
        }
      }
      break;
    case 'shower':
      part('whiteCeramic', 1, 0.045, 1, 0, 0.0225, 0);
      for (const x of [-0.49, 0.49]) {
        part('glass', 0.012, 0.94, 0.98, x, 0.515, 0);
        for (const z of [-0.49, 0.49]) part('darkMetal', 0.02, 0.955, 0.02, x, 0.5225, z);
      }
      part('glass', 0.65, 0.94, 0.012, -0.165, 0.515, 0.49);
      part('steel', 0.018, 0.17, 0.025, 0.12, 0.5, 0.48);
      part('darkMetal', 1, 0.015, 0.02, 0, 0.9925, 0.49);
      break;
    case 'tub':
      part('whiteCeramic', 1, 0.2, 1, 0, 0.1, 0);
      for (const side of [-0.46, 0.46]) {
        part('whiteCeramic', 0.08, 0.8, 1, side, 0.6, 0);
        part('whiteCeramic', 0.84, 0.8, 0.08, 0, 0.6, side);
      }
      break;
    case 'rug':
      part('slate', 1, 0.8, 1, 0, 0.4, 0);
      part('rug', 0.94, 0.2, 0.92, 0, 0.9, 0);
      break;
    case 'media':
    case 'monitor':
      part('walnut', 1, 0.34, 1, 0, 0.17, 0);
      part('darkMetal', 0.82, 0.66, 0.12, 0, 0.67, 0);
      if (kind === 'media') refs.tvScreen = part('tvScreen', 0.78, 0.61, 0.02, 0, 0.67, -0.07);
      else part('slate', 0.78, 0.61, 0.02, 0, 0.67, 0.07);
      break;
    case 'plant': {
      const pot = new Mesh(new CylinderGeometry(0.32, 0.24, 0.4, 16), materials.whiteCeramic);
      pot.position.y = 0.2;
      pot.castShadow = true;
      root.add(pot);
      const leaf = new SphereGeometry(1, 10, 6);
      for (let i = 0; i < 9; i++) {
        const blade = new Mesh(leaf, materials.accent);
        const angle = i * Math.PI * 2 / 9;
        const radius = i % 2 ? 0.11 : 0.22;
        blade.scale.set(0.11, 0.33, 0.05);
        blade.rotation.set(i % 2 ? 0.36 : 0.85, angle, 0, 'YXZ');
        blade.position.set(Math.sin(angle) * radius, i % 2 ? 0.68 : 0.56, Math.cos(angle) * radius);
        blade.castShadow = true;
        root.add(blade);
      }
      break;
    }
    default:
      part('slate', 0.94, 0.94, 0.94, 0, 0.47, 0);
      part('oak', 1, 0.06, 1, 0, 0.97, 0);
  }
  return root;
}
