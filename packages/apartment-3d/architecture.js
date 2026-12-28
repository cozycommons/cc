import { ExtrudeGeometry, Group, Mesh, Shape, Vector2 } from 'three';
import { box, floorTop } from './materials.js';
import { worldUVs } from './textures.js';
import { splitWalls } from './segments.js';
import { buildFurniture } from './furniture.js';

const detailLimit = 800;

export function closedFloors(segments) {
  return traceRooms(segments).map((face) => face.polygon);
}

function traceRooms(segments, inferSides = false) {
  const nodes = new Map();
  const snap = 0.12;
  function endpoint(x, z) {
    const i = Math.floor(x / snap), j = Math.floor(z / snap);
    for (let a = i - 1; a <= i + 1; a++) for (let b = j - 1; b <= j + 1; b++) {
      const node = nodes.get(a + ',' + b);
      if (node && Math.max(Math.abs(node.x - x), Math.abs(node.z - z)) <= snap) return node;
    }
    const node = { x, z, neighbors: new Map() };
    nodes.set(i + ',' + j, node);
    return node;
  }
  const spans = segments.map((segment) => {
    const { x, z, width, normal } = segment;
    const dx = normal.z * width / 2, dz = -normal.x * width / 2;
    return { segment, start: endpoint(x - dx, z - dz), end: endpoint(x + dx, z + dz) };
  });
  for (const { segment, start, end } of spans) {
    if (start === end) continue;
    const through = [];
    if (spans.length <= detailLimit) {
      const { x, z, width, normal, wall } = segment;
      for (const point of nodes.values()) {
        if (point === start || point === end) continue;
        const dx = point.x - x, dz = point.z - z;
        const along = dx * normal.z - dz * normal.x;
        const distance = Math.abs(dx * normal.x + dz * normal.z);
        if (Math.abs(along) < width / 2 && distance <= Math.min(snap, wall.thickness / 2 + 0.015)) {
          through.push({ point, along });
        }
      }
    }
    let a = start;
    through.sort((p, q) => p.along - q.along);
    through.push({ point: end });
    for (const { point: b } of through) {
      a.neighbors.set(b, { segment, side: 1 });
      b.neighbors.set(a, { segment, side: 0 });
      a = b;
    }
  }
  for (let leaf of nodes.values()) {
    while (leaf.neighbors.size === 1) {
      const [next] = leaf.neighbors.keys();
      leaf.neighbors.clear();
      next.neighbors.delete(leaf);
      leaf = next;
    }
  }
  for (const node of nodes.values()) {
    const angle = (p) => Math.atan2(p.z - node.z, p.x - node.x);
    const ring = [...node.neighbors.keys()].sort((a, b) => angle(a) - angle(b));
    node.turn = new Map(ring.map((p, i) => [p, ring[(i + ring.length - 1) % ring.length]]));
  }
  const floors = [];
  for (const start of nodes.values()) for (const neighbor of start.neighbors.keys()) {
    const polygon = [], edges = [];
    let a = start, b = neighbor, area = 0;
    while (b && a.neighbors.has(b)) {
      edges.push({ ...a.neighbors.get(b), length: Math.hypot(b.x - a.x, b.z - a.z) });
      a.neighbors.delete(b);
      polygon.push({ x: a.x, z: a.z });
      area += a.x * b.z - b.x * a.z;
      [a, b] = [b, b.turn.get(a)];
    }
    if (a !== start || area <= 0.01) continue;
    const lengths = new Map();
    for (const { segment, side, length } of edges) {
      const id = segment.roomSides[side] ?? segment.wall.roomId;
      if (id) lengths.set(id, (lengths.get(id) ?? 0) + length);
      if (inferSides && !segment.wall.roomId) segment.roomSides[side] = true;
    }
    const id = [...lengths].sort((a, b) => b[1] - a[1])[0]?.[0];
    floors.push({ polygon, id });
  }
  return floors;
}

function cornerFaces(segments) {
  const exterior = segments.filter(({ roomSides }) => roomSides.filter(Boolean).length === 1);
  const openToTop = new Set(exterior.filter(({ opening, wall }) =>
    opening?.sill === 0 && opening.height >= wall.height).map(({ wall }) => wall.id));
  const faces = new Map();
  const maxReturn = 0.4;
  for (const end of exterior) {
    if (end.opening || end.width > maxReturn || (end.wall.width > maxReturn && !openToTop.has(end.wall.id))) continue;
    for (const face of exterior) {
      if (face.width <= maxReturn || face.wall.roomId !== end.wall.roomId || face.opening) continue;
      const { x, z, normal } = face;
      if (Math.abs(normal.x * end.normal.x + normal.z * end.normal.z) > 0.5) continue;
      const dx = x - end.x, dz = z - end.z;
      const across = Math.abs(dx * normal.x + dz * normal.z);
      const along = Math.abs(dx * normal.z - dz * normal.x);
      if (across > end.width / 2 + face.wall.thickness / 2 || along > face.width / 2 + end.wall.thickness / 2) continue;
      if (!faces.has(end.wall.id)) faces.set(end.wall.id, []);
      faces.get(end.wall.id).push({ x, z, normal, roomSides: face.roomSides });
    }
  }
  return faces;
}

function wallSection(segment, materials, detailed) {
  const { wall, opening, width, normal, roomSides } = segment;
  const { height, thickness } = wall;
  const group = new Group();
  group.position.set(segment.x, floorTop, segment.z);
  group.rotation.y = segment.rotation;
  group.userData = { elementId: wall.id, normal, roomSides, opening, height, width, thickness };
  function add(material, base, top, depth = thickness, span = width, x = 0, z = 0) {
    if (top <= base) return;
    const mesh = box(group, materials, material, span, top - base, depth, x, (top + base) / 2, z);
    if (!detailed) mesh.castShadow = false;
    mesh.userData = { base, top, elementId: opening?.id ?? wall.id };
    return mesh;
  }
  const gap = opening && opening.sill < height;
  const bottom = gap ? opening.sill : height;
  const head = gap ? Math.min(bottom + opening.height, height) : 0;
  const sill = gap ? Math.min(0.035, bottom) : 0;
  add('wall', 0, bottom - sill);
  if (sill) add('casing', bottom - sill, bottom, thickness + 0.04);
  if (detailed && bottom > 0.1) {
    for (const side of [-1, 1]) {
      if (!roomSides[(side + 1) / 2] && roomSides.some(Boolean)) continue;
      add('casing', 0, 0.09, 0.016, width, 0, side * (thickness / 2 + 0.007));
    }
  }
  if (gap) {
    add('wall', head, height);
    const window = opening.kind === 'window';
    const trim = window ? 'darkMetal' : 'casing';
    const jamb = Math.min(0.046, width / 5, (head - bottom) / 4);
    if (window) add('glass', bottom, head, 0.012);
    if (detailed && (window || opening.kind === 'door')) {
      const depth = window ? thickness * 0.86 : thickness + 0.038;
      for (const side of [-1, 1]) {
        add(trim, bottom, head - jamb, depth, jamb, side * (width - jamb) / 2);
      }
      add(trim, head - jamb, head, depth);
      if (window) {
        add(trim, bottom, bottom + jamb, depth);
        const panes = Math.min(8, Math.ceil(width / 0.95));
        for (let i = 1; i < panes; i++) {
          add(trim, bottom + jamb, head - jamb, depth * 0.8, jamb * 0.7, width * (i / panes - 0.5));
        }
      }
    }
  }
  const cap = add('wallCap', height, height + 0.025);
  cap.userData.cap = true;
  cap.visible = head < height;
  return group;
}

export function clipWall(group, level) {
  const { opening, height } = group.userData;
  if (group.userData.level === level) return;
  group.userData.level = level;
  for (const mesh of group.children) {
    const { base, top, cap } = mesh.userData;
    if (cap) {
      mesh.visible = !opening || opening.sill >= height || level <= opening.sill || level > opening.sill + opening.height;
      mesh.position.y = level + 0.0125;
    } else {
      const end = Math.min(top, level);
      mesh.visible = end > base;
      if (mesh.visible) {
        mesh.scale.y = end - base;
        mesh.position.y = (base + end) / 2;
      }
    }
  }
}

export function buildArchitecture(model, materials) {
  const root = new Group();
  const refs = { roomFloors: new Map(), burners: [], walls: [], objects: new Map() };
  const segments = splitWalls(model);
  const { minX, maxX, minZ, maxZ } = model.bounds;
  const baseTop = floorTop - 0.005;
  const base = box(root, materials, 'ground', maxX - minX + 0.45, 0.15, maxZ - minZ + 0.45,
    (minX + maxX) / 2, baseTop - 0.075, (minZ + maxZ) / 2);
  base.castShadow = false;
  const rooms = model.rooms.filter((room) => room.polygon);
  const detailed = segments.length + model.furniture.length <= detailLimit;
  const names = new Map(model.rooms.map((room) => [room.id, room.name]));
  const floors = rooms.length ? rooms : traceRooms(segments, true);
  for (const { polygon, id, tiled: tile } of floors) {
    const tiled = tile ?? /kitchen|bath|washroom|restroom/i.test([id, names.get(id)].join(' '));
    const outline = new Shape(polygon.map(({ x, z }) => new Vector2(x, -z)));
    const material = tiled ? materials.tileFloor : materials.woodFloor;
    const geometry = new ExtrudeGeometry(outline, { depth: floorTop, bevelEnabled: false });
    worldUVs(geometry, material.userData.surface);
    const floor = new Mesh(geometry, rooms.length ? material.clone() : material);
    floor.userData.tiled = tiled;
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    root.add(floor);
    if (id) refs.roomFloors.set(id, floor);
  }
  const corners = detailed ? cornerFaces(segments) : new Map();
  for (const segment of segments) {
    const group = wallSection(segment, materials, detailed);
    group.userData.cornerFaces = corners.get(segment.wall.id);
    refs.walls.push(group);
    refs.objects.set(segment.wall.id, group);
    if (segment.opening) refs.objects.set(segment.opening.id, group);
    root.add(group);
  }
  for (const item of model.furniture) {
    const group = buildFurniture(item, materials, refs, detailed);
    refs.objects.set(item.id, group);
    root.add(group);
  }
  return { root, refs };
}
