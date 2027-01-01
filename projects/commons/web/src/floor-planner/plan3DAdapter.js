import { SNAP_TOLERANCE_INCHES, sceneBounds } from './geometry';
import { alignOpenings, axisOf } from '@cozy/apartment-3d/segments.js';
import template from './floorplan.json';

const inch = 0.0254;
const sills = new Map(template.rooms.flatMap((room) =>
  room.walls.flatMap((wall) => (wall.windows ?? []).map((window) => [window.id, window.y]))));
const positive = (n, fallback) => Number.isFinite(n) && n > 0 ? n : fallback;

function boundsFor(elements) {
  const { left, right, top, bottom } = sceneBounds(elements);
  let height = 0;
  for (const item of elements) {
    if (item.type === 'wall') height = Math.max(height, positive(item.height, 96));
    if (item.type === 'furniture') {
      const measured = positive(item.objectHeight, 0);
      height = Math.max(height, positive(item.elevation, 0) + (measured * inch >= 0.15 ? measured : 76));
    }
  }
  return { minX: left * inch, maxX: right * inch, minZ: top * inch, maxZ: bottom * inch, height: (height || 96) * inch };
}

export function plan3DAdapter(scene) {
  const walls = [], openings = [], furniture = [];
  const byRoom = new Map();
  const elements = scene.elements.filter((e) => ['wall', 'opening', 'furniture'].includes(e.type) &&
    Number.isFinite(e.x) && Number.isFinite(e.y) && Number.isFinite(e.rotation ?? 0) &&
    positive(e.type === 'wall' ? e.length : e.width, 0) && (e.type !== 'furniture' || positive(e.height, 0)));
  for (const e of elements) {
    if (!byRoom.has(e.roomId)) byRoom.set(e.roomId, []);
    byRoom.get(e.roomId).push({ ...e, thickness: positive(e.thickness, 4) });
    const item = {
      id: e.id, roomId: e.roomId, x: e.x * inch, z: e.y * inch,
      rotation: -(e.rotation ?? 0) * Math.PI / 180,
      width: (e.type === 'wall' ? e.length : e.width) * inch,
    };
    if (e.type === 'wall') {
      walls.push({ ...item, thickness: positive(e.thickness, 4) * inch, height: positive(e.height, 96) * inch });
    } else if (e.type === 'opening') {
      const window = e.kind === 'window';
      const sill = e.sillHeight ?? e.elevation ?? sills.get(e.sourceId ?? e.id);
      openings.push({
        ...item, kind: e.kind, hostWallId: e.hostWallId, height: positive(e.height, window ? 48 : 80) * inch,
        sill: window ? (Number.isFinite(sill) && sill >= 0 ? sill : 36) * inch : 0,
      });
    } else {
      furniture.push({
        ...item, kind: e.furnitureType, depth: e.height * inch,
        height: positive(e.objectHeight, 0) * inch, elevation: positive(e.elevation, 0) * inch,
      });
    }
  }
  const rooms = (scene.rooms ?? []).filter((r) => byRoom.has(r.id)).map(({ id, name }, index) => ({
    id, name: name === 'Room' || !name ? 'Room ' + (index + 1) : name, bounds: boundsFor(byRoom.get(id)),
  }));
  const roomBounds = new Map(rooms.map((r) => [r.id, r.bounds]));
  for (const wall of walls) {
    const b = roomBounds.get(wall.roomId);
    if (!b) continue;
    const { dx, dz, offset } = axisOf(wall);
    wall.side = Math.sign(dx * (b.minZ + b.maxZ) / 2 - dz * (b.minX + b.maxX) / 2 - offset);
  }
  return {
    units: 'meters', rooms, walls, bounds: boundsFor([...byRoom.values()].flat()), furniture,
    openings: alignOpenings(walls, openings, SNAP_TOLERANCE_INCHES * inch), metadata: { source: 'plan' },
  };
}
