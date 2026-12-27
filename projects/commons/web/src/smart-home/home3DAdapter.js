export const toWorldX = (pct) => (pct - 50) * 0.16;
export const toWorldZ = (pct) => (pct - 50) * 0.1;

export function home3DAdapter(layout, cooking) {
  const rooms = [], walls = [], openings = [], furniture = [];
  const rects = (layout?.rooms ?? []).map(({ id, name, x, y, w, h }) => ({
    id, name, left: x, right: x + w, top: y, bottom: y + h,
  }));
  const anchors = {};
  for (const rect of rects) {
    const { id, name, left, right, top, bottom } = rect;
    const shared = (edge, opposite, start, end) => {
      const other = rects.find((r) => r !== rect && Math.abs(r[opposite] - rect[edge]) <= 2.05 &&
        Math.min(r[end], rect[end]) > Math.max(r[start], rect[start]));
      return other ? (rect[edge] + other[opposite]) / 2 : rect[edge];
    };
    const x0 = toWorldX(shared('left', 'right', 'top', 'bottom'));
    const x1 = toWorldX(shared('right', 'left', 'top', 'bottom'));
    const z0 = toWorldZ(shared('top', 'bottom', 'left', 'right'));
    const z1 = toWorldZ(shared('bottom', 'top', 'left', 'right'));
    const x = (x0 + x1) / 2, z = (z0 + z1) / 2, w = x1 - x0, d = z1 - z0;
    const bounds = { minX: x0, maxX: x1, minZ: z0, maxZ: z1, height: 2.4 };
    rooms.push({
      id, name, bounds, tiled: /kitchen|bath/i.test(id + ' ' + name),
      polygon: [{ x: x0, z: z0 }, { x: x1, z: z0 }, { x: x1, z: z1 }, { x: x0, z: z1 }],
    });
    function edge(key, x, z, width, side, doorway, rotation = 0) {
      const wall = { id: id + '/' + key, roomId: id, x, z, width, height: bounds.height, thickness: 0.14, rotation, side };
      walls.push(wall);
      if (key === 'north' && top <= 10) openings.push({
        ...wall, id: wall.id + '/window', hostWallId: wall.id, kind: 'window',
        sill: 0.76, height: 1.4, width: width * 0.72,
      });
      if (doorway) openings.push({
        ...wall, id: wall.id + '/door', hostWallId: wall.id, kind: 'door', sill: 0, height: 2.08,
        width: Math.min(width * 0.6, 1.25),
      });
    }
    edge('north', x, z0, w, 1, top > 10);
    edge('south', x, z1, w, -1, false);
    edge('west', x0, z, d, -1, left > 8 && top <= 10, -Math.PI / 2);
    edge('east', x1, z, d, 1, false, -Math.PI / 2);

    function add(kind, x, z, width, depth, rotation = 0, height, elevation) {
      furniture.push({ id: id + '/' + furniture.length, roomId: id, kind, x, z, width, depth, rotation, height, elevation });
    }
    if (/living|office/i.test(id)) {
      add('rug', x + w * 0.08, z + d * 0.05, w * 0.48, d * 0.44);
      add('sectional', x + w * 0.14, z, 2.4, 1.6);
      add('coffee', x + w * 0.08, z + 0.7, 1.12, 0.56);
      add('media', x + w * 0.04, z1 - 0.48, 1.9, 0.44);
      add('desk', x0 + 1.14, z0 + 2.25, 0.76, 1.5);
      add('monitor', x0 + 0.92, z0 + 2.25, 0.85, 0.12, Math.PI / 2, 0.38, 0.75);
      add('chair', x0 + 1.86, z0 + 2.25, 0.55, 0.54, -Math.PI / 2);
      add('plant', x0 + 0.52, z1 - 0.52, 0.58, 0.58);
    } else if (/bed/i.test(id)) {
      add('rug', x, z + 0.25, w * 0.62, d * 0.52);
      add('bed', x1 - 1.48, z + 0.22, 1.86, 2.15, -Math.PI / 2);
      add('cabinet', x1 - 1.6, z + 1.52, 0.52, 0.52, 0, 0.46);
      add('cabinet', x0 + 0.44, z + 1.8, 1.4, 0.5, Math.PI / 2, 0.72);
    } else if (/kitchen/i.test(id)) {
      add('counter', x0 + 0.46, z, Math.max(0.4, d - 0.5), 0.72, Math.PI / 2);
      add('counter', x + 0.17, z1 - 0.45, w * 0.52, 0.7, Math.PI);
      add('sink', x0 + 0.46, z0 + 0.8, 0.54, 0.56);
      const stove = cooking ? { x: toWorldX(cooking.x_pct), z: toWorldZ(cooking.y_pct) } : { x: x + 0.42, z: z1 - 0.45 };
      anchors.stove = stove;
      add('stove', stove.x, stove.z, 0.78, 0.62);
      add('fridge', x1 - 0.52, z1 - 0.52, 0.74, 0.74);
    } else if (/bath/i.test(id)) {
      add('vanity', x0 + 1.05, z1 - 0.36, 1.28, 0.56, Math.PI);
      add('shower', x1 - 0.95, z, 1.6, Math.max(0.5, d - 0.5));
    } else if (/entry/i.test(id)) {
      add('rug', x, z1 - 0.48, 0.9, 0.52);
      add('cabinet', x1 - 0.34, z - 0.15, 0.36, 1.05, 0, 0.76);
    }
  }
  return {
    units: 'meters', bounds: { minX: -8, maxX: 8, minZ: -5, maxZ: 5, height: 2.4 },
    rooms, walls, openings, furniture, metadata: { source: 'home', anchors },
  };
}
